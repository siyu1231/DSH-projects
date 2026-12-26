// Exact partial-ACK contract for an observation item received while the owner has observation sync paused.
// A paused device keeps its queue: the HTTP batch is accepted, but the single item receipt is an error and nothing is stored.
export const PAUSED_OBSERVATION_CODE = 'OBSERVATION_PAUSED'
export const PAUSED_OBSERVATION_MESSAGE = '设备同步已暂停，待发资料保留在设备'

export function pausedObservationReceipt(result, eventId) {
  const bad = []
  if (!result || typeof result !== 'object') bad.push('response missing')
  else {
    if (result.status !== 200) bad.push('HTTP status must be 200, got ' + result.status)
    if (result.ok !== true) bad.push('response.ok must be true')
  }
  const body = result && result.json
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
