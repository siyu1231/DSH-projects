/**
 * Ticket #8: a steer's receipt follows the real DSH session (delivered → processed / discarded), and a steer DSH never
 * claimed or discarded is given back to the wake loop even when the round it interrupted answered.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectStore } from '../lib/store.js'
import { Driver } from '../lib/driver.js'
import { snapshot } from '../lib/http.js'

/** A project whose coordinator runs in session-c; each message handed to DSH carries a fresh id, like createUserMessage. */
function world(t) {
  const root = mkdtempSync(join(tmpdir(), 'mira-steer-receipt-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new ProjectStore(root, { warn() {} }); store.load()
  const projectId = store.createProject({ name: '回执' }).projectId
  const got = []; let handed = 0; let said = 0
  const agent = { id: 'session-c', session: { id: 'session-c' }, status: 'running', followup(m) { got.push(m.content[0].text) }, steer(m) { got.push(m.content[0].text) }, async whenIdle() {} }
  const ctx = { logger: { warn() {} }, sessions: { async flush() {} }, agents: { get: id => id === 'session-c' ? agent : undefined, withoutInitiator: fn => fn() } }
  const driver = new Driver(ctx, store, content => ({ id: `dsh-${++handed}`, content }))
  store.append(projectId, { type: 'session.bound', key: 'coordinator', sessionId: 'session-c', generation: 1 })
  const say = text => store.append(projectId, { type: 'message.posted', messageId: `m_${++said}`, threadId: null, author: { kind: 'human', id: 'owner' }, trust: 'principal', text, to: ['coordinator'] })
  const message = id => snapshot(store, driver, projectId).project.chat.find(m => m.id === id)
  return { root, store, projectId, driver, agent, got, say, message }
}

test('a steer is handed in with a delivered receipt, and only DSH claiming it marks it processed', t => {
  const w = world(t)
  w.driver.turns.set('session-c', { projectId: w.projectId, key: 'coordinator', platform: false, replied: false, readThrough: 0 })
  w.driver.slots.set(`${w.projectId}|coordinator`, { timer: null, running: true, again: false, wokenThrough: 0 })
  const said = w.say('先把 Elfy 装上')
  w.driver.deliver(said, 'message')
  assert.equal(w.got.length, 1); assert.match(w.got[0], /reason="steer"/)
  assert.deepEqual(w.message(said.messageId).receipt && { state: w.message(said.messageId).receipt.state, key: w.message(said.messageId).receipt.key }, { state: 'delivered', key: 'coordinator' })
  const steerId = w.driver.turns.get('session-c').steers[0].dshId
  assert.equal(steerId, 'dsh-1')
  assert.equal(w.driver.steerClaimed(w.agent, { id: 'something-else' }), false)
  assert.equal(w.message(said.messageId).receipt.state, 'delivered', 'an unrelated inbox claim does not settle it')
  assert.equal(w.driver.steerClaimed(w.agent, { id: steerId }), true)
  assert.equal(w.message(said.messageId).receipt.state, 'processed')
  // A fresh store over the same data dir replays the receipts.
  const again = new ProjectStore(w.root, { warn() {} }); again.load()
  assert.equal(again.get(w.projectId).steers.get(said.messageId).state, 'processed')
  assert.equal(again.get(w.projectId).steers.get(said.messageId).key, 'coordinator')
  assert.equal(w.driver.steerClaimed(w.agent, { id: steerId }), false, 'a claim is settled once')
  const other = w.say('普通群聊消息')
  assert.equal(w.message(other.messageId).receipt, undefined, 'a message never steered carries no receipt')
})

test('a steer arriving as the round closes is given back even when that round answered: DSH never claimed it', async t => {
  const w = world(t)
  w.say('先做这个')
  const slot = { timer: null, running: true, again: false, wokenThrough: 0 }
  w.driver.slots.set(`${w.projectId}|coordinator`, slot)
  w.driver.ensureAgent = async () => ({ agent: w.agent, continuity: false })
  w.driver.registerScoped = () => {}
  w.agent.status = 'idle'
  let rounds = 0, said, steerId; const states = []
  w.agent.whenIdle = async () => {
    w.agent.status = 'running'
    const turn = w.driver.turns.get('session-c')
    if (++rounds === 1) {
      said = w.say('改成装 Elfy')
      w.driver.deliver(said, 'message')
      steerId = turn.steers[0].dshId
      states.push(w.message(said.messageId).receipt.state)
      turn.platform = true; turn.replied = true; turn.readThrough = said.seq
    } else {
      w.driver.steerClaimed(w.agent, { id: steerId })
      states.push(w.message(said.messageId).receipt.state)
      turn.platform = true; turn.replied = true; turn.readThrough = said.seq
    }
    w.agent.status = 'idle'
  }
  await w.driver.run(w.projectId, 'coordinator', slot)
  assert.deepEqual(states, ['delivered', 'processed'])
  assert.equal(rounds, 2, 'the round that closed without DSH taking the steer is followed by a proper wake')
  assert.equal(w.got.length, 3, 'wake, steer, wake')
  assert.equal(w.got.filter(x => /reason="steer"/.test(x)).length, 1, 'the steer text is handed in once')
  assert.equal(slot.wokenThrough, said.seq); assert.equal(w.store.get(w.projectId).cursors.get('coordinator'), said.seq)
  assert.equal(w.message(said.messageId).receipt.state, 'processed')
})

test('a steer DSH discards is marked discarded and given back to the wake loop', async t => {
  const w = world(t)
  w.say('先做这个')
  const slot = { timer: null, running: true, again: false, wokenThrough: 0 }
  w.driver.slots.set(`${w.projectId}|coordinator`, slot)
  w.driver.ensureAgent = async () => ({ agent: w.agent, continuity: false })
  w.driver.registerScoped = () => {}
  w.agent.status = 'idle'
  let rounds = 0, said, steerId; const states = []
  w.agent.whenIdle = async () => {
    w.agent.status = 'running'
    const turn = w.driver.turns.get('session-c')
    if (++rounds === 1) {
      said = w.say('改成装 Elfy')
      w.driver.deliver(said, 'message')
      steerId = turn.steers[0].dshId
      assert.equal(w.driver.steerDiscarded(w.agent, { id: steerId }), true)
      states.push(w.message(said.messageId).receipt.state)
      turn.platform = true; turn.replied = true; turn.readThrough = 0
    } else {
      turn.platform = true; turn.replied = true; turn.readThrough = said.seq
    }
    w.agent.status = 'idle'
  }
  await w.driver.run(w.projectId, 'coordinator', slot)
  assert.deepEqual(states, ['discarded'])
  assert.equal(rounds, 2, 'the dropped words wake the executor again as an ordinary round')
  assert.equal(w.got.length, 3, 'wake, steer, wake')
  assert.equal(w.got.filter(x => /reason="steer"/.test(x)).length, 1, 'never re-steered into the next round')
  assert.equal(slot.wokenThrough, said.seq); assert.equal(w.store.get(w.projectId).cursors.get('coordinator'), said.seq)
  assert.equal(w.message(said.messageId).receipt.state, 'processed', 'once the later wake answered them, the words are processed')
})

test('words typed into a task\'s own DSH Session mid-round get a receipt from DSH\'s real inbox', t => {
  const w = world(t)
  w.store.append(w.projectId, { type: 'thread.opened', threadId: 't_typed', title: '写文档', brief: '', assignee: 'executor', openedBy: { kind: 'human', id: 'owner' } })
  w.store.append(w.projectId, { type: 'session.bound', key: 'w:t_typed', sessionId: 'session-w', generation: 1 })
  const posted = w.store.append(w.projectId, { type: 'message.posted', messageId: 'm_typed', threadId: 't_typed', author: { kind: 'human', id: 'owner' }, trust: 'principal', text: '补充要求', mentions: [], to: [], native: true, digest: true })
  const worker = { ...w.agent, id: 'session-w', session: { id: 'session-w' } }
  w.driver.turns.set('session-w', { projectId: w.projectId, key: 'w:t_typed', platform: false, replied: false, readThrough: 0 })
  const slot = { timer: null, running: true, again: false, wokenThrough: 0 }
  w.driver.slots.set(`${w.projectId}|w:t_typed`, slot)
  const typed = { id: 'dsh-typed-1', source: { kind: 'user' }, content: [{ type: 'text', text: '补充要求' }] }
  const receipt = { projectId: w.projectId, key: 'w:t_typed', messageId: posted.messageId, seq: posted.seq }
  const line = () => snapshot(w.store, w.driver, w.projectId).project.threads.find(x => x.id === 't_typed').timeline.find(x => x.id === 'm_typed')
  assert.equal(w.driver.trackTypedSteer(worker, { ...typed, source: { kind: 'plugin' } }, receipt), false, 'only the owner\'s typed words count')
  assert.equal(line().receipt, undefined, 'nothing recorded for a non-owner message')
  assert.equal(w.driver.trackTypedSteer(worker, typed, receipt), true)
  assert.equal(w.driver.trackTypedSteer(worker, typed, receipt), false, 'the same DSH message is followed once')
  assert.equal(line().receipt.state, 'delivered')
  assert.equal(line().receipt.key, 'w:t_typed')
  assert.equal(w.driver.turns.get('session-w').steers.length, 1)
  assert.equal(w.driver.turns.get('session-w').steeredFrom, 0, 'if the round ends without claiming it, the wake loop gives the words back')
  assert.equal(w.driver.steerClaimed(worker, { id: 'another-message' }), false)
  assert.equal(line().receipt.state, 'delivered', 'an unrelated claim does not settle it')
  assert.equal(w.driver.steerClaimed(worker, { id: typed.id }), true)
  assert.equal(line().receipt.state, 'processed')
  const again = new ProjectStore(w.root, { warn() {} }); again.load()
  assert.equal(again.get(w.projectId).steers.get(posted.messageId).state, 'processed')
  // A steer nobody is waiting on (no round open for that task) is left to DSH: no receipt invented.
  const idle = { id: 'session-x', session: { id: 'session-x' }, status: 'idle' }
  assert.equal(w.driver.trackTypedSteer(idle, { ...typed, id: 'dsh-typed-2' }, { ...receipt, messageId: 'm_other' }), false)
})

