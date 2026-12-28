import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ProjectStore, COORDINATOR } from '../lib/store.js'
import { Actions } from '../lib/actions.js'
import { Driver } from '../lib/driver.js'

// A real Driver over a temp store, with a controllable host session factory.
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'mira-opening-'))
  const store = new ProjectStore(root, { warn() {} })
  store.load()
  const agents = new Map(), created = [], followups = []
  let gate, createStarted
  let holdNext = false, failNext = false
  const ctx = { logger: { warn() {} }, agents: { get: id => agents.get(id) }, get: () => undefined, sessions: { async flush() {} } }
  const driver = new Driver(ctx, store, c => c, { rolePrompt: () => 'role', wakeText: (_p, _k, _u, _r, notice) => `<mira-wake>${notice}</mira-wake>`, continuityNotice: () => '[接续]', nudge: 'nudge', unanswered: 'unanswered' })
  driver.controller = {
    async create(request) {
      created.push({ sessionId: request.sessionId, request })
      if (holdNext) {
        holdNext = false
        createStarted()
        await gate
      }
      if (failNext) {
        failNext = false
        throw new Error('session create failed')
      }
      const agent = { id: request.sessionId, status: 'idle', session: { id: request.sessionId, requestHeader: () => undefined }, ctx: { on() { return () => {} }, systemPrompt: { section() {} } },
        followup(content) { followups.push({ session: request.sessionId, text: content[0].text }) }, async whenIdle() {} }
      agents.set(agent.id, agent)
      return { sessionId: agent.id }
    },
    async resolveAgent(id) { return agents.has(id) ? { agent: agents.get(id) } : { error: new Error('not found') } },
  }
  // The page's Actions layer wakes through a scheduling facade; these tests drive the real Driver's run explicitly.
  const actions = new Actions(store, { deliver() {}, status: () => 'idle', childrenOf: () => [], memberModel: () => null })
  t.after(() => { driver.stop(); rmSync(root, { recursive: true, force: true }) })
  const { projectId } = actions.createProject({ name: '并发唤醒验收' })
  const project = store.get(projectId)
  return { driver, actions, projectId, project, created, followups,
    hold(nextGate, started) { holdNext = true; gate = nextGate; createStarted = started },
    failNextCreate() { failNext = true } }
}

test('opening a rebound project conversation while its replacement is being created joins that creation instead of binding a second session', async t => {
  const f = setup(t)
  const first = await f.driver.openChat(f.project)
  assert.equal(f.created.length, 1)
  await f.actions.configureProject({ projectId: f.projectId, expectedRevision: 0, name: f.project.name, instructions: '新说明',
    members: f.project.members.filter(m => m.kind === 'assistant' && m.active !== false).map(({ id, name, role, persona }) => ({ id, name, role, persona })) })

  let release, markStarted
  const gate = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { markStarted = resolve })
  f.hold(gate, markStarted)
  // Observe that the wake really reached ensureAgent while the opening create is still in flight.
  const original = f.driver.ensureAgent.bind(f.driver)
  let calls = 0, wakeEntered
  const entered = new Promise(resolve => { wakeEntered = resolve })
  f.driver.ensureAgent = (...args) => { if (++calls === 2) wakeEntered(); return original(...args) }

  const opening = f.driver.openChat(f.project)
  await started
  const wake = f.driver.run(f.projectId, COORDINATOR, { running: false, again: false, reason: 'configuration', wokenThrough: 0 })
  await entered
  await new Promise(resolve => setTimeout(resolve, 30)) // give a broken second ensureAgent time to reach create
  assert.equal(f.created.length, 2, 'only the in-flight replacement was sent to the host')
  assert.equal(f.project.sessions.get(COORDINATOR).generation, 2, 'no third generation was bound')
  release()
  const [opened] = await Promise.all([opening, wake])

  const latest = f.project.sessions.get(COORDINATOR)
  assert.equal(opened, latest.sessionId, 'openChat returns the bound replacement')
  assert.equal(latest.generation, 2)
  assert.equal(latest.continuity, true)
  assert.notEqual(opened, first)
  assert.deepEqual(f.created.map(c => c.sessionId), [first, opened], 'the replacement is created exactly once')
  assert.equal(f.project.events.filter(e => e.type === 'session.bound' && e.key === COORDINATOR).length, 2, 'one binding per session, no superseded gen 3')
  assert.ok(f.followups.length > 0)
  assert.ok(f.followups.every(f => f.session === opened), 'the wake uses the same live replacement as the conversation')
  const notices = f.followups.map(f => f.text).join('\n').match(/\[接续\]/g) ?? []
  assert.equal(notices.length, 1, 'joining callers do not duplicate the continuity notice')
  assert.equal(await f.driver.openChat(f.project), opened, 'later opens reuse the same session')
  assert.equal(f.created.length, 2)
})

test('a failed replacement creation is shared, leaves no agent to reuse, and a later call can retry with one continuity notice', async t => {
  const f = setup(t)
  const first = await f.driver.openChat(f.project)
  await f.actions.configureProject({ projectId: f.projectId, expectedRevision: 0, name: f.project.name, instructions: '失败后重试',
    members: f.project.members.filter(m => m.kind === 'assistant' && m.active !== false).map(({ id, name, role, persona }) => ({ id, name, role, persona })) })
  f.failNextCreate()
  const results = await Promise.allSettled([f.driver.ensureAgent(f.project, COORDINATOR), f.driver.openChat(f.project)])
  assert.ok(results.every(r => r.status === 'rejected'), 'both callers observe the host failure')
  assert.equal(results[0].reason, results[1].reason, 'both joined the same failed creation')
  assert.equal(results[0].reason.message, 'session create failed')
  assert.equal(f.created.length, 2, 'one replacement attempt for the concurrent callers')
  const failedBinding = f.project.sessions.get(COORDINATOR).sessionId
  assert.notEqual(failedBinding, first)
  const retried = await f.driver.openChat(f.project)
  assert.notEqual(retried, failedBinding)
  assert.equal(f.created.length, 3, 'the failed attempt was not left cached; the next call retried once')
  assert.equal(f.project.sessions.get(COORDINATOR).sessionId, retried)
  assert.equal(f.project.sessions.get(COORDINATOR).generation, 3)
  f.actions.ownerPost({ projectId: f.projectId, text: '现在可以继续了吗' })
  await f.driver.run(f.projectId, COORDINATOR, { running: false, again: false, reason: 'message', wokenThrough: 0 })
  const retriedWakes = f.followups.filter(followup => followup.session === retried)
  assert.ok(retriedWakes.length > 0)
  assert.equal(retriedWakes.map(followup => followup.text).join('\n').match(/\[接续\]/g)?.length, 1)
  assert.ok(f.followups.every(followup => followup.session === retried), 'the wake goes to the retried live session')
})
