// Exact partial-ACK contract for an observation item received while the owner has observation sync paused.
// A paused device keeps its queue: the HTTP batch is accepted, but the single item receipt is an error and nothing is stored.
import fs from 'node:fs'
import path from 'node:path'

export const PAUSED_OBSERVATION_CODE = 'OBSERVATION_PAUSED'
export const PAUSED_OBSERVATION_MESSAGE = '设备同步已暂停，待发资料保留在设备'

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
function requireObject(value, label) {
  if (!isObject(value)) throw new Error(label + ': expected a JSON object, got ' + String(JSON.stringify(value) ?? value).slice(0, 200))
  return value
}

// The control channel wraps every command as { id, ok, result, error }. Raw device commands return the mock
// gateway's fetch result in `result`: { status, ok, body } where body is decoded JSON (never `json`). HTTP 4xx
// therefore has outer ok=false/error='HTTP <status>' while still carrying that result for negative assertions.
export function mockGatewayResult(envelope, label = 'mock device command') {
  requireObject(envelope, label + ': mock control response')
  const result = requireObject(envelope.result, label + ': mock gateway result')
  const bad = []
  if (!Number.isInteger(result.status) || result.status < 200 || result.status > 599) bad.push('result.status must be an HTTP status')
  if (typeof result.ok !== 'boolean' || result.ok !== (result.status >= 200 && result.status < 300)) bad.push('result.ok must match result.status')
  if (!isObject(result.body)) bad.push('result.body must be the decoded JSON object (a missing body or a json-only shape is not a gateway response)')
  if (typeof envelope.ok !== 'boolean' || envelope.ok !== (result.status < 400)) bad.push('control ok must match the mock HTTP result')
  if (envelope.error !== (envelope.ok === true ? null : 'HTTP ' + result.status)) bad.push('control error must match the mock HTTP result')
  if (bad.length) throw new Error(label + ': mock gateway response contract mismatch: ' + bad.join('; '))
  return result
}

export function mockCommandResult(envelope, label = 'mock command') {
  requireObject(envelope, label + ': mock control response')
  if (envelope.ok !== true || envelope.error !== null) throw new Error(label + ': mock command failed: ' + JSON.stringify(envelope).slice(0, 300))
  return requireObject(envelope.result, label + ': mock command result')
}

// computer-start is a control command, not a gateway fetch: its result is the mock computer created from real
// product Settings/Link, with folderId from Settings.addFolder (or null before a folder is added).
export function startedMockComputer(envelope) {
  const started = mockCommandResult(envelope, 'mock computer start')
  const bad = []
  if (typeof started.computerId !== 'string' || !started.computerId) bad.push('computerId must be a non-empty string')
  if (typeof started.name !== 'string' || !started.name) bad.push('name must be a non-empty string')
  if (!(started.folderId === null || typeof started.folderId === 'string')) bad.push('folderId must be a string or null')
  if (typeof started.online !== 'boolean') bad.push('online must be a boolean')
  if (bad.length) throw new Error('mock computer start contract mismatch: ' + bad.join('; '))
  return started
}

// POST /action returns the operation object directly. op=computers is { computers, joins, program }, with each view
// carrying the same id/name/online/paused/executors fields the settings UI reads. Null just means the mock has not
// polled into the list yet; a wrapped or missing list is a contract mismatch, not an empty list.
export function operationComputer(response, computerId) {
  const data = requireObject(response, 'computers action response')
  if (!Array.isArray(data.computers)) throw new Error('computers action response must carry computers: [] directly')
  const computer = data.computers.find((item) => isObject(item) && item.id === computerId) ?? null
  if (computer) {
    const bad = []
    if (typeof computer.name !== 'string' || !computer.name) bad.push('name must be a non-empty string')
    if (typeof computer.online !== 'boolean') bad.push('online must be a boolean')
    if (!isObject(computer.executors)) bad.push('executors must be an object')
    if (bad.length) throw new Error('computers action entry contract mismatch: ' + bad.join('; '))
  }
  return computer
}

// GET /state?project=<id> returns the raw snapshot { project: { threads }, ... }. Its task timeline rows are
// { kind: 'message', ...message }; replies are assistant messages carrying the unique mock marker.
export function projectTaskCard(snapshot, threadId) {
  const state = requireObject(snapshot, 'project state response')
  const threads = state.project && state.project.threads
  if (!Array.isArray(threads)) throw new Error('project state response must carry project.threads: [] directly')
  return threads.find((thread) => isObject(thread) && thread.id === threadId) ?? null
}
export function projectTaskReplies(card, marker) {
  requireObject(card, 'project task card')
  if (!Array.isArray(card.timeline)) throw new Error('project task card must carry timeline: [] directly')
  return card.timeline.filter((row) => row && row.kind === 'message' && row.author && row.author.kind === 'assistant' && String(row.text || '').includes(marker))
}

const PROJECT_ID = /^p_[a-z0-9]+$/

// Project messages live in <dshHome>/mira-projects/<projectId>/events.jsonl, separate from the global
// _hub/hub/events.jsonl. Take the project id from the raw project snapshot and require that same id here.
export function projectStateId(snapshot) {
  const state = requireObject(snapshot, 'project state response')
  const project = requireObject(state.project, 'project state response: project')
  if (typeof project.id !== 'string' || !PROJECT_ID.test(project.id)) throw new Error('project state response: project.id must be a project id, got ' + String(project.id))
  return project.id
}

// Strict journal reader: a missing/unreadable file or any malformed line fails loudly. An empty event list is
// never inferred from absence; callers can only inspect the chosen project's real, complete journal.
export function readProjectEvents(projectsRoot, projectId, type) {
  if (typeof projectsRoot !== 'string' || projectsRoot.trim() === '') throw new Error('project journal projects root must be a non-empty string')
  if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) throw new Error('project journal project id must be a safe p_ id, got ' + String(projectId))
  if (type !== undefined && (typeof type !== 'string' || type.trim() === '')) throw new Error('project journal event type must be a non-empty string when provided')
  const file = path.join(projectsRoot, projectId, 'events.jsonl')
  let text
  try {
    const info = fs.lstatSync(file)
    if (!info.isFile()) throw new Error('not a regular file')
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error('project journal unreadable: ' + file + ': ' + String(error && error.message ? error.message : error))
  }
  const lines = text.split(/\r?\n/)
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) throw new Error('project journal malformed: empty journal ' + file)
  const events = lines.map((line, index) => {
    if (line.trim() === '') throw new Error('project journal malformed: blank line ' + (index + 1) + ' in ' + file)
    let event
    try { event = JSON.parse(line) } catch { throw new Error('project journal malformed: invalid JSON on line ' + (index + 1) + ' in ' + file) }
    if (!isObject(event)) throw new Error('project journal malformed: line ' + (index + 1) + ' is not a JSON object in ' + file)
    return event
  })
  return type === undefined ? events : events.filter((event) => event.type === type)
}

// The mock computer reply is a project-thread assistant message in that same project journal.
export function taskAssistantReplies(events, options) {
  if (!Array.isArray(events)) throw new Error('project journal events must be an array')
  const threadId = isObject(options) ? options.threadId : undefined
  const marker = isObject(options) ? options.marker : undefined
  if (typeof threadId !== 'string' || threadId.trim() === '' || typeof marker !== 'string' || marker.trim() === '') throw new Error('task assistant replies require a non-empty threadId and marker')
  return events.filter((event) => isObject(event) && event.type === 'message.posted' && event.threadId === threadId && isObject(event.author) && event.author.kind === 'assistant' && String(event.text || '').includes(marker))
}

// GET /personal projects stored messages with `id` (not `messageId`), `replyTo`, `refs` and `author`.
export function personalHistoryReply(personal, { replyTo, marker }) {
  const snapshot = requireObject(personal, 'personal snapshot')
  if (!Array.isArray(snapshot.messages)) throw new Error('personal snapshot must carry messages: [] directly')
  const reply = snapshot.messages.find((m) => m && m.author && m.author.kind === 'assistant' && m.replyTo === replyTo && String(m.text || '').includes(marker)) ?? null
  if (reply) {
    const bad = []
    if (typeof reply.id !== 'string' || !reply.id) bad.push('projected message id must be a non-empty string')
    if (!Array.isArray(reply.refs)) bad.push('projected refs must be an array')
    if (reply.messageId !== undefined) bad.push('projected messages expose id, not messageId')
    if (bad.length) throw new Error('personal history message contract mismatch: ' + bad.join('; '))
  }
  return reply
}

// The real computer Link goes offline and backs off when its long-poll loses the Web process. After a restart
// wait for that same mock process to report the exact computer online again; a wrong device or truthy non-boolean
// never passes. Real timers are injectable so the timing policy can be checked deterministically.
export async function waitForMockComputerOnline(ping, { deviceId, timeoutMs = 65000, intervalMs = 1000, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  if (typeof ping !== 'function') throw new TypeError('mock ping must be a function')
  if (typeof deviceId !== 'string' || !deviceId) throw new Error('expected mock device id must be a non-empty string')
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('mock reconnect timeoutMs must be positive')
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new Error('mock reconnect intervalMs must be positive')
  const deadline = now() + timeoutMs
  for (;;) {
    const pong = await ping()
    const sameDevice = Boolean(pong) && pong.deviceId === deviceId
    const computerOnline = Boolean(pong && pong.computer && pong.computer.online === true)
    if (sameDevice && computerOnline) return pong
    if (now() >= deadline) throw new Error('mock computer for ' + deviceId + ' did not become online within ' + timeoutMs + ' ms: ' + JSON.stringify({ deviceId: pong && pong.deviceId !== undefined ? pong.deviceId : null, computerOnline, at: now() }))
    await sleep(intervalMs)
  }
}

export function pausedObservationReceipt(result, eventId) {
  const bad = []
  if (!result || typeof result !== 'object') bad.push('response missing')
  else {
    if (result.status !== 200) bad.push('HTTP status must be 200, got ' + result.status)
    if (result.ok !== true) bad.push('response.ok must be true')
  }
  // httpResult(mock.rpc('raw'|'ingest', ...)) returns the mock gateway's { status, ok, body } shape.
  const body = result && result.body
  if (!body || typeof body !== 'object') bad.push('JSON body missing')
  else if (body.ok !== true) bad.push('body.ok must be true')
  const receipts = body && body.receipts
  if (!Array.isArray(receipts)) bad.push('receipts must be an array')
  else if (receipts.length !== 1) bad.push('expected exactly one receipt, got ' + receipts.length)
  let receipt = null
  if (Array.isArray(receipts) && receipts.length === 1) {
    receipt = receipts[0]
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) bad.push('receipt must be an object')
    else {
      const fields = Object.keys(receipt).sort()
      if (fields.join(',') !== 'code,error,eventId,status') bad.push('receipt fields must be exactly code, error, eventId, status; got ' + fields.join(', '))
      if (receipt.eventId !== eventId) bad.push('receipt.eventId must be ' + eventId)
      if (receipt.status !== 'error') bad.push('receipt.status must be error')
      if (receipt.code !== PAUSED_OBSERVATION_CODE) bad.push('receipt.code must be ' + PAUSED_OBSERVATION_CODE)
      if (receipt.error !== PAUSED_OBSERVATION_MESSAGE) bad.push('receipt.error must be ' + JSON.stringify(PAUSED_OBSERVATION_MESSAGE))
    }
  }
  if (bad.length) throw new Error('paused observation ingest contract mismatch: ' + bad.join('; '))
  return receipt
}


// After Web restart, the activity list renders newest first: raw2 is a text-only observation (no key image),
// while raw1 is the earlier entry that owns the uploaded PNG. Match the two records independently and require
// raw1's thumbnail to be completely loaded from the real observation image endpoint. Unrelated or ambiguous
// entries never satisfy the wait; the caller can keep polling until both exact records are ready.
const OBSERVATION_THUMBNAIL_SRC = /^\/api\/mira-projects\/observation\/image\?ref=hub%23[1-9]\d*$/
export function persistedRawObservationsView(items) {
  if (!Array.isArray(items)) throw new Error('observation list must be an array')
  const raw1Entries = items.filter((item) => isObject(item) && typeof item.text === 'string' && item.text.includes(OBS_TITLE1) && item.text.includes(OBS_TEXT1))
  const raw2Entries = items.filter((item) => isObject(item) && typeof item.text === 'string' && item.text.includes(OBS_TITLE2) && item.text.includes(OBS_TEXT2))
  if (raw1Entries.length !== 1 || raw2Entries.length !== 1) return null
  const raw1 = raw1Entries[0]
  const raw2 = raw2Entries[0]
  if (raw1 === raw2) return null
  const img = raw1.img
  if (!isObject(img)) return null
  if (typeof img.src !== 'string' || !OBSERVATION_THUMBNAIL_SRC.test(img.src)) return null
  if (img.complete !== true) return null
  if (!Number.isFinite(img.w) || img.w <= 0 || !Number.isFinite(img.h) || img.h <= 0) return null
  return { raw1, raw2 }
}

// Ticket #16 mock observation input. Both records are in the same past ten-minute window and source, matching
// observations.js fold's `${deviceId}|${source}|${minutes}|${start}` key, so the real scheduler must emit ONE summary.
export const OBS_APP = 'MIRA_T16_APP 记账工具'
export const OBS_TITLE1 = 'MIRA_T16_OBS_TITLE 十月报销单'
export const OBS_TEXT1 = 'MIRA_T16_OBS_TEXT 十月报销单需在周五前提交到共享目录，附件已经准备好。'
export const OBS_TITLE2 = 'MIRA_T16_OBS_TITLE2 整理报销附件'
export const OBS_TEXT2 = 'MIRA_T16_OBS_TEXT2 把十月报销单的发票扫描件放进了共享目录。'

export function t16ObservationEvents(now, sha256, size) {
  const occurredAt = Math.floor((now - 20 * 60000) / 600000) * 600000 + 9 * 60000
  const event1 = { eventId: 't16-obs-001', localSeq: 1, source: 'screen', occurredAt, app: OBS_APP, title: OBS_TITLE1, text: OBS_TEXT1, media: { sha256, size, mime: 'image/png', width: 160, height: 90, chunks: [sha256] } }
  const event2 = { eventId: 't16-obs-002', localSeq: 2, source: 'screen', occurredAt: occurredAt + 1000, app: OBS_APP, title: OBS_TITLE2, text: OBS_TEXT2 }
  return { occurredAt, events: [event1, event2] }
}

// observations.js summarize() emits observation.summary with source=window.source (the raw window's source, here
// screen). view() exposes that source, source:event.source, plus sourceRefs/refs, summaryVersion/version and trust.
// `?source=summary` is only the snapshot query filter that selects summary records, never the returned source.
// The raw snapshot API view omits kind; the personal projection adds kind='observation.summary', so a present kind
// must be that value and absence is valid only because this same validator also requires all real view fields.
export function observationSummaryContract(summary, { source = 'screen', count = 2, refs = [], lines = [] } = {}) {
  const item = requireObject(summary, 'observation summary')
  const bad = []
  if (item.kind !== undefined && item.kind !== 'observation.summary') bad.push('kind must be observation.summary when present')
  if (item.title !== '活动窗口摘要') bad.push('title must be 活动窗口摘要')
  if (item.source !== source) bad.push('source must be the summarized window source ' + JSON.stringify(source) + ' (not the snapshot summary filter)')
  if (item.summaryVersion !== 1) bad.push('summaryVersion must be 1 for the first window summary')
  if (item.trust !== 'observation') bad.push('trust must be observation for screen observations')
  if (!Array.isArray(item.sourceRefs)) bad.push('sourceRefs must be an array')
  else if (item.sourceRefs.length !== refs.length || refs.some((ref) => !item.sourceRefs.includes(ref))) bad.push('sourceRefs must be exactly ' + JSON.stringify(refs))
  if (typeof item.text !== 'string') bad.push('text must be a string')
  else {
    const heading = `本窗口共${count}条观察。`
    if (!item.text.startsWith(heading)) bad.push('text must start with ' + JSON.stringify(heading))
    else if (lines.length) {
      const expected = [heading, ...lines].join('\n')
      if (item.text !== expected) bad.push('text must be exactly ' + JSON.stringify(expected))
    }
  }
  if (bad.length) throw new Error('observation summary contract mismatch: ' + bad.join('; '))
  return item
}

// POST /action op=post returns only { messageId }. The owner's words and execution place live on the persisted
// message.posted event (threadId) and the task already read from project state (computer/runner).
export function acceptedOwnerPost(receipt, events, { threadId, text }) {
  const bad = []
  const messageId = receipt && typeof receipt === 'object' && !Array.isArray(receipt) ? receipt.messageId : undefined
  if (typeof messageId !== 'string' || messageId.trim() === '') bad.push('response.messageId must be a non-empty string')
  let event = null
  if (typeof messageId === 'string' && messageId.trim() !== '') {
    event = (Array.isArray(events) ? events : []).find((e) => e && e.type === 'message.posted' && e.messageId === messageId) ?? null
    if (!event) bad.push('no persisted message.posted for ' + messageId)
    else {
      if (event.threadId !== threadId) bad.push('persisted message threadId must be ' + threadId)
      if (!event.author || event.author.kind !== 'human') bad.push('persisted message author must be human')
      if (event.text !== text) bad.push('persisted message text must equal the owner task text')
    }
  }
  if (bad.length) throw new Error('owner task post contract mismatch: ' + bad.join('; '))
  return event
}
