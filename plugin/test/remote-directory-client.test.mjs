/** Ticket #21: pure client logic for remote directory selection in the new-project dialog. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'

const source = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
let client
runInNewContext(source, {
  window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } },
})
const { remoteTabVisible, filterRemoteOverview, createProjectPayload, remoteDirectoryText, projectDirectoryText } = client
const plain = value => JSON.parse(JSON.stringify(value))

test('remote tab is visible only when the overview reports an available dshRemote', () => {
  assert.equal(remoteTabVisible(null), false)
  assert.equal(remoteTabVisible(undefined), false)
  assert.equal(remoteTabVisible({ available: false }), false)
  assert.equal(remoteTabVisible({ available: true, machines: [], recentProjects: [] }), true)
})

const overview = {
  available: true,
  machines: [
    { id: 'm1', name: '构建机', host: 'build.example', username: 'dev' },
    { id: 'm2', name: 'GPU 集群', host: 'gpu.example', username: 'ops' },
  ],
  recentProjects: [
    { machineId: 'm1', name: 'alpha', host: 'build.example', username: 'dev', remotePath: '/srv/alpha' },
    { machineId: 'm2', name: 'beta', host: 'gpu.example', username: 'ops', remotePath: '/data/beta' },
  ],
}

test('remote search filters recent projects and hosts by project name, host, user and path', () => {
  assert.deepEqual(plain(filterRemoteOverview(overview, '  ')), { machines: overview.machines, recentProjects: overview.recentProjects })
  const byProject = filterRemoteOverview(overview, 'alpha')
  assert.deepEqual(plain(byProject.machines), [])
  assert.deepEqual(plain(byProject.recentProjects.map(p => p.name)), ['alpha'])
  const byHost = filterRemoteOverview(overview, 'gpu.example')
  assert.deepEqual(plain(byHost.machines.map(m => m.id)), ['m2'])
  assert.deepEqual(plain(byHost.recentProjects.map(p => p.name)), ['beta'])
  assert.deepEqual(plain(filterRemoteOverview(overview, 'GPU').machines.map(m => m.id)), ['m2'])
  assert.deepEqual(plain(filterRemoteOverview(overview, '/data/').recentProjects.map(p => p.name)), ['beta'])
  const byUser = filterRemoteOverview(overview, 'dev')
  assert.deepEqual(plain(byUser.machines.map(m => m.id)), ['m1'])
  assert.deepEqual(plain(byUser.recentProjects.map(p => p.name)), ['alpha'])
  assert.deepEqual(plain(filterRemoteOverview(overview, 'nomatch')), { machines: [], recentProjects: [] })
  assert.deepEqual(plain(filterRemoteOverview({ available: false }, 'x')), { machines: [], recentProjects: [] })
})

const form = {
  name: ' 项目 ',
  instructions: '说明',
  cwd: '/mirror/a',
  isolated: true,
  gitlabEnabled: true,
  gitlabUrl: 'https://gitlab.example.com',
  gitlabProject: 'g/a',
  targetBranch: 'main',
  tokenEnv: 'GITLAB_TOKEN',
}

test('remote projects submit shared mode without GitLab and local choices restore after clearing', () => {
  const remote = { machineId: 'm1', machineName: '构建机', remotePath: '/srv/a', localMirror: '/mirror/a' }
  const remotePayload = createProjectPayload({ ...form, remote })
  assert.deepEqual(plain(remotePayload), { name: '项目', instructions: '说明', cwd: '/mirror/a', workspaceMode: 'shared' })
  assert.equal('gitlab' in remotePayload, false)
  assert.equal('remote' in remotePayload, false)
  const isolatedPayload = createProjectPayload({ ...form, remote: null })
  assert.equal(isolatedPayload.workspaceMode, 'worktree')
  assert.deepEqual(plain(isolatedPayload.gitlab), { url: form.gitlabUrl, project: form.gitlabProject, targetBranch: form.targetBranch, tokenEnv: form.tokenEnv })
  const autoPayload = createProjectPayload({ ...form, gitlabEnabled: false, remote: null })
  assert.equal(autoPayload.workspaceMode, 'auto')
  const sharedPayload = createProjectPayload({ ...form, isolated: false, gitlabEnabled: false, remote: null })
  assert.equal(sharedPayload.workspaceMode, 'shared')
  assert.equal('gitlab' in sharedPayload, false)
})

test('remote selection shows the remote machine and path alongside the local mirror', () => {
  assert.equal(remoteDirectoryText(null), null)
  assert.deepEqual(plain(remoteDirectoryText({ machineId: 'm1', machineName: '构建机', remotePath: '/srv/a', localMirror: 'C:\\mirror\\a' })), {
    remote: '构建机：/srv/a',
    mirror: '本机镜像：C:\\mirror\\a',
  })
  assert.deepEqual(plain(remoteDirectoryText({ machineId: 'm2', remotePath: '/data', localMirror: '/mirror/b' })), {
    remote: 'm2：/data',
    mirror: '本机镜像：/mirror/b',
  })
})

test('project directory display shows remote machine and path with mirror and falls back to local cwd', () => {
  const remote = { machineId: 'm1', machineName: '构建机', host: 'build.example', username: 'dev', remotePath: '/srv/a' }
  assert.deepEqual(plain(projectDirectoryText({ cwd: 'C:\\mirror\\a', remote })), {
    primary: '构建机：/srv/a',
    mirror: '本机镜像：C:\\mirror\\a',
    remote: true,
  })
  assert.deepEqual(plain(projectDirectoryText({ cwd: '/mirror/b', remote: { machineId: 'm2', host: 'gpu.example', remotePath: '/data/b' } })), {
    primary: 'gpu.example：/data/b',
    mirror: '本机镜像：/mirror/b',
    remote: true,
  })
  assert.deepEqual(plain(projectDirectoryText({ cwd: 'C:\\local', remote: null })), { primary: 'C:\\local', mirror: null, remote: false })
  assert.deepEqual(plain(projectDirectoryText({ cwd: 'C:\\local' })), { primary: 'C:\\local', mirror: null, remote: false })
  assert.deepEqual(plain(projectDirectoryText({ cwd: '/mirror/a', remote: { machineId: 'm1', remotePath: '' } })), { primary: '/mirror/a', mirror: null, remote: false })
  assert.equal(projectDirectoryText({ cwd: '', remote }), null)
  assert.equal(projectDirectoryText({}), null)
  assert.equal(projectDirectoryText(null), null)
})

test('remote directory display copy avoids the interpunct separator', () => {
  const remote = { machineId: 'm1', machineName: '构建机', remotePath: '/srv/a', localMirror: 'C:\\mirror\\a' }
  const texts = [
    remoteDirectoryText(remote).remote,
    remoteDirectoryText(remote).mirror,
    projectDirectoryText({ cwd: remote.localMirror, remote }).primary,
    projectDirectoryText({ cwd: remote.localMirror, remote }).mirror,
  ]
  for (const text of texts) assert.equal(text.includes('·'), false, text)
  assert.doesNotMatch(source, /\.primary \+ \([\w.]+\.mirror \? " · "/)
  assert.match(source, /\.primary \+ \([\w.]+\.mirror \? "（" \+ [\w.]+\.mirror \+ "）" : ""\)/)
})

test('project list and detail render the shared project directory display helper while task view keeps the local workspace', () => {
  assert.match(source, /projectDirectoryText\(r\.p\)/)
  assert.ok(source.split('projectDirectoryText(project)').length > 2, 'definition, detail and memory views use the same helper')
  assert.match(source, /thread\.workspace\?\.branch \|\| project\.cwd \|\| "共享目录"/)
  assert.doesNotMatch(source, /thread\.workspace\?\.branch \|\| \(directory \? directory\.primary/)
})

const paths = items => plain(items).map(item => item.path)

test('path suggestions complete directories from the current listing only', () => {
  const { remotePathSuggestions } = client
  const listing = {
    path: '/srv',
    items: [
      { name: 'docs', path: '/srv/docs', type: 'dir' },
      { name: 'data', path: '/srv/data', type: 'dir' },
      { name: 'readme.md', path: '/srv/readme.md', type: 'file' },
    ],
  }
  assert.deepEqual(paths(remotePathSuggestions(listing, '/srv/d')), ['/srv/data', '/srv/docs'])
  assert.deepEqual(paths(remotePathSuggestions(listing, 'd')), ['/srv/data', '/srv/docs'])
  assert.deepEqual(paths(remotePathSuggestions(listing, '/srv/')), ['/srv/data', '/srv/docs'])
  assert.deepEqual(paths(remotePathSuggestions(listing, '/srv/DOC')), ['/srv/docs'])
  assert.deepEqual(paths(remotePathSuggestions(listing, '/other/d')), [])
  assert.deepEqual(paths(remotePathSuggestions(listing, '/srvx/d')), [])
  assert.deepEqual(paths(remotePathSuggestions(null, 'd')), [])
  const windows = {
    path: 'C:\\Users',
    items: [
      { name: 'Alice', path: 'C:\\Users\\Alice', type: 'dir' },
      { name: 'bob', path: 'C:\\Users\\bob', type: 'dir' },
    ],
  }
  assert.deepEqual(paths(remotePathSuggestions(windows, 'C:\\Users\\a')), ['C:\\Users\\Alice'])
  assert.deepEqual(paths(remotePathSuggestions(windows, 'al')), ['C:\\Users\\Alice'])
  const drives = {
    path: '',
    platform: 'windows',
    items: [
      { name: 'C:', path: 'C:\\', type: 'dir' },
      { name: 'D:', path: 'D:\\', type: 'dir' },
    ],
  }
  assert.deepEqual(paths(remotePathSuggestions(drives, 'c')), ['C:\\'])
  assert.deepEqual(paths(remotePathSuggestions(drives, '')), ['C:\\', 'D:\\'])
  const many = Array.from({ length: 45 }, (_, i) => ({ name: `dir-${String(i).padStart(2, '0')}`, path: `/root/dir-${String(i).padStart(2, '0')}`, type: 'dir' }))
  assert.equal(remotePathSuggestions({ path: '/root', items: many }, 'dir').length, 40)
})

test('browse status copy distinguishes connecting, loading and mirroring', () => {
  const { remoteBrowseStatus } = client
  assert.equal(remoteBrowseStatus('connecting'), '正在连接远程主机…')
  assert.equal(remoteBrowseStatus('loading'), '加载中…')
  assert.equal(remoteBrowseStatus('mirroring'), '镜像中…')
  assert.equal(remoteBrowseStatus('idle'), '')
  assert.equal(remoteBrowseStatus(undefined), '')
})

test('single-flight guard drops repeated confirmation clicks and releases after success or failure', async () => {
  const { createSingleFlight } = client
  const flight = createSingleFlight()
  let release
  const first = flight(() => new Promise(resolve => { release = resolve }))
  assert.equal(flight.active(), true)
  const second = await flight(async () => 'second')
  assert.equal(second.skipped, true)
  release('first')
  const done = await first
  assert.equal(done.skipped, false)
  assert.equal(done.value, 'first')
  assert.equal(flight.active(), false)
  const failed = await flight(async () => { throw new Error('镜像失败') })
  assert.equal(failed.skipped, false)
  assert.equal(failed.error.message, '镜像失败')
  assert.equal(flight.active(), false)
  const again = await flight(async () => 'again')
  assert.equal(again.skipped, false)
  assert.equal(again.value, 'again')
})

test('remote picker keeps browsing inside the dialog with no new-folder entry', () => {
  assert.doesNotMatch(source, /新建文件夹|新建目录|createDirectory|mkdir/i)
  assert.match(source, /act\("remoteDirectoryBrowse", \{ machineId: /)
  assert.match(source, /上一级/)
  assert.match(source, /主目录/)
})
