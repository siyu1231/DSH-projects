// Background side calls over DSH 0.3's LLM contract, and the background job ledger (background-jobs.js).
// A side call prepares once, streams once, and assembles with BlockAssembler; in-stream error/aborted finishes,
// cancellation and timeout all become stable BackgroundCallError codes. Jobs persist as hub events and survive
// a fresh store read; forced worker runs bypass time gates and can be retried after a failure.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ProjectStore } from '../lib/store.js'
import { HUB_ID, HubActions, ensureHub } from '../lib/hub.js'
import { AutoMemory, AUTO_SYSTEM } from '../lib/auto-memory.js'
import { NextSteps } from '../lib/next-steps.js'
import { Followups, FOLLOWUP_GRACE_MS } from '../lib/followups.js'
import { BoardDigest } from '../lib/board-digest.js'
import { ThreadProgress } from '../lib/thread-progress.js'
import { BackgroundCallError, BackgroundJobs, createSideCall, currentBackgroundSignal, isBackgroundCancel } from '../lib/background-jobs.js'

const finish = (kind, failure) => ({ type: 'finish', reason: failure ? { kind, failure } : { kind } })
const abortable = signal => new Promise(resolve => { if (signal?.aborted) return resolve(); signal?.addEventListener('abort', resolve, { once: true }) })

/** A fake 0.3 LLM runtime: prepareCall returns a call whose stream is scripted; every call is recorded. */
function fakeLlm(script) {
  const calls = { prepare: [], streams: [] }
  const llm = {
    async prepareCall(config, signal, configure) {
      calls.prepare.push({ config, signal })
      const controls = configure ? configure({ reasoningEffort: undefined, temperature: 0.1 }, { reasoning: { efforts: [{ id: 'high' }] } }) : undefined
      const callConfig = { ...config, ...(controls ?? {}) }
      const call = { config: callConfig, stream: async function* (options) { calls.streams.push({ options, controls }); yield* script(options) } }
      return call
    },
  }
  return { llm, calls }
}
const side = (llm, extra = {}) => createSideCall({ kind: 'mira-test', maxTokens: 123, getLlm: () => llm, getModel: () => ({ provider: 'p1', model: 'm1' }), ...extra })

test('side call: prepareCall once, stream once, text assembled through BlockAssembler', async () => {
  const { llm, calls } = fakeLlm(async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '你好' }
    yield { type: 'text-delta', index: 0, text: '，世界' }
    yield finish('stop')
  })
  const text = await side(llm)({ system: 'SYS', input: '用户输入' })
  assert.equal(text, '你好，世界')
  assert.equal(calls.prepare.length, 1)
  assert.equal(calls.streams.length, 1)
  const { config, signal } = calls.prepare[0]
  assert.deepEqual({ provider: config.provider, model: config.model, maxTokens: config.maxTokens }, { provider: 'p1', model: 'm1', maxTokens: 123 })
  assert.equal(signal instanceof AbortSignal, true)
  const { options, controls } = calls.streams[0]
  assert.equal(controls.reasoningEffort, 'high')
  assert.equal(options.reasoningEffort, 'high')
  assert.equal(options.provider, 'p1')
  assert.equal(options.system, 'SYS')
  assert.equal(options.signal instanceof AbortSignal, true)
  assert.equal(options.messages.length, 1)
  assert.equal(options.messages[0].role, 'user')
  assert.deepEqual(options.messages[0].content, [{ type: 'text', text: '用户输入' }])
  assert.equal(options.tools, undefined)
})

test('side call: an in-stream error finish becomes MODEL_FAILED with the failure message', async () => {
  const { llm } = fakeLlm(async function* () {
    yield { type: 'text-delta', index: 0, text: '部分' }
    yield finish('error', { message: '上游 500', code: 'HTTP_500' })
  })
  await assert.rejects(side(llm)({ system: 'SYS', input: 'X' }), error => error instanceof BackgroundCallError && error.code === 'MODEL_FAILED' && error.message === '上游 500')
})

test('side call: an in-stream aborted finish becomes BACKGROUND_CANCELLED', async () => {
  const { llm } = fakeLlm(async function* () {
    yield finish('aborted', { message: 'adapter aborted' })
  })
  await assert.rejects(side(llm)({ system: 'SYS', input: 'X' }), error => error.code === 'BACKGROUND_CANCELLED' && error.message === 'adapter aborted')
})

test('side call: a missing model route becomes MODEL_NOT_READY without calling prepareCall', async () => {
  const make = createSideCall({ kind: 'mira-test', getLlm: () => undefined, getModel: () => null })
  await assert.rejects(make({ system: 'SYS', input: 'X' }), error => error.code === 'MODEL_NOT_READY')
})

test('side call: aborting the caller signal aborts the stream signal and settles as cancelled', async () => {
  const { llm, calls } = fakeLlm(async function* (options) {
    await abortable(options.signal)
    yield finish('aborted', { message: 'aborted' })
  })
  const controller = new AbortController()
  const pending = side(llm)({ system: 'SYS', input: 'X', signal: controller.signal })
  await sleep(10)
  assert.equal(calls.streams.length, 1)
  controller.abort()
  await assert.rejects(pending, error => error.code === 'BACKGROUND_CANCELLED' && isBackgroundCancel(error))
  assert.equal(calls.prepare[0].signal.aborted, true)
})

test('side call: a stream that outlives its timeout becomes MODEL_TIMEOUT', async () => {
  const { llm } = fakeLlm(async function* (options) {
    await abortable(options.signal)
    yield finish('aborted', { message: 'aborted' })
  })
  await assert.rejects(side(llm, { timeoutMs: 30 })({ system: 'SYS', input: 'X' }), error => error.code === 'MODEL_TIMEOUT')
})

function ledgerStore(t, name = 'hub') {
  const root = mkdtempSync(join(tmpdir(), 'mira-bgjobs-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new ProjectStore(root, { warn() {} }); store.load(); ensureHub(store)
  return { root, store }
}

test('job ledger: running then succeeded records persist in the hub log and are readable after a restart', async t => {
  const { root, store } = ledgerStore(t)
  const jobs = new BackgroundJobs({ hubStore: store, workers: { autoMemory: async ({ input, signal }) => ({ added: 2, echo: input, hadSignal: Boolean(signal) && currentBackgroundSignal() === signal }) } })
  const started = jobs.run('autoMemory', { input: { note: 'x' } })
  assert.equal(started.status, 'running')
  assert.equal(started.trigger, 'owner')
  assert.match(started.id, /^bg_[0-9a-f]{12}$/)
  assert.equal(jobs.get(started.id).status, 'running')
  const final = await jobs.wait(started.id)
  assert.equal(final.status, 'succeeded')
  assert.deepEqual(final.result, { added: 2, echo: { note: 'x' }, hadSignal: true })
  assert.equal(typeof final.finishedAt, 'number')
  assert.equal(final.error, null)
  const records = () => store.get(HUB_ID).events.filter(e => e.type === 'background.job' && e.job.id === started.id)
  assert.deepEqual(records().map(e => e.job.status), ['running', 'succeeded'])
  // A fresh store reads the same log from disk: the record and its result are still there.
  const reloaded = new ProjectStore(root, { warn() {} }); reloaded.load()
  const after = new BackgroundJobs({ hubStore: reloaded, workers: {} })
  const list = after.list()
  assert.equal(list.length, 1)
  assert.equal(list[0].id, started.id)
  assert.equal(list[0].status, 'succeeded')
  assert.deepEqual(list[0].result, { added: 2, echo: { note: 'x' }, hadSignal: true })
  assert.deepEqual(after.get(started.id), list[0])
})

test('job ledger: a running record left by a previous process reads as interrupted', async t => {
  const { root, store } = ledgerStore(t)
  store.append(HUB_ID, { type: 'background.job', job: { id: 'bg_stale', kind: 'dream', status: 'running', trigger: 'owner', startedAt: 1, finishedAt: null, input: null, result: null, error: null } })
  const reloaded = new ProjectStore(root, { warn() {} }); reloaded.load()
  const jobs = new BackgroundJobs({ hubStore: reloaded, workers: {} })
  const job = jobs.get('bg_stale')
  assert.equal(job.status, 'interrupted')
  assert.match(job.error, /没有完成/)
  assert.equal(job.finishedAt, null)
  assert.equal(jobs.list()[0].id, 'bg_stale')
  assert.equal(jobs.get('bg_unknown'), null)
})

test('job ledger: a failed job keeps its error, can be triggered again, and the retry succeeds', async t => {
  const { store } = ledgerStore(t)
  let attempts = 0
  const jobs = new BackgroundJobs({ hubStore: store, workers: { nextSteps: async () => { attempts++; if (attempts === 1) throw new Error('巡看模型 500'); return { added: 1, dropped: 0 } } } })
  const first = jobs.run('nextSteps')
  const failed = await jobs.wait(first.id)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, '巡看模型 500')
  assert.equal(failed.result, null)
  assert.equal(jobs.get(first.id).status, 'failed')
  const second = jobs.run('nextSteps')
  assert.notEqual(second.id, first.id)
  const ok = await jobs.wait(second.id)
  assert.equal(ok.status, 'succeeded')
  assert.deepEqual(ok.result, { added: 1, dropped: 0 })
  const list = jobs.list()
  assert.deepEqual(list.map(j => j.id).sort(), [first.id, second.id].sort())
  assert.equal(list.find(j => j.id === first.id).status, 'failed')
  assert.equal(list.find(j => j.id === second.id).status, 'succeeded')
})

test('job ledger: an LLM failure inside a job is recorded as failed and the next run can succeed', async t => {
  const { store } = ledgerStore(t)
  let n = 0
  const { llm } = fakeLlm(async function* () {
    n++
    if (n === 1) { yield finish('error', { message: '上游 500' }); return }
    yield { type: 'text-delta', index: 0, text: '{"notes":[]}' }
    yield finish('stop')
  })
  const complete = side(llm)
  const jobs = new BackgroundJobs({ hubStore: store, workers: { dream: async () => { const text = await complete({ system: 'SYS', input: 'X' }); return { text } } } })
  const failed = await jobs.wait(jobs.run('dream').id)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, '上游 500')
  const ok = await jobs.wait(jobs.run('dream').id)
  assert.equal(ok.status, 'succeeded')
  assert.deepEqual(ok.result, { text: '{"notes":[]}' })
})

test('job ledger: cancel aborts the running job, settles as cancelled, and a later trigger succeeds', async t => {
  const { store } = ledgerStore(t)
  let runs = 0, release
  const entered = new Promise(resolve => { release = resolve })
  const jobs = new BackgroundJobs({ hubStore: store, workers: { dream: async ({ signal }) => {
    runs++
    if (runs === 1) { release(); await abortable(signal); return { late: true } }
    return { day: '2026-01-01' }
  } } })
  const job = jobs.run('dream')
  await entered
  const cancelled = await jobs.cancel(job.id)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.error, '作业已取消')
  assert.equal(cancelled.result, null)
  assert.equal(store.get(HUB_ID).events.filter(e => e.type === 'background.job' && e.job.id === job.id).map(e => e.job.status).join(','), 'running,cancelled')
  await assert.rejects(jobs.cancel(job.id), error => error.code === 'BACKGROUND_NOT_RUNNING')
  await assert.rejects(jobs.cancel('bg_missing'), error => error.code === 'UNKNOWN_BACKGROUND_JOB')
  const again = jobs.run('dream')
  const ok = await jobs.wait(again.id)
  assert.equal(ok.status, 'succeeded')
  assert.deepEqual(ok.result, { day: '2026-01-01' })
})

test('job ledger: an LLM cancellation inside a job settles as cancelled, not failed', async t => {
  const { store } = ledgerStore(t)
  const { llm, calls } = fakeLlm(async function* (options) {
    await abortable(options.signal)
    yield finish('aborted', { message: 'aborted' })
  })
  const complete = side(llm)
  let release
  const entered = new Promise(resolve => { release = resolve })
  const jobs = new BackgroundJobs({ hubStore: store, workers: { followups: async () => { release(); return await complete({ system: 'SYS', input: 'X' }) } } })
  const job = jobs.run('followups')
  await entered
  await sleep(10)
  assert.equal(calls.streams.length, 1)
  const cancelled = await jobs.cancel(job.id)
  assert.equal(cancelled.status, 'cancelled')
  assert.match(cancelled.error, /取消/)
})

test('job ledger: a job that outlives timeoutMs settles as timeout', async t => {
  const { store } = ledgerStore(t)
  const jobs = new BackgroundJobs({ hubStore: store, timeoutMs: 25, workers: { boardDigest: async ({ signal }) => { await abortable(signal); return { late: true } } } })
  const final = await jobs.wait(jobs.run('boardDigest').id)
  assert.equal(final.status, 'timeout')
  assert.equal(final.error, '后台作业超时，已停止')
  assert.equal(jobs.get(final.id).status, 'timeout')
})

test('job ledger: unknown kinds are refused before anything is written', async t => {
  const { store } = ledgerStore(t)
  const jobs = new BackgroundJobs({ hubStore: store, workers: {} })
  assert.throws(() => jobs.run('nope'), error => error.code === 'UNKNOWN_BACKGROUND_KIND')
  assert.throws(() => jobs.run('autoMemory'), error => error.code === 'UNKNOWN_BACKGROUND_KIND')
  assert.equal(store.get(HUB_ID).events.filter(e => e.type === 'background.job').length, 0)
})

test('forced auto-memory bypasses its idle gate, records a failure, and succeeds on the forced retry', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mira-bgworkers-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const hubStore = new ProjectStore(join(root, 'hub'), { warn() {} }); hubStore.load(); ensureHub(hubStore)
  const projects = new ProjectStore(join(root, 'projects'), { warn() {} }); projects.load()
  const hubActions = new HubActions(hubStore, null, projects, null)
  const warnings = []
  const memory = new AutoMemory({ hubStore, projects, hubActions, idleMs: 24 * 3600_000, logger: { warn: (...a) => warnings.push(a) } })
  let calls = 0, failNext = true
  memory.complete = async call => {
    calls++
    assert.equal(call.system, AUTO_SYSTEM)
    assert.match(call.input, /\[m1\] .*我对花生过敏。/)
    if (failNext) { failNext = false; throw new Error('上游 500') }
    return JSON.stringify({ notes: [{ text: '对花生过敏', quote: '我对花生过敏。', message: 'm1', kind: 'fact' }] })
  }
  const scans = () => hubStore.get(HUB_ID).events.filter(e => e.type === 'about.scanned')
  // Timer path: the autostart marker is written, the conversation is not due while the idle gate holds.
  await memory.tick()
  await sleep(5)
  hubStore.append(HUB_ID, { type: 'message.posted', messageId: hubStore.newMessageId(), threadId: null, author: { kind: 'human', id: 'owner' }, trust: 'principal', text: '我对花生过敏。', mentions: [], to: [], native: true })
  const gated = await memory.tick()
  assert.equal(gated.scanned, 0)
  assert.equal(calls, 0)
  assert.equal(scans().length, 0)
  // Forced: the idle gate is bypassed; a model failure throws (so the job ledger records it) and writes nothing.
  await assert.rejects(memory.tick({ force: true }), /上游 500/)
  assert.equal(calls, 1)
  assert.equal(scans().length, 0)
  assert.equal(warnings.length, 1)
  // Forced retry: the failure backoff is bypassed too and the note lands.
  const done = await memory.tick({ force: true })
  assert.equal(calls, 2)
  assert.equal(done.added, 1)
  assert.equal(scans().length, 1)
  assert.equal(scans()[0].messages, 1)
  const live = hubActions.aboutLive()
  assert.equal(live.length, 1)
  assert.equal(live[0].text, '对花生过敏')
})

test('threshold knobs are honoured by the workers', () => {
  const store = { get: () => ({ events: [] }) }
  assert.equal(new Followups({ hubStore: store, complete: async () => '', graceMs: 1234 }).graceMs, 1234)
  assert.equal(new Followups({ hubStore: store, complete: async () => '' }).graceMs, FOLLOWUP_GRACE_MS)
  assert.equal(new BoardDigest({ hubStore: store, projects: { projects: new Map() }, complete: async () => '', minGapMs: 5 }).minGapMs, 5)
  const progress = new ThreadProgress({ store: { projects: new Map() }, complete: async () => '', minGapMs: 7, settleMs: 3 })
  assert.equal(progress.minGapMs, 7); assert.equal(progress.settleMs, 3)
  const off = new NextSteps({ hubStore: store, projects: { projects: new Map() }, complete: async () => '', everyMs: 0 })
  assert.deepEqual(off.due(12 * 3600_000), { ok: false, why: '关闭了' })
})

test('HTTP actions: backgroundRun/backgroundJobs/backgroundCancel go through the owner action route', async t => {
  const { registerRoutes, ACTION_PATH } = await import('../lib/http.js')
  const { store } = ledgerStore(t)
  const entered = { release: null }
  const started = new Promise(resolve => { entered.release = resolve })
  const jobs = new BackgroundJobs({ hubStore: store, workers: {
    autoMemory: async ({ input }) => ({ added: 1, echo: input }),
    dream: async ({ signal }) => { entered.release(); await abortable(signal); return { late: true } },
  } })
  const routes = new Map()
  const dispose = registerRoutes({ connection: { fetch: { register(route) { routes.set(route.path, route); return () => {} } } } }, { store, hub: { store, background: jobs } })
  const post = async body => {
    const response = await routes.get(ACTION_PATH).fetch(new Request('http://localhost' + ACTION_PATH, { method: 'POST', body: JSON.stringify(body) }))
    return { status: response.status, body: await response.json() }
  }
  try {
    const run = await post({ op: 'backgroundRun', kind: 'autoMemory', input: { note: 'x' } })
    assert.equal(run.status, 200)
    assert.equal(run.body.ok, true)
    assert.equal(run.body.job.status, 'running')
    assert.equal(run.body.job.kind, 'autoMemory')
    const done = await jobs.wait(run.body.job.id)
    assert.equal(done.status, 'succeeded')
    assert.deepEqual(done.result, { added: 1, echo: { note: 'x' } })
    const listed = await post({ op: 'backgroundJobs' })
    assert.equal(listed.status, 200)
    assert.deepEqual(listed.body.jobs.map(j => j.id), [done.id])
    assert.equal(listed.body.jobs[0].status, 'succeeded')
    const one = await post({ op: 'backgroundJobs', jobId: done.id })
    assert.equal(one.body.job.id, done.id)
    const unknown = await post({ op: 'backgroundRun', kind: 'nope' })
    assert.equal(unknown.status, 400)
    assert.equal(unknown.body.code, 'UNKNOWN_BACKGROUND_KIND')
    const slow = await post({ op: 'backgroundRun', kind: 'dream' })
    assert.equal(slow.status, 200)
    await started
    const cancelled = await post({ op: 'backgroundCancel', jobId: slow.body.job.id })
    assert.equal(cancelled.status, 200)
    assert.equal(cancelled.body.job.status, 'cancelled')
    const again = await post({ op: 'backgroundCancel', jobId: slow.body.job.id })
    assert.equal(again.status, 400)
    assert.equal(again.body.code, 'BACKGROUND_NOT_RUNNING')
    const missing = await post({ op: 'backgroundCancel', jobId: 'bg_missing' })
    assert.equal(missing.status, 400)
    assert.equal(missing.body.code, 'UNKNOWN_BACKGROUND_JOB')
    const dreamOk = await post({ op: 'backgroundRun', kind: 'autoMemory', input: null })
    assert.equal((await jobs.wait(dreamOk.body.job.id)).status, 'succeeded')
  } finally { dispose() }
})

test('HTTP actions: background operations refuse when the assistant hub is not running', async t => {
  const { registerRoutes, ACTION_PATH } = await import('../lib/http.js')
  const routes = new Map()
  const { store } = ledgerStore(t)
  const dispose = registerRoutes({ connection: { fetch: { register(route) { routes.set(route.path, route); return () => {} } } } }, { store })
  try {
    const response = await routes.get(ACTION_PATH).fetch(new Request('http://localhost' + ACTION_PATH, { method: 'POST', body: JSON.stringify({ op: 'backgroundRun', kind: 'dream' }) }))
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.error, '个人助理没有启动')
  } finally { dispose() }
})
