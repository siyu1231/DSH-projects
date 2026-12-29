/**
 * Ticket #21: new projects can choose a remote directory through dsh-remote's host API.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Actions } from '../lib/actions.js'
import { Driver } from '../lib/driver.js'
import { liveSnapshot } from '../lib/http.js'
import { ProjectStore } from '../lib/store.js'

const MACHINE = { id: 'm1', name: '构建机', host: 'build.example', username: 'dev' }
const GITLAB = { url: 'https://gitlab.example.com', project: 'group/app', targetBranch: 'main', tokenEnv: 'GITLAB_TOKEN' }

async function fails(fn, pattern, message) {
  let error
  try { await fn() } catch (caught) { error = caught }
  assert.ok(error, message ?? 'expected the call to fail')
  assert.match(String(error?.message ?? error), pattern, message)
}

function fakeRemote(mirrorDir) {
  const calls = []
  const record = (method, args) => { calls.push({ method, args }) }
  const api = {
    apiVersion: 1,
    async listMachines() { record('listMachines'); return { machines: [MACHINE], currentId: 'm1' } },
    async listRemoteProjects() {
      record('listRemoteProjects')
      return [{ dir: 'C:/mirror/a', host: MACHINE.host, username: MACHINE.username, remotePath: '/srv/a', name: 'a', machineId: 'm1' }]
    },
    async listDir(args) {
      record('listDir', args)
      return { path: args.path, parent: '/', platform: 'posix', items: [{ name: 'a', path: '/srv/a', type: 'dir' }], machine: MACHINE }
    },
    async pickRemoteWorkspace(args) {
      record('pickRemoteWorkspace', args)
      return { machineId: args.machineId, remotePath: args.remotePath, localMirror: mirrorDir, title: '构建机：/srv/a', workspace: { id: 'must-not-leak' }, status: { machineId: 'm1' } }
    },
    async listWorkspaceMirrors() {
      record('listWorkspaceMirrors')
      return [{ localMirror: mirrorDir, remotePath: '/srv/a', host: MACHINE.host, port: 22, username: MACHINE.username, machineId: MACHINE.id, machineName: MACHINE.name, title: '构建机：/srv/a', registered: false }]
    },
  }
  return { api, calls }
}

function world(t, makeRemote = () => undefined) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-remote-')))
  const mirror = join(root, 'mirror', 'a')
  mkdirSync(mirror, { recursive: true })
  const logger = { warn() {}, info() {} }
  const store = new ProjectStore(join(root, 'data'), logger)
  store.load()
  const remoteBox = { value: undefined }
  const ctx = {
    logger,
    agents: { withoutInitiator: fn => fn(), get: () => undefined },
    sessions: { flush: async () => {} },
    get: name => name === 'dshRemote' ? remoteBox.value : undefined,
  }
  const remote = makeRemote(mirror, root)
  remoteBox.value = remote && remote.api ? remote.api : remote
  const driver = new Driver(ctx, store, content => ({ content }), { handoffMs: 30 })
  const actions = new Actions(store, driver)
  t.after(() => { driver.stop(); rmSync(root, { recursive: true, force: true }) })
  return { root, mirror, store, actions, remote, driver }
}

test('remote directory actions stay unavailable unless dshRemote matches apiVersion 1 and has every required method', async (t) => {
  const cases = [
    ['not installed', () => undefined],
    ['wrong version', mirror => { const r = fakeRemote(mirror); r.api.apiVersion = 2; return r }],
    ['missing choose', mirror => { const r = fakeRemote(mirror); delete r.api.pickRemoteWorkspace; return r }],
    ['missing mirrors', mirror => { const r = fakeRemote(mirror); r.api.listWorkspaceMirrors = 'nope'; return r }],
  ]
  for (const [label, make] of cases) {
    const w = world(t, make)
    assert.deepEqual(await w.actions.remoteDirectoryOverview(), { available: false }, label)
    await fails(() => w.actions.remoteDirectoryBrowse({ machineId: 'm1', path: '/srv' }), /远程目录选择不可用/, label)
    await fails(() => w.actions.remoteDirectoryChoose({ machineId: 'm1', remotePath: '/srv/a' }), /远程目录选择不可用/, label)
    if (w.remote?.calls) assert.deepEqual(w.remote.calls, [], label + ' must not touch dshRemote')
  }
})

test('remote directory overview degrades to unavailable when dshRemote calls fail or return unexpected shapes', async (t) => {
  const cases = [
    ['listMachines throws', mirror => { const r = fakeRemote(mirror); r.api.listMachines = () => { throw new Error('machines broken') }; return r }],
    ['listMachines rejects', mirror => { const r = fakeRemote(mirror); r.api.listMachines = async () => { throw new Error('machines broken') }; return r }],
    ['listRemoteProjects throws', mirror => { const r = fakeRemote(mirror); r.api.listRemoteProjects = () => { throw new Error('projects broken') }; return r }],
    ['listRemoteProjects rejects', mirror => { const r = fakeRemote(mirror); r.api.listRemoteProjects = async () => { throw new Error('projects broken') }; return r }],
    ['machines shape', mirror => { const r = fakeRemote(mirror); r.api.listMachines = async () => ({}); return r }],
    ['recent projects shape', mirror => { const r = fakeRemote(mirror); r.api.listRemoteProjects = async () => null; return r }],
  ]
  for (const [label, make] of cases) {
    const w = world(t, make)
    assert.deepEqual(await w.actions.remoteDirectoryOverview(), { available: false }, label)
  }
})

test('remote directory overview, browse and choose use explicit machine selection and never register or leak a workspace', async (t) => {
  const w = world(t, mirror => fakeRemote(mirror))
  assert.deepEqual(await w.actions.remoteDirectoryOverview(), {
    available: true,
    machines: [MACHINE],
    recentProjects: [{ dir: 'C:/mirror/a', host: MACHINE.host, username: MACHINE.username, remotePath: '/srv/a', name: 'a', machineId: 'm1' }],
  })
  const dir = await w.actions.remoteDirectoryBrowse({ machineId: 'm1', path: '/home/dev' })
  assert.equal(dir.path, '/home/dev')
  assert.deepEqual(w.remote.calls.find(c => c.method === 'listDir'), { method: 'listDir', args: { machineId: 'm1', path: '/home/dev' } })
  const chosen = await w.actions.remoteDirectoryChoose({ machineId: 'm1', remotePath: '/srv/a' })
  assert.deepEqual(w.remote.calls.find(c => c.method === 'pickRemoteWorkspace'), {
    method: 'pickRemoteWorkspace',
    args: { machineId: 'm1', remotePath: '/srv/a', registerWorkspace: false },
  })
  assert.deepEqual(chosen, { machineId: 'm1', machineName: '构建机', remotePath: '/srv/a', localMirror: w.mirror })
  assert.equal('workspace' in chosen, false)
  assert.equal('status' in chosen, false)
  assert.equal(JSON.stringify(chosen).includes('must-not-leak'), false)
})

test('a mirror cwd only creates shared projects without GitLab and the project record adds no remote fields', async (t) => {
  const w = world(t, mirror => fakeRemote(mirror))
  const rejected = [
    ['auto', { workspaceMode: 'auto' }],
    ['worktree', { workspaceMode: 'worktree' }],
    ['auto without a mode', {}],
    ['gitlab', { workspaceMode: 'shared', gitlab: GITLAB }],
  ]
  for (const [label, extra] of rejected) {
    await fails(
      () => w.actions.createProject({ name: '远程项目', cwd: w.mirror, ...extra }),
      /远程项目暂不支持，需先切回本地/,
      label,
    )
  }
  const { projectId } = await w.actions.createProject({ name: '远程共享', instructions: '说明', cwd: w.mirror, workspaceMode: 'shared' })
  const project = w.store.get(projectId)
  assert.equal(project.cwd, w.mirror)
  assert.equal(project.workspace.mode, 'shared')
  assert.equal(project.gitlab, null)
  const created = project.events.find(e => e.type === 'project.created')
  assert.ok(created)
  assert.equal(created.cwd, w.mirror)
  assert.equal(Object.keys(created).some(k => /remote|machine|credential|password|passphrase/i.test(k)), false)
  const serialized = JSON.stringify(created)
  for (const leaked of [MACHINE.name, MACHINE.host, '/srv/a', 'password', 'passphrase']) {
    assert.equal(serialized.includes(leaked), false, 'project record must not leak ' + leaked)
  }
})

test('project creation fails closed when the mirror lookup fails for non-shared or GitLab requests', async (t) => {
  const brokenLookups = [
    ['throws synchronously', () => { throw new Error('mirror store broken') }],
    ['rejects', async () => { throw new Error('mirror store broken') }],
  ]
  for (const [label, broken] of brokenLookups) {
    for (const target of ['mirror', 'local']) {
      const w = world(t, mirror => fakeRemote(mirror))
      const localDir = join(w.root, 'local')
      mkdirSync(localDir)
      const cwd = target === 'mirror' ? w.mirror : localDir
      w.remote.api.listWorkspaceMirrors = broken
      const rejected = [
        ['auto', { workspaceMode: 'auto' }],
        ['worktree', { workspaceMode: 'worktree' }],
        ['default', {}],
        ['gitlab', { workspaceMode: 'shared', gitlab: GITLAB }],
      ]
      for (const [mode, extra] of rejected) {
        await fails(
          () => w.actions.createProject({ name: '项目', cwd, ...extra }),
          /无法确认项目目录是否为远程镜像，请稍后重试/,
          `${label} ${target} ${mode}`,
        )
      }
      assert.equal(w.store.projects.size, 0, `${label} ${target} must not create a project`)
      const { projectId } = await w.actions.createProject({ name: '共享', cwd, workspaceMode: 'shared' })
      const project = w.store.get(projectId)
      assert.equal(project.cwd, cwd)
      assert.equal(project.workspace.mode, 'shared')
      assert.equal(project.gitlab, null)
    }
  }
})

test('local creation stays synchronous without dshRemote and keeps its existing validation when remote support is available', async (t) => {
  const plain = world(t)
  const local = join(plain.root, 'local')
  mkdirSync(local)
  const sync = plain.actions.createProject({ name: '本地共享', cwd: local, workspaceMode: 'shared' })
  assert.equal(sync instanceof Promise, false)
  assert.equal(plain.store.get(sync.projectId).cwd, local)

  const w = world(t, mirror => fakeRemote(mirror))
  const availableLocal = join(w.root, 'local')
  mkdirSync(availableLocal)
  await fails(
    () => w.actions.createProject({ name: '不存在', cwd: join(w.root, 'nope') }),
    /项目目录需要是 DSH 所在电脑上一个已存在文件夹的绝对路径/,
  )
  await fails(
    () => w.actions.createProject({ name: '共享 GitLab', cwd: availableLocal, workspaceMode: 'shared', gitlab: GITLAB }),
    /GitLab 交付需要独立 worktree/,
  )
  await fails(
    () => w.actions.createProject({ name: '非仓库', cwd: availableLocal, workspaceMode: 'worktree' }),
    /独立工作目录需要一个已有提交的 Git 仓库/,
  )
  const { projectId } = await w.actions.createProject({ name: '本地目录', cwd: availableLocal, workspaceMode: 'auto' })
  const project = w.store.get(projectId)
  assert.equal(project.cwd, availableLocal)
  assert.equal(project.workspace.mode, 'shared')
})

test('project snapshots attach live mirror info to matching projects without persisting it', async (t) => {
  const w = world(t, mirror => fakeRemote(mirror))
  const { projectId } = await w.actions.createProject({ name: '远程共享', cwd: w.mirror, workspaceMode: 'shared' })
  const localDir = join(w.root, 'local')
  mkdirSync(localDir)
  const local = await w.actions.createProject({ name: '本地共享', cwd: localDir, workspaceMode: 'shared' })
  const read = async id => liveSnapshot(w.store, w.driver, id, undefined, undefined, undefined, w.actions.remoteDirectory)

  const view = await read(projectId)
  const expected = { machineId: 'm1', machineName: '构建机', host: 'build.example', username: 'dev', remotePath: '/srv/a' }
  assert.deepEqual(view.project.remote, expected)
  assert.equal(view.project.cwd, w.mirror)
  const row = view.projects.find(p => p.id === projectId)
  assert.equal(row.cwd, w.mirror)
  assert.deepEqual(row.remote, expected)

  const localView = await read(local.projectId)
  assert.equal(localView.project.cwd, localDir)
  assert.equal(localView.project.remote, null)
  assert.equal(localView.projects.find(p => p.id === local.projectId).remote, null)
  assert.equal(localView.projects.find(p => p.id === projectId).remote.remotePath, '/srv/a')

  const stored = w.store.get(projectId)
  assert.equal('remote' in stored, false)
  assert.equal(JSON.stringify(stored.events).includes('构建机'), false)

  const mirrors = w.remote.api.listWorkspaceMirrors
  w.remote.api.listWorkspaceMirrors = async () => []
  const removed = await read(projectId)
  assert.equal(removed.project.remote, null)
  assert.equal(removed.project.cwd, w.mirror)
  assert.equal(removed.projects.find(p => p.id === projectId).remote, null)

  w.remote.api.listWorkspaceMirrors = async () => [{ ...(await mirrors())[0], machineName: '新构建机', remotePath: '/srv/b' }]
  const rebuilt = await read(projectId)
  assert.deepEqual(rebuilt.project.remote, { ...expected, machineName: '新构建机', remotePath: '/srv/b' })
  assert.equal(rebuilt.project.cwd, w.mirror)
})

test('project snapshots fall back to local cwd when dshRemote is unavailable or mirror lookup fails', async (t) => {
  const plain = world(t)
  const localDir = join(plain.root, 'local')
  mkdirSync(localDir)
  const created = plain.actions.createProject({ name: '本地共享', cwd: localDir, workspaceMode: 'shared' })
  const plainView = await liveSnapshot(plain.store, plain.driver, created.projectId, undefined, undefined, undefined, plain.actions.remoteDirectory)
  assert.equal(plainView.project.remote, null)
  assert.equal(plainView.projects[0].remote, null)
  assert.equal(plainView.project.cwd, localDir)
  assert.equal(plainView.projects[0].cwd, localDir)

  const warnings = []
  const w = world(t, mirror => fakeRemote(mirror))
  w.driver.ctx.logger.warn = (...args) => warnings.push(args)
  const remote = await w.actions.createProject({ name: '远程共享', cwd: w.mirror, workspaceMode: 'shared' })
  w.remote.api.listWorkspaceMirrors = async () => { throw new Error('mirror store gone') }
  const failed = await liveSnapshot(w.store, w.driver, remote.projectId, undefined, undefined, undefined, w.actions.remoteDirectory)
  assert.equal(failed.project.remote, null)
  assert.equal(failed.project.cwd, w.mirror)
  assert.equal(failed.projects[0].remote, null)
  assert.equal(warnings.length, 1)

  w.remote.api.listWorkspaceMirrors = async () => [{ localMirror: w.mirror, machineId: 'm1', machineName: '构建机', host: 'build.example', username: 'dev', remotePath: '/srv/a' }]
  w.remote.api.apiVersion = 2
  const unavailable = await liveSnapshot(w.store, w.driver, remote.projectId, undefined, undefined, undefined, w.actions.remoteDirectory)
  assert.equal(unavailable.project.remote, null)
  assert.equal(unavailable.project.cwd, w.mirror)
  assert.equal(unavailable.projects[0].remote, null)
})

test('browsing addresses the requested machine explicitly and never switches the global current machine', async (t) => {
  const w = world(t, mirror => {
    const r = fakeRemote(mirror)
    r.api.listMachines = async () => ({ machines: [MACHINE, { id: 'm2', name: '另一台', host: 'other.example', username: 'ops' }], currentId: 'm2' })
    r.api.setCurrent = async id => { r.calls.push({ method: 'setCurrent', args: id }) }
    const listDir = r.api.listDir
    r.api.listDir = async args => {
      if (!args || !args.machineId) throw new Error('必须显式指定主机')
      return listDir(args)
    }
    return r
  })
  const dir = await w.actions.remoteDirectoryBrowse({ machineId: ' m1 ', path: '' })
  assert.equal(dir.path, '')
  assert.deepEqual(w.remote.calls.filter(c => c.method === 'listDir'), [{ method: 'listDir', args: { machineId: 'm1', path: '' } }])
  assert.equal(w.remote.calls.some(c => c.method === 'setCurrent'), false)
  await w.actions.remoteDirectoryBrowse({ machineId: 'm1' })
  assert.deepEqual(w.remote.calls.filter(c => c.method === 'listDir').at(-1).args, { machineId: 'm1', path: '' })
  await fails(() => w.actions.remoteDirectoryBrowse({ path: '/srv' }), /缺少远程主机/)
  assert.equal(w.remote.calls.filter(c => c.method === 'listDir').length, 2)
})

test('browse failures keep the error message and a retry on the same machine succeeds', async (t) => {
  let broken = true
  const w = world(t, mirror => {
    const r = fakeRemote(mirror)
    r.api.listDir = async args => {
      r.calls.push({ method: 'listDir', args })
      if (broken) { const error = new Error('连接远程主机失败：认证被拒绝'); error.code = 'AUTH_FAILED'; throw error }
      return { path: args.path, parent: '/', platform: 'posix', items: [], machine: MACHINE }
    }
    return r
  })
  await fails(() => w.actions.remoteDirectoryBrowse({ machineId: 'm1', path: '/srv' }), /连接远程主机失败：认证被拒绝/)
  broken = false
  const dir = await w.actions.remoteDirectoryBrowse({ machineId: 'm1', path: '/srv' })
  assert.equal(dir.path, '/srv')
  assert.deepEqual(dir.items, [])
  assert.deepEqual(w.remote.calls.filter(c => c.method === 'listDir').map(c => c.args.machineId), ['m1', 'm1'])
})
