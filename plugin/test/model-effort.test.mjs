import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { ProjectStore, workerKey } from '../lib/store.js'
import { ensureHub } from '../lib/hub.js'
import { Actions } from '../lib/actions.js'
import { Driver } from '../lib/driver.js'
import { PersonalMira } from '../lib/personal.js'
import { pickModel, modelLabel } from '../lib/members.js'
import { snapshot } from '../lib/http.js'

const CATALOG = { default: { provider: 'stub', model: 'base' }, groups: [
  { id: 'stub', name: 'Stub', models: [
    { id: 'base', name: 'Base' },
    { id: 'think', name: 'Think', description: 'thinks', badge: 'new', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } },
    { id: 'plain', name: 'Plain', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
  ] },
] }
const DEFAULT = { provider: 'stub', model: 'base', reasoningEffort: 'low' }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mira-effort-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new ProjectStore(root, { warn() {} }); store.load()
  const stub = { deliver() {}, status: () => 'idle', childrenOf: () => [], memberModel: () => null, async modelCatalog() { return CATALOG } }
  const actions = new Actions(store, stub)
  const { projectId } = actions.createProject({ name: '试玩' })
  const project = store.get(projectId)
  const open = title => actions.openThread(project, { title, brief: '走一遍', assignee: '工程师' }).threadId
  return { root, store, actions, project, projectId, open }
}

test('a task keeps its reasoning level, an effort-only change is its own event, and levels the model does not offer are refused', async t => {
  const f = fixture(t), threadId = f.open('写简介')
  const thread = () => f.project.threads.get(threadId)
  const before = f.project.events.length
  assert.deepEqual((await f.actions.setTaskModel({ projectId: f.projectId, threadId, provider: 'stub', model: 'think', reasoningEffort: 'high' })).modelSelection, { provider: 'stub', model: 'think', reasoningEffort: 'high' })
  assert.equal(f.project.events.length, before + 1)
  assert.equal(f.project.events.at(-1).type, 'thread.model')
  assert.deepEqual(thread().modelSelection, { provider: 'stub', model: 'think', reasoningEffort: 'high' })
  // Same pick again: nothing written.
  assert.equal((await f.actions.setTaskModel({ projectId: f.projectId, threadId, provider: 'stub', model: 'think', reasoningEffort: 'high' })).unchanged, true)
  assert.equal(f.project.events.length, before + 1)
  // Only the level changed: this is a real change and reaches a reloaded store.
  const lowered = await f.actions.setTaskModel({ projectId: f.projectId, threadId, provider: 'stub', model: 'think', reasoningEffort: 'low' })
  assert.notEqual(lowered.unchanged, true)
  assert.equal(f.project.events.length, before + 2)
  const replay = new ProjectStore(f.root, { warn() {} }); replay.load()
  assert.deepEqual(replay.get(f.projectId).threads.get(threadId).modelSelection, { provider: 'stub', model: 'think', reasoningEffort: 'low' })
  // Levels outside the catalog are refused atomically; so is a level for a model that declares none.
  await assert.rejects(f.actions.setTaskModel({ projectId: f.projectId, threadId, provider: 'stub', model: 'think', reasoningEffort: 'max' }), /推理等级不可用/)
  await assert.rejects(f.actions.setTaskModel({ projectId: f.projectId, threadId, provider: 'stub', model: 'think', reasoningEffort: 'HIGH' }), /推理等级无效/)
  await assert.rejects(f.actions.setTaskModel({ projectId: f.projectId, threadId, provider: 'stub', model: 'base', reasoningEffort: 'high' }), /推理等级不可用/)
  await assert.rejects(f.actions.setTaskModel({ projectId: f.projectId, threadId, provider: 'stub', model: 'plain', reasoningEffort: 'low' }), /推理等级不可用/)
  assert.equal(f.project.events.length, before + 2)
  assert.deepEqual(thread().modelSelection, { provider: 'stub', model: 'think', reasoningEffort: 'low' })
  // No explicit level: DSH's own default level for the model applies.
  await f.actions.setTaskModel({ projectId: f.projectId, threadId, provider: 'stub', model: 'think' })
  assert.deepEqual(thread().modelSelection, { provider: 'stub', model: 'think' })
  // Back to the member's model (none configured): the task's own pick and level are cleared.
  await f.actions.setTaskModel({ projectId: f.projectId, threadId, model: 'default', reasoningEffort: 'high' })
  assert.equal(thread().modelSelection, null)
})

test('pickModel and the settings page refuse levels a model does not offer, and the label stays the model name', () => {
  assert.deepEqual(pickModel(CATALOG, { provider: 'stub', model: 'think', reasoningEffort: 'high' }), { provider: 'stub', model: 'think', reasoningEffort: 'high' })
  assert.deepEqual(pickModel(CATALOG, { model: 'think', reasoningEffort: 'low' }), { provider: 'stub', model: 'think', reasoningEffort: 'low' })
  assert.deepEqual(pickModel(CATALOG, { provider: 'stub', model: 'think' }), { provider: 'stub', model: 'think' })
  assert.deepEqual(pickModel(CATALOG, { provider: 'stub', model: 'plain', reasoningEffort: 'high' }), { provider: 'stub', model: 'plain', reasoningEffort: 'high' })
  assert.deepEqual(pickModel(CATALOG, { provider: 'stub', model: 'plain' }), { provider: 'stub', model: 'plain' })
  assert.throws(() => pickModel(CATALOG, { provider: 'stub', model: 'plain', reasoningEffort: 'low' }), /推理等级不可用/)
  assert.throws(() => pickModel(CATALOG, { provider: 'stub', model: 'think', reasoningEffort: 'max' }), /推理等级不可用/)
  assert.throws(() => pickModel(CATALOG, { provider: 'stub', model: 'base', reasoningEffort: 'low' }), /推理等级不可用/)
  assert.throws(() => pickModel(CATALOG, { provider: 'stub', model: 'think', reasoningEffort: 'HIGH' }), /推理等级无效/)
  assert.equal(pickModel(CATALOG, { provider: 'stub', model: 'default', reasoningEffort: 'high' }), null)
  assert.equal(modelLabel(CATALOG, { provider: 'stub', model: 'think', reasoningEffort: 'high' }), 'Think')
})

test('a live session keeps the model and level it already holds, notes a resolved request, and follows a changed pick from its very next step', async t => {
  const f = fixture(t), threadId = f.open('写简介'), who = f.project.threads.get(threadId).assignee
  f.store.append(f.projectId, { type: 'member.model', memberId: who, modelSelection: { provider: 'stub', model: 'think', reasoningEffort: 'high' } })
  const agents = new Map(), handlers = {}, selections = []
  f.store.append(f.projectId, { type: 'session.bound', key: workerKey(threadId), sessionId: 's-1', assignee: who })
  const agent = { id: 's-1', ctx: { on: (name, fn) => { (handlers[name] ??= []).push(fn); return () => {} }, systemPrompt: { section() {} } }, session: { requestHeader: () => ({ config: { provider: 'stub', model: 'base' } }) },
    model: { current: () => ({ provider: 'stub', model: 'think', reasoningEffort: 'high' }), select: value => { selections.push(value); agent.model.current = () => ({ ...value }) } } }
  agents.set('s-1', agent)
  const ctx = { logger: { warn() {} }, agents: { get: id => agents.get(id) }, get: key => key === 'agentDefaultModel' ? { currentSelection: () => ({ ...DEFAULT }) } : undefined }
  const driver = new Driver(ctx, f.store, c => c, { installModelSelection: () => {} })
  driver.registerScoped(agent)
  assert.deepEqual(selections.at(-1), { provider: 'stub', model: 'think', reasoningEffort: 'high' }, 'the configured level is selected before the first step')
  assert.deepEqual({ ...driver.modelOf('s-1') }, { provider: 'stub', model: 'think', reasoningEffort: 'high', source: 'session' }, 'the agent already holds its own level')
  assert.deepEqual({ ...driver.memberModel(f.project, who) }, { provider: 'stub', model: 'think', reasoningEffort: 'high', source: 'session' })
  // The request after the next step resolved at a lower level: an effort-only change is still noticed.
  const request = handlers['agent/request'][0]
  const resolved = await request({}, async () => ({ provider: 'stub', model: 'think', reasoningEffort: 'low' }))
  assert.equal(resolved.reasoningEffort, 'low', 'the hook returns what DSH resolved')
  assert.deepEqual({ ...driver.modelOf('s-1') }, { provider: 'stub', model: 'think', reasoningEffort: 'low', source: 'session' })
  assert.deepEqual({ ...driver.memberModel(f.project, who) }, { provider: 'stub', model: 'think', reasoningEffort: 'low', source: 'session' })
  await request({}, async () => ({ provider: 'stub', model: 'think' }))
  assert.deepEqual({ ...driver.modelOf('s-1') }, { provider: 'stub', model: 'think', source: 'session' }, 'no level on the request means no level is reported')
  // The task's own pick with its level is pushed; clearing it falls back to the member, then to DSH's default with its level.
  f.store.append(f.projectId, { type: 'thread.model', threadId, modelSelection: { provider: 'stub', model: 'think', reasoningEffort: 'high' } })
  driver.syncModel(f.projectId, workerKey(threadId))
  assert.deepEqual(selections.at(-1), { provider: 'stub', model: 'think', reasoningEffort: 'high' })
  f.store.append(f.projectId, { type: 'thread.model', threadId, modelSelection: null })
  driver.syncModel(f.projectId, workerKey(threadId))
  assert.deepEqual(selections.at(-1), { provider: 'stub', model: 'think', reasoningEffort: 'high' }, 'the member still has an explicit level')
  f.store.append(f.projectId, { type: 'member.model', memberId: who, modelSelection: null })
  driver.syncModel(f.projectId, who)
  assert.deepEqual(selections.at(-1), DEFAULT, 'clearing both sends DSH\'s default selection, level included')
  assert.deepEqual({ ...driver.defaultModel() }, { ...DEFAULT, source: 'default' })
})

test('a live session with no remembered model reads its request header and the current default selection, levels included', async t => {
  const f = fixture(t), threadId = f.open('写简介'), who = f.project.threads.get(threadId).assignee
  f.store.append(f.projectId, { type: 'session.bound', key: workerKey(threadId), sessionId: 'old-1', assignee: who })
  const agents = new Map(), selections = []
  const agent = { id: 'old-1', ctx: { on: () => () => {}, systemPrompt: { section() {} } }, session: { requestHeader: () => ({ config: { provider: 'stub', model: 'base', reasoningEffort: 'low' } }) }, model: { select: value => selections.push(value) } }
  agents.set('old-1', agent)
  const ctx = { logger: { warn() {} }, agents: { get: id => agents.get(id) }, get: key => key === 'agentDefaultModel' ? { currentSelection: () => ({ ...DEFAULT }) } : undefined }
  const driver = new Driver(ctx, f.store, c => c, { installModelSelection: () => {} })
  driver.registerScoped(agent)
  assert.deepEqual({ ...driver.modelOf('old-1') }, { provider: 'stub', model: 'base', reasoningEffort: 'low', source: 'session' })
  // No pick anywhere: syncing sends DSH's current default selection, level included.
  driver.syncModel(f.projectId, workerKey(threadId))
  assert.deepEqual(selections.at(-1), DEFAULT, 'no pick anywhere: the live session gets DSH\'s default selection with its level')
  // A session DSH reports through agent.model.current() (after a restart) is known even before any request is watched.
  agents.set('restored-1', { id: 'restored-1', model: { current: () => ({ provider: 'stub', model: 'think', reasoningEffort: 'high' }) } })
  assert.deepEqual({ ...driver.modelOf('restored-1') }, { provider: 'stub', model: 'think', reasoningEffort: 'high', source: 'session' })
  // No agent at all: only the default is known, and it is marked as the default.
  assert.equal(driver.modelOf('nobody').source, 'default')
})

test('saving project settings pushes each changed member model into live sessions, clearing included; bad levels refuse the whole save', async t => {
  const f = fixture(t), threadId = f.open('写简介'), who = f.project.threads.get(threadId).assignee
  f.store.append(f.projectId, { type: 'session.bound', key: workerKey(threadId), sessionId: 's-live', assignee: who })
  const agents = new Map(), selections = []
  agents.set('s-live', { id: 's-live', ctx: { on: () => () => {}, systemPrompt: { section() {} } }, session: { requestHeader: () => undefined }, model: { select: value => selections.push(value) } })
  const ctx = { logger: { warn() {} }, agents: { get: id => agents.get(id) }, get: key => key === 'agentDefaultModel' ? { currentSelection: () => ({ ...DEFAULT }) } : undefined }
  const driver = new Driver(ctx, f.store, c => c, { installModelSelection: () => {} })
  // The actions keep their recording stub for delivery; their model catalog and live-session sync are the real driver's.
  const stub = f.actions.driver
  stub.modelCatalog = async () => CATALOG
  stub.syncModel = (projectId, key) => driver.syncModel(projectId, key)
  const members = () => f.project.members.filter(m => m.kind === 'assistant' && m.active !== false).map(m => ({ id: m.id, name: m.name, role: m.role, persona: m.persona, modelSelection: m.modelSelection ?? null }))
  const save = patch => f.actions.configureProject({ projectId: f.projectId, expectedRevision: f.project.configRevision ?? 0, name: f.project.name, instructions: f.project.instructions, members: members().map(m => m.id === who ? { ...m, ...patch } : m) })
  const before = f.project.seq, original = [...selections]
  await assert.rejects(save({ modelSelection: { provider: 'stub', model: 'think', reasoningEffort: 'turbo' } }), /推理等级不可用/)
  await assert.rejects(save({ modelSelection: { provider: 'stub', model: 'base', reasoningEffort: 'high' } }), /推理等级不可用/)
  assert.equal(f.project.seq, before)
  assert.deepEqual(selections, original, 'a refused save switches nothing')
  await save({ modelSelection: { provider: 'stub', model: 'think', reasoningEffort: 'high' } })
  assert.deepEqual({ ...f.store.memberByName(f.project, who).modelSelection }, { provider: 'stub', model: 'think', reasoningEffort: 'high' })
  assert.deepEqual(selections.at(-1), { provider: 'stub', model: 'think', reasoningEffort: 'high' }, 'the live session follows the saved member model at its level')
  await save({ modelSelection: null })
  assert.equal(f.store.memberByName(f.project, who).modelSelection, null)
  assert.deepEqual(selections.at(-1), DEFAULT, 'clearing the member returns its live session to DSH\'s default, level included')
})

test('Mira\'s model catalog keeps reasoning metadata, and her own or an assistant\'s model saves the level, notices a level-only change and persists it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mira-effort-personal-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new ProjectStore(root, { warn() {} }); store.load()
  const hubStore = new ProjectStore(join(root, '_hub'), { warn() {} }); hubStore.load(); ensureHub(hubStore)
  const calls = []
  const driver = { deliver() {}, status: () => 'idle', async modelCatalog() { return CATALOG }, memberModel: () => null, syncModel: (projectId, key) => calls.push([projectId, key]) }
  const actions = new Actions(store, driver), personal = new PersonalMira(hubStore, driver, store, actions)
  const listed = await personal.models()
  assert.deepEqual(listed.default, CATALOG.default)
  const think = listed.groups[0].models.find(m => m.id === 'think')
  assert.deepEqual(think, { id: 'think', name: 'Think', description: 'thinks', badge: 'new', reasoning: CATALOG.groups[0].models[1].reasoning })
  const hubId = hubStore.get('hub').id, hub = () => hubStore.get(hubId).members.find(m => m.id === 'mira')
  const picked = await personal.setModel({ member: 'mira', provider: 'stub', model: 'think', reasoningEffort: 'high' })
  assert.equal(picked.ok, true)
  assert.deepEqual(picked.modelSelection, { provider: 'stub', model: 'think', reasoningEffort: 'high' })
  assert.deepEqual(hub().modelSelection, { provider: 'stub', model: 'think', reasoningEffort: 'high' })
  assert.deepEqual(calls, [[hubId, 'mira']], 'her own live sessions are synced')
  assert.equal((await personal.setModel({ member: 'mira', provider: 'stub', model: 'think', reasoningEffort: 'high' })).unchanged, true)
  assert.equal(calls.length, 1)
  const lowered = await personal.setModel({ member: 'mira', provider: 'stub', model: 'think', reasoningEffort: 'low' })
  assert.notEqual(lowered.unchanged, true)
  assert.deepEqual(hub().modelSelection, { provider: 'stub', model: 'think', reasoningEffort: 'low' })
  assert.equal(calls.length, 2)
  await assert.rejects(personal.setModel({ member: 'mira', provider: 'stub', model: 'think', reasoningEffort: 'max' }), /推理等级不可用/)
  await assert.rejects(personal.setModel({ member: 'mira', provider: 'stub', model: 'base', reasoningEffort: 'high' }), /推理等级不可用/)
  assert.equal(calls.length, 2)
  assert.deepEqual(hub().modelSelection, { provider: 'stub', model: 'think', reasoningEffort: 'low' })
  const replay = new ProjectStore(join(root, '_hub'), { warn() {} }); replay.load()
  assert.deepEqual(replay.get(hubId).members.find(m => m.id === 'mira').modelSelection, { provider: 'stub', model: 'think', reasoningEffort: 'low' }, 'the level survives a restart')
  // A project assistant: same rules, project store.
  const { projectId } = actions.createProject({ name: '试玩' })
  const saved = await personal.setModel({ projectId, member: 'coordinator', provider: 'stub', model: 'think', reasoningEffort: 'high' })
  assert.deepEqual(saved.modelSelection, { provider: 'stub', model: 'think', reasoningEffort: 'high' })
  assert.deepEqual(store.get(projectId).members.find(m => m.id === 'coordinator').modelSelection, { provider: 'stub', model: 'think', reasoningEffort: 'high' })
  assert.deepEqual(calls.at(-1), [projectId, 'coordinator'])
  const rows = await personal.models()
  assert.deepEqual(rows.agents.find(a => a.projectId === projectId && a.member === 'coordinator').configured, { provider: 'stub', model: 'think', reasoningEffort: 'high' })
  // Back to the default: no model, no level.
  const cleared = await personal.setModel({ member: 'mira', provider: 'stub', model: 'default' })
  assert.equal(cleared.modelSelection, null)
  assert.equal(hub().modelSelection, null)
  assert.equal(calls.at(-1)[1], 'mira')
})

test('the task card and member rows read the actually running model and level from the driver', t => {
  const f = fixture(t), threadId = f.open('写简介'), who = f.project.threads.get(threadId).assignee
  f.store.append(f.projectId, { type: 'session.bound', key: workerKey(threadId), sessionId: 's-1', assignee: who })
  const seen = { provider: 'stub', model: 'think', reasoningEffort: 'high' }
  const driver = { status: () => 'idle', childrenOf: () => [], modelOf: id => id === 's-1' ? { ...seen, source: 'session' } : null, memberModel: (p, id) => id === who ? { ...seen, source: 'session' } : null }
  const view = () => snapshot(f.store, driver, f.projectId)
  const nav = view().projects[0].threads.find(x => x.id === threadId)
  assert.deepEqual(nav.model, seen, 'the task card shows the running level too')
  assert.deepEqual(view().project.threads.find(x => x.id === threadId).model, seen)
  assert.deepEqual(view().project.members.find(m => m.id === who).model, { ...seen, source: 'session' })
})

let client
runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } },
})

test('the page shows the running level on avatars and model names, and picking a reasoning model starts from its default level', () => {
  const high = client.modelInfo({ provider: 'stub', model: 'think', reasoningEffort: 'high' })
  assert.equal(high.model, 'think'); assert.equal(high.effort, 'high'); assert.equal(high.short, 'think · high')
  const bare = client.modelInfo({ provider: 'stub', model: 'think' })
  assert.equal(bare.effort, null); assert.equal(bare.short, 'think')
  assert.equal(client.modelInfo('think').short, 'think')
  assert.equal(client.modelInfo(null).model, null)
  // A member's model as the page gets it: what ran, level included.
  const member = { id: 'executor', kind: 'assistant', role: 'worker', name: '执行者', model: { provider: 'stub', model: 'think', reasoningEffort: 'high', source: 'session' } }
  assert.equal(client.executorOf({ members: [member] }, { assignee: 'executor' }).name, 'Think · high')
  assert.equal(client.shownName(member), 'Think · high')
  assert.equal(client.executorOf({ members: [{ ...member, model: { ...member.model, reasoningEffort: undefined } }] }, { assignee: 'executor' }).name, 'Think')
  // Picking a model from a list starts at that model's own default level, never the previous model's level.
  assert.deepEqual({ ...client.modelDefaultSelection(CATALOG, JSON.stringify({ provider: 'stub', model: 'think' })) }, { provider: 'stub', model: 'think', reasoningEffort: 'low' })
  assert.deepEqual({ ...client.modelDefaultSelection(CATALOG.groups, JSON.stringify({ provider: 'stub', model: 'plain' })) }, { provider: 'stub', model: 'plain' })
  assert.deepEqual({ ...client.modelDefaultSelection(CATALOG, JSON.stringify({ provider: 'stub', model: 'base' })) }, { provider: 'stub', model: 'base' })
  assert.equal(client.modelDefaultSelection(CATALOG, ''), null)
  assert.deepEqual({ ...client.modelDefaultSelection(CATALOG, JSON.stringify({ provider: 'stub', model: 'gone' })) }, { provider: 'stub', model: 'gone' })
})
