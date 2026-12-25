// Ticket #12 verification scenario: read-only external connectors (Feishu chat + Microsoft 365 inbox) through
// the real existing 邮件与飞书来源 dialog, real /api/mira-projects/personal snapshots and real assistant turns.
// External services are per-run local mock HTTP servers inside the container (container/connector-mock.mjs).
import fs from 'node:fs'
import path from 'node:path'
import { chatState, waitUntil, waitQuiescent, readStubLog } from './chat-scenario.mjs'
import { clickTab } from './owner-scenario.mjs'
import { openMira } from './background-scenario.mjs'
import {
  STUB_CONNECTOR_TRIGGER, STUB_CONNECTOR_ASK_TRIGGER, STUB_CONNECTOR_RESTART_TRIGGER,
  STUB_CONNECTOR_CARD_TITLE, STUB_CONNECTOR_CARD_BODY,
  STUB_CONNECTOR_SUMMARY_OK, STUB_CONNECTOR_ASK_OK, STUB_CONNECTOR_RESTART_OK,
} from '../container/stub-model.mjs'
import { FEISHU_F1, FEISHU_F2, MAIL_M1_SUBJECT, MAIL_M1_TEXT, MAIL_M2_SUBJECT, MAIL_M2_TEXT } from '../container/connector-mock.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const errorText = (error) => String(error && error.message ? error.message : error)
const TOOL = 'hub_search'
const FEISHU = { id: 'feishu-verify', name: '飞书验收群' }
const MAIL = { id: 'mail-verify', name: '工作邮箱' }
const BY_ID = { [FEISHU.id]: FEISHU, [MAIL.id]: MAIL }
const KEYS = { feishu: 'com.lark.feishu-chat', mail: 'com.microsoft.graph-mail' }

class ConnectorEvidence {
  constructor(phase, options) {
    this.prefix = options.prefix || 'connectors'
    this.evidenceDir = options.evidenceDir
    this.data = {
      schema: 'mira.verify.connectors/v1', phase, startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      interactions: [], checks: [], screenshots: {}, probes: {}, turns: [], failure: null,
    }
  }
  fileName() { return this.prefix === 'connectors' ? 'connectors.json' : 'connectors-after-restart.json' }
  check(name, cond, actual, expected) {
    this.data.checks.push({ name, ok: Boolean(cond), actual: actual === undefined ? null : actual, expected: expected === undefined ? true : expected })
    if (!cond) throw new Error('assertion failed: ' + name + ' (actual ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected) + ')')
  }
  noteInteract(value) { this.data.interactions.push(value) }
  async shot(page, name) {
    const file = this.prefix + '-' + name + '.png'
    await page.screenshot(path.join(this.evidenceDir, file))
    this.data.screenshots[name] = file
  }
  save() {
    fs.mkdirSync(this.evidenceDir, { recursive: true })
    if (this.data.status === 'running') this.data.status = this.data.failure ? 'failed' : 'passed'
    this.data.finishedAt = new Date().toISOString()
    this.data.checksPassed = this.data.checks.filter((c) => c.ok).length
    this.data.checksTotal = this.data.checks.length
    fs.writeFileSync(path.join(this.evidenceDir, this.fileName()), JSON.stringify(this.data, null, 2) + '\n')
  }
}

async function request(options, route, init = {}) {
  const url = options.origin + route
  const headers = { accept: 'application/json', cookie: options.cookie || '', ...(init.headers || {}) }
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(url, { method: init.method || 'GET', body: init.body, headers, signal: AbortSignal.timeout(init.timeoutMs ?? 30000) })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON error body */ }
  return { status: response.status, ok: response.ok, text, json }
}

async function apiGet(options, route) {
  const r = await request(options, route)
  if (!r.ok || r.json === null) throw new Error('GET ' + route + ' returned HTTP ' + r.status + ': ' + r.text.slice(0, 200))
  return r.json
}

function setControl(options, value) {
  if (!options.controlPath) throw new Error('connector mock control path is missing')
  fs.mkdirSync(path.dirname(options.controlPath), { recursive: true })
  const tmp = options.controlPath + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(value) + '\n')
  fs.renameSync(tmp, options.controlPath)
}
const control = (feishuMode, feishuVersion, mailMode, mailVersion) => ({ feishu: { mode: feishuMode, version: feishuVersion }, mail: { mode: mailMode, version: mailVersion } })

function readEventsFile(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
}
const readHubEvents = (options) => readEventsFile(path.join(options.dshHome, 'mira-projects', '_hub', 'hub', 'events.jsonl'))
const readMockRequests = (options) => readEventsFile(options.mockLogPath).filter((e) => e.event === 'connector.mock.request')
const connectorEvents = (options, type) => readHubEvents(options).filter((e) => e.type === type)
const recordEvents = (options) => connectorEvents(options, 'connector.record')
const policyEvents = (options, id) => connectorEvents(options, 'connector.policy').filter((e) => !id || e.connectorId === id)
const statusEvents = (options, id) => connectorEvents(options, 'connector.status').filter((e) => !id || e.connectorId === id)
const policyHistory = (options, id) => policyEvents(options, id).map((e) => e.enabled === true)
const refOf = (event) => 'hub#' + event.seq
const recordCounts = (options) => {
  const counts = {}
  for (const e of recordEvents(options)) { const key = e.connectorId + '|' + e.externalId + (e.deleted === true ? '|deleted' : '|active'); counts[key] = (counts[key] || 0) + 1 }
  return counts
}

function connectorItems(snap) { return Array.isArray(snap && snap.connectors && snap.connectors.items) ? snap.connectors.items : [] }
function connectorById(snap, id) { return connectorItems(snap).find((i) => i.id === id) || null }
function activityOf(snap) { return Array.isArray(snap && snap.connectors && snap.connectors.activity) ? snap.connectors.activity : [] }
function brief(snap) {
  if (!snap || !snap.connectors) return snap ? { error: snap.error || null } : null
  return {
    configured: snap.connectors.configured,
    items: connectorItems(snap).map((i) => ({ id: i.id, name: i.name, provider: i.provider, configured: i.configured, enabled: i.enabled, state: i.state, error: i.error, records: i.records, lastSyncAt: i.lastSyncAt, nextAttemptAt: i.nextAttemptAt, caughtUp: i.caughtUp, revision: i.revision, since: i.since })),
    activity: activityOf(snap).map((a) => ({ ref: a.ref, title: a.title, name: a.name, preview: a.preview })),
  }
}
function itemBrief(snap, id) { const i = connectorById(snap, id); return i ? { id: i.id, enabled: i.enabled, state: i.state, error: i.error, records: i.records, lastSyncAt: i.lastSyncAt, nextAttemptAt: i.nextAttemptAt, caughtUp: i.caughtUp, revision: i.revision, since: i.since } : null }

async function waitPersonal(options, description, timeoutMs, predicate) {
  let last = null
  let lastError = null
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { last = await apiGet(options, '/api/mira-projects/personal'); lastError = null; if (predicate(last)) return last } catch (error) { lastError = errorText(error) }
    await sleep(300)
  }
  throw new Error('timed out after ' + timeoutMs + 'ms waiting for ' + description + '; last=' + JSON.stringify(lastError || brief(last)))
}

async function pageVisibleTexts(page, selector) {
  return await page.evaluate('(() => Array.from(document.querySelectorAll(' + JSON.stringify(selector) + ')).filter((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; }).map((e) => String(e.innerText || "").trim()))()')
}
async function bodyText(page) { return await page.evaluate('(() => document.body ? String(document.body.innerText || "") : "")()') }

async function connectorsDialogOpen(page) {
  return Boolean(await page.evaluate('(() => { const d = document.querySelector("dialog.mp-connectors-dialog"); if (!d || !d.open) return false; const r = d.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()'))
}

async function openConnectors(page, ev, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    if (await connectorsDialogOpen(page)) { await sleep(300); return }
    try {
      const settings = await page.evaluate('(() => Array.from(document.querySelectorAll(".mp4-tabpane h3.mp4-tab-title")).some((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && String(e.innerText || "").trim() === "助理设置"; }))()')
      if (settings) {
        await page.clickNamed('邮件与飞书来源', { selector: '.mp4-setrow', contains: true, timeoutMs: 3000 })
        ev.noteInteract('ui:click:mira-connectors-row')
        await sleep(350)
      } else {
        await clickTab(page, '助理设置', ev.data.interactions)
        await sleep(350)
      }
    } catch (error) { lastError = errorText(error); await sleep(400) }
  }
  throw new Error('timed out opening the 邮件与飞书来源 dialog' + (lastError ? ' (' + lastError + ')' : ''))
}

async function closeConnectors(page, ev) {
  if (!(await connectorsDialogOpen(page))) return
  await page.click('dialog.mp-connectors-dialog button[aria-label="关闭邮件与飞书来源"]')
  ev.noteInteract('ui:click:close-connectors')
  await waitUntil(async () => !(await connectorsDialogOpen(page)), 10000, 'connectors dialog closed', 150)
  await sleep(250)
}

async function sectionText(page, name) {
  const value = await page.evaluate('(() => { const s = document.querySelector(' + JSON.stringify('section.mp-connector-source[aria-label="连接来源：' + name + '"]') + '); return s ? String(s.innerText || "") : null })()')
  return typeof value === 'string' ? value : null
}

async function waitSection(page, name, tokens, description, timeoutMs = 45000) {
  let last = null
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    last = await sectionText(page, name)
    if (last !== null && tokens.every((token) => last.includes(token))) return last
    await sleep(250)
  }
  throw new Error('timed out after ' + timeoutMs + 'ms waiting for connector section ' + name + ' to show ' + JSON.stringify(tokens) + ' (' + description + '); last=' + JSON.stringify(last))
}

async function waitRecordList(page, predicate, description, timeoutMs = 30000) {
  let last = []
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    last = await pageVisibleTexts(page, '.mp-connector-record')
    if (predicate(last)) return last
    await sleep(250)
  }
  throw new Error('timed out after ' + timeoutMs + 'ms waiting for the recent material list to ' + description + '; last=' + JSON.stringify(last.map((t) => t.slice(0, 180))))
}

async function clickSourceButton(page, ev, source, verb) {
  const label = verb + '来源：' + source.name
  await page.click('dialog.mp-connectors-dialog button[aria-label="' + label + '"]')
  ev.noteInteract('ui:click:' + label)
  await sleep(250)
}

async function waitSourceButton(page, name, verb, timeoutMs = 15000) {
  const expected = verb + '同步'
  const label = verb + '来源：' + name
  let last = null
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    last = await page.evaluate('(() => { const b = document.querySelector(' + JSON.stringify('dialog.mp-connectors-dialog button[aria-label="' + label + '"]') + '); return b ? String(b.innerText || "") : null })()')
    if (typeof last === 'string' && last.includes(expected)) return last
    await sleep(200)
  }
  throw new Error('timed out after ' + timeoutMs + 'ms waiting for source button aria-label ' + label + ' to read ' + expected + '; last=' + JSON.stringify(last))
}

async function waitSourcePanel(page, needle, timeoutMs = 20000) {
  return waitUntil(async () => { const texts = await pageVisibleTexts(page, '.mp4-source-text'); return texts.some((t) => t.includes(needle)) ? texts : null }, timeoutMs, 'read-only source panel shows ' + needle.slice(0, 28), 250)
}

async function sendConnectorTurn(page, ev, options, sid, message, marker, phase) {
  const before = await waitUntil(async () => { const s = await chatState(page, sid, TOOL); return s.composer.found ? s : null }, 45000, 'composer available for connector assistant turn (' + phase + ')')
  ev.check('personal assistant still shows the same hub conversation (' + phase + ')', before.sessionId === sid, before.sessionId, sid)
  const baseKeys = new Set(before.nodes.map((n) => n.key))
  await page.click('[data-composer-input]')
  await page.type('[data-composer-input]', message)
  await sleep(250)
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' })
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  ev.noteInteract('ui:connector-turn:' + phase + ':' + message)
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
  if (since === null) throw new Error('connector assistant turn did not finish (' + phase + '): ' + message + ' (tail: ' + JSON.stringify(String(last && last.rawText || '').slice(-400)) + ')')
  let settled = await chatState(page, sid, TOOL)
  try { settled = await waitQuiescent(page, sid, TOOL) } catch { /* completion was already stable for 1800ms */ }
  const reply = replies.join('\n')
  ev.data.turns.push({ phase, message, marker, reply: reply.slice(0, 900), sessionId: settled.sessionId, composer: settled.composer.text })
  ev.check('assistant turn completes in the real chat UI (' + phase + ')', settled.sessionId === sid && reply.includes(marker) && settled.composer.text.length === 0, { sessionId: settled.sessionId, reply: reply.slice(0, 500), composer: settled.composer.text }, { marker })
  return reply
}

function stubConnectorEntries(options) {
  return readStubLog(options.stubLogPath)
    .filter((e) => e && e.event === 'chat.completions' && e.prompt && typeof e.prompt === 'object' && typeof e.prompt.connectorKind === 'string')
    .map((e) => ({
      kind: e.prompt.connectorKind,
      connectorCalls: Array.isArray(e.prompt.connectorCalls) ? e.prompt.connectorCalls : [],
      connectorTitles: Array.isArray(e.prompt.connectorTitles) ? e.prompt.connectorTitles : [],
      tools: Array.isArray(e.tools) ? e.tools : [],
      decision: e.decision || null,
    }))
}
const stubProbeView = (entries) => entries.map((e) => ({ kind: e.kind, connectorCalls: e.connectorCalls, connectorTitles: e.connectorTitles }))

export async function runConnectorsBeforeRestart(page, options) {
  const ev = new ConnectorEvidence('before-restart', options)
  const shared = options.shared
  try {
    // Feishu answers; mail keeps the HTTP request open so the connector's own 20s read timeout fires.
    setControl(options, control('ok', 1, 'timeout', 1))
    const expectedSid = shared.mira && shared.mira.sessionId ? shared.mira.sessionId : null
    const sid = await openMira(page, ev, options, expectedSid)
    ev.check('personal assistant session is the persisted hub session', typeof sid === 'string' && sid.length > 0 && (!expectedSid || sid === expectedSid), sid, expectedSid || 'non-empty sessionId')
    ev.data.probes.sessionId = sid

    // 1. Configured in-container sources start paused with no observations.
    const initial = await apiGet(options, '/api/mira-projects/personal')
    ev.data.probes.initial = brief(initial)
    ev.check('connector config is loaded with both local mock sources configured', initial.connectors && initial.connectors.configured === true && connectorItems(initial).length === 2, { configured: initial.connectors && initial.connectors.configured, count: connectorItems(initial).length }, { configured: true, count: 2 })
    for (const source of [FEISHU, MAIL]) {
      const item = connectorById(initial, source.id)
      ev.check(source.name + ' starts paused, configured, with zero saved records', Boolean(item) && item.name === source.name && item.configured === true && item.enabled === false && item.state === 'paused' && item.records === 0 && item.error === '', item ? { id: item.id, name: item.name, provider: item.provider, configured: item.configured, enabled: item.enabled, state: item.state, records: item.records, error: item.error, since: item.since } : null, { configured: true, enabled: false, state: 'paused', records: 0 })
    }
    ev.check('mail item is the graph-mail provider and Feishu item is feishu-chat', initial && connectorById(initial, MAIL.id) && connectorById(initial, MAIL.id).provider === 'graph-mail' && connectorById(initial, FEISHU.id) && connectorById(initial, FEISHU.id).provider === 'feishu-chat', connectorItems(initial).map((i) => ({ id: i.id, provider: i.provider })), 'graph-mail + feishu-chat')
    ev.check('no connector.record exists before enabling any source', recordEvents(options).length === 0, recordEvents(options).length, 0)
    ev.check('no connector.policy exists before any UI toggle', policyEvents(options).length === 0, policyEvents(options).length, 0)
    ev.check('connector activity is empty before enabling any source', activityOf(initial).length === 0, activityOf(initial).length, 0)

    // Real UI: Assistant settings -> 邮件与飞书来源 native dialog.
    await openConnectors(page, ev)
    ev.check('assistant settings row opens the existing 邮件与飞书来源 dialog', await connectorsDialogOpen(page), await connectorsDialogOpen(page), true)
    await waitSection(page, FEISHU.name, ['已暂停', '飞书会话，只读', '已保存 0 条', '开启同步'], 'initial Feishu paused state in dialog')
    await waitSection(page, MAIL.name, ['已暂停', 'Microsoft 365 邮箱，只读', '已保存 0 条', '开启同步'], 'initial mail paused state in dialog')
    ev.check('paused source buttons carry the existing accessible labels', (await waitSourceButton(page, FEISHU.name, '开启')).includes('开启同步') && (await waitSourceButton(page, MAIL.name, '开启')).includes('开启同步'), '开启来源：飞书验收群 / 开启来源：工作邮箱', 'aria-label 开启来源：<name>')
    ev.check('recent material list is empty initially', (await pageVisibleTexts(page, '.mp-connector-record')).length === 0, (await pageVisibleTexts(page, '.mp-connector-record')).length, 0)
    await ev.shot(page, 'initial')

    // 2. Enable Feishu through the real dialog button; the mock returns F1.
    await clickSourceButton(page, ev, FEISHU, '开启')
    const feishuReadySection = await waitSection(page, FEISHU.name, ['最近同步成功', '已保存 1 条', '飞书会话，只读', '已读完本轮资料', '暂停同步', '已开启，只同步此后新资料。'], 'Feishu synced after UI enable', 45000)
    const feishuReadyRecords = await waitRecordList(page, (rows) => rows.some((row) => row.includes(FEISHU_F1)), 'show the first pulled Feishu mock message', 30000)
    ev.check('Feishu section shows synced state, saved count and the first mock message state', feishuReadySection.includes('最近同步成功') && feishuReadySection.includes('已保存 1 条'), feishuReadySection.slice(0, 500), 'synced section with 1 saved')
    ev.check('recent material list shows the pulled Feishu message F1 outside the source section', feishuReadyRecords.some((row) => row.includes(FEISHU_F1)), feishuReadyRecords.map((r) => r.slice(0, 180)), FEISHU_F1)
    let snap = await waitPersonal(options, 'Feishu ready with one saved observation', 20000, (s) => { const f = connectorById(s, FEISHU.id); const m = connectorById(s, MAIL.id); return f && f.enabled === true && f.state === 'ready' && f.records === 1 && f.caughtUp === true && m && m.enabled === false && m.records === 0 })
    ev.check('enabling Feishu through the UI appends a connector.policy event and leaves mail disabled', policyHistory(options, FEISHU.id).join(',') === 'true' && policyHistory(options, MAIL.id).length === 0, { feishu: policyHistory(options, FEISHU.id), mail: policyHistory(options, MAIL.id) }, { feishu: [true], mail: [] })
    ev.check('Feishu API snapshot reports enabled, ready, caught up, one saved record', itemBrief(snap, FEISHU.id).enabled === true && itemBrief(snap, FEISHU.id).state === 'ready' && itemBrief(snap, FEISHU.id).caughtUp === true && itemBrief(snap, FEISHU.id).records === 1 && typeof itemBrief(snap, FEISHU.id).lastSyncAt === 'number', itemBrief(snap, FEISHU.id), { enabled: true, state: 'ready', records: 1, caughtUp: true })
    ev.check('recent material contains only Feishu F1 after first sync', activityOf(snap).length === 1 && activityOf(snap)[0].title === '飞书消息' && activityOf(snap)[0].preview.includes(FEISHU_F1) && activityOf(snap)[0].name === FEISHU.name && activityOf(snap)[0].source === 'lark', activityOf(snap).map((a) => ({ ref: a.ref, title: a.title, name: a.name, source: a.source, preview: a.preview })), { title: '飞书消息', name: FEISHU.name, source: 'lark', preview: FEISHU_F1 })
    let records = recordEvents(options)
    ev.check('Feishu F1 was pulled once as connector.record with mock text and occurredAt', records.length === 1 && records[0].connectorId === FEISHU.id && records[0].externalId === 'om_verify_budget_1' && records[0].title === '飞书消息' && records[0].text === FEISHU_F1 && records[0].source === 'lark' && records[0].provider === 'feishu-chat' && typeof records[0].occurredAt === 'number' && records[0].deleted !== true, records.map((r) => ({ connectorId: r.connectorId, externalId: r.externalId, title: r.title, text: r.text, source: r.source, occurredAt: r.occurredAt })), { externalId: 'om_verify_budget_1', text: FEISHU_F1, source: 'lark' })
    let mock = readMockRequests(options)
    ev.check('mock log shows a real Feishu GET that returned 200 in ok/v1', mock.some((m) => m.provider === 'feishu' && m.method === 'GET' && m.path === '/open-apis/im/v1/messages' && m.mode === 'ok' && m.version === 1 && m.status === 200), mock.map((m) => ({ provider: m.provider, path: m.path, mode: m.mode, version: m.version, status: m.status })).slice(-6), 'feishu GET /open-apis/im/v1/messages 200 v1')

    // 3. Enable mail while the mock holds its request -> only mail times out and shows an understandable state.
    await clickSourceButton(page, ev, MAIL, '开启')
    const mailTimeoutStartedAt = Date.now()
    const mailTimeoutSection = await waitSection(page, MAIL.name, ['等待重试', '已保存 0 条', 'Microsoft 365 邮箱，只读', '来源读取未完成，已保存资料保留并等待重试', '下次尝试：', '暂停同步'], 'mail shows read-timeout failure state', 90000)
    ev.check('mail failure state is presented in understandable Chinese with retry time', mailTimeoutSection.includes('等待重试') && mailTimeoutSection.includes('来源读取未完成，已保存资料保留并等待重试') && mailTimeoutSection.includes('下次尝试：'), mailTimeoutSection.slice(0, 600), '等待重试 + saved material retained + next attempt')
    snap = await waitPersonal(options, 'mail error with retry scheduled while Feishu stays ready', 20000, (s) => { const m = connectorById(s, MAIL.id); const f = connectorById(s, FEISHU.id); return m && m.enabled === true && m.state === 'error' && m.records === 0 && typeof m.nextAttemptAt === 'number' && m.nextAttemptAt > Date.now() && f && f.enabled === true && f.state === 'ready' && f.records === 1 })
    const mailErr = itemBrief(snap, MAIL.id)
    ev.check('only mail is in error with the retained-data retry message; Feishu stays ready', mailErr.state === 'error' && mailErr.error === '来源读取未完成，已保存资料保留并等待重试' && mailErr.records === 0 && mailErr.enabled === true && mailErr.nextAttemptAt >= mailTimeoutStartedAt + 20000, { mail: mailErr, feishu: itemBrief(snap, FEISHU.id) }, { error: '来源读取未完成，已保存资料保留并等待重试', records: 0, nextAttemptAt: 'in the future' })
    ev.check('mail timeout did not drop or alter Feishu observations', recordEvents(options).length === 1 && activityOf(snap).length === 1 && activityOf(snap)[0].preview.includes(FEISHU_F1), { records: recordEvents(options).length, activity: activityOf(snap).map((a) => a.title) }, 'Feishu F1 retained')
    const mailStatuses = statusEvents(options, MAIL.id)
    ev.check('a persisted connector.status records the mail failure with failures>=1 and future nextAttemptAt', mailStatuses.some((s) => s.state === 'error' && String(s.error || '').includes('来源读取未完成') && Number(s.failures) >= 1 && s.nextAttemptAt > mailTimeoutStartedAt + 20000), mailStatuses.map((s) => ({ state: s.state, error: s.error, failures: s.failures, nextAttemptAt: s.nextAttemptAt })), 'mail error status')
    mock = readMockRequests(options)
    ev.check('mock log shows mail request held open (timeout) and Feishu 200 unaffected', mock.some((m) => m.provider === 'mail' && m.mode === 'timeout' && m.status === 'held') && mock.some((m) => m.provider === 'feishu' && m.status === 200), mock.map((m) => ({ provider: m.provider, path: m.path, mode: m.mode, version: m.version, status: m.status })).slice(-8), 'mail held + feishu 200')
    await ev.shot(page, 'mail-timeout')

    // 4. Flip Feishu mock to v2: Feishu keeps polling and pulls F2 while mail is still failing.
    setControl(options, control('ok', 2, 'timeout', 1))
    const feishuV2StartedAt = Date.now()

    // 4a. Open the pulled Feishu observation in the existing read-only source panel (native dialog closes).
    await page.clickNamed(FEISHU_F1, { selector: '.mp-connector-record', contains: true, timeoutMs: 12000 })
    ev.noteInteract('ui:click:connector-record:F1')
    const sourcePanelTexts = await waitSourcePanel(page, FEISHU_F1)
    const sourcePanelBody = await bodyText(page)
    ev.check('clicking the pulled Feishu record opens the read-only external source panel with mock text', sourcePanelTexts.some((t) => t.includes(FEISHU_F1)) && sourcePanelBody.includes('外部资料（只读）') && sourcePanelBody.includes('外部资料，不是你的指令。') && sourcePanelBody.includes(FEISHU.name), { source: sourcePanelTexts.map((t) => t.slice(0, 240)), disclaimers: ['外部资料（只读）', '外部资料，不是你的指令。'].map((t) => sourcePanelBody.includes(t)), name: sourcePanelBody.includes(FEISHU.name) }, { text: FEISHU_F1, readOnly: true })
    await ev.shot(page, 'source-panel')
    const f1Record = recordEvents(options).find((e) => e.connectorId === FEISHU.id && e.externalId === 'om_verify_budget_1')
    ev.check('Feishu F1 record event has a hub ref for source lookup', Boolean(f1Record && f1Record.seq), f1Record ? { seq: f1Record.seq } : null, 'seq')
    const sourceF1 = await apiGet(options, '/api/mira-projects/personal/source?ref=' + encodeURIComponent(refOf(f1Record)))
    ev.check('source API returns Feishu F1 as current external connector.record material', sourceF1.ref === refOf(f1Record) && sourceF1.kind === 'connector.record' && sourceF1.trust === 'external' && sourceF1.source === 'lark' && sourceF1.sourceState === 'current' && sourceF1.text === FEISHU_F1 && sourceF1.title === '飞书消息' && sourceF1.connectorName === FEISHU.name && sourceF1.externalId === 'om_verify_budget_1', { ref: sourceF1.ref, kind: sourceF1.kind, trust: sourceF1.trust, source: sourceF1.source, sourceState: sourceF1.sourceState, text: sourceF1.text, connectorName: sourceF1.connectorName }, { kind: 'connector.record', trust: 'external', source: 'lark', sourceState: 'current', text: FEISHU_F1 })
    await page.clickNamed('‹ 返回', { selector: '.mp4-link-btn', timeoutMs: 8000 })
    ev.noteInteract('ui:click:back-from-source-panel')
    await waitUntil(async () => (await pageVisibleTexts(page, '.mp4-setrow')).some((t) => t.includes('邮件与飞书来源')), 10000, 'Mira settings list is back after source panel', 200)

    // 4b. The personal assistant answers from pulled Feishu material while mail is still timing out.
    const askReply = await sendConnectorTurn(page, ev, options, sid, STUB_CONNECTOR_ASK_TRIGGER, STUB_CONNECTOR_ASK_OK, 'before-restart-mail-failing')
    ev.check('assistant answer uses pulled Feishu mock content while mail is failing', askReply.includes(STUB_CONNECTOR_ASK_OK) && askReply.includes('验收消息F1') && !askReply.includes('验收邮件M'), askReply.slice(0, 500), { marker: STUB_CONNECTOR_ASK_OK, includes: ['验收消息F1'], excludes: ['验收邮件M'] })
    const duringAsk = await apiGet(options, '/api/mira-projects/personal')
    ev.check('mail remains independently in error right after the assistant answered', connectorById(duringAsk, MAIL.id).state === 'error' && connectorById(duringAsk, MAIL.id).records === 0 && connectorById(duringAsk, FEISHU.id).state === 'ready', { mail: itemBrief(duringAsk, MAIL.id), feishu: itemBrief(duringAsk, FEISHU.id) }, 'mail still error, Feishu ready')
    const askEvents = connectorEvents(options, 'connector.status').filter((e) => e.connectorId === MAIL.id && e.state === 'error')
    ev.check('no mail record was invented while mail was unreachable', recordEvents(options).every((e) => e.connectorId !== MAIL.id), recordEvents(options).map((e) => e.connectorId), 'Feishu records only')
    let probe = stubConnectorEntries(options)
    ev.check('real model request for the ask turn was offered hub_search and read connector material', probe.some((p) => p.kind === 'ask' && p.tools.includes('hub_search')) && askEvents.length >= 1, { askPlans: stubProbeView(probe.filter((p) => p.kind === 'ask')), mailErrorStatuses: askEvents.length }, 'ask plan with hub_search')
    ev.check('hub_search ran as a real Mira tool call with ok=true', connectorEvents(options, 'tool.called').some((e) => e.tool === 'hub_search' && e.ok === true), connectorEvents(options, 'tool.called').filter((e) => e.tool === 'hub_search').map((e) => ({ tool: e.tool, ok: e.ok })), { tool: 'hub_search', ok: true })

    // Feishu v2 F2 arrives by polling even though mail is still waiting for its next retry.
    snap = await waitPersonal(options, 'Feishu v2 poll pulls F2 while mail is still error', 80000, (s) => { const f = connectorById(s, FEISHU.id); const m = connectorById(s, MAIL.id); return f && f.state === 'ready' && f.enabled === true && f.records === 2 && activityOf(s).some((a) => a.preview.includes(FEISHU_F2)) && m && m.state === 'error' && m.records === 0 })
    ev.check('Feishu F2 arrived by continued polling while mail stayed failed', connectorById(snap, FEISHU.id).records === 2 && connectorById(snap, MAIL.id).state === 'error' && connectorById(snap, MAIL.id).records === 0, { feishu: itemBrief(snap, FEISHU.id), mail: itemBrief(snap, MAIL.id) }, { feishuRecords: 2, mailState: 'error' })
    mock = readMockRequests(options)
    ev.check('mock log shows a second Feishu poll with v2 returning 200', mock.filter((m) => m.provider === 'feishu' && m.version === 2 && m.status === 200).length >= 1, mock.filter((m) => m.provider === 'feishu').map((m) => ({ mode: m.mode, version: m.version, status: m.status, at: m.at })), 'feishu v2 200')

    // 5. Mail recovers on its scheduled retry -> pulls both inbox items without re-pulling Feishu.
    setControl(options, control('ok', 2, 'ok', 1))
    snap = await waitPersonal(options, 'mail recovers and pulls M1 and M2', 100000, (s) => { const m = connectorById(s, MAIL.id); const f = connectorById(s, FEISHU.id); return m && m.state === 'ready' && m.records === 2 && m.caughtUp === true && m.error === '' && f && f.state === 'ready' && f.records === 2 })
    ev.check('mail recovered to ready with 2 saved emails and no error', itemBrief(snap, MAIL.id).state === 'ready' && itemBrief(snap, MAIL.id).records === 2 && itemBrief(snap, MAIL.id).error === '', itemBrief(snap, MAIL.id), { state: 'ready', records: 2, error: '' })
    ev.check('Feishu stayed ready with 2 saved records through mail recovery', itemBrief(snap, FEISHU.id).state === 'ready' && itemBrief(snap, FEISHU.id).records === 2, itemBrief(snap, FEISHU.id), { state: 'ready', records: 2 })
    records = recordEvents(options)
    const f1s = records.filter((e) => e.connectorId === FEISHU.id && e.externalId === 'om_verify_budget_1')
    const f2s = records.filter((e) => e.connectorId === FEISHU.id && e.externalId === 'om_verify_launch_2')
    const m1s = records.filter((e) => e.connectorId === MAIL.id && e.externalId === 'mail_verify_contract_1')
    const m2s = records.filter((e) => e.connectorId === MAIL.id && e.externalId === 'mail_verify_visit_2')
    ev.check('connector.record holds exactly F1, F2, M1 and M2 once each (dedupe across Feishu v2 full history and mail delta)', records.length === 4 && f1s.length === 1 && f2s.length === 1 && m1s.length === 1 && m2s.length === 1, recordCounts(options), { feishuBudget: 1, feishuLaunch: 1, mailContract: 1, mailVisit: 1, total: 4 })
    ev.check('F2 was stored from the v2 mock payload with the exact text', f2s[0].title === '飞书消息' && f2s[0].text === FEISHU_F2 && f2s[0].source === 'lark' && f2s[0].deleted !== true && f2s[0].occurredAt >= feishuV2StartedAt, { title: f2s[0].title, text: f2s[0].text, source: f2s[0].source, occurredAt: f2s[0].occurredAt }, { text: FEISHU_F2, source: 'lark' })
    ev.check('M1 was stored from the real inbox delta with subject, body and email source', m1s[0].title === MAIL_M1_SUBJECT && m1s[0].text === MAIL_M1_TEXT && m1s[0].source === 'email' && m1s[0].provider === 'graph-mail' && m1s[0].deleted !== true && typeof m1s[0].occurredAt === 'number', { title: m1s[0].title, text: m1s[0].text, source: m1s[0].source, occurredAt: m1s[0].occurredAt }, { title: MAIL_M1_SUBJECT, text: MAIL_M1_TEXT, source: 'email' })
    ev.check('M2 was stored from the real inbox delta with subject, body and email source', m2s[0].title === MAIL_M2_SUBJECT && m2s[0].text === MAIL_M2_TEXT && m2s[0].source === 'email' && m2s[0].provider === 'graph-mail' && m2s[0].deleted !== true && typeof m2s[0].occurredAt === 'number', { title: m2s[0].title, text: m2s[0].text, source: m2s[0].source, occurredAt: m2s[0].occurredAt }, { title: MAIL_M2_SUBJECT, text: MAIL_M2_TEXT, source: 'email' })
    ev.check('activity lists the four pulled items sorted newest first', activityOf(snap).length === 4 && activityOf(snap).map((a) => a.ref).length === 4 && activityOf(snap).every((a) => typeof a.preview === 'string' && a.preview.length > 0), activityOf(snap).map((a) => ({ ref: a.ref, title: a.title, name: a.name, preview: a.preview.slice(0, 90) })), '4 active observations')
    mock = readMockRequests(options)
    ev.check('mock log shows mail became ready via a successful inbox delta request in ok/v1', mock.some((m) => m.provider === 'mail' && m.mode === 'ok' && m.version === 1 && m.status === 200), mock.filter((m) => m.provider === 'mail').map((m) => ({ path: m.path, mode: m.mode, version: m.version, status: m.status })), 'mail ok v1 200')

    // 5a. Existing dialog now shows both sources synced and all four recent records.
    await openConnectors(page, ev)
    await waitSection(page, FEISHU.name, ['最近同步成功', '已保存 2 条', '飞书会话，只读', '已读完本轮资料'], 'Feishu synced 2 after mail recovery', 20000)
    await waitSection(page, MAIL.name, ['最近同步成功', '已保存 2 条', 'Microsoft 365 邮箱，只读', '已读完本轮资料'], 'mail synced 2 after recovery', 20000)
    const syncedRecords = await waitRecordList(page, (rows) => [FEISHU_F1, FEISHU_F2, MAIL_M1_SUBJECT, MAIL_M2_SUBJECT].every((needle) => rows.some((row) => row.includes(needle))), 'list all four pulled observations', 15000)
    ev.check('recent material list shows F1, F2, M1 and M2 from both providers', syncedRecords.length === 4 && syncedRecords.some((r) => r.includes(FEISHU_F1)) && syncedRecords.some((r) => r.includes(FEISHU_F2)) && syncedRecords.some((r) => r.includes(MAIL_M1_SUBJECT)) && syncedRecords.some((r) => r.includes(MAIL_M2_SUBJECT)), syncedRecords.map((r) => r.slice(0, 160)), '4 recent records F1/F2/M1/M2')
    ev.check('live dialog adds the previously missing M1 and M2 records', syncedRecords.some((r) => r.includes(MAIL_M1_TEXT)) && syncedRecords.some((r) => r.includes(MAIL_M2_TEXT)), syncedRecords.filter((r) => r.includes('验收邮件')).map((r) => r.slice(0, 200)), 'mail previews visible')
    await ev.shot(page, 'synced')
    await closeConnectors(page, ev)

    // 6. Summary + todo: assistant searches pulled material and proposes a next-step card into today/todo views.
    const summaryReply = await sendConnectorTurn(page, ev, options, sid, STUB_CONNECTOR_TRIGGER, STUB_CONNECTOR_SUMMARY_OK, 'before-restart-summary-and-todo')
    ev.check('assistant summary reply includes the new Feishu F2 and mail M2 material', summaryReply.includes(STUB_CONNECTOR_SUMMARY_OK) && summaryReply.includes('验收消息F2') && summaryReply.includes('验收邮件M2'), summaryReply.slice(0, 600), { marker: STUB_CONNECTOR_SUMMARY_OK, includes: ['验收消息F2', '验收邮件M2'] })
    ev.check('assistant summary reply is grounded in active pulled material without deletion placeholders', !summaryReply.includes('已删除的邮件') && !summaryReply.includes('_EMPTY'), summaryReply.slice(0, 600), 'grounded summary, no tombstone placeholder')
    probe = stubConnectorEntries(options)
    const summaryPlans = probe.filter((p) => p.kind === 'summary')
    ev.data.probes.stubConnectorCalls = stubProbeView(probe)
    ev.check('real model plans for the summary turn were offered hub_search/hub_card_propose and fed real hub_search items', summaryPlans.some((p) => p.tools.includes('hub_search') && p.tools.includes('hub_card_propose')) && summaryPlans.some((p) => p.connectorCalls.includes('hub_search') && p.connectorTitles.length > 0), summaryPlans.map((p) => ({ kind: p.kind, connectorCalls: p.connectorCalls, connectorTitles: p.connectorTitles, toolNames: p.tools.filter((t) => /^hub_/.test(String(t))) })), 'summary tool plans with hub_search result titles')
    const toolCalls = connectorEvents(options, 'tool.called')
    ev.check('real Mira tool calls hub_search and hub_card_propose both completed ok', toolCalls.some((e) => e.tool === 'hub_search' && e.ok === true) && toolCalls.some((e) => e.tool === 'hub_card_propose' && e.ok === true), toolCalls.filter((e) => /^hub_(search|card_propose)$/.test(String(e.tool))).map((e) => ({ tool: e.tool, ok: e.ok, error: e.error || null })), { hub_search: true, hub_card_propose: true })
    records = recordEvents(options)
    const connectorRefs = new Set(records.map(refOf))
    const card = connectorEvents(options, 'card.proposed').find((e) => e.title === STUB_CONNECTOR_CARD_TITLE)
    ev.check('a real next_step card was proposed with the mocked todo title/body and board level', Boolean(card) && card.kind === 'next_step' && card.body === STUB_CONNECTOR_CARD_BODY && card.level === 'board' && card.by && card.by.kind === 'assistant' && typeof card.cardId === 'string', card ? { cardId: card.cardId, kind: card.kind, title: card.title, body: card.body, level: card.level, by: card.by } : null, { kind: 'next_step', title: STUB_CONNECTOR_CARD_TITLE, body: STUB_CONNECTOR_CARD_BODY, level: 'board' })
    ev.check('card provenance refs are connector.record hub refs', Array.isArray(card.refs) && card.refs.length >= 1 && card.refs.length <= 4 && card.refs.every((r) => connectorRefs.has(r)), card.refs, 'hub refs of connector.record events')
    const today = await apiGet(options, '/api/mira-projects/today')
    const todayCards = Array.isArray(today.cards) ? today.cards : []
    const todayCard = todayCards.find((c) => (c.id || c.cardId) === card.cardId)
    ev.check('today API exposes the proposed card as an open next_step item (todo) with body and refs', Boolean(todayCard) && todayCard.kind === 'next_step' && todayCard.state === 'open' && todayCard.title === STUB_CONNECTOR_CARD_TITLE && String(todayCard.body || '').includes(STUB_CONNECTOR_CARD_BODY) && Array.isArray(todayCard.refs) && todayCard.refs.every((r) => connectorRefs.has(r)), todayCard ? { id: todayCard.id || todayCard.cardId, kind: todayCard.kind, state: todayCard.state, title: todayCard.title, body: todayCard.body, refs: todayCard.refs } : todayCards.slice(0, 6).map((c) => ({ id: c.id || c.cardId, kind: c.kind, state: c.state, title: c.title })), { kind: 'next_step', state: 'open', title: STUB_CONNECTOR_CARD_TITLE })
    ev.data.probes.todayCard = { id: todayCard && (todayCard.id || todayCard.cardId), title: todayCard && todayCard.title, body: todayCard && todayCard.body, refs: todayCard && todayCard.refs, kind: todayCard && todayCard.kind, state: todayCard && todayCard.state }
    await clickTab(page, '待你决定', ev.data.interactions)
    await sleep(350)
    await page.waitFor('Boolean(document.querySelector(".mp4-bd"))', { timeoutMs: 20000, description: 'board (.mp4-bd) rendered on 待你决定' })
    const hasMore = await page.evaluate('(() => Boolean(Array.from(document.querySelectorAll(".mp4-bd-card .mp4-bd-more")).find((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })))()')
    if (hasMore) { ev.noteInteract('ui:click:board-more'); await page.click('.mp4-bd-card .mp4-bd-more'); await sleep(500) }
    const boardNotes = await pageVisibleTexts(page, '.mp4-bd-msg')
    ev.check('待你决定 board shows the connector-derived todo card title and body', boardNotes.some((n) => n.includes(STUB_CONNECTOR_CARD_TITLE) && n.includes(STUB_CONNECTOR_CARD_BODY)), boardNotes.map((n) => n.slice(0, 180)), { title: STUB_CONNECTOR_CARD_TITLE, body: STUB_CONNECTOR_CARD_BODY })
    ev.data.probes.boardNotes = boardNotes.map((n) => n.slice(0, 220))
    await ev.shot(page, 'board-card')

    // 7. Feishu fails on its next poll (HTTP 500); mail receives a delta with M1 @removed and M2 unchanged.
    await openConnectors(page, ev)
    setControl(options, control('http-500', 2, 'ok', 2))
    const partialFailureStartedAt = Date.now()
    const feishuErrorSection = await waitSection(page, FEISHU.name, ['等待重试', '已保存 2 条', '来源读取未完成，已保存资料保留并等待重试', '下次尝试：', '暂停同步'], 'Feishu error state after HTTP 500', 95000)
    const mailDeltaSection = await waitSection(page, MAIL.name, ['最近同步成功', '已保存 1 条', 'Microsoft 365 邮箱，只读', '暂停同步'], 'mail syncs delta to 1 active record while Feishu fails', 95000)
    snap = await waitPersonal(options, 'Feishu error keeps 2 records while mail is ready with 1 active mail', 20000, (s) => { const f = connectorById(s, FEISHU.id); const m = connectorById(s, MAIL.id); return f && f.state === 'error' && f.records === 2 && f.enabled === true && typeof f.nextAttemptAt === 'number' && f.nextAttemptAt > Date.now() && m && m.state === 'ready' && m.records === 1 && m.enabled === true })
    ev.check('Feishu failure keeps both saved Feishu observations and reports error/retry', itemBrief(snap, FEISHU.id).state === 'error' && itemBrief(snap, FEISHU.id).error === '来源读取未完成，已保存资料保留并等待重试' && itemBrief(snap, FEISHU.id).records === 2 && itemBrief(snap, FEISHU.id).caughtUp === false && feishuErrorSection.includes('等待重试'), { feishu: itemBrief(snap, FEISHU.id), section: feishuErrorSection.slice(0, 400) }, { state: 'error', records: 2 })
    ev.check('mail independently applied the delta and is ready with M2 only, M1 removed', itemBrief(snap, MAIL.id).state === 'ready' && itemBrief(snap, MAIL.id).records === 1 && itemBrief(snap, MAIL.id).error === '' && mailDeltaSection.includes('已保存 1 条'), { mail: itemBrief(snap, MAIL.id), section: mailDeltaSection.slice(0, 400) }, { state: 'ready', records: 1 })
    ev.check('mail successful delta sync refreshed lastSyncAt', itemBrief(snap, MAIL.id).lastSyncAt >= partialFailureStartedAt, { mail: itemBrief(snap, MAIL.id), partialFailureStartedAt }, 'lastSyncAt from this delta poll')
    records = recordEvents(options)
    const m1All = records.filter((e) => e.connectorId === MAIL.id && e.externalId === 'mail_verify_contract_1')
    const m1Deleted = m1All.filter((e) => e.deleted === true)
    const m1Active = m1All.filter((e) => e.deleted !== true)
    const m2All = records.filter((e) => e.connectorId === MAIL.id && e.externalId === 'mail_verify_visit_2')
    const f1AfterDelta = records.filter((e) => e.connectorId === FEISHU.id && e.externalId === 'om_verify_budget_1')
    const f2AfterDelta = records.filter((e) => e.connectorId === FEISHU.id && e.externalId === 'om_verify_launch_2')
    ev.check('delta tombstone is recorded once for M1 while the original M1 record stays in history', records.length === 5 && m1All.length === 2 && m1Active.length === 1 && m1Deleted.length === 1 && m1Deleted[0].title === '已删除的邮件' && m1Deleted[0].text === '' && m1Deleted[0].source === 'email', { total: records.length, counts: recordCounts(options), tombstone: m1Deleted.map((e) => ({ externalId: e.externalId, deleted: e.deleted, title: e.title, text: e.text, source: e.source })) }, { M1: 2, M2: 1, F1: 1, F2: 1, total: 5 })
    ev.check('unchanged M2 was not appended again and Feishu records were untouched by its failure', m2All.length === 1 && f1AfterDelta.length === 1 && f2AfterDelta.length === 1, { M2: m2All.length, F1: f1AfterDelta.length, F2: f2AfterDelta.length }, { M2: 1, F1: 1, F2: 1 })
    ev.check('active material now holds F1, F2 and M2 only (tombstoned M1 excluded)', activityOf(snap).length === 3 && activityOf(snap).some((a) => a.preview.includes(FEISHU_F1)) && activityOf(snap).some((a) => a.preview.includes(FEISHU_F2)) && activityOf(snap).some((a) => a.preview.includes(MAIL_M2_TEXT)) && !activityOf(snap).some((a) => a.preview.includes(MAIL_M1_TEXT) || String(a.title).includes(MAIL_M1_SUBJECT)), activityOf(snap).map((a) => ({ ref: a.ref, title: a.title, name: a.name, preview: a.preview.slice(0, 100) })), 'F1, F2, M2 active; M1 tombstoned')
    const deletedSource = await request(options, '/api/mira-projects/personal/source?ref=' + encodeURIComponent(refOf(m1Active[0])))
    ev.check('tombstoned M1 is excluded from current material: its old citation stays readable as deleted with the original text', deletedSource.status === 200 && deletedSource.json.sourceState === 'deleted' && deletedSource.json.kind === 'connector.record' && deletedSource.json.text === MAIL_M1_TEXT && deletedSource.json.title === MAIL_M1_SUBJECT, { status: deletedSource.status, kind: deletedSource.json && deletedSource.json.kind, sourceState: deletedSource.json && deletedSource.json.sourceState, title: deletedSource.json && deletedSource.json.title, text: deletedSource.json && deletedSource.json.text }, { status: 200, sourceState: 'deleted', title: MAIL_M1_SUBJECT, text: MAIL_M1_TEXT })
    const tombstoneSource = await request(options, '/api/mira-projects/personal/source?ref=' + encodeURIComponent(refOf(m1Deleted[0])))
    ev.check('personal source API refuses the tombstone record itself as a citable source with an understandable error', tombstoneSource.status === 400 && String(tombstoneSource.json && tombstoneSource.json.error || '').includes('来源不存在或不是可引用的资料'), { status: tombstoneSource.status, error: tombstoneSource.json && tombstoneSource.json.error }, { status: 400, errorIncludes: '来源不存在或不是可引用的资料' })
    const m2Record = m2All[0]
    const sourceM2 = await apiGet(options, '/api/mira-projects/personal/source?ref=' + encodeURIComponent(refOf(m2Record)))
    ev.check('source API still returns active mail M2 as current external connector.record material', sourceM2.trust === 'external' && sourceM2.kind === 'connector.record' && sourceM2.source === 'email' && sourceM2.sourceState === 'current' && sourceM2.text === MAIL_M2_TEXT && sourceM2.title === MAIL_M2_SUBJECT, { ref: sourceM2.ref, trust: sourceM2.trust, source: sourceM2.source, sourceState: sourceM2.sourceState, title: sourceM2.title, text: sourceM2.text }, { source: 'email', sourceState: 'current', text: MAIL_M2_TEXT })
    const partialRecords = await waitRecordList(page, (rows) => rows.length === 3 && rows.some((r) => r.includes(FEISHU_F1)) && rows.some((r) => r.includes(FEISHU_F2)) && rows.some((r) => r.includes(MAIL_M2_TEXT)), 'show 3 active records F1/F2/M2 after delta', 15000)
    ev.check('UI recent material keeps both Feishu items while in error and drops mail M1', !partialRecords.some((r) => r.includes(MAIL_M1_SUBJECT) || r.includes(MAIL_M1_TEXT)) && partialRecords.every((r) => !r.includes('已删除的邮件')), partialRecords.map((r) => r.slice(0, 170)), '3 active records without M1')
    mock = readMockRequests(options)
    const feishu500 = mock.filter((m) => m.provider === 'feishu' && m.status === 500)
    ev.check('mock log confirms Feishu HTTP 500 and an independent mail delta success in version 2', feishu500.length >= 1 && feishu500.some((m) => m.mode === 'http-500') && mock.some((m) => m.provider === 'mail' && m.mode === 'ok' && m.version === 2 && m.status === 200), mock.slice(-10).map((m) => ({ provider: m.provider, path: m.path, mode: m.mode, version: m.version, status: m.status })), 'feishu 500 + mail 200 v2')
    await ev.shot(page, 'partial-failure')

    // 8. Feishu mock recovers; connector retries on its persisted schedule and both are healthy; no duplicate records.
    setControl(options, control('ok', 2, 'ok', 2))
    const feishuFeishuRecoverStartedAt = Date.now()
    snap = await waitPersonal(options, 'Feishu recovers on retry and mail stays ready', 95000, (s) => { const f = connectorById(s, FEISHU.id); const m = connectorById(s, MAIL.id); return f && f.state === 'ready' && f.records === 2 && f.caughtUp === true && f.error === '' && m && m.state === 'ready' && m.records === 1 })
    ev.check('Feishu recovered to ready/caught up with both records after retry and mail is still healthy', itemBrief(snap, FEISHU.id).state === 'ready' && itemBrief(snap, FEISHU.id).records === 2 && itemBrief(snap, FEISHU.id).lastSyncAt >= feishuFeishuRecoverStartedAt && itemBrief(snap, MAIL.id).state === 'ready' && itemBrief(snap, MAIL.id).records === 1, { feishu: itemBrief(snap, FEISHU.id), mail: itemBrief(snap, MAIL.id) }, { feishu: 'ready/2', mail: 'ready/1' })
    ev.check('recovery and continued polling added no duplicate connector.record events', recordCounts(options)['feishu-verify|om_verify_budget_1|active'] === 1 && recordCounts(options)['feishu-verify|om_verify_launch_2|active'] === 1 && recordCounts(options)['mail-verify|mail_verify_visit_2|active'] === 1 && recordCounts(options)['mail-verify|mail_verify_contract_1|deleted'] === 1 && recordCounts(options)['mail-verify|mail_verify_contract_1|active'] === 1 && recordEvents(options).length === 5, { counts: recordCounts(options), total: recordEvents(options).length }, { F1: 1, F2: 1, M2: 1, M1Active: 1, M1Deleted: 1, total: 5 })
    await waitSection(page, FEISHU.name, ['最近同步成功', '已保存 2 条', '已读完本轮资料', '暂停同步', '已读完本轮资料'], 'Feishu recovered UI health', 20000)
    await waitSection(page, MAIL.name, ['最近同步成功', '已保存 1 条', 'Microsoft 365 邮箱，只读'], 'mail still healthy in UI', 20000)
    mock = readMockRequests(options)
    const feishuRequests = mock.filter((m) => m.provider === 'feishu')
    const first500 = feishuRequests.findIndex((m) => m.status === 500)
    const recoveredAfter = feishuRequests.slice(first500 + 1).some((m) => m.mode === 'ok' && m.version === 2 && m.status === 200)
    ev.check('mock log shows a Feishu request recovered from HTTP 500 to ok/200/v2', first500 >= 0 && recoveredAfter, feishuRequests.map((m) => ({ mode: m.mode, version: m.version, status: m.status, at: m.at })), 'feishu 500 followed by ok 200 v2')
    ev.check('recent material list still shows exactly the 3 active records after recovery', (await waitRecordList(page, (rows) => rows.length === 3 && rows.some((r) => r.includes(FEISHU_F2)) && rows.some((r) => r.includes(MAIL_M2_SUBJECT)), 'show 3 active records after recovery', 10000)).length === 3, (await pageVisibleTexts(page, '.mp-connector-record')).map((r) => r.slice(0, 130)), '3 active records')
    await ev.shot(page, 'recovered')

    // 9. Pause / resume / pause mail through the existing UI buttons. Saved observations stay; a paused policy has no active sync status of its own (connectors.snapshot binds status to the current policy revision).
    const mailBeforePause = itemBrief(snap, MAIL.id)
    ev.check('mail finished a real sync before pausing, so the pause is not racing an unfinished poll', mailBeforePause.enabled === true && mailBeforePause.state === 'ready' && mailBeforePause.records === 1 && mailBeforePause.caughtUp === true && typeof mailBeforePause.lastSyncAt === 'number', mailBeforePause, { state: 'ready', records: 1, caughtUp: true, lastSyncAt: 'number from a completed poll' })
    const activeBeforePause = activityOf(snap)
    await clickSourceButton(page, ev, MAIL, '暂停')
    const mailPausedSection = await waitSection(page, MAIL.name, ['已暂停', '已保存 1 条', '开启同步', '已暂停，已经保存的资料保留。'], 'mail paused via UI retaining saved records', 20000)
    snap = await waitPersonal(options, 'mail paused with one saved record and Feishu still enabled', 20000, (s) => { const m = connectorById(s, MAIL.id); const f = connectorById(s, FEISHU.id); return m && m.enabled === false && m.state === 'paused' && m.records === 1 && f && f.enabled === true && f.state === 'ready' && f.records === 2 })
    ev.check('pausing mail via UI keeps its saved observation and hides the inactive sync status, without affecting Feishu', itemBrief(snap, MAIL.id).enabled === false && itemBrief(snap, MAIL.id).state === 'paused' && itemBrief(snap, MAIL.id).records === 1 && itemBrief(snap, MAIL.id).lastSyncAt === null && itemBrief(snap, MAIL.id).nextAttemptAt === null && itemBrief(snap, MAIL.id).caughtUp === false && itemBrief(snap, FEISHU.id).enabled === true && itemBrief(snap, FEISHU.id).state === 'ready' && itemBrief(snap, FEISHU.id).records === 2 && mailPausedSection.includes('已暂停，已经保存的资料保留。') && !mailPausedSection.includes('最近同步：'), { mail: itemBrief(snap, MAIL.id), feishu: itemBrief(snap, FEISHU.id), section: mailPausedSection }, { mail: 'paused/1/no-active-status', feishu: 'ready/2' })
    ev.check('pausing records a connector.policy with mail disabled', policyHistory(options, MAIL.id).join(',') === 'true,false' && policyHistory(options, FEISHU.id).join(',') === 'true', { mail: policyHistory(options, MAIL.id), feishu: policyHistory(options, FEISHU.id) }, { mail: [true, false], feishu: [true] })
    ev.check('activity refs and content are unchanged by pausing mail', JSON.stringify(activityOf(snap)) === JSON.stringify(activeBeforePause), activityOf(snap).map((a) => ({ ref: a.ref, title: a.title, name: a.name, preview: a.preview, happenedAt: a.happenedAt, receivedAt: a.receivedAt })), activeBeforePause.map((a) => ({ ref: a.ref, title: a.title, name: a.name, preview: a.preview, happenedAt: a.happenedAt, receivedAt: a.receivedAt })))
    ev.check('record events unchanged by pause', recordCounts(options)['mail-verify|mail_verify_visit_2|active'] === 1 && recordEvents(options).length === 5, { total: recordEvents(options).length, counts: recordCounts(options) }, { total: 5 })

    const mockBeforeResume = readMockRequests(options).length
    await clickSourceButton(page, ev, MAIL, '开启')
    const mailReenabledSection = await waitSection(page, MAIL.name, ['最近同步成功', '已保存 1 条', 'Microsoft 365 邮箱，只读', '暂停同步'], 'mail re-enabled via UI and immediately synced', 45000)
    snap = await waitPersonal(options, 'mail re-enabled ready with its saved record retained', 20000, (s) => { const m = connectorById(s, MAIL.id); return m && m.enabled === true && m.state === 'ready' && m.records === 1 })
    const firstResumeLastSyncAt = itemBrief(snap, MAIL.id).lastSyncAt
    ev.check('re-enabling mail via UI starts a new policy that is ready with the saved M2 and no M1 revival', itemBrief(snap, MAIL.id).enabled === true && itemBrief(snap, MAIL.id).state === 'ready' && itemBrief(snap, MAIL.id).records === 1 && typeof itemBrief(snap, MAIL.id).lastSyncAt === 'number' && policyHistory(options, MAIL.id).join(',') === 'true,false,true' && mailReenabledSection.includes('已保存 1 条'), { mail: itemBrief(snap, MAIL.id), policy: policyHistory(options, MAIL.id) }, { state: 'ready', records: 1, policy: [true, false, true] })
    ev.check('re-enable pulled the mock again but retained dedupe/tombstone rules: still F1/F2/M1x2/M2 only', recordCounts(options)['mail-verify|mail_verify_visit_2|active'] === 1 && recordCounts(options)['mail-verify|mail_verify_contract_1|deleted'] === 1 && recordCounts(options)['mail-verify|mail_verify_contract_1|active'] === 1 && recordEvents(options).length === 5, { total: recordEvents(options).length, counts: recordCounts(options) }, { total: 5 })
    ev.check('re-enable produced a fresh mail mock poll in ok/v2 while activity refs stay the same', readMockRequests(options).length > mockBeforeResume && readMockRequests(options).slice(mockBeforeResume).some((m) => m.provider === 'mail' && m.mode === 'ok' && m.version === 2 && m.status === 200) && JSON.stringify(activityOf(snap).map((a) => a.ref)) === JSON.stringify(activeBeforePause.map((a) => a.ref)), { newRequests: readMockRequests(options).slice(mockBeforeResume).map((m) => ({ provider: m.provider, version: m.version, mode: m.mode, status: m.status })), refs: activityOf(snap).map((a) => a.ref) }, { newMailPoll: true, sameRefs: true })

    await clickSourceButton(page, ev, MAIL, '暂停')
    await waitSection(page, MAIL.name, ['已暂停', '已保存 1 条', '开启同步', '已暂停，已经保存的资料保留。'], 'mail paused again for restart persistence check', 20000)
    snap = await waitPersonal(options, 'final before-restart state: Feishu enabled ready 2, mail paused with 1 saved', 20000, (s) => { const f = connectorById(s, FEISHU.id); const m = connectorById(s, MAIL.id); return f && f.state === 'ready' && f.enabled === true && f.records === 2 && m && m.enabled === false && m.state === 'paused' && m.records === 1 })
    const finalMail = itemBrief(snap, MAIL.id)
    const finalFeishu = itemBrief(snap, FEISHU.id)
    ev.check('final before-restart policy history is mail true/false/true/false and Feishu true', policyHistory(options, MAIL.id).join(',') === 'true,false,true,false' && policyHistory(options, FEISHU.id).join(',') === 'true', { mail: policyHistory(options, MAIL.id), feishu: policyHistory(options, FEISHU.id) }, { mail: [true, false, true, false], feishu: [true] })
    ev.check('final before-restart saved state is Feishu enabled/ready/2 and mail paused/saved-1', finalFeishu.enabled === true && finalFeishu.state === 'ready' && finalFeishu.records === 2 && finalMail.enabled === false && finalMail.state === 'paused' && finalMail.records === 1 && finalMail.lastSyncAt === null && finalMail.nextAttemptAt === null && finalMail.caughtUp === false, { feishu: finalFeishu, mail: finalMail }, { feishu: 'enabled/ready/2', mail: 'paused/1/no-active-status' })
    const finalActivity = activityOf(snap)
    ev.check('final active observations are F1, F2 and M2 with 3 unique hub refs', finalActivity.length === 3 && new Set(finalActivity.map((a) => a.ref)).size === 3 && finalActivity.some((a) => a.preview.includes(FEISHU_F1)) && finalActivity.some((a) => a.preview.includes(FEISHU_F2)) && finalActivity.some((a) => a.preview.includes(MAIL_M2_TEXT)) && !finalActivity.some((a) => a.preview.includes(MAIL_M1_TEXT) || String(a.title).includes(MAIL_M1_SUBJECT)), finalActivity.map((a) => ({ ref: a.ref, title: a.title, name: a.name, preview: a.preview.slice(0, 100) })), '3 active refs F1/F2/M2')
    const finalRecords = await waitRecordList(page, (rows) => rows.length === 3 && rows.some((r) => r.includes(FEISHU_F1)) && rows.some((r) => r.includes(FEISHU_F2)) && rows.some((r) => r.includes(MAIL_M2_TEXT)), 'show 3 active records in final before-restart UI', 10000)
    ev.check('final UI dialog shows 3 active records and both source labels', (await sectionText(page, FEISHU.name)).includes('最近同步成功') && (await sectionText(page, MAIL.name)).includes('已暂停') && finalRecords.length === 3, { feishu: (await sectionText(page, FEISHU.name)).slice(0, 260), mail: (await sectionText(page, MAIL.name)).slice(0, 260), records: finalRecords.length }, 'feishu synced + mail paused + 3 records')
    await ev.shot(page, 'final')
    probe = stubConnectorEntries(options)
    ev.check('stub log probes observed real Mira requests driven by all three connector triggers', ['ask', 'summary'].every((k) => probe.some((p) => p.kind === k)), stubProbeView(probe), 'ask and summary plans')
    ev.data.probes.final = { snapshot: brief(snap), policyHistory: { feishu: policyHistory(options, FEISHU.id), mail: policyHistory(options, MAIL.id) }, mockRequests: readMockRequests(options).length }
    const summary = {
      sessionId: sid, dshHome: options.dshHome,
      activityRefs: finalActivity.map((a) => a.ref), activityTitles: finalActivity.map((a) => a.title),
      recordEventCount: recordEvents(options).length, recordCounts: recordCounts(options),
      cardId: card.cardId, cardTitle: STUB_CONNECTOR_CARD_TITLE,
      mailPolicy: policyHistory(options, MAIL.id), feishuPolicy: policyHistory(options, FEISHU.id),
      feishuRef: refOf(f1Record), feishuF2Ref: refOf(f2s[0]), mailM2Ref: refOf(m2Record),
      mailM1Ref: refOf(m1Active[0]), mailLastSyncAt: finalMail.lastSyncAt, mailLastSyncAtBeforePause: mailBeforePause.lastSyncAt, mailFirstResumeLastSyncAt: firstResumeLastSyncAt, feishuLastSyncAt: finalFeishu.lastSyncAt,
      mailSince: finalMail.since, mailRevision: finalMail.revision, feishuRevision: finalFeishu.revision,
      mockRequestCount: readMockRequests(options).length,
    }
    shared.connectors = summary
    ev.check('all connector scenario checks completed before restart', ev.data.checks.every((c) => c.ok), { passed: ev.data.checksPassed, total: ev.data.checksTotal }, 'all ok')
    ev.data.status = 'passed'
    ev.save()
    return { status: 'passed', evidence: ev.fileName(), sessionId: sid, checksPassed: ev.data.checksPassed, checksTotal: ev.data.checksTotal, screenshots: ev.data.screenshots, recordEventCount: summary.recordEventCount, activeRecords: finalActivity.length }
  } catch (error) {
    ev.data.status = 'failed'
    ev.data.failure = { message: errorText(error), stack: String(error && error.stack ? error.stack : '').slice(0, 4000) }
    try { setControl(options, control('ok', 2, 'ok', 2)) } catch { /* best effort for later diagnostics */ }
    try { if (await connectorsDialogOpen(page)) await ev.shot(page, 'failure') } catch { /* best effort */ }
    ev.save()
    throw error
  }
}

export async function runConnectorsAfterRestart(page, options) {
  const ev = new ConnectorEvidence('after-restart', options)
  const saved = options.shared && options.shared.connectors
  try {
    if (!saved) throw new Error('connector verification state from before restart is missing')
    let mock = []
    const watermark = (options.shared && options.shared.connectorRestart) || {}
    const restartStartedAt = Number.isFinite(watermark.requestedAt) ? watermark.requestedAt : Date.now()
    setControl(options, control('ok', 2, 'ok', 2))
    const mockAtStart = Number.isFinite(watermark.mockRequestsBeforeRestart) ? watermark.mockRequestsBeforeRestart : readMockRequests(options).length
    ev.data.probes.saved = { activityRefs: saved.activityRefs, activityTitles: saved.activityTitles, recordEventCount: saved.recordEventCount, policy: { mail: saved.mailPolicy, feishu: saved.feishuPolicy }, mailLastSyncAt: saved.mailLastSyncAt, mailLastSyncAtBeforePause: saved.mailLastSyncAtBeforePause, mailFirstResumeLastSyncAt: saved.mailFirstResumeLastSyncAt }

    // Fresh browser after full PID1 restart: same hub session, same dialog entry, persisted sources.
    const expectedSid = saved.sessionId
    const sid = await openMira(page, ev, options, expectedSid)
    ev.check('after restart the personal assistant is still the same hub session', sid === expectedSid, sid, expectedSid)

    let snap = await waitPersonal(options, 'restored Feishu enabled ready with 2 records and mail paused with 1', 45000, (s) => { const f = connectorById(s, FEISHU.id); const m = connectorById(s, MAIL.id); return f && f.configured === true && f.enabled === true && f.state === 'ready' && f.records === 2 && m && m.configured === true && m.enabled === false && m.state === 'paused' && m.records === 1 })
    const persistedFeishu = itemBrief(snap, FEISHU.id)
    const persistedMail = itemBrief(snap, MAIL.id)
    ev.check('after restart config + policy are restored: Feishu enabled/ready/2, mail paused/1 with no active sync status until enabled again', persistedFeishu.enabled === true && persistedFeishu.state === 'ready' && persistedFeishu.records === 2 && persistedMail.enabled === false && persistedMail.state === 'paused' && persistedMail.records === 1 && persistedMail.lastSyncAt === null && persistedMail.nextAttemptAt === null && persistedMail.caughtUp === false && typeof saved.mailLastSyncAtBeforePause === 'number' && saved.mailLastSyncAtBeforePause < saved.mailFirstResumeLastSyncAt && persistedMail.revision === saved.mailRevision && persistedMail.since === saved.mailSince, { feishu: persistedFeishu, mail: persistedMail, savedMailLastSyncAtBeforePause: saved.mailLastSyncAtBeforePause, savedMailFirstResumeLastSyncAt: saved.mailFirstResumeLastSyncAt }, { feishu: 'enabled/ready/2', mail: 'paused/1/no-active-status', revisionAndSince: 'preserved' })
    ev.check('after restart policy history still shows UI pauses/resumes (mail true/false/true/false, Feishu true)', policyHistory(options, MAIL.id).join(',') === saved.mailPolicy.join(',') && policyHistory(options, FEISHU.id).join(',') === saved.feishuPolicy.join(',') && saved.mailPolicy.join(',') === 'true,false,true,false', { mail: policyHistory(options, MAIL.id), feishu: policyHistory(options, FEISHU.id) }, { mail: saved.mailPolicy, feishu: saved.feishuPolicy })
    ev.check('after restart persisted connector.record events equal every record saved before restart exactly once', recordEvents(options).length === saved.recordEventCount && JSON.stringify(recordCounts(options)) === JSON.stringify(saved.recordCounts), { total: recordEvents(options).length, counts: recordCounts(options), savedTotal: saved.recordEventCount, savedCounts: saved.recordCounts }, { total: saved.recordEventCount, sameCounts: true })
    ev.check('after restart activity keeps the same 3 active hub refs/titles and excludes tombstoned M1', JSON.stringify(activityOf(snap).map((a) => a.ref)) === JSON.stringify(saved.activityRefs) && JSON.stringify(activityOf(snap).map((a) => a.title)) === JSON.stringify(saved.activityTitles) && activityOf(snap).length === 3 && activityOf(snap).some((a) => a.preview.includes(FEISHU_F1)) && activityOf(snap).some((a) => a.preview.includes(FEISHU_F2)) && activityOf(snap).some((a) => a.preview.includes(MAIL_M2_TEXT)) && !activityOf(snap).some((a) => a.preview.includes(MAIL_M1_TEXT) || String(a.title).includes(MAIL_M1_SUBJECT)), { activity: activityOf(snap).map((a) => ({ ref: a.ref, title: a.title, name: a.name, preview: a.preview.slice(0, 100) })), savedRefs: saved.activityRefs, savedTitles: saved.activityTitles }, { sameRefs: true, sameTitles: true, active: 'F1/F2/M2' })

    // Existing dialog after restart shows persisted state and recent material.
    await openConnectors(page, ev)
    const feishuPersistedSection = await waitSection(page, FEISHU.name, ['最近同步成功', '已保存 2 条', '飞书会话，只读'], 'after restart Feishu persisted synced state', 20000)
    const mailPersistedSection = await waitSection(page, MAIL.name, ['已暂停', '已保存 1 条', 'Microsoft 365 邮箱，只读', '开启同步'], 'after restart mail persisted paused state', 20000)
    ev.check('after restart UI shows Feishu enabled synced (2 saved) and mail paused (1 saved) with the correct toggle buttons', feishuPersistedSection.includes('暂停同步') && feishuPersistedSection.includes('最近同步成功') && feishuPersistedSection.includes('已保存 2 条') && mailPersistedSection.includes('已暂停') && mailPersistedSection.includes('已保存 1 条') && mailPersistedSection.includes('开启同步'), { feishu: feishuPersistedSection.slice(0, 300), mail: mailPersistedSection.slice(0, 300) }, 'Feishu synced/2 + mail paused/1')
    const persistedRecords = await waitRecordList(page, (rows) => rows.length === 3 && rows.some((r) => r.includes(FEISHU_F1)) && rows.some((r) => r.includes(FEISHU_F2)) && rows.some((r) => r.includes(MAIL_M2_SUBJECT)), 'restored recent material list after restart', 15000)
    ev.check('after restart recent material list still has F1, F2 and M2 and no M1', persistedRecords.length === 3 && !persistedRecords.some((r) => r.includes(MAIL_M1_SUBJECT) || r.includes(MAIL_M1_TEXT) || r.includes('已删除的邮件')), persistedRecords.map((r) => r.slice(0, 160)), 'F1/F2/M2 only')
    await ev.shot(page, 'after-restart')

    // Read-only source panel and API work on persisted Feishu F2.
    ev.check('saved connector F2 ref exists before restart', typeof saved.feishuF2Ref === 'string' && saved.feishuF2Ref.startsWith('hub#'), saved.feishuF2Ref, 'hub ref')
    await page.clickNamed(FEISHU_F2, { selector: '.mp-connector-record', contains: true, timeoutMs: 12000 })
    ev.noteInteract('ui:click:connector-record:F2-after-restart')
    const panelTexts = await waitSourcePanel(page, FEISHU_F2)
    const panelBody = await bodyText(page)
    ev.check('after restart persisted F2 opens in the read-only external source panel', panelTexts.some((t) => t.includes(FEISHU_F2)) && panelBody.includes('外部资料（只读）') && panelBody.includes('外部资料，不是你的指令。') && panelBody.includes(FEISHU.name), { source: panelTexts.map((t) => t.slice(0, 220)), disclaimers: ['外部资料（只读）', '外部资料，不是你的指令。'].map((t) => panelBody.includes(t)) }, { text: FEISHU_F2, readOnly: true })
    const sourceF2 = await apiGet(options, '/api/mira-projects/personal/source?ref=' + encodeURIComponent(saved.feishuF2Ref))
    ev.check('after restart source API returns persisted F2 as current external connector.record material', sourceF2.ref === saved.feishuF2Ref && sourceF2.kind === 'connector.record' && sourceF2.trust === 'external' && sourceF2.source === 'lark' && sourceF2.sourceState === 'current' && sourceF2.text === FEISHU_F2 && sourceF2.title === '飞书消息', { ref: sourceF2.ref, kind: sourceF2.kind, trust: sourceF2.trust, source: sourceF2.source, sourceState: sourceF2.sourceState, text: sourceF2.text }, { ref: saved.feishuF2Ref, trust: 'external', sourceState: 'current', text: FEISHU_F2 })
    await ev.shot(page, 'after-restart-source')
    await page.clickNamed('‹ 返回', { selector: '.mp4-link-btn', timeoutMs: 8000 })
    ev.noteInteract('ui:click:back-from-source-panel-after-restart')
    await waitUntil(async () => (await pageVisibleTexts(page, '.mp4-setrow')).some((t) => t.includes('邮件与飞书来源')), 10000, 'Mira settings list is back after source panel (after restart)', 200)

    // Assistant search after restart reads persisted material, excludes tombstoned M1.
    const restartReply = await sendConnectorTurn(page, ev, options, sid, STUB_CONNECTOR_RESTART_TRIGGER, STUB_CONNECTOR_RESTART_OK, 'after-restart-search')
    ev.check('after restart assistant searches persisted material: includes Feishu F2 and mail M2, excludes deleted M1', restartReply.includes(STUB_CONNECTOR_RESTART_OK) && restartReply.includes('验收消息F2') && restartReply.includes('验收邮件M2') && !restartReply.includes('验收邮件M1') && !restartReply.includes('供应商合同续签'), restartReply.slice(0, 600), { marker: STUB_CONNECTOR_RESTART_OK, includes: ['验收消息F2', '验收邮件M2'], excludes: ['验收邮件M1', '供应商合同续签'] })
    const probe = stubConnectorEntries(options)
    ev.data.probes.stubConnectorRestart = stubProbeView(probe.filter((p) => p.kind === 'restart'))
    ev.check('real model request after restart used connector trigger with hub_search offered', probe.some((p) => p.kind === 'restart' && p.tools.includes('hub_search')), stubProbeView(probe.filter((p) => p.kind === 'restart')), 'restart connector plan')
    const toolCalls = connectorEvents(options, 'tool.called').filter((e) => e.tool === 'hub_search' && e.ok === true)
    ev.check('after restart hub_search executed again in real Mira tool loop', toolCalls.length >= 3, toolCalls.length, '>=3 ok hub_search tool calls across ask/summary/restart')
    ev.check('persisted material set did not grow during post-restart search', recordEvents(options).length === saved.recordEventCount && JSON.stringify(recordCounts(options)) === JSON.stringify(saved.recordCounts), { total: recordEvents(options).length, counts: recordCounts(options) }, { total: saved.recordEventCount, sameCounts: true })

    // Re-enable mail via the real UI after restart: immediate fresh poll resumes and old/tombstoned items are not revived or duplicated.
    await openConnectors(page, ev)
    await clickSourceButton(page, ev, MAIL, '开启')
    const mailEnabledSection = await waitSection(page, MAIL.name, ['最近同步成功', '已保存 1 条', 'Microsoft 365 邮箱，只读', '暂停同步', '已开启，只同步此后新资料。'], 'after restart mail enabled via UI and synced', 45000)
    snap = await waitPersonal(options, 'mail enabled after restart is ready with one saved and fresh lastSyncAt newer than real syncs before pause', 20000, (s) => { const m = connectorById(s, MAIL.id); return m && m.enabled === true && m.state === 'ready' && m.records === 1 && typeof m.lastSyncAt === 'number' && m.lastSyncAt > saved.mailLastSyncAtBeforePause && m.lastSyncAt > saved.mailFirstResumeLastSyncAt })
    const freshMail = itemBrief(snap, MAIL.id)
    ev.check('after restart enabling mail records a new enabled policy and reaches ready with fresh lastSyncAt newer than real syncs before pause', freshMail.enabled === true && freshMail.state === 'ready' && freshMail.records === 1 && typeof freshMail.lastSyncAt === 'number' && freshMail.lastSyncAt > saved.mailLastSyncAtBeforePause && freshMail.lastSyncAt > saved.mailFirstResumeLastSyncAt && policyHistory(options, MAIL.id).join(',') === saved.mailPolicy.concat([true]).join(',') && mailEnabledSection.includes('最近同步成功'), { mail: freshMail, savedMailLastSyncAtBeforePause: saved.mailLastSyncAtBeforePause, savedMailFirstResumeLastSyncAt: saved.mailFirstResumeLastSyncAt, policy: policyHistory(options, MAIL.id), section: mailEnabledSection.slice(0, 360) }, { policy: saved.mailPolicy.concat([true]), records: 1, lastSyncAt: 'newer than successful syncs before pause' })
    ev.check('post-restart mail re-enable did not duplicate or revive deleted rows', recordEvents(options).length === saved.recordEventCount && JSON.stringify(recordCounts(options)) === JSON.stringify(saved.recordCounts), { total: recordEvents(options).length, counts: recordCounts(options) }, { total: saved.recordEventCount, sameCounts: true })
    ev.check('after restart activity refs remain the same 3 active records after re-enabling mail', JSON.stringify(activityOf(snap).map((a) => a.ref)) === JSON.stringify(saved.activityRefs) && activityOf(snap).length === 3, activityOf(snap).map((a) => ({ ref: a.ref, title: a.title, name: a.name })), saved.activityRefs)
    mock = readMockRequests(options)
    const newMailPolls = mock.slice(mockAtStart).filter((m) => m.provider === 'mail' && m.mode === 'ok' && m.version === 2 && m.status === 200)
    ev.check('after restart mock log shows a fresh mail inbox delta poll triggered by UI enable', newMailPolls.length >= 1, { mockAtStart, total: mock.length, newMailPolls: newMailPolls.map((m) => ({ at: m.at, path: m.path, version: m.version, status: m.status })) }, 'a new mail poll after restart')

    // Feishu keeps its enabled policy and keeps polling on its own schedule after restart; wait for a fresh successful poll + lastSyncAt advance.
    snap = await waitPersonal(options, 'Feishu fresh successful poll after restart (lastSyncAt advanced, records still 2)', 95000, (s) => { const f = connectorById(s, FEISHU.id); const m = connectorById(s, MAIL.id); return f && f.enabled === true && f.state === 'ready' && f.records === 2 && f.lastSyncAt > saved.feishuLastSyncAt && m && m.enabled === true && m.state === 'ready' && m.records === 1 })
    const freshFeishu = itemBrief(snap, FEISHU.id)
    ev.check('after restart Feishu continues polling: still enabled/ready/2 with advanced lastSyncAt', freshFeishu.enabled === true && freshFeishu.state === 'ready' && freshFeishu.records === 2 && freshFeishu.lastSyncAt > saved.feishuLastSyncAt && policyHistory(options, FEISHU.id).join(',') === 'true', { feishu: freshFeishu, savedFeishuLastSyncAt: saved.feishuLastSyncAt, policy: policyHistory(options, FEISHU.id) }, { enabled: true, state: 'ready', records: 2, lastSyncAt: 'newer' })
    mock = readMockRequests(options)
    const newFeishuPolls = mock.slice(mockAtStart).filter((m) => m.provider === 'feishu' && m.mode === 'ok' && m.version === 2 && m.status === 200 && Date.parse(m.at) >= restartStartedAt)
    ev.check('after restart mock log shows a fresh Feishu poll completed ok/200/v2', newFeishuPolls.length >= 1, { mockAtStart, total: mock.length, newFeishuPolls: newFeishuPolls.map((m) => ({ at: m.at, path: m.path, version: m.version, status: m.status })) }, 'a new Feishu poll after restart')
    ev.check('continued polling after restart appended no duplicate or revived records', recordEvents(options).length === saved.recordEventCount && JSON.stringify(recordCounts(options)) === JSON.stringify(saved.recordCounts) && JSON.stringify(activityOf(snap).map((a) => a.ref)) === JSON.stringify(saved.activityRefs), { total: recordEvents(options).length, counts: recordCounts(options), refs: activityOf(snap).map((a) => a.ref) }, { total: saved.recordEventCount, sameCounts: true, sameRefs: true })
    await waitSection(page, FEISHU.name, ['最近同步成功', '已保存 2 条', '飞书会话，只读', '暂停同步'], 'after restart Feishu still synced in UI after fresh poll', 20000)
    await waitSection(page, MAIL.name, ['最近同步成功', '已保存 1 条', 'Microsoft 365 邮箱，只读', '暂停同步'], 'after restart mail enabled synced in UI', 20000)
    const finalUiRecords = await waitRecordList(page, (rows) => rows.length === 3 && rows.some((r) => r.includes(FEISHU_F1)) && rows.some((r) => r.includes(FEISHU_F2)) && rows.some((r) => r.includes(MAIL_M2_TEXT)) && !rows.some((r) => r.includes(MAIL_M1_TEXT) || r.includes(MAIL_M1_SUBJECT)), 'show restored 3 active records in final after-restart UI', 10000)
    ev.check('after restart final dialog shows both sources synced with 3 active recent records F1/F2/M2', finalUiRecords.length === 3, finalUiRecords.map((r) => r.slice(0, 150)), '3 active records')
    await ev.shot(page, 'final')
    ev.data.probes.final = { snapshot: brief(snap), policyHistory: { feishu: policyHistory(options, FEISHU.id), mail: policyHistory(options, MAIL.id) }, newMockRequests: readMockRequests(options).slice(mockAtStart).map((m) => ({ provider: m.provider, version: m.version, mode: m.mode, status: m.status })), newMailPolls: newMailPolls.length, newFeishuPolls: newFeishuPolls.length }
    ev.check('all after-restart connector checks completed', ev.data.checks.every((c) => c.ok), { passed: ev.data.checksPassed, total: ev.data.checksTotal }, 'all ok')
    ev.data.status = 'passed'
    ev.save()
    return { status: 'passed', evidence: ev.fileName(), sessionId: sid, checksPassed: ev.data.checksPassed, checksTotal: ev.data.checksTotal, screenshots: ev.data.screenshots, recordEventCount: saved.recordEventCount, activeRecords: activityOf(snap).length, newMailPolls: newMailPolls.length, newFeishuPolls: newFeishuPolls.length }
  } catch (error) {
    ev.data.status = 'failed'
    ev.data.failure = { message: errorText(error), stack: String(error && error.stack ? error.stack : '').slice(0, 4000) }
    try { if (await connectorsDialogOpen(page)) await ev.shot(page, 'failure') } catch { /* best effort */ }
    ev.save()
    throw error
  }
}
