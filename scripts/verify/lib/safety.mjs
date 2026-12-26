// Isolation and anti-misdeletion checks for the verification lane.
// Pure helpers shared by the host orchestrator, the in-container supervisor,
// the cleanup CLI and the self-test. No function here touches the real user
// profile or any host data outside an explicitly supplied verification root.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RESOURCE_PREFIX = 'mira-verify-';
export const RUN_ID_PATTERN = /^[0-9]{8}T[0-9]{6}-[0-9a-f]{8}$/;
export const VERIFY_DIR = '/verify';
export const WEB_CONTAINER_PORT = 3080;
export const STUB_PORT = 4010;

export const REQUIRED_CONTAINER_ENV = Object.freeze({
  DSH_HOME: '/verify/dsh-home',
  TMPDIR: '/verify/tmp',
  npm_config_cache: '/verify/npm-cache',
  HOME: '/verify/home',
  XDG_CONFIG_HOME: '/verify/home/.config',
  XDG_CACHE_HOME: '/verify/home/.cache',
  XDG_DATA_HOME: '/verify/home/.local/share',
  XDG_STATE_HOME: '/verify/home/.local/state',
  DSH_TELEMETRY_MODE: 'DISABLED',
});

const ISOLATED_ENV_KEY = /^(DSH_HOME|TMPDIR|npm_config_cache|NPM_CONFIG_CACHE|HOME|XDG_)/i;

export function newRunId(now = new Date(), random = randomBytes(4)) {
  const stamp = now.toISOString().replace(/[-:]/g, '').slice(0, 15);
  return `${stamp}-${random.toString('hex')}`;
}

export function expectedContainerName(runId) {
  return `${RESOURCE_PREFIX}${runId}-web`;
}

export function expectedImageTag(runId) {
  // Docker image repository names must be lowercase; run ids keep the readable T.
  return `${RESOURCE_PREFIX}${String(runId).toLowerCase()}-node24:local`;
}

/**
 * Directories the host may pre-create for a fresh run. DSH_HOME is excluded:
 * the container uid must create it so attachment storage can chmod it 0700.
 * Docker Desktop maps host-created bind-mount directories to root:root, which
 * makes that chmod fail with EPERM even though the directory is writable.
 */
export function hostRunDirectories(runDirs) {
  return Object.entries(runDirs).filter(([key]) => key !== 'dshHome').map(([, dir]) => dir);
}

export function ownsResourceLabels(labels, runId) {
  return !!labels && labels['mira.verify.owned'] === 'true' && labels['mira.verify.run-id'] === runId;
}

/** True when p is /verify or below it, using POSIX rules and rejecting dot-dot. */
export function isPosixUnderVerify(p, { allowRoot = false } = {}) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\\') || p.includes('\0')) return false;
  const parts = p.split('/');
  if (parts.some((part) => part === '..' || part === '.')) return false;
  if (p === VERIFY_DIR) return allowRoot;
  return p.startsWith(VERIFY_DIR + '/');
}

/**
 * In-container isolation assertions: non-root uid, every isolation-relevant
 * env var under /verify, /verify bind-mounted and writable, rootfs read-only,
 * no docker socket or user credential mountpoint visible in mountinfo.
 */
export function inContainerProblems({ uid, env, mountinfo }) {
  const problems = [];
  if (typeof uid !== 'number' || !Number.isInteger(uid) || uid <= 0) problems.push(`container user must be non-root, got uid=${JSON.stringify(uid)}`);
  for (const [key, expected] of Object.entries(REQUIRED_CONTAINER_ENV)) {
    if (env?.[key] !== expected) problems.push(`env ${key} must be ${expected}, got ${JSON.stringify(env?.[key])}`);
  }
  for (const [key, value] of Object.entries(env ?? {})) {
    if (ISOLATED_ENV_KEY.test(key) && !isPosixUnderVerify(value)) problems.push(`env ${key}=${JSON.stringify(value)} escapes /verify`);
  }
  if (typeof env?.MIRA_STUB_API_KEY !== 'string' || env.MIRA_STUB_API_KEY.length === 0) problems.push('MIRA_STUB_API_KEY must be a non-empty local placeholder');
  if (typeof mountinfo !== 'string' || mountinfo.trim() === '') {
    problems.push('mountinfo is unavailable');
    return problems;
  }
  const mounts = mountinfo.split('\n').filter(Boolean).map((line) => {
    const fields = line.split(' ');
    const sep = fields.indexOf('-');
    return { mountPoint: fields[4], options: fields[5] ?? '', fsType: sep >= 0 ? fields[sep + 1] : '', source: sep >= 0 ? fields[sep + 2] : '' };
  }).filter((m) => m.mountPoint);
  const rootMount = mounts.find((m) => m.mountPoint === '/');
  if (!rootMount) problems.push('root mount not found in mountinfo');
  else if (!rootMount.options.split(',').includes('ro')) problems.push(`container root filesystem must be read-only, got options=${rootMount.options}`);
  const verifyMount = mounts.find((m) => m.mountPoint === VERIFY_DIR);
  if (!verifyMount) problems.push('/verify is not a mount point');
  else if (verifyMount.options.split(',').includes('ro')) problems.push('/verify must be writable');
  for (const m of mounts) {
    if (m.mountPoint === '/run/docker.sock' || m.mountPoint === '/var/run/docker.sock' || m.mountPoint.endsWith('/docker.sock')) problems.push(`forbidden docker socket mountpoint ${m.mountPoint}`);
    if (/(^|\/)\.dsh(\/|$)/.test(m.mountPoint) || /(^|\/)\.ssh(\/|$)/.test(m.mountPoint) || /(^|\/)\.aws(\/|$)/.test(m.mountPoint)) problems.push(`forbidden credential path mountpoint ${m.mountPoint}`);
    if (m.source === VERIFY_DIR || m.fsType === 'docker.sock') problems.push(`unexpected mount source ${m.source}`);
  }
  return problems;
}

function sameHostPath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const resolve = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * Validate a `docker inspect` object against the isolation contract before
 * any code runs in the container and again before it is torn down.
 * Returns every problem; an empty list means the container is acceptable.
 */
export function inspectIsolation(obj, expected = {}) {
  const problems = [];
  const check = (condition, message) => { if (!condition) problems.push(message); };
  if (!obj || typeof obj !== 'object') return { problems: ['docker inspect returned no container object'], hostPort: null, containerIp: null };
  const { runId, runDir, imageId, hostPort: expectedHostPort } = expected;
  const name = String(obj.Name ?? '').replace(/^\//, '');
  check(name === expectedContainerName(runId), `container name ${JSON.stringify(name)} is not owned by run ${runId}`);
  const labels = obj.Config?.Labels ?? {};
  check(ownsResourceLabels(labels, runId), `container labels do not prove ownership by run ${runId}`);
  if (imageId) check(obj.Image === imageId, `container image ${obj.Image} is not the per-run image ${imageId}`);
  check(obj.State?.Running === true, 'container is not running');
  check(obj.Config?.User === '1000:1000', `container user must be 1000:1000, got ${JSON.stringify(obj.Config?.User)}`);

  const hc = obj.HostConfig ?? {};
  check(hc.Privileged === false, 'container must not be privileged');
  check(Array.isArray(hc.CapDrop) && hc.CapDrop.some((c) => String(c).toUpperCase() === 'ALL'), 'container must drop ALL capabilities');
  check(!hc.CapAdd || hc.CapAdd.length === 0, 'container must not add capabilities');
  const securityOpt = Array.isArray(hc.SecurityOpt) ? hc.SecurityOpt : [];
  check(securityOpt.includes('no-new-privileges') || securityOpt.includes('no-new-privileges:true'), 'container must enable no-new-privileges');
  check(hc.ReadonlyRootfs === true, 'container root filesystem must be read-only');
  check(hc.NetworkMode === 'bridge', `container must use the default bridge network, got ${JSON.stringify(hc.NetworkMode)}`);
  check(!hc.PidMode || hc.PidMode === '', `container pid mode must not be shared with the host, got ${JSON.stringify(hc.PidMode)}`);
  check(hc.IpcMode !== 'host', `container ipc mode must not be host, got ${JSON.stringify(hc.IpcMode)}`);
  check(hc.UTSMode !== 'host', `container uts mode must not be host, got ${JSON.stringify(hc.UTSMode)}`);
  check(hc.UsernsMode !== 'host', `container user namespace must not be host, got ${JSON.stringify(hc.UsernsMode)}`);
  check(!hc.Devices || hc.Devices.length === 0, 'container must not map host devices');
  check(!hc.DeviceRequests || hc.DeviceRequests.length === 0, 'container must not request host devices');
  check(!hc.DeviceCgroupRules || hc.DeviceCgroupRules.length === 0, 'container must not add device cgroup rules');
  check(!hc.Binds || hc.Binds.length === 0, 'container must not use additional legacy binds');
  check(hc.AutoRemove === false, 'container must not auto-remove itself');
  check(!hc.NetworkMode || !/^(host|container:)/.test(hc.NetworkMode), `container must not join a host or foreign network namespace: ${hc.NetworkMode}`);

  const mounts = Array.isArray(obj.Mounts) ? obj.Mounts : [];
  check(mounts.length === 1, `container must expose exactly one mount, got ${mounts.length}`);
  const verifyMount = mounts.find((m) => m.Destination === VERIFY_DIR);
  check(!!verifyMount, 'container must mount /verify');
  if (verifyMount) {
    check(verifyMount.Type === 'bind', `/verify must be a bind mount, got ${verifyMount.Type}`);
    check(verifyMount.RW === true, '/verify must be writable for this run');
    check(sameHostPath(verifyMount.Source, runDir), `/verify source ${verifyMount.Source} is not this run directory ${runDir}`);
    check(!['shared', 'rshared', 'slave', 'rslave'].includes(verifyMount.Propagation), `/verify must not use shared propagation, got ${verifyMount.Propagation}`);
  }
  for (const m of mounts) if (m.Destination !== VERIFY_DIR) problems.push(`unexpected mount destination ${m.Destination}`);
  check(!mounts.some((m) => String(m.Destination ?? '').includes('docker.sock')), 'docker socket must not be mounted');

  const portBindings = hc.PortBindings ?? {};
  const portKeys = Object.keys(portBindings);
  check(portKeys.length === 1 && portKeys[0] === `${WEB_CONTAINER_PORT}/tcp`, `container must publish only ${WEB_CONTAINER_PORT}/tcp, got ${portKeys.join(',') || 'none'}`);
  const requested = portBindings[`${WEB_CONTAINER_PORT}/tcp`];
  if (Array.isArray(requested)) {
    for (const binding of requested) {
      check(binding.HostIp === '127.0.0.1', `web port must bind loopback 127.0.0.1, got ${JSON.stringify(binding.HostIp)}`);
      check(binding.HostPort === '' || /^[0-9]+$/.test(binding.HostPort ?? ''), `invalid requested host port ${JSON.stringify(binding.HostPort)}`);
    }
  } else {
    problems.push('web port binding is missing from HostConfig.PortBindings');
  }
  const published = obj.NetworkSettings?.Ports?.[`${WEB_CONTAINER_PORT}/tcp`];
  check(Array.isArray(published) && published.length === 1, `expected exactly one published ${WEB_CONTAINER_PORT}/tcp mapping`);
  let hostPort = null;
  if (Array.isArray(published) && published.length === 1) {
    const entry = published[0];
    check(entry.HostIp === '127.0.0.1', `web port must be published on loopback 127.0.0.1, got ${JSON.stringify(entry.HostIp)}`);
    check(/^[0-9]+$/.test(entry.HostPort ?? '') && Number(entry.HostPort) > 0, `invalid published host port ${JSON.stringify(entry.HostPort)}`);
    hostPort = entry.HostPort ?? null;
    if (expectedHostPort) check(String(entry.HostPort) === String(expectedHostPort), `published host port ${entry.HostPort} does not match ${expectedHostPort}`);
  }
  const otherPorts = Object.keys(obj.NetworkSettings?.Ports ?? {}).filter((key) => key !== `${WEB_CONTAINER_PORT}/tcp`);
  check(otherPorts.length === 0, `unexpected published ports: ${otherPorts.join(', ')}`);

  const env = {};
  for (const entry of obj.Config?.Env ?? []) {
    const index = entry.indexOf('=');
    if (index > 0) env[entry.slice(0, index)] = entry.slice(index + 1);
  }
  for (const [key, value] of Object.entries(REQUIRED_CONTAINER_ENV)) check(env[key] === value, `env ${key} must be ${value}, got ${JSON.stringify(env[key])}`);
  check(typeof env.MIRA_STUB_API_KEY === 'string' && env.MIRA_STUB_API_KEY.length > 0, 'MIRA_STUB_API_KEY must be a non-empty local placeholder');
  for (const [key, value] of Object.entries(env)) {
    if (ISOLATED_ENV_KEY.test(key)) check(isPosixUnderVerify(value), `env ${key}=${JSON.stringify(value)} escapes /verify`);
  }
  const containerIp = obj.NetworkSettings?.IPAddress || obj.NetworkSettings?.Networks?.bridge?.IPAddress || '';
  check(/^[0-9]{1,3}(\.[0-9]{1,3}){3}$/.test(containerIp) && containerIp !== '0.0.0.0', `invalid container bridge IP ${JSON.stringify(containerIp)}`);
  return { problems, hostPort, containerIp: containerIp || null };
}

export function isInsidePath(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function lstatRealDirectory(target, label) {
  let stat;
  try { stat = fs.lstatSync(target); } catch (error) { throw new Error(`${label} is not accessible: ${error.message}`); }
  if (stat.isSymbolicLink()) throw new Error(`${label} is a symlink or junction; refusing to continue`);
  if (!stat.isDirectory()) throw new Error(`${label} is not a directory`);
}

/**
 * Resolve a run directory that cleanup is allowed to touch. Throws unless the
 * run id is well-formed, verify root / runs / candidate are real directories
 * (no symlink or junction anywhere on the chain) and the fully resolved
 * candidate is a direct child of the resolved runs root.
 */
export function resolveOwnedRunDir(verifyRoot, runId) {
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) throw new Error(`refusing run id ${JSON.stringify(runId)}: expected YYYYMMDDTHHmmss-<8 hex>`);
  const root = path.resolve(verifyRoot);
  lstatRealDirectory(root, 'verify root');
  const runsRoot = path.join(root, 'runs');
  lstatRealDirectory(runsRoot, 'runs root');
  const candidate = path.join(runsRoot, runId);
  if (!isInsidePath(candidate, runsRoot)) throw new Error(`run directory ${candidate} escapes runs root ${runsRoot}`);
  lstatRealDirectory(candidate, `run directory ${runId}`);
  const realRuns = fs.realpathSync.native(runsRoot);
  const realCandidate = fs.realpathSync.native(candidate);
  if (!isInsidePath(realCandidate, realRuns)) throw new Error(`resolved run directory ${realCandidate} escapes ${realRuns}`);
  const equal = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!equal(realCandidate, path.join(realRuns, runId))) throw new Error(`resolved run directory ${realCandidate} is not the direct child ${runId} of ${realRuns}`);
  return { runDir: candidate, realRunDir: realCandidate, runsRoot };
}

/** Remove only the named run directory after resolveOwnedRunDir passed. */
export function removeRunDir(verifyRoot, runId) {
  const info = resolveOwnedRunDir(verifyRoot, runId);
  fs.rmSync(info.realRunDir, { recursive: true, force: false });
  return info;
}

export function looksLikeDockerUnavailable(error) {
  return /error during connect|cannot connect to the docker daemon|is the docker daemon running|failed to connect to the docker api|dockerDesktopLinuxEngine|docker_engine|open \/\/\.\/pipe|not recognized as an internal or external command|command not found|ENOENT|access is denied|permission denied/i.test(String(error ?? ''));
}
