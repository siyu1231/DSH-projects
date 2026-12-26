// Self-test for the isolated Web verification lane (ticket #2).
// Uses only built-in temp directories under os.tmpdir(); never reads or writes
// the real user profile and never talks to Docker. Run with Node 24:
//   node --test scripts/verify/verify.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REQUIRED_CONTAINER_ENV,
  RUN_ID_PATTERN,
  expectedContainerName,
  expectedImageTag,
  hostRunDirectories,
  inContainerProblems,
  inspectIsolation,
  isInsidePath,
  isPosixUnderVerify,
  looksLikeDockerUnavailable,
  newRunId,
  ownsResourceLabels,
  removeRunDir,
  resolveOwnedRunDir,
} from './lib/safety.mjs';
import { planFor, STUB_TOOL_NAME, STUB_TOOL_REPLY } from './container/stub-model.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUN_ID = '20261225T090000-abcdef12';
const OTHER_RUN_ID = '20261225T090000-abcdef34';

function makeTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-verify-selftest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeRun(root, runId = RUN_ID) {
  const verifyRoot = path.join(root, '.verify');
  const runDir = path.join(verifyRoot, 'runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'evidence.txt'), 'kept unless explicitly removed');
  return { verifyRoot, runDir };
}

function collectFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function validInspect(runDir) {
  return {
    Name: '/mira-verify-' + RUN_ID + '-web',
    Image: 'sha256:runimage',
    State: { Running: true, ExitCode: 0 },
    Config: {
      User: '1000:1000',
      Image: 'mira-verify-' + RUN_ID + '-node24:local',
      Labels: { 'mira.verify.owned': 'true', 'mira.verify.run-id': RUN_ID, 'mira.verify.ticket': '2' },
      Env: [
        ...Object.entries(REQUIRED_CONTAINER_ENV).map(([key, value]) => key + '=' + value),
        'MIRA_STUB_API_KEY=mira-stub-local-not-a-secret',
        'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        'NODE_VERSION=24.22.3',
        'npm_config_registry=https://registry.npmmirror.com',
        'npm_config_update_notifier=false',
      ],
    },
    HostConfig: {
      Privileged: false,
      CapDrop: ['ALL'],
      CapAdd: null,
      SecurityOpt: ['no-new-privileges:true'],
      ReadonlyRootfs: true,
      NetworkMode: 'bridge',
      PidMode: '',
      IpcMode: 'private',
      UTSMode: '',
      UsernsMode: '',
      Devices: [],
      DeviceRequests: null,
      DeviceCgroupRules: null,
      Binds: null,
      AutoRemove: false,
      PortBindings: { '3080/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] },
    },
    // Shape observed from real Docker 29.3.1 Desktop: top-level Mounts, no NetworkSettings.IPAddress.
    Mounts: [{ Type: 'bind', Source: runDir, Destination: '/verify', Mode: '', RW: true, Propagation: 'rprivate' }],
    NetworkSettings: {
      Ports: { '3080/tcp': [{ HostIp: '127.0.0.1', HostPort: '54321' }] },
      Networks: { bridge: { IPAddress: '172.17.0.9' } },
    },
  };
}

test('run id format, per-run resource names and labels', () => {
  const id = newRunId(new Date('2026-12-25T09:00:00.000Z'), Buffer.from('deadbeef', 'hex'));
  assert.equal(id, '20261225T090000-deadbeef');
  assert.match(id, RUN_ID_PATTERN);
  assert.match(newRunId(), RUN_ID_PATTERN);
  assert.notEqual(newRunId(), newRunId());
  assert.equal(expectedContainerName(id), 'mira-verify-20261225T090000-deadbeef-web');
  assert.equal(expectedImageTag(id), 'mira-verify-20261225t090000-deadbeef-node24:local');
  assert.equal(expectedImageTag('20261225T090000-abcdef12'), 'mira-verify-20261225t090000-abcdef12-node24:local');
  assert.equal(expectedImageTag(id), expectedImageTag(id).toLowerCase());
  assert.equal(ownsResourceLabels({ 'mira.verify.owned': 'true', 'mira.verify.run-id': id }, id), true);
  assert.equal(ownsResourceLabels({ 'mira.verify.owned': 'true', 'mira.verify.run-id': OTHER_RUN_ID }, id), false);
  assert.equal(ownsResourceLabels({ 'mira.verify.run-id': id }, id), false);
  assert.equal(ownsResourceLabels(undefined, id), false);
});

test('inspectIsolation accepts a compliant real-shaped docker inspect object', (t) => {
  const root = makeTempRoot(t);
  const { runDir } = makeRun(root);
  const verdict = inspectIsolation(validInspect(runDir), { runId: RUN_ID, runDir, imageId: 'sha256:runimage', hostPort: '54321' });
  assert.deepEqual(verdict.problems, []);
  assert.equal(verdict.hostPort, '54321');
  assert.equal(verdict.containerIp, '172.17.0.9');
  const wrongPort = inspectIsolation(validInspect(runDir), { runId: RUN_ID, runDir, imageId: 'sha256:runimage', hostPort: '54322' });
  assert.ok(wrongPort.problems.some((p) => p.includes('does not match 54322')));
  const wrongImage = inspectIsolation(validInspect(runDir), { runId: RUN_ID, runDir, imageId: 'sha256:other' });
  assert.ok(wrongImage.problems.some((p) => p.includes('not the per-run image')));
  assert.ok(inspectIsolation(null).problems.length > 0);
});

test('inspectIsolation fails closed on every privilege, mount, port, label and env violation', (t) => {
  const root = makeTempRoot(t);
  const { runDir } = makeRun(root);
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const cases = [
    ['privileged', (f) => { f.HostConfig.Privileged = true; }, /must not be privileged/],
    ['no cap drop', (f) => { f.HostConfig.CapDrop = []; }, /drop ALL/],
    ['cap add', (f) => { f.HostConfig.CapAdd = ['NET_ADMIN']; }, /must not add capabilities/],
    ['no no-new-privileges', (f) => { f.HostConfig.SecurityOpt = []; }, /no-new-privileges/],
    ['writable rootfs', (f) => { f.HostConfig.ReadonlyRootfs = false; }, /read-only/],
    ['host network', (f) => { f.HostConfig.NetworkMode = 'host'; }, /default bridge network/],
    ['foreign network', (f) => { f.HostConfig.NetworkMode = 'container:other'; }, /default bridge network/],
    ['host pid', (f) => { f.HostConfig.PidMode = 'host'; }, /pid mode/],
    ['host ipc', (f) => { f.HostConfig.IpcMode = 'host'; }, /ipc mode/],
    ['host uts', (f) => { f.HostConfig.UTSMode = 'host'; }, /uts mode/],
    ['host userns', (f) => { f.HostConfig.UsernsMode = 'host'; }, /user namespace/],
    ['host devices', (f) => { f.HostConfig.Devices = [{ PathOnHost: '/dev/sda' }]; }, /map host devices/],
    ['device requests', (f) => { f.HostConfig.DeviceRequests = [{ Driver: 'nvidia' }]; }, /request host devices/],
    ['device cgroup rules', (f) => { f.HostConfig.DeviceCgroupRules = ['c 1:3 rwm']; }, /device cgroup rules/],
    ['legacy binds', (f) => { f.HostConfig.Binds = ['/var/run/docker.sock:/var/run/docker.sock']; }, /legacy binds/],
    ['auto remove', (f) => { f.HostConfig.AutoRemove = true; }, /auto-remove/],
    ['root user', (f) => { f.Config.User = ''; }, /user must be 1000:1000/],
    ['other user', (f) => { f.Config.User = '0:0'; }, /user must be 1000:1000/],
    ['wrong name', (f) => { f.Name = '/mira-verify-other-web'; }, /is not owned by run/],
    ['missing labels', (f) => { f.Config.Labels = {}; }, /labels do not prove ownership/],
    ['other run label', (f) => { f.Config.Labels['mira.verify.run-id'] = OTHER_RUN_ID; }, /labels do not prove ownership/],
    ['not running', (f) => { f.State.Running = false; }, /not running/],
    ['extra mount', (f) => { f.Mounts.push({ Type: 'bind', Source: elsewhere, Destination: '/host', RW: false, Propagation: 'rprivate' }); }, /exactly one mount/],
    ['wrong mount source', (f) => { f.Mounts[0].Source = elsewhere; }, /is not this run directory/],
    ['read-only verify', (f) => { f.Mounts[0].RW = false; }, /must be writable/],
    ['shared propagation', (f) => { f.Mounts[0].Propagation = 'shared'; }, /shared propagation/],
    ['docker socket mount', (f) => { f.Mounts = [{ Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock', RW: true, Propagation: 'rprivate' }]; }, /must mount/],
    ['volume instead of bind', (f) => { f.Mounts[0].Type = 'volume'; }, /must be a bind mount/],
    ['wildcard host binding requested', (f) => { f.HostConfig.PortBindings['3080/tcp'][0].HostIp = '0.0.0.0'; }, /bind loopback 127.0.0.1/],
    ['wildcard published binding', (f) => { f.NetworkSettings.Ports['3080/tcp'][0].HostIp = '0.0.0.0'; }, /published on loopback 127.0.0.1/],
    ['missing host port binding', (f) => { delete f.HostConfig.PortBindings['3080/tcp']; }, /publish only 3080/],
    ['extra published port', (f) => { f.NetworkSettings.Ports['22/tcp'] = [{ HostIp: '127.0.0.1', HostPort: '2222' }]; }, /unexpected published ports/],
    ['duplicate published binding', (f) => { f.NetworkSettings.Ports['3080/tcp'].push({ HostIp: '127.0.0.1', HostPort: '54322' }); }, /exactly one published/],
    ['invalid host port', (f) => { f.NetworkSettings.Ports['3080/tcp'][0].HostPort = 'not-a-port'; }, /invalid published host port/],
    ['no bridge ip', (f) => { f.NetworkSettings.Networks.bridge.IPAddress = ''; }, /invalid container bridge IP/],
    ['dsh home outside verify', (f) => { f.Config.Env.push('DSH_HOME=/root/.dsh'); }, /env DSH_HOME must be/],
    ['tmpdir outside verify', (f) => { f.Config.Env.push('TMPDIR=/tmp'); }, /env TMPDIR must be/],
    ['home outside verify', (f) => { f.Config.Env.push('HOME=/home/node'); }, /env HOME must be/],
    ['xdg escape', (f) => { f.Config.Env.push('XDG_CONFIG_HOME=/verify/../root/.config'); }, /escapes/],
    ['npm cache outside verify', (f) => { f.Config.Env.push('npm_config_cache=/root/.npm'); }, /env npm_config_cache must be/],
    ['uppercase npm cache outside verify', (f) => { f.Config.Env.push('NPM_CONFIG_CACHE=/root/.npm'); }, /escapes/],
    ['missing required env', (f) => { f.Config.Env = f.Config.Env.filter((entry) => !entry.startsWith('XDG_STATE_HOME=')); }, /env XDG_STATE_HOME must be/],
    ['empty stub credential', (f) => { f.Config.Env.push('MIRA_STUB_API_KEY='); }, /MIRA_STUB_API_KEY/],
  ];
  for (const [name, mutate, expected] of cases) {
    const fixture = validInspect(runDir);
    mutate(fixture);
    const verdict = inspectIsolation(fixture, { runId: RUN_ID, runDir, imageId: 'sha256:runimage' });
    const joined = verdict.problems.join(' | ');
    assert.ok(verdict.problems.length > 0, name + ' must be rejected');
    assert.match(joined, expected, name + ' produced: ' + joined);
  }
});

const VALID_MOUNTINFO = [
  '100 1 0:50 / / ro,relatime - overlay overlay ro,lowerdir=/var/lib/docker/overlay2/l/ABC',
  '101 100 0:51 / /verify rw,relatime - ext4 /dev/sda rw',
  '102 100 0:52 / /etc/resolv.conf rw,relatime - ext4 /dev/sda rw',
  '',
].join('\n');

function validInContainerEnv() {
  return {
    ...REQUIRED_CONTAINER_ENV,
    MIRA_STUB_API_KEY: 'mira-stub-local-not-a-secret',
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    NODE_VERSION: '24.22.3',
  };
}

test('in-container mountinfo + env check accepts the compliant container', () => {
  assert.deepEqual(inContainerProblems({ uid: 1000, env: validInContainerEnv(), mountinfo: VALID_MOUNTINFO }), []);
});

test('in-container mountinfo + env check fails closed on isolation violations', () => {
  const withLine = (line) => VALID_MOUNTINFO + line + '\n';
  const cases = [
    ['root uid', { uid: 0, env: validInContainerEnv(), mountinfo: VALID_MOUNTINFO }, /non-root/],
    ['non-integer uid', { uid: 1000.5, env: validInContainerEnv(), mountinfo: VALID_MOUNTINFO }, /non-root/],
    ['dsh home escape', { uid: 1000, env: { ...validInContainerEnv(), DSH_HOME: '/root/.dsh' }, mountinfo: VALID_MOUNTINFO }, /env DSH_HOME must be/],
    ['tmpdir escape', { uid: 1000, env: { ...validInContainerEnv(), TMPDIR: '/tmp' }, mountinfo: VALID_MOUNTINFO }, /env TMPDIR must be/],
    ['home escape', { uid: 1000, env: { ...validInContainerEnv(), HOME: '/home/node' }, mountinfo: VALID_MOUNTINFO }, /env HOME must be/],
    ['xdg data escape', { uid: 1000, env: { ...validInContainerEnv(), XDG_DATA_HOME: '/verify/../etc' }, mountinfo: VALID_MOUNTINFO }, /escapes/],
    ['xdg config outside', { uid: 1000, env: { ...validInContainerEnv(), XDG_CONFIG_HOME: '/verify2/.config' }, mountinfo: VALID_MOUNTINFO }, /escapes/],
    ['missing tmpdir', { uid: 1000, env: Object.fromEntries(Object.entries(validInContainerEnv()).filter(([key]) => key !== 'TMPDIR')), mountinfo: VALID_MOUNTINFO }, /env TMPDIR must be/],
    ['empty stub key', { uid: 1000, env: { ...validInContainerEnv(), MIRA_STUB_API_KEY: '' }, mountinfo: VALID_MOUNTINFO }, /MIRA_STUB_API_KEY/],
    ['writable rootfs', { uid: 1000, env: validInContainerEnv(), mountinfo: VALID_MOUNTINFO.replace(' ro,relatime - overlay', ' rw,relatime - overlay') }, /root filesystem must be read-only/],
    ['missing root mount', { uid: 1000, env: validInContainerEnv(), mountinfo: '101 100 0:51 / /verify rw,relatime - ext4 /dev/sda rw\n' }, /root mount not found/],
    ['missing verify mount', { uid: 1000, env: validInContainerEnv(), mountinfo: '100 1 0:50 / / ro,relatime - overlay overlay ro,lowerdir=/x\n' }, /verify is not a mount point/],
    ['read-only verify', { uid: 1000, env: validInContainerEnv(), mountinfo: VALID_MOUNTINFO.replace('/verify rw,relatime', '/verify ro,relatime') }, /must be writable/],
    ['docker socket mountpoint', { uid: 1000, env: validInContainerEnv(), mountinfo: withLine('103 100 0:53 / /var/run/docker.sock rw,relatime - ext4 /dev/sda rw') }, /forbidden docker socket mountpoint/],
    ['dsh credential mountpoint', { uid: 1000, env: validInContainerEnv(), mountinfo: withLine('103 100 0:53 / /root/.dsh rw,relatime - ext4 /dev/sda rw') }, /forbidden credential path mountpoint/],
    ['ssh credential mountpoint', { uid: 1000, env: validInContainerEnv(), mountinfo: withLine('103 100 0:53 / /home/node/.ssh rw,relatime - ext4 /dev/sda rw') }, /forbidden credential path mountpoint/],
    ['suspicious mount source', { uid: 1000, env: validInContainerEnv(), mountinfo: withLine('103 100 0:53 / /mnt/x rw,relatime - bind /verify rw') }, /unexpected mount source/],
    ['docker socket fstype', { uid: 1000, env: validInContainerEnv(), mountinfo: withLine('103 100 0:53 / /mnt/x rw,relatime - docker.sock /var/run/docker.sock rw') }, /unexpected mount source/],
    ['empty mountinfo', { uid: 1000, env: validInContainerEnv(), mountinfo: '' }, /mountinfo is unavailable/],
  ];
  for (const [name, args, expected] of cases) {
    const problems = inContainerProblems(args);
    const joined = problems.join(' | ');
    assert.ok(problems.length > 0, name + ' must be rejected');
    assert.match(joined, expected, name + ' produced: ' + joined);
  }
});

test('posix /verify path predicate rejects dot-dot, backslashes and sibling prefixes', () => {
  assert.equal(isPosixUnderVerify('/verify'), false);
  assert.equal(isPosixUnderVerify('/verify', { allowRoot: true }), true);
  assert.equal(isPosixUnderVerify('/verify/dsh-home'), true);
  assert.equal(isPosixUnderVerify('/verify/home/.config'), true);
  assert.equal(isPosixUnderVerify('/verify/../etc'), false);
  assert.equal(isPosixUnderVerify('/verify/./dsh-home'), false);
  assert.equal(isPosixUnderVerify('/verify2/home'), false);
  assert.equal(isPosixUnderVerify('/verifyx'), false);
  assert.equal(isPosixUnderVerify('/verify/a\u0000b'), false);
  assert.equal(isPosixUnderVerify('/verify/a\\b'), false);
  assert.equal(isPosixUnderVerify('verify/home'), false);
  assert.equal(isPosixUnderVerify(undefined), false);
  for (const value of Object.values(REQUIRED_CONTAINER_ENV)) {
    if (value.startsWith('/')) assert.equal(isPosixUnderVerify(value), true, value + ' must stay under /verify');
  }
  for (const key of ['DSH_HOME', 'TMPDIR', 'npm_config_cache', 'HOME']) assert.ok(key in REQUIRED_CONTAINER_ENV, key + ' must be pinned');
  assert.equal(REQUIRED_CONTAINER_ENV.DSH_TELEMETRY_MODE, 'DISABLED');
});

test('isInsidePath rejects the root itself, parents and prefix siblings', () => {
  const base = path.resolve(os.tmpdir(), 'mira-root');
  assert.equal(isInsidePath(path.join(base, 'child'), base), true);
  assert.equal(isInsidePath(base, base), false);
  assert.equal(isInsidePath(path.dirname(base), base), false);
  assert.equal(isInsidePath(base + '-sibling', base), false);
  assert.equal(isInsidePath(path.join(base, '..', 'elsewhere'), base), false);
});

test('host pre-created run dirs exclude dsh-home so the container uid can own and privatize it', (t) => {
  const root = makeTempRoot(t);
  const runDirs = {
    config: path.join(root, 'config'), logs: path.join(root, 'logs'), home: path.join(root, 'home'),
    tmp: path.join(root, 'tmp'), npmCache: path.join(root, 'npm-cache'), install: path.join(root, 'install'),
    plugin: path.join(root, 'plugin'), dshHome: path.join(root, 'dsh-home'),
  };
  const created = hostRunDirectories(runDirs);
  assert.equal(created.includes(runDirs.dshHome), false);
  for (const dir of created) fs.mkdirSync(dir, { recursive: true });
  assert.equal(fs.existsSync(runDirs.dshHome), false, 'DSH_HOME must not exist before the in-container uid-1000 DSH command creates it');
  for (const key of ['config', 'logs', 'home', 'tmp', 'npmCache', 'install', 'plugin']) {
    assert.equal(created.includes(runDirs[key]), true, key + ' stays host-created');
    assert.equal(fs.statSync(runDirs[key]).isDirectory(), true);
  }
});

test('removeRunDir deletes only the named run directory and keeps sibling data', (t) => {
  const root = makeTempRoot(t);
  const { verifyRoot, runDir } = makeRun(root, RUN_ID);
  const sibling = path.join(verifyRoot, 'runs', OTHER_RUN_ID);
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, 'keep.txt'), 'sibling');
  const resolved = resolveOwnedRunDir(verifyRoot, RUN_ID);
  assert.equal(path.basename(resolved.realRunDir), RUN_ID);
  const removed = removeRunDir(verifyRoot, RUN_ID);
  assert.equal(path.basename(removed.realRunDir), RUN_ID);
  assert.equal(fs.existsSync(runDir), false);
  assert.equal(fs.existsSync(path.join(sibling, 'keep.txt')), true);
  assert.equal(fs.existsSync(verifyRoot), true);
});

test('cleanup refuses invalid or path-like run ids', (t) => {
  const root = makeTempRoot(t);
  const { verifyRoot, runDir } = makeRun(root, RUN_ID);
  for (const bad of ['', '..', '../x', '..\\x', '20261225T090000-ABCDEF12', '20261225T090000-abcdef1', '20261225T090000-abcdef123', 'foo', '.verify', RUN_ID + '/..']) {
    assert.throws(() => resolveOwnedRunDir(verifyRoot, bad), /refusing run id/);
    assert.throws(() => removeRunDir(verifyRoot, bad), /refusing run id/);
  }
  assert.equal(fs.existsSync(path.join(runDir, 'evidence.txt')), true);
  assert.throws(() => resolveOwnedRunDir(path.join(root, 'missing'), RUN_ID), /not accessible/);
});

test('cleanup refuses a symlink/junction run directory and leaves its target intact', (t) => {
  const root = makeTempRoot(t);
  const { verifyRoot } = makeRun(root, RUN_ID);
  const outside = path.join(root, 'outside-precious');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'must survive');
  const linkPath = path.join(verifyRoot, 'runs', RUN_ID);
  fs.rmSync(path.join(verifyRoot, 'runs'), { recursive: true, force: false });
  fs.mkdirSync(path.join(verifyRoot, 'runs'));
  fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveOwnedRunDir(verifyRoot, RUN_ID), /symlink or junction/);
  assert.throws(() => removeRunDir(verifyRoot, RUN_ID), /symlink or junction/);
  assert.equal(fs.existsSync(path.join(outside, 'sentinel.txt')), true);
});

test('cleanup refuses a symlinked/junction runs root or verify root', (t) => {
  const root = makeTempRoot(t);
  const { verifyRoot, runDir } = makeRun(root, RUN_ID);
  const realRuns = path.join(verifyRoot, 'real-runs');
  fs.renameSync(path.join(verifyRoot, 'runs'), realRuns);
  fs.symlinkSync(realRuns, path.join(verifyRoot, 'runs'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveOwnedRunDir(verifyRoot, RUN_ID), /runs root is a symlink or junction/);
  assert.equal(fs.existsSync(path.join(runDir, 'evidence.txt')), true);

  const alias = path.join(root, 'alias-verify');
  fs.symlinkSync(verifyRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveOwnedRunDir(alias, RUN_ID), /verify root is a symlink or junction/);
  assert.equal(fs.existsSync(path.join(runDir, 'evidence.txt')), true);
});

test('cleanup refuses a run directory that is a regular file', (t) => {
  const root = makeTempRoot(t);
  const { verifyRoot } = makeRun(root, RUN_ID);
  const runDir = path.join(verifyRoot, 'runs', RUN_ID);
  fs.rmSync(runDir, { recursive: true, force: false });
  fs.writeFileSync(runDir, 'not a directory');
  assert.throws(() => resolveOwnedRunDir(verifyRoot, RUN_ID), /is not a directory/);
});

function makeTempRepo(t) {
  const root = makeTempRoot(t);
  const repo = path.join(root, 'repo');
  fs.cpSync(path.join(SCRIPT_DIR, 'lib'), path.join(repo, 'scripts', 'verify', 'lib'), { recursive: true });
  fs.copyFileSync(path.join(SCRIPT_DIR, 'cleanup.mjs'), path.join(repo, 'scripts', 'verify', 'cleanup.mjs'));
  return { repo, verifyRoot: path.join(repo, '.verify'), cleanupScript: path.join(repo, 'scripts', 'verify', 'cleanup.mjs') };
}

function runCleanup(script, args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
}

test('cleanup CLI removes only its own run directory from a temp repo and rejects bad input', (t) => {
  const { verifyRoot, cleanupScript } = makeTempRepo(t);
  const runDir = path.join(verifyRoot, 'runs', RUN_ID);
  const sibling = path.join(verifyRoot, 'runs', OTHER_RUN_ID);
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'evidence.txt'), 'run');
  fs.writeFileSync(path.join(sibling, 'keep.txt'), 'sibling');

  const help = runCleanup(cleanupScript, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage:/);

  const noArgs = runCleanup(cleanupScript, []);
  assert.equal(noArgs.status, 2);

  const bad = runCleanup(cleanupScript, ['../outside']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /cleanup refused/);
  assert.equal(fs.existsSync(path.join(runDir, 'evidence.txt')), true);

  const ok = runCleanup(cleanupScript, [RUN_ID]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /removed run directory:/);
  assert.equal(fs.existsSync(runDir), false);
  assert.equal(fs.existsSync(path.join(sibling, 'keep.txt')), true);
  assert.equal(fs.existsSync(verifyRoot), true);

  // A second delete is refused, not treated as success.
  const again = runCleanup(cleanupScript, [RUN_ID]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /cleanup refused/);
});

test('cleanup CLI refuses a junction planted at the run directory', (t) => {
  const { repo, verifyRoot, cleanupScript } = makeTempRepo(t);
  const outside = path.join(repo, 'outside-precious');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'must survive');
  fs.mkdirSync(path.join(verifyRoot, 'runs'), { recursive: true });
  fs.symlinkSync(outside, path.join(verifyRoot, 'runs', RUN_ID), process.platform === 'win32' ? 'junction' : 'dir');
  const result = runCleanup(cleanupScript, [RUN_ID]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cleanup refused/);
  assert.match(result.stderr, /symlink or junction/);
  assert.equal(fs.existsSync(path.join(outside, 'sentinel.txt')), true);
});

test('Docker connection failures are classified as docker-unavailable (fail closed, no host fallback)', () => {
  for (const message of [
    'error during connect: Get "http://127.0.0.1:1/v1.53/version": dial tcp 127.0.0.1:1: connectex: No connection could be made',
    'Cannot connect to the Docker daemon at npipe:////./pipe/docker_engine. Is the docker daemon running?',
    'open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.',
    'spawnSync docker ENOENT',
    'docker: not recognized as an internal or external command',
    'permission denied while trying to connect to the Docker daemon socket',
  ]) assert.equal(looksLikeDockerUnavailable(message), true, message);
  for (const message of ['npm ERR! code E404', 'No such container: mira-verify-x', '']) assert.equal(looksLikeDockerUnavailable(message), false, message);
});

test('verify.mjs --help works without Docker or touching .verify', () => {
  const result = spawnSync(process.execPath, [path.join(SCRIPT_DIR, 'verify.mjs'), '--help'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage: node scripts\/verify\/verify\.mjs/);
  assert.match(result.stdout, /no host fallback/);
});

test('scripts forbid the shell home-variable name and cleanup never shells out', () => {
  // Pattern built via concatenation so this test file itself never contains the literal.
  const forbiddenVariable = new RegExp('[$]' + 'home' + '(?![A-Za-z0-9_])', 'i');
  const files = collectFiles(SCRIPT_DIR);
  assert.ok(files.length >= 7, 'expected the lane scripts to be present');
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(forbiddenVariable.test(text), false, path.relative(SCRIPT_DIR, file) + ' must not reference the shell home variable');
  }
  const cleanupText = fs.readFileSync(path.join(SCRIPT_DIR, 'cleanup.mjs'), 'utf8');
  const safetyText = fs.readFileSync(path.join(SCRIPT_DIR, 'lib', 'safety.mjs'), 'utf8');
  assert.equal(cleanupText.includes('child_process'), false);
  assert.equal(safetyText.includes('child_process'), false);
  assert.equal(/Remove-Item/.test(cleanupText + safetyText), false);
});

test('project-chat scripted trigger survives DSH 0.3 content parts and trailing injected user-role context', () => {
  const messages = [
    { role: 'system', content: '# 项目协作\n你是项目助理。' },
    { role: 'user', content: [{ type: 'text', text: '请协调者查看项目线程并回复。' }] },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>runtime context</system-reminder>' }] },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>skill catalog</system-reminder>' }] },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>time context</system-reminder>' }] },
  ];
  const tools = [{ type: 'function', function: { name: STUB_TOOL_NAME } }];
  const plan = planFor({ messages, tools }, null);
  assert.equal(plan.mode, 'tool_call');
  assert.equal(plan.tool.name, STUB_TOOL_NAME);
  assert.equal(plan.prompt.chatTrigger, true);

  const continued = planFor({
    messages: [
      ...messages,
      { role: 'assistant', content: '', tool_calls: [{ id: 'call-1', type: 'function', function: { name: STUB_TOOL_NAME, arguments: '{"state":"all"}' } }] },
      { role: 'tool', tool_call_id: 'call-1', content: '[]' },
    ],
    tools,
  }, null);
  assert.equal(continued.mode, 'final_text');
  assert.equal(continued.text, STUB_TOOL_REPLY);
  assert.equal(continued.prompt.chatTrigger, true);
});

test('an older project-chat trigger does not leak into a later injected reminder turn', () => {
  const body = {
    messages: [
      { role: 'system', content: '# 项目协作\n你是项目助理。' },
      { role: 'user', content: '请协调者查看项目线程并回复。' },
      { role: 'assistant', content: 'MIRA_CHAT_TOOL_OK' },
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>time context</system-reminder>' }] },
    ],
    tools: [{ type: 'function', function: { name: STUB_TOOL_NAME } }],
  };
  const plan = planFor(body, null);
  assert.equal(plan.mode, 'plain');
  assert.equal(plan.prompt.chatTrigger, false);
});

test('a DSH repeat-call guard after the third inbox_read keeps the GitLab MR summary on its wake turn', () => {
  const coordinator = '# 项目协作\n你是项目「T13 GitLab 本地集成」的项目助理。\n## 你的角色：只协调，不亲自干活\n';
  const wake = '<mira-wake project=\"T13 GitLab 本地集成\" reason=\"gitlab\" unread=\"1\">收件箱更新：1 条未读。</mira-wake>';
  const tools = ['inbox_read', 'no_reply', 'post_message'].map((name) => ({ type: 'function', function: { name } }));
  const coord = { role: 'coordinator', systemIncludes: 'T13 GitLab 本地集成' };
  const onWake = { ...coord, lastUserIncludes: '<mira-wake' };
  const script = { rules: [
    { id: 'gitlab-coord-read', match: { ...onWake, calledToolsExclude: ['inbox_read'] }, action: { type: 'tool_call', tool: 'inbox_read', arguments: {}, chunkDelayMs: 40 } },
    { id: 'gitlab-coord-note-summary', match: { ...onWake, calledTools: ['inbox_read'], toolResultIncludes: ['WEB13_EXTERNAL_NOTE_13', 'gitlab_note'] }, action: { type: 'final_text', text: 'GitLab 新评论摘要：WEB13_EXTERNAL_NOTE_13' } },
    { id: 'gitlab-coord-issue-summary', match: { ...onWake, calledTools: ['inbox_read'], toolResultIncludes: ['gitlab_issue', '状态变为 closed'] }, action: { type: 'final_text', text: 'GitLab 状态摘要：Issue #5 已关闭' } },
    { id: 'gitlab-coord-mr-summary', match: { ...onWake, calledTools: ['inbox_read'], toolResultIncludes: ['gitlab_mr_change', '状态变为 closed'] }, action: { type: 'final_text', text: 'GitLab 状态摘要：MR !1 已关闭' } },
  ] };
  const first = planFor({ messages: [
    { role: 'system', content: coordinator },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>runtime context</system-reminder>' }] },
    { role: 'user', content: [{ type: 'text', text: wake }] },
  ], tools }, script);
  assert.equal(first.mode, 'tool_call');
  assert.equal(first.tool.name, 'inbox_read');

  const mrResult = '<item seq=\"39\" kind=\"gitlab_mr_change\">GitLab 状态变化：MR !1「票据13：验证 GitLab 双向同步」状态变为 closed。</item>\n未读已全部读完。';
  const continued = planFor({ messages: [
    { role: 'system', content: coordinator },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>runtime context</system-reminder>' }] },
    { role: 'user', content: [{ type: 'text', text: wake }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_3_inbox_read', type: 'function', function: { name: 'inbox_read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_3_inbox_read', content: mrResult },
    // Exact DSH 0.3 shape observed on the third identical inbox_read: content parts in an extra user message.
    { role: 'user', content: [{ type: 'text', text: 'You are repeating the exact same tool call with identical arguments. Carefully analyze the previous result before calling again: if the task is not complete, try a different approach or different arguments instead of repeating the call.' }] },
  ], tools }, script);
  assert.equal(continued.mode, 'final_text');
  assert.equal(continued.ruleId, 'gitlab-coord-mr-summary');
  assert.equal(continued.text, 'GitLab 状态摘要：MR !1 已关闭');
  assert.equal(continued.prompt.wakeReason, 'gitlab');
  assert.deepEqual(continued.prompt.calledToolsAfterUser, ['inbox_read']);
  assert.match(continued.prompt.toolResultSnippet, /gitlab_mr_change/);
  assert.match(continued.toolResults.at(-1).content, /状态变为 closed/);
});


// Merge 14e6f42 dropped this import while keeping its call in main(); the real lane then
// crashed with ReferenceError before Docker started. Pin both halves of the contract.
test('the verify entry imports hostRunDirectories from safety, which exports it', async () => {
  const source = fs.readFileSync(path.join(SCRIPT_DIR, 'verify.mjs'), 'utf8');
  const block = source.match(/import\s*\{([^}]*)\}\s*from\s*'\.\/lib\/safety\.mjs'/);
  assert.ok(block, 'verify.mjs must import ./lib/safety.mjs');
  const names = block[1].split(',').map((name) => name.trim()).filter(Boolean);
  assert.ok(names.includes('hostRunDirectories'), 'verify.mjs safety import must include hostRunDirectories');
  const safety = await import('./lib/safety.mjs');
  assert.equal(typeof safety.hostRunDirectories, 'function');
  for (const name of names) assert.ok(name in safety, 'safety.mjs must export imported name ' + name);
});

// Merge 14e6f42 also dropped the ticket-9 files flow import while keeping both calls in main();
// the real lane then failed at files-attachments with ReferenceError after task-execution.
test('the verify entry imports both files flow functions from files-scenario, which exports them', async () => {
  const source = fs.readFileSync(path.join(SCRIPT_DIR, 'verify.mjs'), 'utf8');
  const block = source.match(/import\s*\{([^}]*)\}\s*from\s*'\.\/lib\/files-scenario\.mjs'/);
  assert.ok(block, 'verify.mjs must import ./lib/files-scenario.mjs');
  const names = block[1].split(',').map((name) => name.trim()).filter(Boolean);
  const files = await import('./lib/files-scenario.mjs');
  for (const fn of ['runFilesBeforeRestart', 'runFilesAfterRestart']) {
    assert.ok(names.includes(fn), 'verify.mjs files-scenario import must include ' + fn);
    assert.equal(typeof files[fn], 'function', 'files-scenario.mjs must export ' + fn);
  }
  for (const name of names) assert.ok(name in files, 'files-scenario.mjs must export imported name ' + name);
});
