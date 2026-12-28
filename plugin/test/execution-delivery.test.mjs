/**
 * Ticket #6: member execution — the woken turn is durable, a plain-text answer counts as the reply, files produced in
 * the member's own work folder become task deliveries, and a restart adopts DSH's auto-resumed turn or re-announces.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COORDINATOR, ProjectStore, workerKey } from '../lib/store.js'
import { Driver } from '../lib/driver.js'
import { Actions } from '../lib/actions.js'
import { FileBlobs, ProjectFiles } from '../lib/files.js'
import { NUDGE } from '../lib/protocol.js'
import { snapshot } from '../lib/http.js'

const isNudge = message => message.content[0].text === NUDGE

/** One host process over a data dir: store, driver, file store, actions and stand-in DSH agents. */
async function makeInstance(root, workspace, behaviour = {}) {
  const store = new ProjectStore(join(root, 'data'), { warn() {} })
  store.load()
  const agents = new Map()
  const created = []
  const warnings = []
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.map(String).join(' ')), debug() {} },
    agents: { withoutInitiator: fn => fn(), get: id => agents.get(id) },
    sessions: { flush: async () => {} },
    get: () => undefined,
  }
  const driver = new Driver(ctx, store, content => ({ content }))
  const blobs = new FileBlobs(join(root, 'blobs'))
  await blobs.initialize()
  const files = new ProjectFiles(store, driver, { blobs, workspace: project => project.cwd ?? workspace })
  driver.files = files
  const actions = new Actions(store, driver, { files })
  let counter = 0
  const api = { driver, store, files, actions, agents, workspace }
  const spawnAgent = (id, status) => {
    const listeners = new Map()
    const agent = {
      id, session: { id }, status, sent: [],
      ctx: {
        on(name, fn) { const list = listeners.get(name) ?? [];list.push(fn);listeners.set(name, list);return () => {} },
        systemPrompt: { section() {} },
      },
      emit(name, payload) { for (const fn of listeners.get(name) ?? []) fn(payload) },
      followup(message) {
        this.sent.push(message.content[0].text)
        this.status = 'running'
        behaviour.onFollowup?.(agent, message, api)
      },
      async whenIdle() {
        if (behaviour.whenIdle) await behaviour.whenIdle(agent, api)
        else agent.status = 'idle'
      },
    }
    return agent
  }
  driver.controller = {
    async create(request) {
      const id = request.sessionId ?? `s-${++counter}`
      const agent = spawnAgent(id, 'idle')
      agents.set(id, agent);created.push(id)
      return { sessionId: id }
    },
    async resolveAgent(id) {
      if (agents.has(id)) return { agent: agents.get(id) }
      const agent = spawnAgent(id, behaviour.initialStatus ?? 'idle')
      agents.set(id, agent)
      return { agent }
    },
  }
  return { root, workspace, store, driver, files, blobs, actions, agents, created, warnings, api }
}

async function world(t, behaviour = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mira-execution-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'repo')
  await mkdir(workspace, { recursive: true })
  const w = await makeInstance(root, workspace, behaviour)
  const { projectId } = w.actions.createProject({ name: '执行验收', cwd: workspace })
  const project = w.store.get(projectId)
  const { threadId } = w.actions.openThread(project, { title: '交付任务', brief: '写交付文件' })
  return {
    ...w, root, workspace, projectId, threadId, key: workerKey(threadId),
    restart: next => makeInstance(root, workspace, next ?? behaviour),
    project: () => w.store.get(projectId),
    held: () => w.store.get(projectId).threads.get(threadId),
  }
}

const slot = (reason = 'message') => ({ timer: null, running: false, again: false, reason, wokenThrough: 0 })

test('a plain-text answer counts as the reply: no nudge, the batch is acknowledged in one ended event, and the file written in the work folder is delivered', async t => {
  const w = await world(t, {
    onFollowup(agent, message, api) {
      if (isNudge(message)) return
      // The member writes its deliverable into its own cwd and ends with plain text (index.js records that as the reply).
      writeFile(join(api.workspace, 'report.md'), '# 交付\n已实现登录页校验\n')
      api.driver.replied(agent.id)
    },
  })
  w.actions.ownerPost({ projectId: w.projectId, threadId: w.threadId, text: '请交付登录页报告' })
  const newest = w.store.unread(w.project(), w.key).at(-1).seq
  await w.driver.run(w.projectId, w.key, slot())
  const project = w.project()
  const agent = w.agents.get(w.created[0])
  assert.equal(agent.sent.length, 1, 'wake only: the plain-text answer was not nudged into a second round')
  assert.equal(project.inflight.has(w.key), false, 'the turn is closed')
  assert.equal(w.store.unread(project, w.key).length, 0, 'the answered batch is acknowledged')
  assert.equal(project.turns.get(w.key).failed, false)
  assert.equal(project.turns.get(w.key).cursor, newest)
  const file = w.files.list(w.projectId).find(f => f.path === 'report.md')
  assert.ok(file, 'the file produced in the work folder is a project file')
  assert.equal(file.revision, 1)
  assert.equal(file.by.id, w.held().assignee)
  assert.equal(file.by.threadId, w.threadId)
  assert.equal((await w.files.read(w.projectId, { path: 'report.md' })).bytes.toString('utf8'), '# 交付\n已实现登录页校验\n')
  // It is a deliverable of the task the moment it is published, without an extra post_message attachment.
  const card = snapshot(w.store, w.driver, w.projectId).project.threads.find(t => t.id === w.threadId)
  assert.deepEqual(card.attachments.map(a => ({ fileId: a.fileId, path: a.path, revision: a.revision })), [{ fileId: file.id, path: 'report.md', revision: 1 }])
  // The delivery survives a fresh store over the same data, read back from the blob store.
  const again = await w.restart()
  const restored = again.files.list(w.projectId).find(f => f.path === 'report.md')
  assert.equal(restored.by.threadId, w.threadId)
  assert.equal((await again.files.read(w.projectId, { path: 'report.md' })).bytes.toString('utf8'), '# 交付\n已实现登录页校验\n')
})

test('only new or changed work-folder files are published, and an unchanged file is not a new revision', async t => {
  const w = await world(t, {
    async onFollowup(agent, message, api) {
      if (isNudge(message)) return
      await mkdir(join(api.workspace, 'out'), { recursive: true })
      await writeFile(join(api.workspace, 'out', 'a.txt'), agent.revision === 2 ? 'two' : 'one')
      api.driver.replied(agent.id)
    },
  })
  w.actions.ownerPost({ projectId: w.projectId, threadId: w.threadId, text: '第一版' })
  await w.driver.run(w.projectId, w.key, slot())
  let file = w.files.list(w.projectId).find(f => f.path === 'out/a.txt')
  assert.equal(file.revision, 1)
  assert.equal((await w.files.read(w.projectId, { path: 'out/a.txt' })).bytes.toString(), 'one')
  // Second round, unchanged content → no new revision.
  w.actions.ownerPost({ projectId: w.projectId, threadId: w.threadId, text: '再确认一下' })
  await w.driver.run(w.projectId, w.key, slot())
  assert.equal(w.files.list(w.projectId).find(f => f.path === 'out/a.txt').revision, 1)
  // Third round changes the file → revision 2, old version kept.
  w.agents.get(w.created[0]).revision = 2
  w.actions.ownerPost({ projectId: w.projectId, threadId: w.threadId, text: '改一下' })
  await w.driver.run(w.projectId, w.key, slot())
  file = w.files.list(w.projectId).find(f => f.path === 'out/a.txt')
  assert.equal(file.revision, 2)
  assert.equal((await w.files.read(w.projectId, { path: 'out/a.txt', revision: 1 })).bytes.toString(), 'one')
  assert.equal((await w.files.read(w.projectId, { path: 'out/a.txt' })).bytes.toString(), 'two')
  assert.equal(w.files.list(w.projectId).filter(f => f.path === 'out/a.txt').length, 1, 'one project file, two versions')
})

test('a failed turn is recorded as failed, is not nudged, retries the same batch a bounded number of times without acknowledging it, and half-written files are not collected', async t => {
  const w = await world(t, {
    onFollowup(agent, message, api) {
      if (isNudge(message)) return
      writeFileSync(join(api.workspace, 'half.txt'), 'partial')
      agent.emit('agent/error', { error: new Error('model request failed: 500') })
    },
    // DSH agent-loop: whenIdle resolves even though the turn failed.
    async whenIdle(agent) { agent.status = 'idle' },
  })
  w.actions.ownerPost({ projectId: w.projectId, threadId: w.threadId, text: '请交付' })
  const pending = w.store.unread(w.project(), w.key).length
  await w.driver.run(w.projectId, w.key, slot())
  const project = w.project()
  const sent = w.agents.get(w.created[0]).sent
  assert.equal(sent.length, 4, 'the wake is retried a bounded number of times (initial + 3)')
  assert.equal(sent.filter(text => isNudge({ content: [{ type: 'text', text }] })).length, 0, 'a failed turn is never nudged as if it had answered silently')
  assert.ok(sent.every(text => /unread="2"/.test(text)), 'every retry re-announces the same unread batch')
  assert.equal(new Set(sent.map(text => text.match(/said="[^"]+"/)[0])).size, 1, 'the same unread said-id is re-announced')
  assert.match(sent[0], /reason="message"/); assert.ok(sent.slice(1).every(text => /reason="retry"/.test(text)), 'retries say why they came')
  assert.equal(project.turns.get(w.key).failed, true)
  assert.match(project.turns.get(w.key).error, /model request failed: 500/)
  assert.equal(w.store.unread(project, w.key).length, pending, 'unacknowledged: a later wake re-announces it')
  assert.equal(project.inflight.has(w.key), false, 'not left in flight forever')
  assert.equal(w.files.list(w.projectId).length, 0, 'half-written files from a failed turn are not delivered')
})

test('a wake that fails twice recovers on the next retry and acknowledges the batch when it answers', async t => {
  let attempts = 0
  const w = await world(t, {
    onFollowup(agent, message, api) {
      if (isNudge(message)) return
      if (++attempts > 2) return api.driver.replied(agent.id)
      agent.emit('agent/error', { error: new Error('model request failed: 500') })
    },
    async whenIdle(agent) { agent.status = 'idle' },
  })
  w.actions.ownerPost({ projectId: w.projectId, threadId: w.threadId, text: '请交付' })
  const newest = w.store.unread(w.project(), w.key).at(-1).seq
  await w.driver.run(w.projectId, w.key, slot())
  const project = w.project()
  assert.equal(w.agents.get(w.created[0]).sent.length, 3, 'two failures, then one successful retry of the same words')
  assert.equal(project.turns.get(w.key).failed, false)
  assert.equal(project.turns.get(w.key).cursor, newest)
  assert.equal(w.store.unread(project, w.key).length, 0, 'the answered batch is acknowledged exactly when the retry answers')
  assert.equal(project.inflight.has(w.key), false)
})

test('a restart with an auto-resumed running turn adopts it: no second wake, the answer and files are recorded, the batch is acknowledged', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const w = await world(t, { whenIdle: agent => gate.then(() => { agent.status = 'idle' }) })
  w.actions.ownerPost({ projectId: w.projectId, threadId: w.threadId, text: '请交付' })
  void w.driver.run(w.projectId, w.key, slot())
  for (let i = 0; i < 200 && !w.project().inflight.has(w.key); i++) await new Promise(r => setTimeout(r, 10))
  const flight = w.project().inflight.get(w.key)
  assert.ok(flight, 'turn in flight before the restart')
  assert.equal(w.driver.status(w.projectId, w.key), 'running')
  const r = await w.restart({
    initialStatus: 'running',
    async whenIdle(agent, api) {
      // DSH auto-resume finished the interrupted turn: it wrote a file and answered in plain text (index.js replies).
      await writeFile(join(api.workspace, 'resumed.txt'), 'after restart')
      api.driver.replied(agent.id)
      agent.status = 'idle'
    },
  })
  assert.equal(r.driver.status(w.projectId, w.key), 'queued', 'cold state before recovery is queued, not idle')
  r.driver.recover()
  for (let i = 0; i < 300 && r.store.get(w.projectId).inflight.has(w.key); i++) await new Promise(res => setTimeout(res, 20))
  const project = r.store.get(w.projectId)
  const agent = r.agents.get(flight.sessionId)
  assert.ok(agent, 'the interruption resumed the same session')
  assert.equal(agent.sent.length, 0, 'the driver never woke the auto-resumed session')
  assert.equal(project.inflight.has(w.key), false)
  assert.equal(r.store.unread(project, w.key).length, 0, 'acknowledged once')
  assert.equal(project.turns.get(w.key).cursor, flight.through)
  assert.equal(r.driver.status(w.projectId, w.key), 'idle')
  assert.equal((await r.files.read(w.projectId, { path: 'resumed.txt' })).bytes.toString(), 'after restart')
  assert.equal(project.events.filter(e => e.type === 'turn.started' && e.key === w.key).length, 1, 'no second turn.started for the same batch')
  void release
})

test('a restart whose turn was not auto-resumed re-announces the same batch once, and a completed batch is never dispatched again', async t => {
  const w = await world(t, { whenIdle: () => new Promise(() => {}) })
  w.actions.ownerPost({ projectId: w.projectId, threadId: w.threadId, text: '请交付' })
  const seq = w.store.unread(w.project(), w.key).at(-1).seq
  void w.driver.run(w.projectId, w.key, slot())
  for (let i = 0; i < 200 && !w.project().inflight.has(w.key); i++) await new Promise(r => setTimeout(r, 10))
  const flight = w.project().inflight.get(w.key)
  assert.equal(flight.through, seq)
  // New host: auto-resume does not pick the session up (idle), so the driver must re-announce after cutting the dead turn.
  const statuses = []
  const r = await w.restart({
    onFollowup(agent, message, api) {
      if (isNudge(message)) return
      statuses.push(api.driver.status(w.projectId, w.key))
      api.driver.replied(agent.id)
    },
  })
  assert.equal(r.driver.status(w.projectId, w.key), 'queued')
  await r.driver.run(w.projectId, w.key, slot('recover'))
  const project = r.store.get(w.projectId)
  const agent = r.agents.get(flight.sessionId)
  assert.ok(agent, 're-announced on the same session')
  assert.equal(agent.sent.length, 1, 're-announced exactly once on the same session')
  assert.deepEqual(statuses, ['running'], 'while delivering it is running')
  assert.equal(r.store.unread(project, w.key).length, 0)
  assert.equal(project.turns.get(w.key).cursor, seq)
  assert.equal(project.inflight.has(w.key), false)
  assert.ok(project.events.some(e => e.type === 'turn.cut'), 'the dead turn is recorded as cut')
  assert.equal(r.driver.status(w.projectId, w.key), 'idle')
  // A third host over the finished data: nothing queued, nothing dispatched again.
  const r2 = await w.restart({ onFollowup() { throw new Error('a completed task must not be dispatched again') } })
  r2.driver.recover()
  assert.equal([...r2.driver.slots.keys()].filter(k => k.endsWith('|' + w.key)).length, 0, 'recover() schedules nothing for the completed task (only the pending coordinator digest remains)')
  assert.equal(r2.driver.status(w.projectId, w.key), 'idle')
  await new Promise(res => setTimeout(res, 400))
  assert.equal(r2.store.get(w.projectId).events.filter(e => e.type === 'turn.started' && e.key === w.key).length, 2, 'one started event from the first host and one from the re-announcement only')
})

test('a second wake arriving while the first round runs stays queued and is delivered serially after it ends, never concurrently', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const order = []
  let first = true
  const w = await world(t, {
    onFollowup(agent, message, api) {
      if (isNudge(message)) return
      order.push(`start:${agent.sent.length}:${api.driver.status(w.projectId, w.key)}`)
      api.driver.replied(agent.id)
    },
    async whenIdle(agent) {
      if (first) { first = false;await gate }
      order.push('end')
      agent.status = 'idle'
    },
  })
  w.actions.ownerPost({ projectId: w.projectId, threadId: w.threadId, text: '第一件事' })
  void w.driver.schedule(w.projectId, w.key, 'message')
  for (let i = 0; i < 200 && !w.project().inflight.has(w.key); i++) await new Promise(r => setTimeout(r, 10))
  // Another task event addressed to the same key while the first round is running: queued, not lost.
  w.store.append(w.projectId, { type: 'wake.fired', wakeId: 'k_test', key: w.key, threadId: w.threadId, note: '第二件事', to: [w.key] })
  await new Promise(r => setTimeout(r, 350))
  assert.equal(order.length, 1, 'the second wake did not start while the first round was running')
  assert.equal(w.driver.status(w.projectId, w.key), 'running')
  assert.equal(w.agents.get(w.created[0]).sent.length, 1)
  release()
  for (let i = 0; i < 300 && w.agents.get(w.created[0]).sent.length < 2; i++) await new Promise(r => setTimeout(r, 20))
  for (let i = 0; i < 300 && w.project().inflight.has(w.key); i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(w.agents.get(w.created[0]).sent.length, 2, 'the queued wake ran after the first round ended')
  assert.deepEqual(order, ['start:1:running', 'end', 'start:2:running', 'end'], 'no overlapping rounds, ordered')
  assert.equal(w.store.unread(w.project(), w.key).length, 0)
})

test('a pending project-assistant digest (a wake only in memory at the stop) is re-announced after a restart', async t => {
  const w = await world(t)
  w.actions.mirrorWorkerText({ projectId: w.projectId, threadId: w.threadId, text: '成员交付：登录页完成' })
  const pending = w.store.unread(w.project(), COORDINATOR)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].digest, true, 'the reply only counts as the coordinator digest; no event is addressed to it')
  const r = await w.restart({ onFollowup() { throw new Error('not dispatched in this test') } })
  r.driver.schedule = function (projectId, key, reason) { this.__scheduled = { projectId, key, reason } }
  r.driver.recover()
  assert.deepEqual(r.driver.__scheduled, { projectId: w.projectId, key: COORDINATOR, reason: 'recover' })
  r.driver.schedule = () => {}
  r.driver.recover()
  // One coordinator round reads the digest; afterwards nothing is left to schedule.
  r.store.append(w.projectId, { type: 'turn.ended', key: COORDINATOR, sessionId: 's-coord', cursor: pending[0].seq })
  r.driver.__scheduled = null
  r.driver.recover()
  assert.equal(r.driver.__scheduled, null)
})
test('a host stop during a turn leaves the batch in flight and unacknowledged, so the next host re-announces it', async t => {
  let stoppedOnce = false
  const w = await world(t, {
    onFollowup() {},
    whenIdle(agent, api) {
      // The host goes down mid-turn: DSH settles the interrupted turn, nothing was answered yet.
      if (!stoppedOnce) { stoppedOnce = true; api.driver.stop(); agent.status = 'idle' }
    },
  })
  w.actions.ownerPost({ projectId: w.projectId, threadId: w.threadId, text: '重启前未完成的交付' })
  const pendingBefore = w.store.unread(w.project(), w.key)
  const newestBefore = pendingBefore.at(-1).seq
  assert.ok(pendingBefore.length > 0)
  await w.driver.run(w.projectId, w.key, slot())
  const project = w.project()
  assert.equal(stoppedOnce, true)
  assert.equal(project.inflight.has(w.key), true, 'the interrupted turn stays in flight for the next host')
  assert.equal(w.store.unread(project, w.key).length, pendingBefore.length, 'the dying host acknowledged nothing')
  assert.equal(project.events.some(e => e.type === 'turn.ended' && e.key === w.key), false)
  assert.equal(project.events.some(e => e.type === 'inbox.acked' && e.key === w.key), false)
  const r = await w.restart({ onFollowup(agent, message) { if (!isNudge(message)) r.driver.replied(agent.id) } })
  await r.driver.run(w.projectId, w.key, slot())
  r.driver.stop()
  const next = r.store.get(w.projectId)
  const agent = [...r.agents.values()][0]
  assert.equal(agent.sent.length, 1, 'the next host re-announces the batch once')
  assert.ok(next.events.some(e => e.type === 'turn.cut' && e.key === w.key), 'the dead turn is cut first')
  assert.equal(next.events.filter(e => e.type === 'turn.started' && e.key === w.key).length, 2)
  assert.equal(next.events.some(e => e.type === 'turn.failed'), false)
  assert.equal(r.store.unread(next, w.key).length, 0, 'the re-announced batch is answered and acknowledged')
  assert.equal(next.turns.get(w.key).cursor, newestBefore)
  assert.equal(next.inflight.has(w.key), false)
})
