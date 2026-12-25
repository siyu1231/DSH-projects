import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

let client
runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } },
})
const event = (type, data, seq = 1) => ({ type: 'event', event: { type, data, seq, time: 1000 } })
const content = text => [{ type: 'text', text }]

test('execution view distinguishes admitted input, output and tool evidence without inventing live history', () => {
  const rows = client.executionRows([
    event('user/message', { content: content('notification: 2 unread') }, 1),
    event('tool/call', { name: 'inbox_read', arguments: '{"limit":2}' }, 2),
    event('tool/result', { message: { content: content('actual inbox content') } }, 3),
    event('assistant/message', { message: { content: [...content('visible answer'), { type: 'reasoning', text: 'private reasoning' }] } }, 4),
    event('request/header', { headers: { Authorization: 'header-private' } }, 5),
    { type: 'transient', event: { type: 'assistant/live-chunk', data: { text: 'not settled' } } },
  ])
  assert.equal(rows.length, 4)
  assert.equal(rows[0].label, '会话收到的输入')
  assert.equal(rows[2].text, 'actual inbox content')
  assert.equal(rows[3].text, 'visible answer')
  assert.doesNotMatch(JSON.stringify(rows), /private reasoning|header-private|not settled/)
})

test('execution view excludes tool-private meta and masks credential fields', () => {
  const rows = client.executionRows([
    event('tool/call', { name: 'fetch', arguments: JSON.stringify({ path: 'notes.md', apiKey: 'fixture-key', nested: { token: 'fixture-token' }, headers: { Authorization: 'fixture-header' } }) }),
    event('tool/result', { message: { content: content('Authorization: Bearer fixture-bearer') }, meta: { private: 'fixture-meta' } }),
  ])
  assert.match(rows[0].code, /notes.md/)
  assert.doesNotMatch(JSON.stringify(rows), /fixture-key|fixture-token|fixture-header|fixture-bearer|fixture-meta/)
})

test('a task sub-agent shows its owning member and distinguishes running, stopped and persisted states', () => {
  assert.equal(JSON.stringify(client.agentChildState({ status: 'stopping', running: true })), JSON.stringify({ key: 'stopping', label: '正在停止', detail: '正在停止', tone: 'idle' }))
  assert.equal(client.agentChildState({ status: 'running', running: true }).label, '运行中')
  const saved = client.agentChildState({ status: 'not_loaded', running: false })
  assert.equal(saved.key, 'persisted'); assert.equal(saved.label, '已保存'); assert.doesNotMatch(saved.detail, /已结束/)
  assert.equal(client.agentChildState({ status: 'idle', running: false }).key, 'ended')
  assert.equal(client.agentChildOwner({ name: '小陈' }, { assignee: 'w1' }), '小陈')
  assert.equal(client.agentChildOwner(null, { assignee: 'w1', assigneeName: '编码助手' }), '编码助手')
})

test('an owner message with a steer receipt renders delivered, processed and discarded wording', () => {
  assert.equal(client.steerReceiptLabel('delivered'), '已送达执行者')
  assert.equal(client.steerReceiptLabel('processed'), '已处理')
  assert.match(client.steerReceiptLabel('discarded'), /重新投递/)
})
