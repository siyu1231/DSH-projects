// Ticket #11 verification scenario: background side calls, workers, job ledger, failure/cancel, full Web restart.
// Owner-triggered jobs run through the real HTTP action API against the deterministic local stub model
// (scripts/verify/container/stub-model.mjs); every worker's output is then checked in the existing UI positions.
import fs from 'node:fs'
import path from 'node:path'
import { chatState, waitUntil, waitQuiescent, revealCompletedTurn, readStubLog } from './chat-scenario.mjs'
import { settleShell, gotoProjectsIndex, openProjectRow, clickTab } from './owner-scenario.mjs'
import {
  STUB_REPLY, STUB_AUTO_MEMORY_TRIGGER, STUB_AUTO_MEMORY_NOTE, STUB_FOLLOWUP_ASK, STUB_DREAM_LINE,
  STUB_NEXT_STEPS_TITLES, STUB_DIGEST_STORY, STUB_PROGRESS_NOW, STUB_PROGRESS_NEXT, STUB_PROGRESS_WAITING,
  STUB_OVERVIEW_TEXT, STUB_LOOK_DRAFT_NAME, STUB_MEMORY_TOOL_NAME,
} from '../container/stub-model.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const countOf = (text, part) => String(text ?? '').split(part).length - 1
const TOOL = STUB_MEMORY_TOOL_NAME
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timeout'])
const DREAM_PICK_TITLE = '想起你昨天说的话'
// Rendered by dream.js diaryHtml (opening / night notes / pick title / closing); diary.line is only the one-line summary in today.dream.latest.
const STUB_DREAM_OPENING = '夜里翻看你白天说过的话，觉得踏实。'
const STUB_DREAM_NIGHT = '把你说过的话又想了一遍。'
const MILESTONE_TEXT = '已有新进展'
const errorText = (error) => String(error && error.message ? error.message : error)

class BgEvidence {
  constructor(phase, options) {
    this.prefix = options.prefix || 'background'
    this.evidenceDir = options.evidenceDir
    this.data = {
      schema: 'mira.verify.background/v1', phase, startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      interactions: [], checks: [], screenshots: {}, jobs: [], foreground: [], probes: {}, failure: null,
    }
  }
  fileName() { return this.prefix === 'background' ? 'background-jobs.json' : 'background-jobs-after-restart.json' }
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
  try { json = JSON.parse(text) } catch { /* non-JSON body (diary HTML, errors) */ }
  return { status: response.status, ok: response.ok, text, json }
}

async function apiGet(options, route) {
  const r = await request(options, route)
  if (!r.ok || r.json === null) throw new Error('GET ' + route + ' returned HTTP ' + r.status + ': ' + r.text.slice(0, 200))
  return r.json
}

async function act(options, body, timeoutMs = 30000) {
  const r = await request(options, '/api/mira-projects/action', { method: 'POST', body: JSON.stringify(body), timeoutMs })
  if (!r.ok || !r.json || r.json.error) throw new Error('action ' + body.op + ' returned HTTP ' + r.status + ': ' + String(r.json?.error ?? r.text).slice(0, 300))
  return r.json
}

function setControl(options, value) {
  if (!options.controlPath) throw new Error('stub control path is missing')
  fs.mkdirSync(path.dirname(options.controlPath), { recursive: true })
  const tmp = options.controlPath + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(value) + '\n')
  fs.renameSync(tmp, options.controlPath)
}

function readEventsFile(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
}
const readHubEvents = (options) => readEventsFile(path.join(options.dshHome, 'mira-projects', '_hub', 'hub', 'events.jsonl'))
const readProjectEvents = (options, projectId) => readEventsFile(path.join(options.dshHome, 'mira-projects', projectId, 'events.jsonl'))

const jobSummary = (job) => ({ id: job.id, kind: job.kind, status: job.status, trigger: job.trigger ?? null, startedAt: job.startedAt ?? null, finishedAt: job.finishedAt ?? null, error: job.error ?? null, result: job.result ?? null })

async function getJob(options, jobId) {
  const { job } = await act(options, { op: 'backgroundJobs', jobId })
  return job
}

async function waitJob(options, jobId, timeoutMs = 90000) {
  let last = null
  return await waitUntil(async () => {
    const job = await getJob(options, jobId)
    last = job ? job.status : 'missing'
    return job && TERMINAL.has(job.status) ? job : null
  }, timeoutMs, 'background job ' + jobId + ' to settle (last status ' + last + ')', 200)
}

async function runJob(ev, options, kind, { input, expected = 'succeeded', timeoutMs = 90000 } = {}) {
  const started = await act(options, { op: 'backgroundRun', kind, ...(input !== undefined ? { input } : {}) })
  const job = started.job
  ev.check('backgroundRun ' + kind + ' answers with a running owner record', Boolean(job) && job.status === 'running' && job.kind === kind && job.trigger === 'owner' && typeof job.id === 'string' && job.id.startsWith('bg_'), job ? { id: job.id, kind: job.kind, status: job.status, trigger: job.trigger } : null, { status: 'running', kind, trigger: 'owner' })
  ev.noteInteract('action:backgroundRun:' + kind + ':' + job.id)
  const final = await waitJob(options, job.id, timeoutMs)
  ev.data.jobs.push(jobSummary(final))
  ev.check('background job ' + kind + ' settles as ' + expected, final.status === expected, { id: final.id, status: final.status, error: final.error ?? null, result: final.result ?? null }, { status: expected })
  return final
}

async function personalSession(options) { return await apiGet(options, '/api/mira-projects/personal') }

export async function openMira(page, ev, options, expectedSid) {
  await settleShell(page, ev.data.interactions)
  if (expectedSid) {
    try { const s = await chatState(page, expectedSid, TOOL); if (s.sessionId === expectedSid && s.composer.found) return expectedSid } catch { /* not on screen yet */ }
  }
  await page.click('[data-mira-entry]')
  await sleep(900)
  await settleShell(page, ev.data.interactions)
  const personal = await waitUntil(async () => {
    const p = await personalSession(options)
    return p && p.enabled !== false && typeof p.sessionId === 'string' && p.sessionId.length > 0 ? p : null
  }, 30000, 'personal assistant sessionId from /api/mira-projects/personal')
  await waitUntil(async () => { const s = await chatState(page, personal.sessionId, TOOL); return s.composer.found ? s : null }, 45000, 'personal assistant composer')
  return personal.sessionId
}

async function sendPlainTurn(page, ev, options, sid, message, phase) {
  const before = await waitUntil(async () => { const s = await chatState(page, sid, TOOL); return s.composer.found ? s : null }, 45000, 'composer available for foreground turn (' + phase + ')')
  ev.check('foreground session still shows the same conversation (' + phase + ')', before.sessionId === sid, before.sessionId, sid)
  const baseStub = countOf(before.rawText, STUB_REPLY)
  const baseKeys = new Set(before.nodes.map((n) => n.key))
  await page.click('[data-composer-input]')
  await page.type('[data-composer-input]', message)
  await sleep(250)
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' })
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  ev.noteInteract('ui:foreground-turn:' + phase + ':' + message)
  let since = null
  let last = null
  let replies = []
  const deadline = Date.now() + 150000
  // The stub answers a plain turn with MIRA_STUB_OK unless the newest real user turn is a scripted
  // memory trigger, so completion is detected by a NEW assistant reply node, never by reply wording.
  while (Date.now() < deadline) {
    last = await chatState(page, sid, TOOL)
    const userShown = String(last.rawText || '').includes(message) || last.nodes.some((n) => String(n.text || '').includes(message))
    const fresh = last.nodes.filter((n) => n.kind === 'assistant-step' && !baseKeys.has(n.key) && String(n.text || '').trim().length > 0)
    const ready = userShown && fresh.length > 0 && last.composer.text.length === 0
    if (ready) { replies = fresh.map((n) => String(n.text)); if (since === null) since = Date.now(); if (Date.now() - since >= 1800) break } else since = null
    await sleep(120)
  }
  if (since === null) throw new Error('foreground turn did not finish (' + phase + '): ' + message + ' (tail: ' + JSON.stringify(String(last?.rawText || '').slice(-300)) + ')')
  let settled = await chatState(page, sid, TOOL)
  try { settled = await revealCompletedTurn(page, ev, sid, TOOL, phase) } catch { /* expanding folds is best effort for plain turns */ }
  settled = await waitQuiescent(page, sid, TOOL)
  const after = countOf(settled.rawText, STUB_REPLY)
  const record = { phase, message, sessionId: settled.sessionId, baseStub, afterStub: after, replies: replies.map((t) => t.slice(-200)), userShown: String(settled.rawText || '').includes(message) }
  ev.data.foreground.push(record)
  ev.check('foreground personal assistant turn completes and replies (' + phase + ')', settled.sessionId === sid && replies.length > 0 && record.userShown && settled.composer.text.length === 0, { sessionId: settled.sessionId, replies: record.replies, composer: settled.composer.text, tail: String(settled.rawText || '').slice(-160) }, { sessionId: sid, replies: 'at least one new assistant reply for ' + message })
  return record
}

async function pageVisibleText(page, selector) {
  return await page.evaluate('(() => { const el = Array.from(document.querySelectorAll(' + JSON.stringify(selector) + ')).find((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; }); return el ? String(el.innerText || "") : ""; })()')
}

async function pageVisibleTexts(page, selector) {
  return await page.evaluate('(() => Array.from(document.querySelectorAll(' + JSON.stringify(selector) + ')).filter((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; }).map((e) => String(e.innerText || "").trim()))()')
}

async function bodyText(page) { return await page.evaluate('(() => document.body ? String(document.body.innerText || "") : "")()') }

async function waitVisibleText(page, selector, needle, timeoutMs, description) {
  return await waitUntil(async () => { const text = await pageVisibleText(page, selector); return text && text.includes(needle) ? text : null }, timeoutMs, description || ('visible ' + selector + ' containing ' + needle), 200)
}

// The DSH server runs in the isolated UTC container while the headless browser runs on the host.
// Mira shows today's dream picks on 待你决定 only when the browser's local day equals the server's dream day
// (kanbanLine in client.js reads latest.day vs kanbanDay(Date.now())). Align the browser clock with the server.
async function alignBrowserTimezone(page) {
  await page.send('Emulation.setTimezoneOverride', { timezoneId: 'UTC' })
}

async function showHomeTab(page, label, actions) {
  // The Mira tabs live in the native right dock (same chips the owner and Mira scenarios select).
  await clickTab(page, label, actions)
  await sleep(350)
}

async function checkBoard(page, ev) {
  await showHomeTab(page, '待你决定', ev.data.interactions)
  await page.waitFor('Boolean(document.querySelector(".mp4-bd"))', { timeoutMs: 20000, description: 'board (.mp4-bd) rendered on 待你决定' })
  await waitUntil(async () => (await pageVisibleTexts(page, '.mp4-bd-story')).length > 0 || (await pageVisibleTexts(page, '.mp4-bd-msg')).length > 0, 15000, 'board shows story or notes', 200)
  const hasMore = await page.evaluate('(() => Boolean(Array.from(document.querySelectorAll(".mp4-bd-card .mp4-bd-more")).find((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })))()')
  if (hasMore) { await page.click('.mp4-bd-card .mp4-bd-more'); await sleep(400) }
  const stories = (await pageVisibleTexts(page, '.mp4-bd-story')).join('\n')
  const notes = await pageVisibleTexts(page, '.mp4-bd-msg')
  const all = await pageVisibleText(page, '.mp4-bd')
  ev.check('project digest story is visible on 待你决定', stories.includes(STUB_DIGEST_STORY), stories.slice(0, 400), STUB_DIGEST_STORY)
  ev.check('owed-reply note is visible on 待你决定', notes.some((n) => n.includes(STUB_FOLLOWUP_ASK)), notes.map((n) => n.slice(0, 160)), STUB_FOLLOWUP_ASK)
  ev.check('next-step card is visible on 待你决定', STUB_NEXT_STEPS_TITLES.some((t) => notes.some((n) => n.includes(t))), notes.map((n) => n.slice(0, 160)), STUB_NEXT_STEPS_TITLES)
  ev.check('dream pick note is visible on 待你决定', notes.some((n) => n.includes(DREAM_PICK_TITLE)), notes.map((n) => n.slice(0, 160)), DREAM_PICK_TITLE)
  return { stories, notes, all: all.slice(0, 2000) }
}

async function openMemoryAndCheck(page, ev, options) {
  await clickTab(page, '助理设置', ev.data.interactions)
  await page.clickNamed('关于你和工作的记录', { selector: '.mp4-setrow', contains: true, timeoutMs: 12000 })
  await waitUntil(async () => {
    const texts = await pageVisibleTexts(page, '.mp4-mem-text')
    return texts.some((t) => t.includes(STUB_AUTO_MEMORY_NOTE)) ? texts : null
  }, 15000, 'memory tab lists ' + STUB_AUTO_MEMORY_NOTE, 200)
  const rows = await pageVisibleTexts(page, '.mp4-mem-text')
  ev.check('auto-memory note is visible in 记忆 tab', rows.some((t) => t.includes(STUB_AUTO_MEMORY_NOTE)), rows.map((t) => t.slice(0, 120)).slice(0, 20), STUB_AUTO_MEMORY_NOTE)
  return rows
}

async function checkProjectTasks(page, ev, shared, snapshot) {
  const projectId = shared.projectId
  const project = snapshot.project
  const glance = await waitVisibleText(page, '.mp4-glance-text', STUB_OVERVIEW_TEXT, 25000, 'project overview text')
  ev.check('project progress overview is visible on 项目任务', glance.includes(STUB_OVERVIEW_TEXT), glance.slice(0, 300), STUB_OVERVIEW_TEXT)
  const writtenIds = (project.threads || []).filter((t) => t.progress && t.progress.now === STUB_PROGRESS_NOW).map((t) => t.id)
  const waitingIds = (project.threads || []).filter((t) => t.progress && t.progress.waiting === STUB_PROGRESS_WAITING).map((t) => t.id)
  const milestoneIds = (project.threads || []).filter((t) => t.progress && Array.isArray(t.progress.milestones) && t.progress.milestones.length > 0).map((t) => t.id)
  ev.check('state snapshot has written task progress rows', writtenIds.length > 0, { writtenIds, threads: (project.threads || []).length }, 'at least one thread with progress.now')
  ev.check('state snapshot has a waiting task progress row', waitingIds.length > 0, { waitingIds }, 'at least one thread with progress.waiting')
  let rows = []
  await waitUntil(async () => {
    rows = await page.evaluate('(() => Array.from(document.querySelectorAll(".mp4-trow")).map((row) => ({ taskId: row.getAttribute("data-task-id"), state: row.getAttribute("data-state"), now: (row.querySelector(".mp4-row-now")?.innerText || "").trim(), wait: (row.querySelector(".mp4-row-wait")?.innerText || "").trim(), toggle: Boolean(row.querySelector(".mp4-tms-toggle")) })))()')
    return rows.length > 0 ? rows : null
  }, 20000, 'task rows on 项目任务', 200)
  const shownNow = rows.filter((r) => writtenIds.includes(r.taskId))
  ev.check('task row shows the written progress line', shownNow.some((r) => r.now.includes(STUB_PROGRESS_NOW)), { rows: rows.map((r) => ({ taskId: r.taskId, now: r.now.slice(0, 80) })) }, STUB_PROGRESS_NOW)
  ev.check('waiting task row shows the waiting note under 等你', rows.some((r) => waitingIds.includes(r.taskId) && r.wait.includes(STUB_PROGRESS_WAITING) && r.wait.includes('等你')), { waitingIds, rows: rows.filter((r) => waitingIds.includes(r.taskId)).map((r) => ({ taskId: r.taskId, wait: r.wait.slice(0, 120) })) }, STUB_PROGRESS_WAITING)
  const toggleRows = rows.filter((r) => r.toggle && r.taskId && (writtenIds.includes(r.taskId) || milestoneIds.includes(r.taskId)))
  ev.check('progressed task rows carry the milestone toggle', toggleRows.length > 0, rows.map((r) => ({ taskId: r.taskId, toggle: r.toggle })), 'at least one toggle')
  for (const r of rows.filter((x) => x.toggle && x.taskId)) {
    try { await page.click('.mp4-trow[data-task-id="' + r.taskId + '"] .mp4-tms-toggle'); await sleep(180) } catch { /* row without toggle */ }
  }
  await sleep(350)
  const lineTexts = await pageVisibleTexts(page, 'ol.mp4-tline-ms')
  const joinedLines = lineTexts.join('\n')
  ev.check('task milestone line shows the next step', joinedLines.includes('下一步：' + STUB_PROGRESS_NEXT), joinedLines.slice(0, 500), '下一步：' + STUB_PROGRESS_NEXT)
  if (milestoneIds.length > 0) ev.check('task milestone list shows the new milestone', joinedLines.includes(MILESTONE_TEXT), joinedLines.slice(0, 500), MILESTONE_TEXT)
  return { rows, lineTexts }
}

async function checkProjectIcon(page, ev, options, shared, snapshot) {
  const project = snapshot.project
  const iconEvent = readProjectEvents({ dshHome: options.dshHome || shared.dshHome }, shared.projectId).filter((e) => e.type === 'project.icon' && e.by && e.by.kind === 'assistant').at(-1) || null
  ev.check('project icon was picked by the assistant from the stub answer', Boolean(iconEvent) && typeof project.icon === 'string' && project.icon.length > 0 && iconEvent.icon === project.icon && typeof project.color === 'string' && project.color.length > 0 && iconEvent.color === project.color, { snapshot: { icon: project.icon, color: project.color }, iconEvent: iconEvent ? { icon: iconEvent.icon, color: iconEvent.color, by: iconEvent.by } : null }, 'project.icon event matches snapshot')
  await page.waitFor('Boolean(document.querySelector(".mp4-iconpick"))', { timeoutMs: 15000, description: 'project icon picker rendered' })
  const open = await page.evaluate('(() => Boolean(document.querySelector(".mp4-iconpick-grid")))()')
  if (!open) { await page.click('.mp4-iconpick-toggle'); await sleep(350) }
  const on = await page.evaluate('(() => Array.from(document.querySelectorAll(".mp4-iconpick-on")).map((e) => String(e.getAttribute("aria-label") || e.innerText || "")))()')
  ev.check('project icon picker marks the picked icon as current', on.some((label) => label.includes(project.icon)), on, '图标 ' + project.icon)
  return { icon: project.icon, color: project.color }
}

async function checkProjectUi(page, ev, options, shared) {
  const snap = await apiGet(options, '/api/mira-projects/state?project=' + encodeURIComponent(shared.projectId))
  const project = snap.project
  ev.check('project snapshot carries overview, task progress and icon', Boolean(project) && project.id === shared.projectId && project.progress && project.progress.text === STUB_OVERVIEW_TEXT && (project.threads || []).some((t) => t.progress && t.progress.now === STUB_PROGRESS_NOW) && typeof project.icon === 'string' && project.icon.length > 0, { id: project?.id, progress: project?.progress ?? null, threads: (project?.threads || []).filter((t) => t.progress).map((t) => ({ id: t.id, state: t.state, progress: t.progress })).slice(0, 6), icon: project?.icon, color: project?.color }, { overview: STUB_OVERVIEW_TEXT, now: STUB_PROGRESS_NOW })
  const name = project.name
  await gotoProjectsIndex(page, ev.data.interactions)
  await openProjectRow(page, name, ev.data.interactions)
  await clickTab(page, '项目任务', ev.data.interactions)
  const tasks = await checkProjectTasks(page, ev, shared, snap)
  await ev.shot(page, 'task-progress')
  await clickTab(page, '项目设置', ev.data.interactions)
  const icon = await checkProjectIcon(page, ev, options, shared, snap)
  await ev.shot(page, 'project-icon')
  return { projectName: name, snapshotIcon: project.icon, snapshotColor: project.color, icon, tasks: { rows: tasks.rows.length, lines: tasks.lineTexts.slice(0, 4) } }
}

const WORKER_LABELS = ['自动记忆', '梦境日记', '下一步建议', '待决定摘要', '任务进展摘要', '项目图标', '助理外观', '未回复跟进']

export async function runBackgroundBeforeRestart(page, options) {
  const ev = new BgEvidence('before-restart', options)
  const shared = options.shared
  try {
    await alignBrowserTimezone(page)
    ev.data.probes.browserTimezone = await page.evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone')
    setControl(options, { mode: 'success' })
    const projectId = shared.projectId
    if (!projectId) throw new Error('owner project id is missing from the shared verification context')
    const expectedSid = shared.mira && shared.mira.sessionId ? shared.mira.sessionId : null
    const sid = await openMira(page, ev, options, expectedSid)
    ev.check('personal assistant session is the persisted hub session', typeof sid === 'string' && sid.length > 0 && (!expectedSid || sid === expectedSid), sid, expectedSid || 'non-empty sessionId')
    ev.data.probes.sessionId = sid
    ev.data.probes.projectId = projectId

    // 1. Auto memory: warm-up run plants the autostart mark, then a real foreground turn carries the preference, then the worker scans it.
    const warm = await runJob(ev, options, 'autoMemory')
    ev.check('autoMemory warm-up records a scanned/added pair', warm.result && typeof warm.result.scanned === 'number' && warm.result.added === 0, warm.result ?? null, { scanned: 'number', added: 0 })
    await sendPlainTurn(page, ev, options, sid, STUB_AUTO_MEMORY_TRIGGER, 'before-restart-while-background-enabled')
    const aboutAdded = () => readHubEvents(options).filter((e) => e.type === 'about.added' && e.text === STUB_AUTO_MEMORY_NOTE)
    const scans = []
    for (let i = 0; i < 8 && aboutAdded().length === 0; i++) { const job = await runJob(ev, options, 'autoMemory'); scans.push({ id: job.id, result: job.result ?? null }) }
    ev.check('autoMemory worker records the new preference from the real conversation input', aboutAdded().length > 0, { scans, notes: readHubEvents(options).filter((e) => e.type === 'about.added').map((e) => e.text).slice(-6) }, STUB_AUTO_MEMORY_NOTE)
    const todayMemory = await apiGet(options, '/api/mira-projects/today')
    ev.check('auto-memory output is in today.about', (todayMemory.about || []).some((a) => a.text === STUB_AUTO_MEMORY_NOTE), (todayMemory.about || []).map((a) => a.text).slice(0, 12), STUB_AUTO_MEMORY_NOTE)

    // 2. Owed replies: a lark observation just past the grace window, then the followups worker.
    const deviceId = 't11-verify-desktop'
    const hello = await act(options, { op: 'observationHello', deviceId, name: '验收设备' })
    ev.check('observation hello returns an initial disabled policy', hello.ok === true && hello.policy && typeof hello.policy.revision === 'number' && hello.policy.enabled !== true, hello.policy ? { revision: hello.policy.revision, enabled: hello.policy.enabled } : hello, 'disabled policy with revision')
    const configured = await act(options, { op: 'observationConfigure', deviceId, policy: { enabled: true }, expectedRevision: hello.policy.revision, requestId: 't11-verify-policy-1' })
    ev.check('observation configure enables the policy at a new revision', configured.ok === true && typeof configured.revision === 'number', configured, { ok: true, revision: 'number' })
    const occurredAt = Date.now() - 31 * 60_000
    const ingested = await act(options, { op: 'observationIngest', deviceId, revision: configured.revision, events: [{ eventId: 'lark-chat.t11-verify:ev-1', localSeq: 1, source: 'lark', correlationId: 'lark-chat.t11-verify', occurredAt, app: '飞书', title: '验收会话', text: '张三：明天的部署你几点方便？', important: true }] })
    const accepted = ingested.receipts && ingested.receipts.find((r) => r.eventId === 'lark-chat.t11-verify:ev-1')
    ev.check('observation ingest accepts the waiting lark message', ingested.ok === true && Boolean(accepted) && accepted.status === 'accepted' && /^hub#/.test(String(accepted.ref || '')), accepted ?? ingested, { status: 'accepted', ref: 'hub#<seq>' })
    const follow = await runJob(ev, options, 'followups')
    const judged = readHubEvents(options).filter((e) => e.type === 'followup.judged' && e.ask === STUB_FOLLOWUP_ASK).at(-1) || null
    ev.check('followups worker judged the waiting conversation through the stub', Boolean(judged) && follow.result && typeof follow.result.written === 'number', { judged: judged ? { conversation: judged.conversation, ask: judged.ask, refs: judged.refs } : null, result: follow.result ?? null }, 'followup.judged with ask ' + STUB_FOLLOWUP_ASK)
    const todayFollow = await apiGet(options, '/api/mira-projects/today')
    const owed = (todayFollow.followups || []).find((f) => f.ask === STUB_FOLLOWUP_ASK)
    ev.check('owed reply is listed in today.followups with the real speaker and message text', Boolean(owed) && owed.who === '张三' && String(owed.text || '').includes('明天') && String(owed.text || '').includes('几点方便'), owed ?? todayFollow.followups ?? null, { ask: STUB_FOLLOWUP_ASK, who: '张三', text: '明天的部署你几点方便？' })
    ev.data.probes.followup = owed ? { conversation: owed.conversation, who: owed.who, ask: owed.ask, ref: owed.ref } : null

    // 3. Assistant look draft.
    const look = await runJob(ev, options, 'assistantLook', { input: { sentence: '夜里写代码时的一盏小灯' } })
    ev.check('assistantLook returns the stub draft in the job result', look.result && look.result.ok === true && look.result.look && look.result.look.name === STUB_LOOK_DRAFT_NAME, look.result ? { ok: look.result.ok, look: { name: look.result.look?.name, color: look.result.look?.color } } : null, { ok: true, name: STUB_LOOK_DRAFT_NAME })

    // 4. Dream diary.
    const dream = await runJob(ev, options, 'dream')
    ev.check('dream job produces today\'s diary from real words through the stub', dream.result && typeof dream.result.day === 'string' && dream.result.picked >= 1 && dream.result.hasDiary === true && dream.result.line === STUB_DREAM_LINE, dream.result ?? null, { hasDiary: true, line: STUB_DREAM_LINE, picked: '>=1' })
    const dreamDay = dream.result.day
    const todayDream = await apiGet(options, '/api/mira-projects/today')
    const dl = todayDream.dream && todayDream.dream.latest
    ev.check('today payload exposes the persisted dream', Boolean(dl) && dl.hasDiary === true && dl.line === STUB_DREAM_LINE && dl.day === dreamDay, dl ? { day: dl.day, hasDiary: dl.hasDiary, line: dl.line, picked: (dl.picked || []).length } : todayDream.dream ?? null, { hasDiary: true, line: STUB_DREAM_LINE })
    const diary = await request(options, '/api/mira-projects/dream/diary?day=' + encodeURIComponent(dreamDay))
    const diaryParts = [STUB_DREAM_OPENING, STUB_DREAM_NIGHT, '天亮见。', DREAM_PICK_TITLE]
    const diaryMissing = diaryParts.filter((p) => !diary.text.includes(p))
    ev.check('dream diary page is served with the stub diary text', diary.ok && diaryMissing.length === 0, { status: diary.status, bytes: diary.text.length, missing: diaryMissing }, { status: 200, includes: diaryParts })

    // 5. Board digest.
    const digest = await runJob(ev, options, 'boardDigest')
    const digestEvent = readHubEvents(options).filter((e) => e.type === 'board.digest' && e.forProject === projectId).at(-1) || null
    ev.check('board digest event comes from the stub answer', Boolean(digestEvent) && digestEvent.story === STUB_DIGEST_STORY && !digestEvent.error, digestEvent ? { forProject: digestEvent.forProject, story: digestEvent.story, rows: digestEvent.rows } : null, { story: STUB_DIGEST_STORY })
    ev.check('boardDigest job result is schema-correct (digest or busy)', digest.result && (digest.result.story === STUB_DIGEST_STORY || digest.result.busy === true), digest.result ?? null, 'digest {story} or {busy:true}')
    const todayDigest = await apiGet(options, '/api/mira-projects/today')
    const activeBlock = (todayDigest.board && todayDigest.board.active || []).find((a) => a.projectId === projectId)
    ev.check('board digest story is on today.board.active', Boolean(activeBlock) && activeBlock.story === STUB_DIGEST_STORY, activeBlock ? { projectId: activeBlock.projectId, story: activeBlock.story, rows: (activeBlock.rows || []).length } : todayDigest.board ?? null, STUB_DIGEST_STORY)

    // 6. Thread progress (task rows + project overview). The 60s timer may already have written some of it; repeat forced runs until the outcome is complete.
    let progressResult = null
    let snap = null
    for (let i = 0; i < 3; i++) {
      const job = await runJob(ev, options, 'threadProgress')
      progressResult = job.result
      snap = await apiGet(options, '/api/mira-projects/state?project=' + encodeURIComponent(projectId))
      const p = snap.project && snap.project.progress
      const threads = snap.project && snap.project.threads || []
      if (p && p.text === STUB_OVERVIEW_TEXT && threads.some((t) => t.progress && t.progress.now === STUB_PROGRESS_NOW) && threads.some((t) => t.progress && t.progress.waiting === STUB_PROGRESS_WAITING)) break
    }
    const project0 = snap.project
    ev.check('threadProgress job result reports numeric counts', progressResult && typeof progressResult.written === 'number' && typeof progressResult.overviews === 'number', progressResult ?? null, { written: 'number', overviews: 'number' })
    ev.check('project overview is written from the stub answer', Boolean(project0.progress) && project0.progress.text === STUB_OVERVIEW_TEXT, project0.progress ?? null, { text: STUB_OVERVIEW_TEXT })
    const progressThreads = (project0.threads || []).filter((t) => t.progress && t.progress.now === STUB_PROGRESS_NOW)
    ev.check('task progress rows are written from the stub answer', progressThreads.length > 0, (project0.threads || []).filter((t) => t.progress).map((t) => ({ id: t.id, state: t.state, now: t.progress.now, waiting: t.progress.waiting })).slice(0, 8), { now: STUB_PROGRESS_NOW })
    ev.check('waiting task row carries the stub waiting note', progressThreads.some((t) => t.progress.waiting === STUB_PROGRESS_WAITING), progressThreads.map((t) => ({ id: t.id, waiting: t.progress.waiting })), { waiting: STUB_PROGRESS_WAITING })

    // 7. Project icon.
    const icons = await runJob(ev, options, 'projectIcons')
    ev.check('projectIcons job result carries a picked list', icons.result && Array.isArray(icons.result.picked), icons.result ?? null, { picked: [] })
    snap = await apiGet(options, '/api/mira-projects/state?project=' + encodeURIComponent(projectId))
    const iconEvent = readProjectEvents(options, projectId).filter((e) => e.type === 'project.icon' && e.by && e.by.kind === 'assistant').at(-1) || null
    ev.check('project icon picked by the assistant matches the snapshot', Boolean(iconEvent) && typeof snap.project.icon === 'string' && snap.project.icon.length > 0 && iconEvent.icon === snap.project.icon && iconEvent.color === snap.project.color, { snapshot: { icon: snap.project.icon, color: snap.project.color }, event: iconEvent ? { icon: iconEvent.icon, color: iconEvent.color, by: iconEvent.by } : null, result: icons.result ?? null }, 'assistant project.icon matches snapshot')

    // 8. Next steps: invalid JSON and HTTP 500 fail cleanly, slow stream blocks until cancelled, then the same worker succeeds.
    setControl(options, { mode: 'invalid-json', worker: 'nextSteps' })
    const ranBefore = readHubEvents(options).filter((e) => e.type === 'nextsteps.ran').length
    const cardsBefore = readHubEvents(options).filter((e) => e.type === 'card.proposed' && e.via === 'next-steps').length
    const invalid = await runJob(ev, options, 'nextSteps', { expected: 'failed' })
    ev.check('invalid model JSON fails the job with a readable error', typeof invalid.error === 'string' && invalid.error.length > 0 && /JSON/.test(invalid.error), invalid.error ?? null, 'error mentioning JSON')
    setControl(options, { mode: 'http-500', worker: 'nextSteps' })
    const httpErr = await runJob(ev, options, 'nextSteps', { expected: 'failed' })
    ev.check('stub HTTP 500 fails the job with a readable, non-empty error', typeof httpErr.error === 'string' && httpErr.error.length > 0 && httpErr.result === null, httpErr.error ?? null, 'non-empty error, no result')
    ev.check('failed nextSteps runs wrote no suggestion and no run marker', readHubEvents(options).filter((e) => e.type === 'nextsteps.ran').length === ranBefore && readHubEvents(options).filter((e) => e.type === 'card.proposed' && e.via === 'next-steps').length === cardsBefore, { before: ranBefore, after: readHubEvents(options).filter((e) => e.type === 'nextsteps.ran').length }, { ran: ranBefore })
    setControl(options, { mode: 'slow', worker: 'nextSteps' })
    const slowStart = await act(options, { op: 'backgroundRun', kind: 'nextSteps' })
    const slowJob = slowStart.job
    ev.check('slow nextSteps job starts as running', Boolean(slowJob) && slowJob.status === 'running' && slowJob.kind === 'nextSteps', slowJob ? { id: slowJob.id, status: slowJob.status } : null, { status: 'running' })
    ev.noteInteract('action:backgroundRun:nextSteps:' + slowJob.id)
    await waitUntil(() => readStubLog(options.stubLogPath).findLast((e) => e.worker === 'nextSteps' && e.scenario === 'slow') || null, 30000, 'stub log shows the slow nextSteps stream was requested', 150)
    const duringSlow = await getJob(options, slowJob.id)
    ev.check('slow nextSteps job is still running while the model stream is held open', duringSlow && duringSlow.status === 'running', duringSlow ? { id: duringSlow.id, status: duringSlow.status } : null, 'running')
    // The foreground personal assistant keeps answering while the background model call is in flight.
    await sendPlainTurn(page, ev, options, sid, '后台还在忙的时候，我还能跟你说话吗？', 'before-restart-while-background-running')
    const stillSlow = await getJob(options, slowJob.id)
    ev.check('background job is still held open after the foreground turn finished', stillSlow && stillSlow.status === 'running', stillSlow ? { status: stillSlow.status } : null, 'running')
    const cancelStarted = Date.now()
    const cancelResp = await act(options, { op: 'backgroundCancel', jobId: slowJob.id }, 150000)
    ev.noteInteract('action:backgroundCancel:' + slowJob.id + ':' + (Date.now() - cancelStarted) + 'ms')
    const finalSlow = cancelResp.job
    ev.check('cancel resolves with the cancelled record and a readable message', Boolean(finalSlow) && finalSlow.id === slowJob.id && finalSlow.status === 'cancelled' && typeof finalSlow.error === 'string' && finalSlow.error.includes('取消') && finalSlow.result === null, finalSlow ? { id: finalSlow.id, status: finalSlow.status, error: finalSlow.error, result: finalSlow.result } : null, { status: 'cancelled', error: 'includes 取消' })
    ev.data.jobs.push(jobSummary(finalSlow))
    const listedSlow = await getJob(options, slowJob.id)
    ev.check('cancelled job is what the ledger reports afterwards', listedSlow && listedSlow.status === 'cancelled' && listedSlow.error === finalSlow.error, listedSlow ? { id: listedSlow.id, status: listedSlow.status, error: listedSlow.error } : null, { status: 'cancelled' })
    setControl(options, { mode: 'success' })
    const slowLog = readStubLog(options.stubLogPath).filter((e) => e.worker === 'nextSteps')
    ev.data.probes.nextStepsStubModes = slowLog.map((e) => e.scenario).slice(-6)
    ev.check('stub log proves nextSteps calls went through invalid-json, http-500 and slow then success', slowLog.some((e) => e.scenario === 'invalid-json') && slowLog.some((e) => e.scenario === 'http-500') && slowLog.some((e) => e.scenario === 'slow'), ev.data.probes.nextStepsStubModes, ['invalid-json', 'http-500', 'slow'])
    const good = await runJob(ev, options, 'nextSteps')
    ev.check('nextSteps can be triggered again after cancel/failure and adds a suggestion', good.result && typeof good.result.added === 'number' && good.result.added >= 1 && Array.isArray(good.result.rejected) && good.result.rejected.length === 0, good.result ?? null, { added: '>=1', rejected: [] })
    await sendPlainTurn(page, ev, options, sid, '取消以后，后台还能重新来一次吗？', 'before-restart-after-cancel')

    // Persisted outputs seen through the HTTP views.
    const today = await apiGet(options, '/api/mira-projects/today')
    const nextCards = (today.cards || []).filter((c) => c.kind === 'next_step' && c.state === 'open' && STUB_NEXT_STEPS_TITLES.includes(c.title))
    ev.check('today.cards exposes the new next-step suggestion', nextCards.length > 0, (today.cards || []).map((c) => ({ id: c.id, kind: c.kind, title: c.title, state: c.state, via: c.via })).slice(0, 8), STUB_NEXT_STEPS_TITLES)
    const nextTitles = nextCards.map((c) => c.title)
    ev.check('today payload carries auto-memory, dream, board digest, followups and the job ledger together', (today.about || []).some((a) => a.text === STUB_AUTO_MEMORY_NOTE) && today.dream && today.dream.latest && today.dream.latest.line === STUB_DREAM_LINE && (today.board?.active || []).some((a) => a.story === STUB_DIGEST_STORY) && (today.followups || []).some((f) => f.ask === STUB_FOLLOWUP_ASK) && Array.isArray(today.background) && today.background.some((j) => j.id === slowJob.id && j.status === 'cancelled'), { about: (today.about || []).length, dream: today.dream?.latest?.line ?? null, board: (today.board?.active || []).map((a) => a.story), followups: (today.followups || []).map((f) => f.ask), background: (today.background || []).map((j) => j.kind + ':' + j.status) }, 'all outputs present in one today payload')
    const ledger = (await act(options, { op: 'backgroundJobs' })).jobs || []
    for (const saved of ev.data.jobs) {
      const got = ledger.find((j) => j.id === saved.id)
      ev.check('job ledger lists ' + saved.kind + ' job ' + saved.id + ' with its final state', Boolean(got) && got.status === saved.status && got.error === saved.error && JSON.stringify(got.result ?? null) === JSON.stringify(saved.result ?? null), got ? { id: got.id, kind: got.kind, status: got.status } : null, { id: saved.id, status: saved.status })
    }
    ev.check('job ledger has running entries only as none (all jobs settled)', ledger.every((j) => j.status !== 'running'), ledger.map((j) => j.kind + ':' + j.status), 'no running jobs')

    // Workers page and today page: job records listed in the existing views.
    await page.goto(options.origin + '/api/mira-projects/workers/view', { timeoutMs: 45000 })
    await waitUntil(async () => { const t = await bodyText(page); return t.includes('后台作业记录') ? t : null }, 30000, 'workers page renders 后台作业记录', 250)
    const workersText = await bodyText(page)
    for (const label of WORKER_LABELS) ev.check('workers page lists kind ' + label, workersText.includes(label), workersText.includes(label), true)
    for (const label of ['成功', '失败', '已取消']) ev.check('workers page shows job state ' + label, workersText.includes(label), workersText.includes(label), true)
    ev.check('workers page shows the job result detail (assistant look draft)', workersText.includes(STUB_LOOK_DRAFT_NAME), { hasLookDraft: workersText.includes(STUB_LOOK_DRAFT_NAME) }, 'look draft name in the job detail')
    await ev.shot(page, 'workers-view')
    await page.goto(options.origin + '/api/mira-projects/today/view', { timeoutMs: 45000 })
    await waitUntil(async () => { const t = await bodyText(page); return t.includes('后台作业') ? t : null }, 30000, 'today page renders 后台作业', 250)
    const todayText = await bodyText(page)
    ev.check('today page lists background jobs with labels and states', todayText.includes('后台作业') && todayText.includes('下一步建议') && todayText.includes('已取消') && todayText.includes('失败') && todayText.includes('成功'), 'today page', '后台作业 heading with 下一步建议 / 已取消 / 失败 / 成功')
    await ev.shot(page, 'today-view')

    // Back to the SPA: board, memory tab and project page.
    await page.goto(options.launchUrl || options.origin, { timeoutMs: 60000 })
    await alignBrowserTimezone(page)
    const sidAgain = await openMira(page, ev, options, sid)
    ev.check('personal assistant session survives navigation inside the Web app', sidAgain === sid, sidAgain, sid)
    const board = await checkBoard(page, ev)
    await ev.shot(page, 'board')
    const memoryRows = await openMemoryAndCheck(page, ev, options)
    await ev.shot(page, 'memory')
    const projectUi = await checkProjectUi(page, ev, options, shared)
    ev.check('project UI shows the same assistant icon as the snapshot', projectUi.snapshotIcon === projectUi.icon.icon && projectUi.snapshotColor === projectUi.icon.color, { snapshot: { icon: projectUi.snapshotIcon, color: projectUi.snapshotColor }, ui: projectUi.icon }, 'same icon and color')

    ev.data.probes.outputs = { memoryNote: STUB_AUTO_MEMORY_NOTE, dreamDay, dreamLine: STUB_DREAM_LINE, story: STUB_DIGEST_STORY, overview: STUB_OVERVIEW_TEXT, progressNow: STUB_PROGRESS_NOW, progressWaiting: STUB_PROGRESS_WAITING, progressNext: STUB_PROGRESS_NEXT, lookName: STUB_LOOK_DRAFT_NAME, followupAsk: STUB_FOLLOWUP_ASK, nextTitles }
    ev.data.probes.board = { stories: board.stories.slice(0, 400), notes: board.notes.map((n) => n.slice(0, 200)) }
    ev.data.probes.memoryRows = memoryRows.slice(0, 10).map((t) => t.slice(0, 120))
    ev.data.probes.projectUi = projectUi

    // Ticket #11 legitimately continues the owner's hub conversation before the restart (plain foreground turns while background jobs run,
    // fail, cancel and retry). Record the complete persisted hub history so #10's after-restart check can still require exact equality
    // against this recorded pre-restart state, with Mira's own snapshot as its verified prefix.
    const personalSnap = await apiGet(options, '/api/mira-projects/personal')
    const personalMessages = (personalSnap.messages || []).map((m) => ({
      id: m.id ?? null, seq: m.seq ?? null, at: m.at ?? null,
      kind: m.author?.kind ?? null, author: m.author?.id ?? null, text: m.text ?? '',
      native: m.native === true, replyTo: m.replyTo ?? null,
    }))
    const miraBaseline = shared.mira && Array.isArray(shared.mira.expectedMessages) ? shared.mira.expectedMessages : null
    const miraPrefixKept = Boolean(miraBaseline) && personalMessages.length >= miraBaseline.length && JSON.stringify(personalMessages.slice(0, miraBaseline.length)) === JSON.stringify(miraBaseline)
    const foregroundTexts = ev.data.foreground.map((f) => f.message)
    const missingForeground = foregroundTexts.filter((t) => !personalMessages.some((m) => m.kind === 'human' && m.author === 'owner' && m.text === t))
    ev.data.probes.personalHistory = { count: personalMessages.length, miraBaselineCount: miraBaseline ? miraBaseline.length : null, foregroundTexts, missingForeground }
    ev.check('hub conversation before restart keeps the Mira history as its exact prefix', miraPrefixKept, { count: personalMessages.length, baseline: miraBaseline ? miraBaseline.length : null, prefixIds: miraBaseline ? personalMessages.slice(0, miraBaseline.length).map((m) => m.id) : null }, { prefixExact: true, baseline: miraBaseline ? miraBaseline.length : null })
    ev.check('every foreground turn from this step is in the persisted hub conversation before restart', foregroundTexts.length >= 3 && missingForeground.length === 0, ev.data.probes.personalHistory, { minTurns: 3, missing: [] })
    shared.background = {
      dshHome: options.dshHome, sessionId: sid, projectId, projectName: projectUi.projectName, taskId: shared.taskId || null, personalMessages,
      jobs: ev.data.jobs.map((j) => ({ id: j.id, kind: j.kind, status: j.status, error: j.error, result: j.result })),
      dreamDay, icon: projectUi.icon.icon, color: projectUi.icon.color, lookName: STUB_LOOK_DRAFT_NAME,
      nextTitles, digestStory: STUB_DIGEST_STORY, overview: STUB_OVERVIEW_TEXT, progressNow: STUB_PROGRESS_NOW, progressWaiting: STUB_PROGRESS_WAITING, progressNext: STUB_PROGRESS_NEXT,
      workerLabels: WORKER_LABELS,
    }
    ev.check('every background worker kind except terminal-only cases ran at least once', ['autoMemory', 'dream', 'nextSteps', 'boardDigest', 'threadProgress', 'projectIcons', 'assistantLook', 'followups'].every((k) => ev.data.jobs.some((j) => j.kind === k)), ev.data.jobs.map((j) => j.kind + ':' + j.status), 'all 8 kinds')
    ev.data.status = 'passed'
    ev.save()
    return { status: 'passed', evidence: ev.fileName(), sessionId: sid, checksPassed: ev.data.checksPassed, checksTotal: ev.data.checksTotal, screenshots: ev.data.screenshots, jobs: ev.data.jobs.length, projectId }
  } catch (error) {
    ev.data.status = 'failed'
    ev.data.failure = { message: errorText(error), stack: String(error && error.stack ? error.stack : '').slice(0, 4000) }
    try { setControl(options, { mode: 'success' }) } catch { /* best effort */ }
    ev.save()
    throw error
  }
}

export async function runBackgroundAfterRestart(page, options) {
  const ev = new BgEvidence('after-restart', options)
  const shared = options.shared
  try {
    await alignBrowserTimezone(page)
    ev.data.probes.browserTimezone = await page.evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone')
    const saved = shared.background
    if (!saved || !Array.isArray(saved.jobs) || saved.jobs.length === 0) throw new Error('background before-restart summary is missing; the before-restart step must pass first')
    setControl(options, { mode: 'success' })
    const sid = await openMira(page, ev, options, saved.sessionId)
    ev.check('after full Web restart the personal assistant opens the same session', sid === saved.sessionId, sid, saved.sessionId)
    const reopened = await chatState(page, sid, TOOL)
    const persistedReplies = reopened.nodes.filter((n) => n.kind === 'assistant-step' && String(n.text || '').trim().length > 0).length
    ev.check('replies already in the persisted conversation are visible after restart', persistedReplies >= 3, persistedReplies, '>=3 assistant replies')

    // Job ledger survived the restart: every pre-restart job has the same status/result/error, both in list and by id.
    const listed = (await act(options, { op: 'backgroundJobs' })).jobs || []
    for (const job of saved.jobs) {
      const got = listed.find((j) => j.id === job.id)
      ev.check('after restart ledger still has ' + job.kind + ' job ' + job.id + ' as ' + job.status, Boolean(got) && got.status === job.status && got.error === job.error && JSON.stringify(got.result ?? null) === JSON.stringify(job.result ?? null), got ? { id: got.id, kind: got.kind, status: got.status, error: got.error ?? null } : null, { id: job.id, status: job.status })
      const single = (await act(options, { op: 'backgroundJobs', jobId: job.id })).job
      ev.check('after restart backgroundJobs by id returns job ' + job.id, Boolean(single) && single.status === job.status && single.kind === job.kind, single ? { id: single.id, status: single.status } : null, { id: job.id, status: job.status })
    }
    const hubAfter = readHubEvents(options)
    for (const job of saved.jobs) {
      const finalEvent = hubAfter.filter((e) => e.type === 'background.job' && e.job && e.job.id === job.id && e.job.status !== 'running').at(-1)
      ev.check('after restart hub log still stores the final record of job ' + job.id, Boolean(finalEvent) && finalEvent.job.status === job.status, finalEvent ? { id: finalEvent.job.id, status: finalEvent.job.status } : null, { id: job.id, status: job.status })
    }
    const today = await apiGet(options, '/api/mira-projects/today')
    ev.check('after restart today payload lists the persisted background jobs', Array.isArray(today.background) && saved.jobs.every((j) => today.background.some((b) => b.id === j.id && b.status === j.status)), (today.background || []).map((j) => j.kind + ':' + j.status).slice(0, 12), saved.jobs.map((j) => j.kind + ':' + j.status))
    const workersJson = await apiGet(options, '/api/mira-projects/workers')
    ev.check('after restart workers payload lists the persisted jobs', Array.isArray(workersJson.jobs) && saved.jobs.every((j) => workersJson.jobs.some((b) => b.id === j.id && b.status === j.status)), (workersJson.jobs || []).length, saved.jobs.length)

    // Persisted outputs survived the restart.
    ev.check('after restart auto-memory note is still in today.about', (today.about || []).some((a) => a.text === STUB_AUTO_MEMORY_NOTE), (today.about || []).map((a) => a.text).slice(0, 12), STUB_AUTO_MEMORY_NOTE)
    const dl = today.dream && today.dream.latest
    ev.check('after restart today payload still exposes the dream and diary', Boolean(dl) && dl.hasDiary === true && dl.line === STUB_DREAM_LINE && dl.day === saved.dreamDay, dl ? { day: dl.day, hasDiary: dl.hasDiary, line: dl.line, picked: (dl.picked || []).length } : today.dream ?? null, { day: saved.dreamDay, line: STUB_DREAM_LINE })
    const diary = await request(options, '/api/mira-projects/dream/diary?day=' + encodeURIComponent(saved.dreamDay))
    const diaryParts = [STUB_DREAM_OPENING, STUB_DREAM_NIGHT, '天亮见。', DREAM_PICK_TITLE]
    const diaryMissing = diaryParts.filter((p) => !diary.text.includes(p))
    ev.check('after restart the dream diary page still serves the persisted diary', diary.ok && diaryMissing.length === 0, { status: diary.status, bytes: diary.text.length, missing: diaryMissing }, { status: 200, includes: diaryParts })
    ev.check('after restart the next-step card is still open in today.cards', (today.cards || []).some((c) => c.kind === 'next_step' && c.state === 'open' && saved.nextTitles.includes(c.title)), (today.cards || []).map((c) => ({ kind: c.kind, title: c.title, state: c.state })).slice(0, 8), saved.nextTitles)
    ev.check('after restart board digest story is still in today.board.active', (today.board?.active || []).some((a) => a.projectId === saved.projectId && a.story === saved.digestStory), (today.board?.active || []).map((a) => ({ projectId: a.projectId, story: a.story })), saved.digestStory)
    ev.check('after restart the owed reply is still listed in today.followups', (today.followups || []).some((f) => f.ask === STUB_FOLLOWUP_ASK && f.who === '张三' && String(f.text || '').includes('明天')), (today.followups || []).map((f) => ({ ask: f.ask, who: f.who, text: f.text })), STUB_FOLLOWUP_ASK)

    // Existing views still render the records and outputs.
    await page.goto(options.origin + '/api/mira-projects/workers/view', { timeoutMs: 45000 })
    await waitUntil(async () => { const t = await bodyText(page); return t.includes('后台作业记录') ? t : null }, 30000, 'workers page after restart renders 后台作业记录', 250)
    const workersText = await bodyText(page)
    for (const label of saved.workerLabels) ev.check('after restart workers page still lists kind ' + label, workersText.includes(label), workersText.includes(label), true)
    for (const label of ['成功', '失败', '已取消']) ev.check('after restart workers page still shows job state ' + label, workersText.includes(label), workersText.includes(label), true)
    ev.check('after restart workers page still shows stored job results (assistant look draft)', workersText.includes(saved.lookName), { hasLookDraft: workersText.includes(saved.lookName) }, 'look draft in the stored job result')
    const jobTitles = await page.evaluate('(() => Array.from(document.querySelectorAll(".clip[title]")).map((e) => String(e.getAttribute("title") || "")).filter((t) => t.includes(" · ")))()')
    ev.check('after restart workers page still lists a row for every pre-restart job id', saved.jobs.every((j) => jobTitles.some((t) => t.startsWith(j.id + ' · '))), jobTitles.filter((t) => !saved.jobs.some((j) => t.startsWith(j.id + ' · '))).slice(0, 6), 'row titles for all job ids')
    await ev.shot(page, 'workers-view')
    await page.goto(options.origin + '/api/mira-projects/today/view', { timeoutMs: 45000 })
    await waitUntil(async () => { const t = await bodyText(page); return t.includes('后台作业') ? t : null }, 30000, 'today page after restart renders 后台作业', 250)
    const todayText = await bodyText(page)
    // The today page shows only the newest 8 ledger entries; timer-triggered runs after the restart may legitimately take some of those slots,
    // so this surface only has to render the background section with settled job rows (every job id is checked on the workers page above).
    // today-page.js renders the section heading 后台作业 plus one card per newest job: state chip (成功/失败/已取消) and kind · time (trigger adds ' · 定时' only for timer jobs; owner jobs add no suffix).
    const todayTokens = ['后台作业', '下一步建议', '已取消', '失败', '成功'].filter((t) => todayText.includes(t))
    ev.check('after restart today page still renders its background job section', todayTokens.length === 5, { tokens: todayTokens, bytes: todayText.length }, '后台作业 section with the persisted 下一步建议 jobs in 已取消 / 失败 / 成功 states')
    await ev.shot(page, 'today-view')

    // Foreground conversation works again after restart (and after the earlier failure/cancel/resume).
    await page.goto(options.launchUrl || options.origin, { timeoutMs: 60000 })
    await alignBrowserTimezone(page)
    const sidAfter = await openMira(page, ev, options, saved.sessionId)
    ev.check('after restart the personal assistant is still the same session before the foreground turn', sidAfter === saved.sessionId, sidAfter, saved.sessionId)
    await sendPlainTurn(page, ev, options, sidAfter, '重启以后，刚才后台留下的东西还在吗？', 'after-restart')

    const board = await checkBoard(page, ev)
    await ev.shot(page, 'board')
    const memoryRows = await openMemoryAndCheck(page, ev, options)
    await ev.shot(page, 'memory')
    const projectUi = await checkProjectUi(page, ev, options, saved)
    ev.check('after restart the project page still shows the assistant-picked icon and color', projectUi.icon.icon === saved.icon && projectUi.icon.color === saved.color, { icon: projectUi.icon, saved: { icon: saved.icon, color: saved.color } }, 'same icon and color')
    const snap = await apiGet(options, '/api/mira-projects/state?project=' + encodeURIComponent(saved.projectId))
    ev.check('after restart the state API still returns the persisted overview and task progress', snap.project && snap.project.progress && snap.project.progress.text === saved.overview && (snap.project.threads || []).some((t) => t.progress && t.progress.now === saved.progressNow) && (snap.project.threads || []).some((t) => t.progress && t.progress.waiting === saved.progressWaiting), { progress: snap.project?.progress ?? null, threads: (snap.project?.threads || []).filter((t) => t.progress).map((t) => ({ id: t.id, now: t.progress.now, waiting: t.progress.waiting })).slice(0, 6), icon: snap.project?.icon, color: snap.project?.color }, { overview: saved.overview, now: saved.progressNow, waiting: saved.progressWaiting })
    ev.check('after restart the project icon event is still in the project log', readProjectEvents(options, saved.projectId).some((e) => e.type === 'project.icon' && e.icon === saved.icon && e.by && e.by.kind === 'assistant'), readProjectEvents(options, saved.projectId).filter((e) => e.type === 'project.icon').map((e) => ({ icon: e.icon, color: e.color, by: e.by })), { icon: saved.icon })

    ev.data.probes.board = { stories: board.stories.slice(0, 400), notes: board.notes.map((n) => n.slice(0, 200)) }
    ev.data.probes.memoryRows = memoryRows.slice(0, 10).map((t) => t.slice(0, 120))
    ev.data.probes.projectUi = projectUi
    ev.data.probes.persistedJobs = saved.jobs.length
    ev.check('all pre-restart jobs were found in the ledger after restart', saved.jobs.length >= 10 && saved.jobs.some((j) => j.status === 'failed') && saved.jobs.some((j) => j.status === 'cancelled') && saved.jobs.some((j) => j.kind === 'nextSteps' && j.status === 'succeeded'), { count: saved.jobs.length, states: saved.jobs.map((j) => j.kind + ':' + j.status) }, 'succeeded, failed and cancelled jobs present')
    ev.data.status = 'passed'
    ev.save()
    return { status: 'passed', evidence: ev.fileName(), sessionId: sidAfter, checksPassed: ev.data.checksPassed, checksTotal: ev.data.checksTotal, screenshots: ev.data.screenshots, persistedJobs: saved.jobs.length }
  } catch (error) {
    ev.data.status = 'failed'
    ev.data.failure = { message: errorText(error), stack: String(error && error.stack ? error.stack : '').slice(0, 4000) }
    ev.save()
    throw error
  }
}
