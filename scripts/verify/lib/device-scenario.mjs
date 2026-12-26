// Ticket #16: mock device observations, screenshots, personal search/history, computers and shot-to-ask.
// Runs against the real isolated Web app inside the verify container. The mock device/computer process lives in
// the container (container/mock-device-t16.mjs) and only talks to the loopback device entrance. Nothing here
// enables or tests the optional device bridge (ProjectDeviceBridge / DeviceDockerHost).
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { chatState, waitUntil, waitQuiescent, readStubLog } from './chat-scenario.mjs'
import { clickTab } from './owner-scenario.mjs'
import { openMira } from './background-scenario.mjs'
import { cleanPng } from './files-scenario.mjs'
import {
  PAUSED_OBSERVATION_CODE, PAUSED_OBSERVATION_MESSAGE, pausedObservationReceipt,
  OBS_APP, OBS_TITLE1, OBS_TEXT1, OBS_TITLE2, OBS_TEXT2, t16ObservationEvents, acceptedOwnerPost,
  observationSummaryContract, readProjectEvents, projectStateId, taskAssistantReplies,
  persistedRawObservationsView,
  mockGatewayResult, startedMockComputer, operationComputer, projectTaskCard, projectTaskReplies, personalHistoryReply,
  waitForMockComputerOnline,
} from './device-contracts.mjs'
import {
  STUB_T16_DIRECT_TRIGGER, STUB_T16_SEARCH_QUERY, STUB_T16_SHOT_QUESTION,
  STUB_T16_REPLY_SENT, STUB_T16_SHOT_REPLY_OK, STUB_T16_DIRECT_REPLY_OK,
} from '../container/stub-model.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const errorText = (error) => String(error && error.stack ? error.stack : error)
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const norm = (text) => String(text || '').replace(/\s+/g, ' ').trim()
const TOOL = 'hub_search'

const DEVICE_ID = 'dev-t16-mock'
const DEVICE_NAME = 'T16-MOCK 同步设备'
const COMPUTER_NAME = 'T16-MOCK 验收电脑'
const COMPUTER_REPLY = 'MIRA_T16_COMPUTER_REPLY 已在 T16-MOCK 电脑上完成任务。'
const PROJECT_NAME = 'MIRA_T16_设备验收项目'
const TASK_TITLE = 'MIRA_T16_MOCK_TASK 在验收电脑上整理报销单'
const TASK_ASK = 'MIRA_T16_TASK_ASK 请在验收电脑上整理报销单并回报。'
const SHOT_APP = 'MIRA_T16_SHOT_APP 记账工具'
const SHOT_TITLE1 = 'MIRA_T16_SHOT_TITLE 十月报销单'
const SHOT_OCR1 = 'MIRA_T16_SHOT_OCR 十月报销单需在周五前提交到共享目录。'
const SHOT_TITLE2 = 'MIRA_T16_SHOT_UI_TITLE 报销附件位置'
const SHOT_OCR2 = 'MIRA_T16_SHOT_UI_OCR 报销单附件放在共享盘的十月目录。'

class Evidence {
  constructor(options, phase) {
    this.prefix = options.prefix || 'device'
    this.evidenceDir = options.evidenceDir
    this.fileName = phase === 'before' ? this.prefix + '.json' : this.prefix + '-after-restart.json'
    this.data = {
      schema: 'mira.verify.device/v1', phase, startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      interactions: [], rowClicks: [], checks: [], screenshots: {}, turns: [], phases: [], failure: null,
      projectId: null, taskId: null, sessionId: null, deviceId: DEVICE_ID, deviceName: DEVICE_NAME,
    }
  }
  check(name, ok, actual, expected) {
    const entry = { name, ok: Boolean(ok), actual: actual === undefined ? null : actual, expected: expected === undefined ? null : expected }
    this.data.checks.push(entry)
    if (!ok) throw new Error('assertion failed: ' + name + ' (actual ' + JSON.stringify(actual).slice(0, 1200) + ', expected ' + JSON.stringify(expected).slice(0, 600) + ')')
  }
  noteInteract(value) { this.data.interactions.push(value) }
  phase(name, detail) { this.data.phases.push({ name, at: Date.now(), ...(detail || {}) }) }
  async shot(page, name) {
    const file = this.prefix + '-' + name + '.png'
    await page.screenshot(path.join(this.evidenceDir, file))
    this.data.screenshots[name] = file
  }
  save() {
    fs.mkdirSync(this.evidenceDir, { recursive: true })
    if (this.data.status === 'running') this.data.status = 'passed'
    this.data.finishedAt = new Date().toISOString()
    this.data.checksPassed = this.data.checks.filter((c) => c.ok).length
    this.data.checksTotal = this.data.checks.length
    fs.writeFileSync(path.join(this.evidenceDir, this.fileName), JSON.stringify(this.data, null, 2) + '\n')
  }
}

async function request(options, route, init = {}) {
  const headers = { accept: 'application/json', cookie: options.cookie || '', ...(init.headers || {}) }
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(options.origin + route, { method: init.method || 'GET', body: init.body, headers, signal: AbortSignal.timeout(init.timeoutMs || 30000) })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: response.status, ok: response.ok, text, json }
}

async function apiGet(options, route) {
  const r = await request(options, route)
  if (!r.ok || r.json === null) throw new Error('GET ' + route + ' returned HTTP ' + r.status + ': ' + r.text.slice(0, 300))
  return r.json
}

async function apiBytes(options, route) {
  const response = await fetch(options.origin + route, { headers: { cookie: options.cookie || '' }, signal: AbortSignal.timeout(30000) })
  const bytes = Buffer.from(await response.arrayBuffer())
  if (!response.ok) throw new Error('GET ' + route + ' returned HTTP ' + response.status + ': ' + bytes.toString('utf8').slice(0, 200))
  return { bytes, contentType: response.headers.get('content-type') || '' }
}

async function act(options, body, timeoutMs = 30000) {
  const r = await request(options, '/api/mira-projects/action', { method: 'POST', body: JSON.stringify(body), timeoutMs })
  if (!r.ok || !r.json || r.json.error) throw new Error('action ' + body.op + ' returned HTTP ' + r.status + ': ' + (r.json && r.json.error ? JSON.stringify(r.json.error) : r.text.slice(0, 300)))
  return r.json
}

function readJsonLines(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
}
const hubEvents = (options, type) => readJsonLines(path.join(options.dshHome, 'mira-projects', '_hub', 'hub', 'events.jsonl')).filter((e) => !type || e.type === type)
const refOf = (event) => 'hub#' + event.seq

// ---------------------------------------------------------------- in-container mock device RPC (control files under /verify/control)
class Mock {
  constructor(options) {
    this.dir = path.join(options.runDir, 'control')
    this.requestPath = path.join(this.dir, 't16-mock-request.json')
    this.responsePath = path.join(this.dir, 't16-mock-response.json')
    this.logPath = path.join(options.runDir, 'logs', 'mock-device-t16.log')
    this.seq = 0
  }
  async rpc(command, args = {}, timeoutMs = 30000) {
    fs.mkdirSync(this.dir, { recursive: true })
    const id = 't16-' + Date.now().toString(36) + '-' + (++this.seq)
    const tmp = this.requestPath + '.host-' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ id, command, args }) + '\n')
    fs.renameSync(tmp, this.requestPath)
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const response = JSON.parse(fs.readFileSync(this.responsePath, 'utf8'))
        if (response && response.id === id) return response
      } catch { /* not answered yet */ }
      await sleep(100)
    }
    throw new Error('mock device/computer command timed out: ' + command)
  }
  async ping(timeoutMs = 5000) {
    let last = null
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try { const r = await this.rpc('ping', {}, timeoutMs); if (r.ok) return r.result } catch (error) { last = errorText(error) }
      await sleep(300)
    }
    throw new Error('mock device/computer process never answered ping: ' + last)
  }
  logText() { try { return fs.readFileSync(this.logPath, 'utf8') } catch { return '' } }
}

function httpResult(parsed, label) {
  return mockGatewayResult(parsed, label)
}

// ---------------------------------------------------------------- browser helpers
async function markClick(page, key, finderExpr) {
  const marked = await page.evaluate('(function(){var el=' + finderExpr + ';if(!el)return false;el.setAttribute("data-t16-click",' + JSON.stringify(key) + ');return true})()')
  if (!marked) throw new Error('click target not found: ' + key)
  await page.click('[data-t16-click="' + key + '"]')
}
const byVisibleText = (selector, text) => "Array.from(document.querySelectorAll(" + JSON.stringify(selector) + ")).find(function(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0&&String(e.innerText||'').includes(" + JSON.stringify(text) + ")})"

// Self-contained so chooseDevicePolicy can run this exact check inside the real Web page.
// One isolated profile can hold several synced devices: never resolve policy controls by their shared label text alone.
export function devicePolicyView(document, name) {
  if (typeof name !== 'string' || !name.trim() || name.trim() !== name) throw new Error('device policy name must be a non-empty trimmed string')
  if (/[\\"\u0000-\u001f\u007f]/.test(name)) throw new Error('device policy name contains unsafe selector characters')
  const selector = 'form.mp-observation-policy[aria-label="同步设置：' + name + '"]'
  const forms = Array.from(document.querySelectorAll(selector))
  if (forms.length !== 1) throw new Error('device policy form for "' + name + '": expected exactly one matching form, found ' + forms.length)
  const form = forms[0]
  if (form.tagName !== 'FORM' || !form.classList.contains('mp-observation-policy') || form.getAttribute('aria-label') !== '同步设置：' + name) throw new Error('device policy form for "' + name + '" has unexpected identity')
  const visible = function (el) { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const labels = Array.from(form.querySelectorAll('label')).filter(visible)
  const labelFor = function (text, key) {
    const matches = labels.filter(function (label) { return String(label.innerText || '').includes(text) })
    if (matches.length !== 1) throw new Error('device policy ' + key + ' label for "' + name + '": expected exactly one visible label containing "' + text + '", found ' + matches.length)
    return matches[0]
  }
  const syncLabel = labelFor('同步此设备的观察资料', 'sync')
  const imageLabel = labelFor('上传选出的关键图片', 'image')
  const checkboxes = Array.from(form.querySelectorAll('input[type=checkbox]'))
  if (checkboxes.length !== 2) throw new Error('device policy checkboxes for "' + name + '": expected exactly two checkbox controls, found ' + checkboxes.length)
  if (checkboxes[0] === checkboxes[1] || !syncLabel.contains(checkboxes[0]) || !imageLabel.contains(checkboxes[1])) throw new Error('device policy checkboxes for "' + name + '": checkbox controls are not in sync/upload order')
  const submits = Array.from(form.querySelectorAll('button[type=submit]'))
  if (submits.length !== 1) throw new Error('device policy save for "' + name + '": expected exactly one submit button, found ' + submits.length)
  return { form: form, selector: selector, syncLabel: syncLabel, imageLabel: imageLabel, checkboxes: checkboxes, save: submits[0] }
}

// Self-contained so T16 opens exactly the intended settings row. In the real assistant settings the first row
// (活动与设备) has a description containing 电脑, rows named 电脑文件/电脑名 also contain it as a substring, and
// one isolated profile may hold rows from more than one pane. Never resolve a row by its whole innerText.
export function settingsRowView(document, label) {
  if (typeof label !== 'string' || !label.trim() || label.trim() !== label) throw new Error('settings row label must be a non-empty trimmed string')
  if (/[\\"\u0000-\u001f\u007f]/.test(label)) throw new Error('settings row label contains unsafe selector characters')
  const textOf = function (el) { return String(el.innerText !== undefined ? el.innerText : el.textContent || '').replace(/\s+/g, ' ').trim() }
  const visible = function (el) { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const rows = Array.from(document.querySelectorAll('.mp4-setrow'))
  const seen = []
  const matches = []
  rows.forEach(function (row) {
    if (!visible(row)) return
    const titles = Array.from(row.querySelectorAll('.mp4-setrow-title'))
    const texts = titles.map(textOf)
    seen.push(texts.length === 1 ? texts[0] : texts)
    if (titles.length !== 1 || texts[0] !== label) return
    if (row.tagName !== 'BUTTON' || !row.classList.contains('mp4-setrow') || row.getAttribute('type') !== 'button') throw new Error('settings row "' + label + '" has unexpected row identity')
    if (titles[0].tagName !== 'SPAN' || !titles[0].classList.contains('mp4-setrow-title')) throw new Error('settings row "' + label + '" has unexpected title identity')
    matches.push({ row: row, titleEl: titles[0], titleText: texts[0] })
  })
  if (matches.length !== 1) throw new Error('settings row "' + label + '": expected exactly one visible .mp4-setrow with exactly one .mp4-setrow-title whose text equals "' + label + '", found ' + matches.length + ' (visible titles: ' + JSON.stringify(seen) + ')')
  const match = matches[0]
  const descriptions = Array.from(match.row.querySelectorAll('.mp4-setrow-desc'))
  if (descriptions.length > 1) throw new Error('settings row "' + label + '" has unexpected multiple descriptions')
  return {
    row: match.row, titleEl: match.titleEl, titleText: match.titleText,
    description: descriptions.length === 1 ? textOf(descriptions[0]) : '', rowText: textOf(match.row),
  }
}

// Resolve the unique row by exact title first, then clear any marker left by an earlier T16 click and mark only
// this row's title. page.click uses this scoped selector and therefore cannot land on a stale or sibling row.
export function markSettingsRow(document, label, key) {
  if (typeof key !== 'string' || !/^[a-z0-9-]+$/.test(key)) throw new Error('settings row marker key must be a non-empty lowercase identifier')
  const view = settingsRowView(document, label)
  const stale = Array.from(document.querySelectorAll('[data-t16-click]'))
  stale.forEach(function (el) { el.removeAttribute('data-t16-click') })
  if (document.querySelectorAll('[data-t16-click]').length !== 0) throw new Error('settings row marker cleanup failed')
  view.titleEl.setAttribute('data-t16-click', key)
  const marked = Array.from(document.querySelectorAll('[data-t16-click]'))
  if (marked.length !== 1 || marked[0] !== view.titleEl) throw new Error('settings row marker is not scoped to the unique target title')
  return {
    label: label, marker: key, title: view.titleText, description: view.description, clearedMarkers: stale.length, markerCount: 1,
    row: { tag: view.row.tagName, className: String(view.row.getAttribute('class') || ''), text: view.rowText },
    target: { tag: view.titleEl.tagName, className: String(view.titleEl.getAttribute('class') || ''), text: view.titleText },
  }
}

async function openAssistantSettings(page, ev) {
  const deadline = Date.now() + 40000
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const state = await page.evaluate("(function(){var rows=Array.from(document.querySelectorAll('.mp4-setrow')).some(function(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0});var tab=Array.from(document.querySelectorAll('.mp4-tabpane h3.mp4-tab-title')).some(function(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0&&String(e.innerText||'').trim()==='助理设置'});return {rows:rows,tab:tab}})()")
      if (state.tab && state.rows) { await sleep(250); return }
    } catch (error) { lastError = errorText(error) }
    try { await clickTab(page, '助理设置', ev.data.interactions) } catch (error) { lastError = errorText(error) }
    await sleep(400)
  }
  throw new Error('timed out opening assistant settings' + (lastError ? ': ' + lastError : ''))
}

export async function openRow(page, ev, label) {
  const key = 't16-current-row-title'
  const markExpr = '(function(){var settingsRowView=' + settingsRowView.toString() + ';return (' + markSettingsRow.toString() + ')(document,' + JSON.stringify(label) + ',' + JSON.stringify(key) + ')})()'
  // Real CDP mouse on the unique row-title center; verify the hit target before pressing so an overlay or a
  // substring row can never be mistaken for a successful click.
  const prepared = await page.evaluate('(function(){try{var marker=' + markExpr + ';var t=document.querySelector(' + JSON.stringify('[data-t16-click="' + key + '"]') + ');if(!t)throw new Error("marked row title missing");t.scrollIntoView({block:"center",inline:"center"});var r=t.getBoundingClientRect();if(!(r.width>0&&r.height>0))throw new Error("marked row title is not visible");var x=r.left+r.width/2,y=r.top+r.height/2;var hit=document.elementFromPoint(x,y);var row=t.closest?t.closest(".mp4-setrow"):null;var info=function(n){return n?{tag:n.tagName,className:String(n.getAttribute("class")||""),text:String(n.innerText!==undefined?n.innerText:n.textContent||"").slice(0,300)}:null};var marked=Array.from(document.querySelectorAll("[data-t16-click]"));return {ok:true,label:marker.label,marker:marker.marker,title:marker.title,description:marker.description,row:marker.row,target:info(hit),point:{x:x,y:y,width:r.width,height:r.height},hitIsRowTitle:Boolean(hit&&(hit===t||t.contains(hit))),hitInsideRow:Boolean(row&&hit&&(hit===row||row.contains(hit))),markerCount:marked.length,markerIsRowTitle:marked.length===1&&marked[0]===t,clearedMarkers:marker.clearedMarkers}}catch(e){return {ok:false,error:String(e&&e.message||e)}}})()')
  if (!prepared || prepared.ok !== true) throw new Error('settings row "' + label + '" unavailable: ' + (prepared ? prepared.error : 'no result'))
  ev.data.rowClicks.push(prepared)
  if (prepared.hitIsRowTitle !== true || prepared.hitInsideRow !== true || prepared.markerCount !== 1 || prepared.markerIsRowTitle !== true) throw new Error('settings row "' + label + '" click target is not the unique row title: ' + JSON.stringify(prepared))
  await page.click('[data-t16-click="' + key + '"]')
  ev.noteInteract('ui:click:' + label)
  await sleep(400)
}

// The Web app handles #mira-shot/<id> with a same-document hashchange listener. A full-page CDP goto never fires
// load for that fragment change, so drive the real page hash and let the product claim/open/paste in its own UI.
const SHOT_ID = /^s_[0-9a-f]{12}$/
export async function navigateShotHash(page, shotId) {
  if (typeof shotId !== 'string' || !SHOT_ID.test(shotId)) throw new Error('screenshot hash navigation requires a shotId like s_<12 lowercase hex>')
  if (!page || typeof page.evaluate !== 'function') throw new Error('screenshot hash navigation requires page.evaluate')
  return await page.evaluate('window.location.hash = ' + JSON.stringify('#mira-shot/' + shotId))
}

async function dialogOpen(page, selector) {
  return Boolean(await page.evaluate("(function(){var d=document.querySelector(" + JSON.stringify(selector) + ");if(!d||!d.open)return false;var r=d.getBoundingClientRect();return r.width>0&&r.height>0})()"))
}

async function closeDialog(page, ev, dialogSelector, buttonSelector, label) {
  if (!(await dialogOpen(page, dialogSelector))) return
  await page.click(buttonSelector)
  ev.noteInteract('ui:click:close:' + label)
  await waitUntil(async () => !(await dialogOpen(page, dialogSelector)), 10000, label + ' closed', 150)
  await sleep(300)
}

const OBS_DIALOG = 'dialog.mp-observation-dialog'
const RET_DIALOG = 'dialog.mp-retention-dialog'
async function waitDialogOpen(page, selector, timeoutMs, label) {
  await page.waitFor('(function(){var d=document.querySelector(' + JSON.stringify(selector) + ');if(!d||!d.open)return false;var r=d.getBoundingClientRect();return r.width>0&&r.height>0})()', { timeoutMs, intervalMs: 200, description: label })
}

async function readObservationList(page) {
  return await page.evaluate("(function(){var items=Array.from(document.querySelectorAll('.mp-observation-item')).map(function(b){var img=b.querySelector('img');var r=b.getBoundingClientRect();return {label:b.getAttribute('aria-label'),text:String(b.innerText||'').replace(/\\s+/g,' ').trim().slice(0,700),img:img?{src:img.getAttribute('src'),w:img.naturalWidth,h:img.naturalHeight,complete:img.complete}:null,visible:r.width>0&&r.height>0}});return {items:items}})()")
}

async function waitObservationItems(page, predicate, description, timeoutMs = 30000) {
  let last = []
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    last = (await readObservationList(page)).items.filter((i) => i.visible)
    if (last.some((item) => predicate(item, last))) return last
    await sleep(250)
  }
  throw new Error('timed out waiting for observation list to ' + description + '; last=' + JSON.stringify(last.map((i) => ({ text: i.text.slice(0, 120), img: i.img }))))
}

async function readComposerAttachment(page) {
  return await page.evaluate("(function(){var r=document.querySelector('[data-conversation-region=composer]');if(!r)return {found:false,imgs:[],text:''};var imgs=Array.from(r.querySelectorAll('img')).map(function(i){return {src:String(i.getAttribute('src')||'').slice(0,40),w:i.naturalWidth,h:i.naturalHeight}});return {found:true,imgs:imgs,text:String(r.innerText||'').slice(0,300)}})()")
}

async function sendMiraTurn(page, ev, options, sid, message, marker, phase) {
  const before = await waitUntil(async () => { const s = await chatState(page, sid, TOOL); return s.composer.found ? s : null }, 45000, 'composer available for T16 assistant turn (' + phase + ')')
  ev.check('personal assistant shows the same hub conversation before turn (' + phase + ')', before.sessionId === sid, before.sessionId, sid)
  const baseKeys = new Set(before.nodes.map((n) => n.key))
  await page.click('[data-composer-input]')
  await page.type('[data-composer-input]', message)
  await sleep(250)
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' })
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  ev.noteInteract('ui:t16-turn:' + phase + ':' + message)
  let since = null
  let last = null
  let replies = []
  const deadline = Date.now() + 150000
  while (Date.now() < deadline) {
    last = await chatState(page, sid, TOOL)
    const userShown = String(last.rawText || '').includes(message) || last.nodes.some((n) => String(n.text || '').includes(message))
    const fresh = last.nodes.filter((n) => n.kind === 'assistant-step' && !baseKeys.has(n.key) && String(n.text || '').trim().length > 0)
    const ready = userShown && fresh.some((n) => String(n.text || '').includes(marker)) && last.composer.text.length === 0
    if (ready) { replies = fresh.map((n) => String(n.text)); if (since === null) since = Date.now(); if (Date.now() - since >= 1800) break } else since = null
    await sleep(120)
  }
  if (since === null) throw new Error('T16 assistant turn did not finish (' + phase + '): ' + message + ' (tail: ' + JSON.stringify(String(last && last.rawText || '').slice(-600)) + ')')
  let settled = await chatState(page, sid, TOOL)
  try { settled = await waitQuiescent(page, sid, TOOL) } catch { /* completion was already stable for 1800ms */ }
  const reply = replies.join('\n')
  ev.data.turns.push({ phase, message, marker, reply: reply.slice(0, 1200), sessionId: settled.sessionId, composer: settled.composer.text })
  ev.check('assistant turn completes in the real chat UI (' + phase + ')', settled.sessionId === sid && reply.includes(marker) && settled.composer.text.length === 0, { sessionId: settled.sessionId, reply: reply.slice(0, 700), composer: settled.composer.text }, { marker })
  return reply
}

async function chooseDevicePolicy(page, ev, options, name) {
  const viewExpr = '(' + devicePolicyView.toString() + ')(document,' + JSON.stringify(name) + ')'
  for (const [part, key, note] of [['syncLabel', 't16-enable-device', 'ui:toggle:sync-device'], ['imageLabel', 't16-upload-images', 'ui:toggle:upload-images']]) {
    const marked = await page.evaluate('(function(){try{var v=' + viewExpr + ';if(!v.' + part + ')return {ok:false,error:"missing ' + part + '"};v.' + part + '.setAttribute("data-t16-click",' + JSON.stringify(key) + ');return {ok:true}}catch(e){return {ok:false,error:String(e&&e.message||e)}}})()')
    if (!marked || marked.ok !== true) throw new Error('scoped device policy ' + part + ' for ' + name + ' unavailable: ' + (marked ? marked.error : 'no result'))
    await page.click('[data-t16-click="' + key + '"]')
    ev.noteInteract(note)
    await sleep(250)
  }
  const checked = await page.evaluate('(function(){try{var v=' + viewExpr + ';return {ok:true,checked:v.checkboxes.map(function(b){return b.checked})}}catch(e){return {ok:false,error:String(e&&e.message||e)}}})()')
  const bothChecked = Boolean(checked && checked.ok === true && Array.isArray(checked.checked) && checked.checked.length === 2 && checked.checked[0] === true && checked.checked[1] === true)
  ev.check('device policy checkboxes are both checked in the UI', bothChecked, checked && checked.ok === true ? checked.checked : checked, [true, true])
  await page.waitFor('(function(){try{var v=' + viewExpr + ';var b=v.save;return Boolean(b&&!b.disabled)}catch(e){return false}})()', { timeoutMs: 10000, intervalMs: 150, description: 'scoped save device policy button enabled' })
  const saved = await page.evaluate('(function(){try{var v=' + viewExpr + ';var b=v.save;if(!b||b.disabled)return false;b.setAttribute("data-t16-click","t16-save-policy");return true}catch(e){return false}})()')
  if (!saved) throw new Error('scoped save device policy button missing')
  await page.click('[data-t16-click="t16-save-policy"]')
  ev.noteInteract('ui:click:save-device-policy')
}

// ---------------------------------------------------------------- before restart
export async function runDeviceBeforeRestart(page, options) {
  const ev = new Evidence(options, 'before')
  const mock = new Mock(options)
  const png = cleanPng(160, 90)
  const pngHash = sha256Hex(png)
  const shared = { prefix: ev.prefix }
  try {
    // 1. The in-container mock process is alive with a private token file and the optional bridge untouched.
    const ping = await mock.ping()
    ev.check('mock device/computer process runs inside this isolated container', ping.deviceId === DEVICE_ID && ping.deviceName === DEVICE_NAME && ping.tokenFile === true, ping, { deviceId: DEVICE_ID, tokenFile: true })
    ev.phase('mock-ready', { ping })

    // 2. Negative: the loopback entrance refuses missing/wrong bearer tokens before any record is written.
    const helloBody = { deviceId: DEVICE_ID, name: DEVICE_NAME, report: { clientVersion: 't16-mock-device/1', localNow: Date.now(), queueEvents: 0, queueBytes: 0, captured: 0, filtered: 0, networkBytes: 0 } }
    const noAuth = httpResult(await mock.rpc('raw', { path: '/api/desktop/observation/hello', body: helloBody, token: '' }), 'hello without token')
    ev.check('device entrance rejects a missing bearer token', noAuth.status === 401, { status: noAuth.status, body: noAuth.body }, { status: 401 })
    const wrongAuth = httpResult(await mock.rpc('raw', { path: '/api/desktop/observation/hello', body: helloBody, token: 'mira-t16-wrong-token-999999' }), 'hello wrong token')
    ev.check('device entrance rejects a wrong bearer token', wrongAuth.status === 401, { status: wrongAuth.status, body: wrongAuth.body }, { status: 401 })

    // 3. Valid hello: the device starts with observation sync disabled by default.
    const hello0 = httpResult(await mock.rpc('hello'), 'hello')
    ev.check('mock device says hello through the loopback entrance', hello0.status === 200 && hello0.body && hello0.body.ok === true && hello0.body.deviceId === DEVICE_ID, hello0.body, { ok: true, deviceId: DEVICE_ID })
    const rev0 = hello0.body.policy && hello0.body.policy.revision
    ev.check('a new mock device starts with sync disabled', Number.isInteger(rev0) && hello0.body.policy.enabled === false && hello0.body.policy.uploadImages === false, { revision: rev0, enabled: hello0.body.policy.enabled, uploadImages: hello0.body.policy.uploadImages }, { enabled: false, uploadImages: false })
    const disabledIngest = httpResult(await mock.rpc('ingest', { revision: rev0, events: [{ eventId: 't16-disabled-001', localSeq: 1, source: 'screen', occurredAt: Date.now(), app: 'MIRA_T16_DISABLED', title: 'MIRA_T16_DISABLED', text: 'MIRA_T16_DISABLED_SHOULD_NOT_STORE' }] }), 'ingest while disabled')
    let pausedReceipt = null, pausedMismatch = null
    try { pausedReceipt = pausedObservationReceipt(disabledIngest, 't16-disabled-001') } catch (error) { pausedMismatch = error.message }
    ev.check('ingest while observation sync is paused returns HTTP 200 with only the exact OBSERVATION_PAUSED error receipt', pausedReceipt !== null, { status: disabledIngest.status, ok: disabledIngest.ok, body: disabledIngest.body ?? null, mismatch: pausedMismatch }, { status: 200, ok: true, body: { ok: true, receipts: [{ eventId: 't16-disabled-001', status: 'error', code: PAUSED_OBSERVATION_CODE, error: PAUSED_OBSERVATION_MESSAGE }] } })
    const refusedStored = hubEvents(options, 'observation.accepted').filter((e) => String(e.eventId || '').startsWith('t16-disabled'))
    ev.check('nothing from the paused ingest reached the observation journal', refusedStored.length === 0, refusedStored.map((e) => ({ ref: refOf(e), eventId: e.eventId })), [])

    // 4. Real UI: assistant settings -> 活动与设备 -> 设备与同步 shows the synced device; owner enables the policy.
    const sid = await openMira(page, ev, options)
    ev.data.sessionId = sid
    shared.sessionId = sid
    ev.phase('mira-opened', { sid })
    await openAssistantSettings(page, ev)
    await openRow(page, ev, '活动与设备')
    await waitDialogOpen(page, OBS_DIALOG, 15000, '活动与设备 dialog open')
    await markClick(page, 't16-tab-devices', byVisibleText('.mp-observation-dialog [role=tab]', '设备与同步'))
    ev.noteInteract('ui:tab:device-sync')
    await page.waitFor('Boolean(document.querySelector(' + JSON.stringify('section.mp-observation-device[aria-label="同步设备：' + DEVICE_NAME + '"]') + '))', { timeoutMs: 20000, intervalMs: 200, description: 'mock device card in device-sync tab' })
    const deviceCard = norm(await page.evaluate('(function(){var s=document.querySelector(' + JSON.stringify('section.mp-observation-device[aria-label="同步设备：' + DEVICE_NAME + '"]') + ');return s?String(s.innerText||""):""})()'))
    ev.check('real UI lists the mock synced device with recent report', deviceCard.includes(DEVICE_NAME) && deviceCard.includes('最近有上报'), deviceCard.slice(0, 500), [DEVICE_NAME, '最近有上报'])
    const personal0 = await apiGet(options, '/api/mira-projects/personal')
    const listed = (personal0.observationDevices || []).find((d) => d.id === DEVICE_ID)
    ev.check('personal snapshot lists the mock device before enabling', Boolean(listed) && listed.policy.enabled === false, listed ? { id: listed.id, name: listed.name, enabled: listed.policy.enabled, revision: listed.policy.revision } : null, { id: DEVICE_ID, enabled: false })
    const priorDevice = (personal0.observationDevices || []).find((d) => d.id === 't11-verify-desktop')
    await ev.shot(page, 'device-sync-disabled')
    await chooseDevicePolicy(page, ev, options, DEVICE_NAME)
    await waitUntil(async () => {
      const p = await apiGet(options, '/api/mira-projects/personal')
      const d = (p.observationDevices || []).find((x) => x.id === DEVICE_ID)
      return d && d.policy && d.policy.enabled === true && d.policy.uploadImages === true ? d : null
    }, 20000, 'owner-enabled observation policy saved through the UI', 250)
    await sleep(600)
    const personal1 = await apiGet(options, '/api/mira-projects/personal')
    const priorDeviceAfter = (personal1.observationDevices || []).find((d) => d.id === 't11-verify-desktop')
    ev.check('enabling the mock device leaves the earlier background device policy untouched', Boolean(priorDevice) && Boolean(priorDeviceAfter) && priorDeviceAfter.policy.enabled === priorDevice.policy.enabled && priorDeviceAfter.policy.uploadImages === priorDevice.policy.uploadImages && priorDeviceAfter.policy.revision === priorDevice.policy.revision, priorDeviceAfter ? { id: priorDeviceAfter.id, enabled: priorDeviceAfter.policy.enabled, uploadImages: priorDeviceAfter.policy.uploadImages, revision: priorDeviceAfter.policy.revision } : null, priorDevice ? { id: priorDevice.id, enabled: priorDevice.policy.enabled, uploadImages: priorDevice.policy.uploadImages, revision: priorDevice.policy.revision } : null)
    const hello1 = httpResult(await mock.rpc('hello'), 'hello after enabling')
    const policy1 = hello1.body && hello1.body.policy
    const rev1 = policy1 && policy1.revision
    ev.check('the mock device receives the owner-enabled policy on its next hello', hello1.status === 200 && hello1.body.ok === true && policy1.enabled === true && policy1.uploadImages === true && Number.isInteger(rev1) && rev1 !== rev0, { revision: rev1, enabled: policy1 && policy1.enabled, uploadImages: policy1 && policy1.uploadImages }, { enabled: true, uploadImages: true })
    await ev.shot(page, 'device-sync-enabled')
    await closeDialog(page, ev, OBS_DIALOG, 'dialog.mp-observation-dialog button[aria-label="关闭活动与设备"]', '活动与设备')
    shared.rev0 = rev0
    shared.rev1 = rev1
    ev.phase('policy-enabled', { rev0, rev1 })

    // 5. Mock device uploads one image chunk and two observations (including duplicate/conflict/stale negative paths).
    const staleChunk = httpResult(await mock.rpc('chunk', { revision: rev0, data: png.toString('base64') }), 'chunk with stale revision')
    ev.check('image chunk with a stale policy revision is refused', staleChunk.status === 409, { status: staleChunk.status, body: staleChunk.body }, { status: 409 })
    const chunk = httpResult(await mock.rpc('chunk', { revision: rev1, data: png.toString('base64') }), 'chunk')
    ev.check('mock device uploads the PNG chunk and gets its sha256/size receipt', chunk.status === 200 && chunk.body && chunk.body.ok === true && chunk.body.sha256 === pngHash && chunk.body.size === png.length, { status: chunk.status, body: chunk.body && { ok: chunk.body.ok, sha256: chunk.body.sha256, size: chunk.body.size } }, { ok: true, sha256: pngHash, size: png.length })
    // One source and one past ten-minute window: the real summarizer must fold BOTH mock records into one summary.
    const { occurredAt, events: [event1, event2] } = t16ObservationEvents(Date.now(), pngHash, png.length)
    const ingest = httpResult(await mock.rpc('ingest', { revision: rev1, events: [event1, event2] }), 'ingest')
    const receipts = ingest.body && ingest.body.receipts
    ev.check('observation ingest is accepted with journal references', ingest.status === 200 && ingest.body.ok === true && Array.isArray(receipts) && receipts.length === 2 && receipts.every((r) => r.status === 'accepted' && /^hub#[1-9]\d*$/.test(String(r.ref || ''))), ingest.status === 200 ? receipts : ingest, { twoAcceptedWithRefs: true })
    const rawRef1 = receipts[0].ref
    const rawRef2 = receipts[1].ref
    ev.check('selected key image is stored for the accepted observation', receipts[0].mediaStored === true, receipts[0], { mediaStored: true })
    shared.rawRef1 = rawRef1
    shared.rawRef2 = rawRef2
    shared.occurredAt = occurredAt
    const dup = httpResult(await mock.rpc('ingest', { revision: rev1, events: [event1] }), 'duplicate ingest')
    const dupReceipt = dup.body && dup.body.receipts && dup.body.receipts[0]
    ev.check('an identical retry is reported as duplicate against the same record', dup.status === 200 && dupReceipt && dupReceipt.status === 'duplicate' && dupReceipt.ref === rawRef1, dupReceipt, { status: 'duplicate', ref: rawRef1 })
    const conflict = httpResult(await mock.rpc('ingest', { revision: rev1, events: [{ ...event1, text: OBS_TEXT1 + ' MIRA_T16_CONFLICT' }] }), 'conflicting duplicate')
    const conflictReceipt = conflict.body && conflict.body.receipts && conflict.body.receipts[0]
    ev.check('same eventId with different content is refused as EVENT_CONFLICT', conflictReceipt && conflictReceipt.status === 'error' && conflictReceipt.code === 'EVENT_CONFLICT', conflictReceipt, { status: 'error', code: 'EVENT_CONFLICT' })
    const stale = httpResult(await mock.rpc('ingest', { revision: rev0, events: [{ eventId: 't16-stale-001', localSeq: 3, source: 'screen', occurredAt, text: 'MIRA_T16_STALE_SHOULD_NOT_STORE' }] }), 'stale ingest')
    const staleReceipt = stale.status === 200 && stale.body && stale.body.receipts && stale.body.receipts[0]
    const staleRefused = staleReceipt ? staleReceipt.status === 'error' && String(staleReceipt.code || '').includes('STALE') : stale.status === 409
    ev.check('ingest with an outdated revision is refused', staleRefused, stale.status === 200 ? staleReceipt : { status: stale.status, body: stale.body }, { refused: true })
    ev.phase('observations-ingested', { rawRef1, rawRef2, occurredAt })

    // 6. Observations API + picture bytes + real activity UI show the stored records and image.
    const snapshot = await apiGet(options, '/api/mira-projects/observations?limit=50&deviceId=' + encodeURIComponent(DEVICE_ID))
    const raw1 = (snapshot.items || []).find((i) => i.ref === rawRef1)
    const raw2 = (snapshot.items || []).find((i) => i.ref === rawRef2)
    ev.check('stored observations are readable from the observation API', Boolean(raw1) && raw1.text === OBS_TEXT1 && raw1.title === OBS_TITLE1 && raw1.deviceName === DEVICE_NAME && Boolean(raw2) && raw2.text === OBS_TEXT2, { raw1: raw1 && { ref: raw1.ref, title: raw1.title, text: raw1.text, deviceName: raw1.deviceName, media: raw1.media, mediaState: raw1.mediaState }, raw2: raw2 && { ref: raw2.ref, title: raw2.title, text: raw2.text } }, { raw1: OBS_TEXT1, raw2: OBS_TEXT2 })
    ev.check('observation view exposes the key image URL as available', raw1.media && raw1.media.url === '/api/mira-projects/observation/image?ref=' + encodeURIComponent(rawRef1) && raw1.mediaState === 'available', raw1.media && { url: raw1.media.url, state: raw1.mediaState }, { url: '/api/mira-projects/observation/image?ref=' + encodeURIComponent(rawRef1), state: 'available' })
    ev.check('refused/conflicting/stale content never entered the journal', !(snapshot.items || []).some((i) => String(i.text || '').includes('MIRA_T16_CONFLICT') || String(i.text || '').includes('MIRA_T16_STALE') || String(i.text || '').includes('MIRA_T16_DISABLED')) && (snapshot.items || []).length === 2, (snapshot.items || []).map((i) => ({ ref: i.ref, text: String(i.text || '').slice(0, 80) })), { items: 2 })
    const image1 = await apiBytes(options, raw1.media.url)
    ev.check('observation image endpoint returns the exact uploaded mock PNG', sha256Hex(image1.bytes) === pngHash && image1.bytes.equals(png) && image1.contentType.includes('image/png'), { sha256: sha256Hex(image1.bytes), bytes: image1.bytes.length, contentType: image1.contentType }, { sha256: pngHash, bytes: png.length })
    shared.pngHash = pngHash
    shared.pngSize = png.length

    await openRow(page, ev, '活动与设备')
    await waitDialogOpen(page, OBS_DIALOG, 15000, '活动与设备 dialog reopen')
    const itemsUi = await waitObservationItems(page, (i) => i.text.includes('MIRA_T16_OBS_TITLE') && i.text.includes('MIRA_T16_OBS_TEXT') && i.img && i.img.w > 0, 'show both raw observations and the loaded key image thumbnail', 30000)
    const uiRaw1 = itemsUi.find((i) => i.text.includes('MIRA_T16_OBS_TITLE 十月报销单'))
    ev.check('activity UI shows the mock observation text with a rendered key-image thumbnail', Boolean(uiRaw1) && uiRaw1.text.includes(OBS_TEXT1) && uiRaw1.img && uiRaw1.img.src.includes('observation/image?ref=') && uiRaw1.img.w > 0 && itemsUi.some((i) => i.text.includes(OBS_TEXT2)), uiRaw1 ? { label: uiRaw1.label, text: uiRaw1.text.slice(0, 220), img: uiRaw1.img } : null, { imageLoaded: true, bothObservations: true })
    await ev.shot(page, 'observations-list')
    await markClick(page, 't16-open-raw1', byVisibleText('.mp-observation-item', 'MIRA_T16_OBS_TITLE 十月报销单'))
    ev.noteInteract('ui:open:observation:' + rawRef1)
    const sourceView = await waitUntil(async () => {
      const texts = await page.evaluate("Array.from(document.querySelectorAll('.mp4-source-text')).map(function(e){return String(e.innerText||'')})")
      return texts.some((t) => t.includes('MIRA_T16_OBS_TEXT')) ? texts : null
    }, 20000, 'observation source panel shows the mock text', 250)
    ev.check('opening the observation in the UI shows its full mock text', sourceView.some((t) => t.includes(OBS_TEXT1)), sourceView.map((t) => t.slice(0, 160)), OBS_TEXT1)
    await ev.shot(page, 'observation-source')
    await markClick(page, 't16-source-back', byVisibleText('.mp4-link-btn', '‹ 返回'))
    ev.noteInteract('ui:click:source-back')
    await page.waitFor('Array.from(document.querySelectorAll(".mp4-setrow")).some(function(e){return e.getBoundingClientRect().width>0})', { timeoutMs: 15000, intervalMs: 200, description: 'assistant settings rows after source back' })
    await sleep(350)

    // 7. The periodic summarizer folds the past window into an observation.summary; raw + summary stay searchable.
    ev.phase('waiting-for-summary', { occurredAt })
    let summary = null
    const summaryDeadline = Date.now() + 135000
    while (Date.now() < summaryDeadline && !summary) {
      const sums = await apiGet(options, '/api/mira-projects/observations?limit=50&deviceId=' + encodeURIComponent(DEVICE_ID) + '&source=summary')
      summary = (sums.items || []).find((i) => Array.isArray(i.sourceRefs) && i.sourceRefs.includes(rawRef1) && i.sourceRefs.includes(rawRef2)) || null
      if (!summary) await sleep(2000)
    }
    ev.check('scheduler summarizes the past observation window', Boolean(summary), summary ? { ref: summary.ref, title: summary.title, text: summary.text } : null, { includesBothRawRefs: true })
    observationSummaryContract(summary, { source: 'screen', count: 2, refs: [rawRef1, rawRef2], lines: [`${OBS_TITLE1}：${OBS_TEXT1}`, `${OBS_TITLE2}：${OBS_TEXT2}`] })
    ev.check('summary follows the existing window-summary rules and content', true, { title: summary.title, source: summary.source, summaryVersion: summary.summaryVersion, trust: summary.trust, text: summary.text, sourceRefs: summary.sourceRefs }, { title: '活动窗口摘要', source: 'screen', count: 2, summaryVersion: 1, trust: 'observation', rawRefs: [rawRef1, rawRef2], mockContent: [OBS_TEXT1, OBS_TEXT2] })
    shared.summaryRef = summary.ref
    await openRow(page, ev, '活动与设备')
    await waitDialogOpen(page, OBS_DIALOG, 15000, '活动与设备 dialog for summary')
    await page.selectOption('dialog.mp-observation-dialog select[aria-label="资料来源"]', 'summary')
    ev.noteInteract('ui:select:observation-source=summary')
    const summaryUi = await waitObservationItems(page, (i) => i.text.includes('活动窗口摘要') && i.text.includes('本窗口共2条观察') && i.text.includes('MIRA_T16_OBS_TEXT'), 'show the window summary', 20000)
    ev.check('activity UI shows the window summary with mock content', summaryUi.some((i) => i.text.includes('活动窗口摘要') && i.text.includes('MIRA_T16_OBS_TEXT2')), summaryUi.map((i) => i.text.slice(0, 220)), { summaryVisible: true })
    await ev.shot(page, 'summary-list')
    await closeDialog(page, ev, OBS_DIALOG, 'dialog.mp-observation-dialog button[aria-label="关闭活动与设备"]', '活动与设备')
    ev.phase('summary-visible', { summaryRef: summary.ref })

    // 8. Retention rules through the real 资料保留 dialog; saved values persist, current raw is not expired yet.
    await openRow(page, ev, '资料保留')
    await waitDialogOpen(page, RET_DIALOG, 15000, '资料保留 dialog open')
    await page.waitFor('Boolean(document.querySelector(' + JSON.stringify(RET_DIALOG + ' select[aria-label="原文保留"]') + '))', { timeoutMs: 15000, intervalMs: 200, description: 'retention raw select present' })
    await page.selectOption(RET_DIALOG + ' select[aria-label="原文保留"]', '1')
    ev.noteInteract('ui:select:retention-raw=1')
    await page.selectOption(RET_DIALOG + ' select[aria-label="活动摘要保留"]', '30')
    ev.noteInteract('ui:select:retention-summary=30')
    await sleep(300)
    const retSave = await page.evaluate('(function(){var d=document.querySelector(' + JSON.stringify(RET_DIALOG) + ');if(!d)return false;var b=d.querySelector("button[type=submit]")||Array.from(d.querySelectorAll("button")).find(function(x){return String(x.innerText||"").trim()==="保存"});if(!b||b.disabled)return false;b.setAttribute("data-t16-click","t16-save-retention");return true})()')
    ev.check('retention save button is available', retSave === true, retSave, true)
    await page.click('[data-t16-click="t16-save-retention"]')
    ev.noteInteract('ui:click:save-retention')
    const retentionSaved = await waitUntil(async () => {
      const p = await apiGet(options, '/api/mira-projects/personal')
      const r = p.retention
      return r && r.policy && r.policy.rawDays === 1 && r.policy.summaryDays === 30 ? { policy: r.policy, status: r.status, lastNotice: r.lastNotice, snapshot: { expired: r.expired, cleaned: r.cleaned, pending: r.pending } } : null
    }, 25000, 'retention policy rawDays=1 summaryDays=30 persisted through UI', 300)
    ev.check('retention policy was saved from the dialog', retentionSaved.policy.rawDays === 1 && retentionSaved.policy.summaryDays === 30, retentionSaved, { rawDays: 1, summaryDays: 30 })
    await sleep(700)
    const retentionDialogText = norm(await page.evaluate('(function(){var d=document.querySelector(' + JSON.stringify(RET_DIALOG) + ');return d?String(d.innerText||""):""})()'))
    await ev.shot(page, 'retention')
    const afterRetention = await apiGet(options, '/api/mira-projects/observations?limit=50&deviceId=' + encodeURIComponent(DEVICE_ID))
    const rawAfterRetention = (afterRetention.items || []).find((i) => i.ref === rawRef1)
    ev.check('current raw observation and its image remain readable under the saved one-day rule', Boolean(rawAfterRetention) && rawAfterRetention.text === OBS_TEXT1 && rawAfterRetention.media && rawAfterRetention.mediaState === 'available', rawAfterRetention ? { text: rawAfterRetention.text, mediaState: rawAfterRetention.mediaState, retention: rawAfterRetention.sourceState || rawAfterRetention.retention || null } : null, { text: OBS_TEXT1, mediaState: 'available' })
    const summaryStill = await apiGet(options, '/api/mira-projects/observations?limit=50&deviceId=' + encodeURIComponent(DEVICE_ID) + '&source=summary')
    ev.check('summary stays under its separate 30-day rule', (summaryStill.items || []).some((i) => i.ref === summary.ref && i.text.includes('本窗口共2条观察')), (summaryStill.items || []).map((i) => ({ ref: i.ref, title: i.title })), { summaryRef: summary.ref })
    shared.retention = { rawDays: 1, summaryDays: 30 }
    shared.retentionDialogText = retentionDialogText.slice(0, 300)
    await closeDialog(page, ev, RET_DIALOG, 'dialog.mp-retention-dialog button[aria-label="关闭资料保留"]', '资料保留')
    ev.phase('retention-saved', { retention: retentionSaved })

    // 9. A mock computer pairs on the loopback entrance, appears in 电脑, and is chosen as the task's execution place.
    const pairing = await act(options, { op: 'computerPair' })
    ev.check('owner generates a pairing code for a new computer', typeof pairing.code === 'string' && pairing.code.length > 0, { code: pairing.code, expiresAt: pairing.expiresAt }, { code: 'non-empty' })
    const started = await mock.rpc('computer-start', { code: pairing.code, name: COMPUTER_NAME }, 30000)
    const startedComputer = startedMockComputer(started)
    ev.check('mock computer paired using the real product computer link', started.ok === true && Boolean(startedComputer.computerId) && startedComputer.name === COMPUTER_NAME, started, { paired: true, name: COMPUTER_NAME })
    const computerId = startedComputer.computerId
    const folderId = startedComputer.folderId
    shared.computerId = computerId
    shared.computerName = COMPUTER_NAME
    shared.folderId = folderId
    const onlineComputer = await waitUntil(async () => {
      const c = operationComputer(await act(options, { op: 'computers' }), computerId)
      return c && c.online === true && c.paused !== true && c.executors && c.executors.codex ? c : null
    }, 45000, 'paired mock computer online with codex executor', 400)
    ev.check('computers API lists the mock computer as online with its advertised executor', onlineComputer.online === true && onlineComputer.name === COMPUTER_NAME && Boolean(onlineComputer.executors.codex), { id: onlineComputer.id, name: onlineComputer.name, online: onlineComputer.online, paused: onlineComputer.paused, executors: onlineComputer.executors }, { online: true, executor: 'codex' })
    await openRow(page, ev, '电脑')
    const computerUi = await waitUntil(async () => {
      return await page.evaluate("(function(){var c=Array.from(document.querySelectorAll('.mp4-setgroup.mp4-pc')).find(function(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0&&String(e.innerText||'').includes(" + JSON.stringify(COMPUTER_NAME) + ")});if(!c)return null;return {text:String(c.innerText||'').replace(/\\s+/g,' ').slice(0,700),onlineDot:Boolean(c.querySelector('.mp4-pc-dot.mp4-pc-on'))}})()")
    }, 20000, '电脑 list shows the online mock computer card', 300)
    ev.check('real 电脑 list shows the available mock computer entry', computerUi.text.includes(COMPUTER_NAME) && computerUi.text.includes('在线') && computerUi.onlineDot === true, computerUi, { name: COMPUTER_NAME, state: '在线', onlineDot: true })
    await ev.shot(page, 'computers')
    ev.phase('computer-online', { computerId, folderId })

    const created = await act(options, { op: 'createProject', name: PROJECT_NAME, instructions: 'MIRA_T16 只使用隔离容器里的 mock 设备与电脑验收。' })
    const projectId = created.projectId
    ev.check('a fresh acceptance project was created', typeof projectId === 'string' && projectId.length > 0, projectId, 'projectId')
    const opened = await act(options, { op: 'openThread', projectId, title: TASK_TITLE, brief: 'MIRA_T16_TASK_BRIEF 把十月报销单整理好并回报。', priority: 'P1' })
    const threadId = opened.threadId
    ev.check('a fresh acceptance task was created in the project', typeof threadId === 'string' && threadId.length > 0, { threadId, assignee: opened.assignee }, 'threadId')
    ev.data.projectId = projectId
    ev.data.taskId = threadId
    shared.projectId = projectId
    shared.taskId = threadId
    const placed = await act(options, { op: 'setTaskComputer', projectId, threadId, computerId })
    ev.check('task execution place is set to the mock computer', placed.ok === true && placed.computerId === computerId, placed, { computerId })
    const runner = await act(options, { op: 'setTaskRunner', projectId, threadId, provider: 'codex' })
    ev.check('task runner is set to the executor the mock computer advertises', runner.ok === true && runner.runner === 'codex', runner, { runner: 'codex' })
    const beforePost = await apiGet(options, '/api/mira-projects/state?project=' + encodeURIComponent(projectId))
    const stateProjectId = projectStateId(beforePost)
    ev.check('project state identifies the acceptance project whose journal records its task messages', stateProjectId === projectId, { createdProjectId: projectId, stateProjectId }, { stateProjectId: projectId })
    const projectEvents = (type) => readProjectEvents(path.join(options.dshHome, 'mira-projects'), stateProjectId, type)
    const thread0 = projectTaskCard(beforePost, threadId)
    ev.check('project state records the chosen computer and runner on the task', Boolean(thread0) && thread0.computer === computerId && thread0.runner === 'codex', thread0 ? { computer: thread0.computer, runner: thread0.runner, state: thread0.state } : null, { computer: computerId, runner: 'codex' })
    const posted = await act(options, { op: 'post', projectId, threadId, text: TASK_ASK, typed: TASK_ASK })
    let postedEvent = null, postMismatch = null
    try { postedEvent = acceptedOwnerPost(posted, projectEvents('message.posted'), { threadId, text: TASK_ASK }) } catch (error) { postMismatch = error.message }
    ev.check('owner message is accepted for the placed task: response messageId resolves to the persisted human message on that thread with the exact task text', postedEvent !== null, { response: posted, mismatch: postMismatch, event: postedEvent ? { messageId: postedEvent.messageId, threadId: postedEvent.threadId, author: postedEvent.author, trust: postedEvent.trust, text: postedEvent.text } : null }, { messageId: 'non-empty string', threadId, author: { kind: 'human' }, text: TASK_ASK })
    ev.noteInteract('action:post:t16-task:' + threadId)
    let threadDone = null
    const taskDeadline = Date.now() + 120000
    while (Date.now() < taskDeadline && !threadDone) {
      const snap = await apiGet(options, '/api/mira-projects/state?project=' + encodeURIComponent(projectId))
      const card = projectTaskCard(snap, threadId)
      const msgs = card ? projectTaskReplies(card, 'MIRA_T16_COMPUTER_REPLY') : []
      if (msgs.length > 0) threadDone = { card, msgs }
      else await sleep(800)
    }
    ev.check('task routed to the mock computer returns its reply in the task timeline', Boolean(threadDone), threadDone ? { state: threadDone.card.state, reply: String(threadDone.msgs[0].text).slice(0, 200) } : null, { replyIncludes: 'MIRA_T16_COMPUTER_REPLY' })
    const taskReply = threadDone.msgs.map((m) => ({ seq: m.seq, author: m.author, text: String(m.text || '').slice(0, 300) }))
    const projectTaskAssistant = taskAssistantReplies(projectEvents('message.posted'), { threadId, marker: 'MIRA_T16_COMPUTER_REPLY' })
    ev.check('remote reply is persisted once as a task assistant message in that project journal', projectTaskAssistant.length === 1 && threadDone.msgs.length === 1, { project: projectTaskAssistant.map((e) => ({ seq: e.seq, messageId: e.messageId, threadId: e.threadId, author: e.author, text: String(e.text).slice(0, 120) })), timeline: taskReply.length }, { count: 1, journal: 'project ' + stateProjectId })
    const mockLog = mock.logText()
    ev.check('mock computer log proves the agent turn ran inside the container with real tools', mockLog.includes('computer run started') && mockLog.includes('computer tool inbox_read') && mockLog.includes('computer tool post_message'), mockLog.split('\n').filter((l) => l.includes('computer ')).slice(-8).map((l) => l.slice(0, 220)), ['computer run started', 'inbox_read', 'post_message'])
    ev.check('the remote run was started with the codex runtime on the T16 mock computer', mockLog.includes('computer run started') && /computer run started[^\n]*codex/.test(mockLog), mockLog.split('\n').filter((l) => l.includes('computer run started')).slice(-2), { runtime: 'codex' })
    ev.data.computerRun = { computerId, projectId, taskId: threadId, taskReply, projectTaskMessageSeqs: projectTaskAssistant.map((e) => e.seq) }
    await ev.shot(page, 'task-routed')
    ev.phase('task-routed', { projectId, threadId, computerId })

    // 10. Device screenshot question: ask -> say -> the woken personal assistant reads the records and replies.
    const ask1 = httpResult(await mock.rpc('shot-ask', { image: png.toString('base64'), text: SHOT_OCR1, app: SHOT_APP, title: SHOT_TITLE1 }, 45000), 'shot ask')
    ev.check('mock device submits a screenshot through the loopback entrance', ask1.status === 200 && ask1.body && /^s_[0-9a-f]{12}$/.test(String(ask1.body.id || '')) && ask1.body.target && ask1.body.target.kind === 'assistant', ask1.status === 200 ? { id: ask1.body.id, target: ask1.body.target, others: ask1.body.others } : ask1, { target: 'assistant' })
    const shotId = ask1.body.id
    shared.shotId = shotId
    const matched1 = hubEvents(options, 'shot.matched').find((e) => e.shotId === shotId)
    ev.check('screenshot match is recorded in the hub journal without raw screen text', Boolean(matched1) && matched1.app === SHOT_APP && matched1.mime === 'image/png' && !JSON.stringify(matched1).includes('MIRA_T16_SHOT_OCR'), matched1 ? { seq: matched1.seq, app: matched1.app, mime: matched1.mime, target: matched1.target, why: matched1.why } : null, { recorded: true, rawTextInJournal: false })
    shared.shotRef = refOf(matched1)
    const shotBytes = await apiBytes(options, '/api/mira-projects/shot/image?id=' + shotId)
    ev.check('screenshot image endpoint returns the uploaded mock PNG', sha256Hex(shotBytes.bytes) === pngHash && shotBytes.bytes.equals(png) && shotBytes.contentType.includes('image/png'), { sha256: sha256Hex(shotBytes.bytes), bytes: shotBytes.bytes.length, contentType: shotBytes.contentType }, { sha256: pngHash })
    const badShot = httpResult(await mock.rpc('shot-ask', { image: Buffer.from('MIRA_T16_NOT_AN_IMAGE').toString('base64'), text: 'MIRA_T16_BAD_SHOT', app: 'MIRA_T16_BAD_APP', title: 'MIRA_T16_BAD_TITLE' }, 45000), 'bad shot ask')
    ev.check('screenshot entrance rejects non-image payloads', badShot.status === 400 && badShot.body && badShot.body.code === 'BAD_REQUEST' && !JSON.stringify(badShot.body).includes('MIRA_T16_BAD_SHOT'), { status: badShot.status, body: badShot.body }, { status: 400, code: 'BAD_REQUEST' })
    const emptySay = httpResult(await mock.rpc('shot-say', { id: shotId, text: '   ', requestId: 't16-shot-empty-0001', first: true }), 'empty shot question')
    ev.check('screenshot question entrance rejects an empty question', emptySay.status === 400 && emptySay.body && emptySay.body.code === 'BAD_REQUEST', { status: emptySay.status, body: emptySay.body }, { status: 400, code: 'BAD_REQUEST' })
    const said = httpResult(await mock.rpc('shot-say', { id: shotId, text: STUB_T16_SHOT_QUESTION, requestId: 't16-shot-say-0001', first: true }), 'shot say')
    ev.check('screenshot question is accepted as the owner message', said.status === 200 && said.body && said.body.ok === true && typeof said.body.messageId === 'string', said.status === 200 ? said.body : said, { ok: true, messageId: 'string' })
    const messageId = said.body.messageId
    shared.messageId = messageId
    const asked = hubEvents(options, 'message.posted').find((e) => e.messageId === messageId)
    ev.check('hub journal stores the screenshot question with OCR reminder context', Boolean(asked) && asked.via === 'shot' && asked.text === STUB_T16_SHOT_QUESTION && String(asked.context || '').includes('<screenshot-text>') && String(asked.context || '').includes('MIRA_T16_SHOT_OCR'), asked ? { messageId: asked.messageId, via: asked.via, text: asked.text, contextSnippet: String(asked.context || '').slice(0, 420) } : null, { via: 'shot', contextIncludes: 'MIRA_T16_SHOT_OCR' })
    let answered = null
    for (let attempt = 0; attempt < 2 && !(answered && answered.body && answered.body.status === 'replied'); attempt += 1) {
      answered = httpResult(await mock.rpc('shot-reply', { id: shotId, messageId }, 55000), 'shot reply')
    }
    const shotReply = answered && answered.status === 200 ? answered.body : null
    ev.check('the woken personal assistant replies to the screenshot question', Boolean(shotReply) && shotReply.status === 'replied' && typeof shotReply.text === 'string', shotReply || answered, { status: 'replied' })
    ev.check('screenshot reply cites explicit mock observation and screenshot contents', shotReply.text.includes(STUB_T16_SHOT_REPLY_OK) && !shotReply.text.includes('_EMPTY') && shotReply.text.includes('MIRA_T16_SHOT_OCR') && shotReply.text.includes('MIRA_T16_OBS_'), shotReply.text.slice(0, 700), { includes: [STUB_T16_SHOT_REPLY_OK, 'MIRA_T16_SHOT_OCR', 'MIRA_T16_OBS_'] })
    const replyEvent = hubEvents(options, 'message.posted').find((e) => e.replyTo === messageId && e.author && e.author.kind === 'assistant' && e.author.id === 'mira')
    ev.check('assistant reply is persisted once against the owner message with real refs', Boolean(replyEvent) && replyEvent.text === shotReply.text && Array.isArray(replyEvent.refs) && replyEvent.refs.includes(shared.shotRef) && replyEvent.refs.some((r) => String(r).startsWith('hub#')) && !/\b(?:hub|p_[\w-]+)#[1-9]/.test(replyEvent.text), replyEvent ? { seq: replyEvent.seq, messageId: replyEvent.messageId, replyTo: replyEvent.replyTo, refs: replyEvent.refs, text: String(replyEvent.text).slice(0, 300) } : null, { replyTo: messageId, refsIncludeShot: shared.shotRef })
    shared.shotReplyText = shotReply.text
    shared.shotReplyEventSeq = replyEvent.seq
    const stub1 = readStubLog(options.stubLogPath || path.join(options.runDir, 'logs', 'model-stub.log'))
    const shotMatchCalls = stub1.filter((e) => e.event === 'chat.completions' && e.prompt && e.prompt.t16 === 'shot-match')
    ev.check('model stub served the real screenshot-to-conversation side call', shotMatchCalls.length >= 1 && shotMatchCalls.some((e) => Array.isArray(e.textChunks) && e.textChunks.join('').includes('"pick":"a"')), shotMatchCalls.map((e) => ({ decision: e.decision, text: Array.isArray(e.textChunks) ? e.textChunks.join('').slice(0, 120) : null })).slice(-2), { pick: 'a' })
    const wakeEntries = stub1.filter((e) => e.event === 'chat.completions' && ['wake-inbox-probe', 'shot-conversation'].includes(e.prompt?.t16))
    const wakeCalls = wakeEntries.map((e) => e.toolCall && e.toolCall.name).filter(Boolean)
    ev.check('woken turn used real hub tools: inbox, search, source, reply', ['hub_inbox_read', 'hub_search', 'hub_source', 'hub_reply'].every((name) => wakeCalls.includes(name)), { calls: wakeCalls, final: wakeEntries.filter((e) => e.decision === 'mira_final').length }, { calls: ['hub_inbox_read', 'hub_search', 'hub_source', 'hub_reply'] })
    ev.check('woken turn ended with the deterministic final marker', wakeEntries.some((e) => e.decision === 'mira_final' && Array.isArray(e.textChunks) && e.textChunks.join('').includes(STUB_T16_REPLY_SENT)), wakeEntries.map((e) => ({ decision: e.decision, text: e.textChunks ? e.textChunks.join('').slice(0, 80) : null })).slice(-3), { final: STUB_T16_REPLY_SENT })
    ev.phase('shot-replied', { shotId, shotRef: shared.shotRef, messageId, refs: replyEvent.refs })
    await ev.shot(page, 'shot-device-reply')

    // 11. A second mock screenshot starts 截图来问 in the real UI: #mira-shot/<id> pastes the picture into the native
    // composer; the owner asks; the assistant searches observations + screenshots and answers; reload keeps it.
    const ask2 = httpResult(await mock.rpc('shot-ask', { image: png.toString('base64'), text: SHOT_OCR2, app: SHOT_APP, title: SHOT_TITLE2 }, 45000), 'second shot ask')
    ev.check('mock device submits a second screenshot for the UI question flow', ask2.status === 200 && /^s_[0-9a-f]{12}$/.test(String(ask2.body && ask2.body.id || '')) && ask2.body.target && ask2.body.target.kind === 'assistant', ask2.status === 200 ? { id: ask2.body.id, target: ask2.body.target } : ask2, { target: 'assistant' })
    const shotId2 = ask2.body.id
    shared.shotId2 = shotId2
    const matched2 = hubEvents(options, 'shot.matched').find((e) => e.shotId === shotId2)
    shared.shotRef2 = matched2 ? refOf(matched2) : null
    await navigateShotHash(page, shotId2)
    ev.noteInteract('ui:goto:#mira-shot/' + shotId2)
    const sidAfterShot = await openMira(page, ev, options, sid)
    ev.check('截图来问 opens the same personal assistant conversation', sidAfterShot === sid, sidAfterShot, sid)
    const attachment = await waitUntil(async () => {
      const a = await readComposerAttachment(page)
      return a.imgs.some((i) => i.w > 0) ? a : null
    }, 30000, 'mock screenshot pasted into the native composer as an image', 300)
    ev.check('the mock screenshot is visibly pasted into the native composer', attachment.imgs.some((i) => i.w > 0), attachment, { imageInComposer: true })
    const claimed = hubEvents(options, 'shot.claimed').find((e) => e.shotId === shotId2)
    ev.check('截图来问 claim is recorded for the second mock screenshot', Boolean(claimed) && claimed.shotId === shotId2, claimed ? { seq: claimed.seq, shotId: claimed.shotId } : null, { claimed: true })
    await ev.shot(page, 'shot-in-composer')
    const directReply = await sendMiraTurn(page, ev, options, sid, STUB_T16_DIRECT_TRIGGER, STUB_T16_DIRECT_REPLY_OK, 'direct-with-shot')
    ev.check('personal assistant reply includes the mock screenshot OCR content', directReply.includes('MIRA_T16_SHOT_UI_OCR') || directReply.includes('MIRA_T16_SHOT_UI_TITLE'), directReply.slice(0, 800), { includes: 'MIRA_T16_SHOT_UI_' })
    ev.check('personal assistant reply includes related mock observation content', directReply.includes('MIRA_T16_OBS_'), directReply.slice(0, 800), { includes: 'MIRA_T16_OBS_' })
    ev.check('personal assistant reply does not leak raw refs in its text', !/\bhub#[1-9]\d*/.test(directReply), directReply.slice(0, 300), { rawRefsInText: false })
    const stub2 = readStubLog(options.stubLogPath || path.join(options.runDir, 'logs', 'model-stub.log'))
    const directEntries = stub2.filter((e) => e.event === 'chat.completions' && e.prompt && e.prompt.t16 === 'personal-search')
    const directCalls = directEntries.map((e) => e.toolCall && e.toolCall.name).filter(Boolean)
    ev.check('personal search turn used real hub_search and hub_source tools', directCalls.includes('hub_search') && directCalls.includes('hub_source'), { calls: directCalls, final: directEntries.filter((e) => e.decision === 'mira_final').length }, { tools: ['hub_search', 'hub_source'] })
    const imageEntries = directEntries.filter((e) => Number(e.images) > 0)
    ev.check('native model request carried the pasted mock screenshot as an image part', imageEntries.length >= 1, directEntries.map((e) => ({ decision: e.decision, images: e.images, tool: e.toolCall && e.toolCall.name })), { someRequestImages: '>0' })
    const searchCall = directEntries.find((e) => e.toolCall && e.toolCall.name === 'hub_search')
    ev.check('hub_search query targets the unique mock markers', Boolean(searchCall) && String(searchCall.toolCall.arguments || '').includes(STUB_T16_SEARCH_QUERY), searchCall ? searchCall.toolCall : null, { query: STUB_T16_SEARCH_QUERY })
    ev.data.personalSearch = { calls: directCalls, imagesSeen: imageEntries.map((e) => e.images), reply: directReply.slice(0, 1000) }
    shared.directReply = directReply
    await ev.shot(page, 'shot-direct-reply')
    await page.reload({ timeoutMs: 90000 })
    ev.noteInteract('page:reload:after-t16-reply')
    const sidReload = await openMira(page, ev, options, sid)
    const reloaded = await waitUntil(async () => {
      const s = await chatState(page, sid, TOOL)
      return s.sessionId === sid && s.composer.found && String(s.rawText || '').includes(STUB_T16_DIRECT_REPLY_OK) ? s : null
    }, 30000, 'assistant reply still visible after page reload', 300)
    ev.check('reloaded conversation still shows the answer with mock screenshot and observation content', String(reloaded.rawText || '').includes('MIRA_T16_SHOT_UI_OCR') && String(reloaded.rawText || '').includes('MIRA_T16_OBS_'), String(reloaded.rawText || '').slice(-900), { includes: ['MIRA_T16_SHOT_UI_OCR', 'MIRA_T16_OBS_'] })
    ev.check('reloaded conversation is the same personal assistant session', sidReload === sid, sidReload, sid)
    await ev.shot(page, 'after-reload')
    ev.phase('ui-shot-turn-reloaded', { shotId: shotId2, calls: directCalls })

    ev.data.device = { id: DEVICE_ID, name: DEVICE_NAME, policyRevision: rev1 }
    ev.data.observations = { rawRef1, rawRef2, summaryRef: shared.summaryRef, occurredAt }
    ev.data.shot = { shotId, shotRef: shared.shotRef, messageId, replyEventSeq: shared.shotReplyEventSeq, shotId2, shotRef2: shared.shotRef2 }
    ev.data.artifact = { pngSha256: pngHash, pngBytes: png.length }
    const result = {
      evidence: ev.fileName, checksPassed: ev.data.checksPassed || ev.data.checks.filter((c) => c.ok).length, checksTotal: ev.data.checks.length,
      projectId, taskId: threadId, sessionId: sid, computerId, deviceId: DEVICE_ID,
      rawRef1, rawRef2, summaryRef: shared.summaryRef, shotId, shotRef: shared.shotRef, messageId, shotId2, shotRef2: shared.shotRef2,
      pngHash, pngBytes: png.length, retention: shared.retention, directReply, shotReplyText: shared.shotReplyText,
    }
    shared.evidence = ev.fileName
    this_shared: { /* keep shared on result for the caller */ }
    Object.assign(result, { shared })
    return result
  } catch (error) {
    ev.data.status = 'failed'
    ev.data.failure = { message: String(error && error.message ? error.message : error), stack: String(error && error.stack ? error.stack : '').slice(0, 3000) }
    throw error
  } finally {
    try { ev.save() } catch (saveError) { console.error('device evidence save failed: ' + errorText(saveError)) }
  }
}

// ---------------------------------------------------------------- after a full Web restart
export async function runDeviceAfterRestart(page, options) {
  const ev = new Evidence(options, 'after')
  const shared = options.shared || {}
  const mock = new Mock(options)
  try {
    ev.check('after-restart scenario received the before-restart shared ids', Boolean(shared.projectId && shared.taskId && shared.sessionId && shared.shotId && shared.rawRef1 && shared.summaryRef), Object.keys(shared), ['projectId', 'taskId', 'sessionId', 'shotId', 'rawRef1', 'summaryRef'])
    ev.data.projectId = shared.projectId
    ev.data.taskId = shared.taskId
    ev.data.sessionId = shared.sessionId
    const ping = await waitForMockComputerOnline(() => mock.ping(), { deviceId: DEVICE_ID, timeoutMs: 65000, intervalMs: 1000 })
    ev.check('in-container mock process survived the Web restart and its computer reconnected', ping.deviceId === DEVICE_ID && ping.computer && ping.computer.online === true, ping, { computerOnline: true, withinMs: 65000 })
    ev.phase('mock-alive')

    // 1. Stored personal records, retention and screenshot history survive the full Web process restart.
    const personal = await apiGet(options, '/api/mira-projects/personal')
    ev.check('personal assistant keeps the same native session after restart', personal.sessionId === shared.sessionId, personal.sessionId, shared.sessionId)
    const keptReply = personalHistoryReply(personal, { replyTo: shared.messageId, marker: STUB_T16_SHOT_REPLY_OK })
    ev.check('shot question/assistant reply remain in personal history after restart', Boolean(keptReply) && String(keptReply.text).includes('MIRA_T16_SHOT_OCR') && String(keptReply.text).includes('MIRA_T16_OBS_'), keptReply ? { id: keptReply.id, replyTo: keptReply.replyTo, text: String(keptReply.text).slice(0, 300), refs: keptReply.refs } : { count: Array.isArray(personal.messages) ? personal.messages.length : null }, { replyTo: shared.messageId })
    ev.check('retention policy persisted across restart', personal.retention && personal.retention.policy && personal.retention.policy.rawDays === 1 && personal.retention.policy.summaryDays === 30, personal.retention ? { policy: personal.retention.policy, status: personal.retention.status, pending: personal.retention.pending } : null, { rawDays: 1, summaryDays: 30 })
    const dev = (personal.observationDevices || []).find((d) => d.id === DEVICE_ID)
    ev.check('mock device sync policy persisted across restart', Boolean(dev) && dev.policy.enabled === true && dev.policy.uploadImages === true, dev ? { id: dev.id, name: dev.name, enabled: dev.policy.enabled, uploadImages: dev.policy.uploadImages, connection: dev.connection } : null, { enabled: true, uploadImages: true })

    // 2. Observation/summary/screenshot APIs and bytes still return the exact mock contents.
    const rawSnapshot = await apiGet(options, '/api/mira-projects/observations?limit=50&deviceId=' + encodeURIComponent(DEVICE_ID))
    const raw1 = (rawSnapshot.items || []).find((i) => i.ref === shared.rawRef1)
    const raw2 = (rawSnapshot.items || []).find((i) => i.ref === shared.rawRef2)
    ev.check('raw observations survived restart with their text and an unexpired one-day source deadline', Boolean(raw1) && raw1.text === OBS_TEXT1 && Boolean(raw2) && raw2.text === OBS_TEXT2 && raw1.sourceState === undefined && Number.isFinite(raw1.sourceExpiresAt) && raw1.sourceExpiresAt > Date.now() && raw1.mediaState === 'available', { raw1: raw1 && { ref: raw1.ref, text: raw1.text, mediaState: raw1.mediaState, sourceState: raw1.sourceState ?? null, sourceExpiresAt: raw1.sourceExpiresAt ?? null }, raw2: raw2 && { ref: raw2.ref, text: raw2.text } }, { raw1: OBS_TEXT1, raw2: OBS_TEXT2, sourceState: 'unexpired', sourceExpiresAt: 'finite future timestamp' })
    const imgBytes = await apiBytes(options, raw1.media.url)
    ev.check('raw observation key image bytes match the mock PNG after restart', sha256Hex(imgBytes.bytes) === shared.pngHash && imgBytes.bytes.length === shared.pngSize, { sha256: sha256Hex(imgBytes.bytes), bytes: imgBytes.bytes.length }, { sha256: shared.pngHash, bytes: shared.pngSize })
    const sums = await apiGet(options, '/api/mira-projects/observations?limit=50&deviceId=' + encodeURIComponent(DEVICE_ID) + '&source=summary')
    const summary = (sums.items || []).find((i) => i.ref === shared.summaryRef)
    ev.check('observation summary survived restart with both raw refs and mock content', Boolean(summary) && summary.text.includes('本窗口共2条观察') && summary.text.includes('MIRA_T16_OBS_TEXT') && summary.sourceRefs.includes(shared.rawRef1) && summary.sourceRefs.includes(shared.rawRef2), summary ? { ref: summary.ref, title: summary.title, text: summary.text, sourceRefs: summary.sourceRefs } : null, { ref: shared.summaryRef })
    const sourceRaw = await apiGet(options, '/api/mira-projects/personal/source?ref=' + encodeURIComponent(shared.rawRef1))
    ev.check('personal source API still resolves the observation for citation', sourceRaw.ref === shared.rawRef1 && sourceRaw.text === OBS_TEXT1 && sourceRaw.media && sourceRaw.media.url === raw1.media.url, { ref: sourceRaw.ref, text: sourceRaw.text, media: sourceRaw.media && sourceRaw.media.url }, { ref: shared.rawRef1 })
    const sourceShot = await apiGet(options, '/api/mira-projects/personal/source?ref=' + encodeURIComponent(shared.shotRef))
    ev.check('personal source API resolves the screenshot record with OCR text and image', sourceShot.ref === shared.shotRef && sourceShot.text.includes('MIRA_T16_SHOT_OCR') && sourceShot.title.includes('MIRA_T16_SHOT_TITLE') && sourceShot.media && sourceShot.media.url === '/api/mira-projects/shot/image?id=' + shared.shotId, { ref: sourceShot.ref, kind: sourceShot.kind, title: sourceShot.title, text: String(sourceShot.text).slice(0, 160), media: sourceShot.media }, { kind: 'shot.matched', textIncludes: 'MIRA_T16_SHOT_OCR' })
    const shotBytes = await apiBytes(options, sourceShot.media.url)
    ev.check('screenshot image bytes match the mock PNG after restart', sha256Hex(shotBytes.bytes) === shared.pngHash && shotBytes.bytes.length === shared.pngSize, { sha256: sha256Hex(shotBytes.bytes), bytes: shotBytes.bytes.length }, { sha256: shared.pngHash, bytes: shared.pngSize })
    const sourceSummary = await apiGet(options, '/api/mira-projects/personal/source?ref=' + encodeURIComponent(shared.summaryRef))
    ev.check('personal source API resolves the observation summary', sourceSummary.ref === shared.summaryRef && sourceSummary.text.includes('本窗口共2条观察') && sourceSummary.text.includes('MIRA_T16_OBS_TEXT2'), { ref: sourceSummary.ref, title: sourceSummary.title, text: String(sourceSummary.text).slice(0, 200) }, { ref: shared.summaryRef })
    ev.phase('api-persistence-verified')

    // 3. Real UI after restart: history, observation list + source, retention values, computers.
    const sid = await openMira(page, ev, options, shared.sessionId)
    ev.check('personal assistant opens the persisted conversation after restart', sid === shared.sessionId, sid, shared.sessionId)
    const history = await waitUntil(async () => {
      const s = await chatState(page, sid, TOOL)
      const text = String(s.rawText || '')
      return s.composer.found && text.includes(STUB_T16_DIRECT_REPLY_OK) ? s : null
    }, 30000, 'persisted personal assistant answer visible in UI after restart', 300)
    const historyText = String(history.rawText || '')
    ev.check('refreshed conversation history shows the answer with mock screenshot and observation markers', historyText.includes(STUB_T16_DIRECT_REPLY_OK) && historyText.includes('MIRA_T16_SHOT_UI_OCR') && historyText.includes('MIRA_T16_OBS_'), historyText.slice(-900), { includes: [STUB_T16_DIRECT_REPLY_OK, 'MIRA_T16_SHOT_UI_OCR', 'MIRA_T16_OBS_'] })
    await ev.shot(page, 'history-after-restart')
    await openAssistantSettings(page, ev)
    await openRow(page, ev, '活动与设备')
    await waitDialogOpen(page, OBS_DIALOG, 15000, '活动与设备 dialog after restart')
    // raw2 is text-only and newest; raw1 owns the thumbnail. Wait until both exact records are present and raw1's image has loaded.
    const afterItems = await waitObservationItems(page, (i, list) => Boolean(persistedRawObservationsView(list)), 'show persisted raw1 with loaded key-image thumbnail and raw2 text after restart', 30000)
    const persistedAfter = persistedRawObservationsView(afterItems)
    const raw1ThumbSrc = '/api/mira-projects/observation/image?ref=' + encodeURIComponent(shared.rawRef1)
    ev.check('refreshed activity UI shows both stored observations and the key image', Boolean(persistedAfter) && persistedAfter.raw1.text.includes(OBS_TEXT1) && persistedAfter.raw1.img.src === raw1ThumbSrc && persistedAfter.raw1.img.complete === true && persistedAfter.raw1.img.w > 0 && persistedAfter.raw1.img.h > 0 && persistedAfter.raw2.text.includes(OBS_TEXT2), persistedAfter ? { raw1: { text: persistedAfter.raw1.text.slice(0, 220), img: persistedAfter.raw1.img }, raw2: { text: persistedAfter.raw2.text.slice(0, 220), img: persistedAfter.raw2.img }, bothTexts: true, thumbnailLoaded: true } : afterItems.map((i) => ({ text: i.text.slice(0, 120), img: i.img })), { bothTexts: true, raw1ThumbnailLoadedFrom: raw1ThumbSrc, raw2Image: 'not required' })
    await ev.shot(page, 'observations-after-restart')
    await markClick(page, 't16-open-raw1-after', byVisibleText('.mp-observation-item', 'MIRA_T16_OBS_TITLE 十月报销单'))
    ev.noteInteract('ui:open:observation-after-restart:' + shared.rawRef1)
    const sourceTexts = await waitUntil(async () => {
      const texts = await page.evaluate("Array.from(document.querySelectorAll('.mp4-source-text')).map(function(e){return String(e.innerText||'')})")
      return texts.some((t) => t.includes('MIRA_T16_OBS_TEXT')) ? texts : null
    }, 20000, 'stored observation text visible in source panel after restart', 250)
    ev.check('opening the observation after restart shows its stored mock text', sourceTexts.some((t) => t.includes(OBS_TEXT1)), sourceTexts.map((t) => t.slice(0, 180)), OBS_TEXT1)
    await ev.shot(page, 'observation-source-after-restart')
    await markClick(page, 't16-source-back-after', byVisibleText('.mp4-link-btn', '‹ 返回'))
    ev.noteInteract('ui:click:source-back-after-restart')
    await page.waitFor('Array.from(document.querySelectorAll(".mp4-setrow")).some(function(e){return e.getBoundingClientRect().width>0})', { timeoutMs: 15000, intervalMs: 200, description: 'assistant settings rows after restart source back' })
    await sleep(350)

    await openRow(page, ev, '资料保留')
    await waitDialogOpen(page, RET_DIALOG, 15000, '资料保留 dialog after restart')
    await page.waitFor('Boolean(document.querySelector(' + JSON.stringify(RET_DIALOG + ' select[aria-label="原文保留"]') + '))', { timeoutMs: 15000, intervalMs: 200, description: 'retention selects after restart' })
    const retainedUi = await page.evaluate('(function(){var d=document.querySelector(' + JSON.stringify(RET_DIALOG) + ');var a=d.querySelector("select[aria-label=\\"原文保留\\"]").value;var b=d.querySelector("select[aria-label=\\"活动摘要保留\\"]").value;return {rawDays:a,summaryDays:b}})()')
    ev.check('refreshed retention dialog shows the saved 1-day raw and 30-day summary values', retainedUi.rawDays === '1' && retainedUi.summaryDays === '30', retainedUi, { rawDays: '1', summaryDays: '30' })
    await ev.shot(page, 'retention-after-restart')
    await closeDialog(page, ev, RET_DIALOG, 'dialog.mp-retention-dialog button[aria-label="关闭资料保留"]', '资料保留')

    const onlineAgain = await waitUntil(async () => {
      const c = operationComputer(await act(options, { op: 'computers' }), shared.computerId)
      return c && c.online === true && c.paused !== true ? c : null
    }, 70000, 'mock computer reconnected to the restarted Web app', 500)
    ev.check('computers list still contains the mock computer and it reconnected after restart', onlineAgain.id === shared.computerId && onlineAgain.name === COMPUTER_NAME && onlineAgain.online === true, { id: onlineAgain.id, name: onlineAgain.name, online: onlineAgain.online, paused: onlineAgain.paused }, { online: true })
    await openRow(page, ev, '电脑')
    const computerUi = await waitUntil(async () => {
      return await page.evaluate("(function(){var c=Array.from(document.querySelectorAll('.mp4-setgroup.mp4-pc')).find(function(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0&&String(e.innerText||'').includes(" + JSON.stringify(COMPUTER_NAME) + ")});if(!c)return null;return {text:String(c.innerText||'').replace(/\\s+/g,' ').slice(0,700),onlineDot:Boolean(c.querySelector('.mp4-pc-dot.mp4-pc-on'))}})()")
    }, 20000, '电脑 list shows the mock computer online after restart', 300)
    ev.check('refreshed 电脑 list shows the mock computer online', computerUi.text.includes('在线') && computerUi.onlineDot === true, computerUi, { state: '在线', onlineDot: true })
    await ev.shot(page, 'computers-after-restart')

    // 4. The remote task timeline result persisted across the Web restart.
    const snap = await apiGet(options, '/api/mira-projects/state?project=' + encodeURIComponent(shared.projectId))
    const card = projectTaskCard(snap, shared.taskId)
    const replies = card ? projectTaskReplies(card, 'MIRA_T16_COMPUTER_REPLY') : []
    ev.check('task computer placement and remote reply persist after restart', Boolean(card) && card.computer === shared.computerId && card.runner === 'codex' && replies.length === 1, card ? { computer: card.computer, runner: card.runner, replies: replies.map((r) => ({ seq: r.seq, text: String(r.text).slice(0, 160) })) } : null, { computer: shared.computerId, runner: 'codex', replies: 1 })
    ev.phase('ui-and-computer-persisted', { computerId: shared.computerId, taskId: shared.taskId })

    ev.data.device = { id: DEVICE_ID, name: DEVICE_NAME }
    ev.data.observations = { rawRef1: shared.rawRef1, rawRef2: shared.rawRef2, summaryRef: shared.summaryRef }
    ev.data.artifact = { pngSha256: shared.pngHash, pngBytes: shared.pngSize }
    const result = { evidence: ev.fileName, checksPassed: ev.data.checks.length, checksTotal: ev.data.checks.length, projectId: shared.projectId, taskId: shared.taskId, sessionId: shared.sessionId, computerId: shared.computerId, deviceId: DEVICE_ID }
    return result
  } catch (error) {
    ev.data.status = 'failed'
    ev.data.failure = { message: String(error && error.message ? error.message : error), stack: String(error && error.stack ? error.stack : '').slice(0, 3000) }
    throw error
  } finally {
    try { ev.save() } catch (saveError) { console.error('device after-restart evidence save failed: ' + errorText(saveError)) }
  }
}
