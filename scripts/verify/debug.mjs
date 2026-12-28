#!/usr/bin/env node
// Restricted, debug-only replay of selected verification steps from a retained run.
// It never writes to the retained run, never falls back to the host DSH, and is
// not acceptance evidence. Everything it creates gets a fresh debug id and lives
// under .verify/debug/<debugId>/; only its own labelled container/image are removed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser, findBrowserExecutable } from './lib/browser-driver.mjs';
import { runGitlabScenario, GITLAB_MOCK_TOKEN } from './lib/gitlab-scenario.mjs';
import { runDeviceBeforeRestart } from './lib/device-scenario.mjs';
import { runExternalRunners } from './lib/external-scenario.mjs';
import {
  REQUIRED_CONTAINER_ENV, WEB_CONTAINER_PORT, newRunId, expectedContainerName,
  expectedImageTag, ownsResourceLabels, inspectIsolation, inContainerProblems,
  isInsidePath, resolveOwnedRunDir, looksLikeDockerUnavailable,
} from './lib/safety.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERIFY_ROOT = path.join(REPO_ROOT, '.verify');
const DEBUG_ROOT = path.join(VERIFY_ROOT, 'debug');

const DSH_VERSION = '0.3.0-rc.5';
const DSH_PACKAGE = '@deepseek-ai/dsh@' + DSH_VERSION;
const NODE_VERSION = '24.22.3';
const NODE_IMAGE_NAME = 'docker.m.daocloud.io/library/node';
const NODE_IMAGE_TAG = NODE_IMAGE_NAME + ':' + NODE_VERSION + '-bookworm-slim';
const NODE_IMAGE_DIGEST = 'sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530';
const NODE_IMAGE_DIGEST_REF = NODE_IMAGE_NAME + '@' + NODE_IMAGE_DIGEST;
const NPM_REGISTRY = 'https://registry.npmmirror.com';
const STUB_API_KEY = 'mira-stub-local-not-a-secret';
const CONTAINER_SCRIPT = '/verify/harness/container/container-main.mjs';
const WEB_LOG_PATH = 'logs/dsh-web.log';
const LAUNCH_PATTERN = /https?:\/\/[^\s"'<>]+token=[A-Za-z0-9_~.%-]+/;

export class DebugError extends Error {
  constructor(kind, message) { super(message); this.name = 'DebugError'; this.kind = kind; }
}

const fail = (kind, message) => { throw new DebugError(kind, message); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowIso = () => new Date().toISOString();
const truncate = (value, max = 600) => { const text = String(value ?? ''); return text.length > max ? text.slice(0, max) + '…' : text; };
export function redactSecrets(value) {
  return String(value ?? '')
    .replace(/([?&]token=)[^&\s"'<>]+/gi, '$1<redacted>')
    .replace(/(cookie\s*[:=]\s*)[^\r\n]+/gi, '$1<redacted>');
}
const samePath = (a, b) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase() || path.resolve(a) === path.resolve(b);

export const SUPPORTED_STEPS = Object.freeze([
  { name: 'http-route-roundtrip', kind: 'http', restarts: false, summary: 'Authenticated GET /api/mira-projects/state shape check against the fresh debug Web process.', prerequisites: 'fresh debug container + Web auth (automatic)' },
  { name: 'web-restart', kind: 'restart', restarts: true, summary: 'Real DSH Web-only restart in the debug container: new PID/generation, new launch token+cookie, state API HTTP 200 (all projects; no owner project is reconstructed).', prerequisites: 'fresh debug container + Web auth (automatic)' },
  { name: 'gitlab-integration', kind: 'browser', restarts: false, summary: 'Standalone GitLab mock scenario; creates its own project, task, host repo and evidence inside the debug run.', prerequisites: 'fresh debug container + Web auth; fresh product data and mock-gitlab state (automatic); browser' },
  { name: 'device-observation-computers', kind: 'browser', restarts: false, summary: 'Standalone before-restart device mock scenario; creates its own project and uses the fresh debug mock device.', prerequisites: 'fresh debug container + Web auth; fresh product/mock data (automatic); browser' },
  { name: 'external-runners', kind: 'browser-restart', restarts: true, summary: 'Standalone external runner scenario using debug stubs; performs two real DSH Web restarts and returns the refreshed launch URL/cookie.', prerequisites: 'fresh debug container + Web auth; fresh product data (automatic); browser' },
  { name: 'startup-log-check', kind: 'check', restarts: false, summary: 'Scans the debug DSH Web log for startup errors, listening line, and running container.', prerequisites: 'fresh debug container + Web startup (automatic)' },
  { name: 'isolation-evidence', kind: 'check', restarts: false, summary: 'Re-checks debug container isolation from docker inspect plus in-container env/mountinfo.', prerequisites: 'fresh debug container (automatic)' },
]);
export const SUPPORTED_STEP_NAMES = Object.freeze(SUPPORTED_STEPS.map((step) => step.name));

const BOOTSTRAP_REASON = 'bootstrap step: debug replay starts from a retained installation and always creates its own image/container; this verify step is not replayed standalone';
const SHARED_REASON = 'requires in-process shared state/ids created by earlier verify steps (ownerShared/filesShared/previousOwnerView/etc.) that are not safely reconstructable';
const SNAPSHOT_REASON = 'requires a pre-restart browser scenario snapshot and ids from earlier steps; restarting debug Web alone cannot safely reconstruct it';
const NOT_IMPLEMENTED_REASON = 'not implemented in the restricted debug subset';
export const UNSUPPORTED_STEPS = Object.freeze({
  'docker-preflight': BOOTSTRAP_REASON, 'image-build': BOOTSTRAP_REASON, 'container-create': BOOTSTRAP_REASON,
  'npm-install': BOOTSTRAP_REASON, 'plugin-install': BOOTSTRAP_REASON, 'version-check': BOOTSTRAP_REASON,
  'config-dump': BOOTSTRAP_REASON, 'model-stub-probe': BOOTSTRAP_REASON, 'launch-runtime': BOOTSTRAP_REASON,
  'web-startup': BOOTSTRAP_REASON, 'web-auth-handshake': BOOTSTRAP_REASON,
  'browser-render': NOT_IMPLEMENTED_REASON + '; baseline rendering is not part of debug replay',
  'owner-flow': SHARED_REASON + '; it also creates ownerShared used by later steps',
  'project-chat': SHARED_REASON, 'mira-assistant': SHARED_REASON, 'background-jobs': SHARED_REASON, 'automations': SHARED_REASON,
  'automation-after-restart': SNAPSHOT_REASON, 'owner-flow-after-restart': SNAPSHOT_REASON,
  'project-chat-after-restart': SNAPSHOT_REASON, 'mira-assistant-after-restart': SNAPSHOT_REASON, 'background-jobs-after-restart': SNAPSHOT_REASON,
  'task-execution': SHARED_REASON + '; depends on worker/project ids from earlier steps',
  'files-attachments': SHARED_REASON + '; depends on task-execution evidence/project and thread ids',
  'files-web-restart': SHARED_REASON + '; requires filesShared from files-attachments',
  'files-attachments-after-restart': SNAPSHOT_REASON, 'device-observation-computers-after-restart': SNAPSHOT_REASON,
  'collab': SHARED_REASON, 'role-isolation': SHARED_REASON + '; depends on owner project/task ids',
  'connectors': SHARED_REASON + '; uses ownerShared and cumulative connector mock state',
  'connectors-restart': SHARED_REASON + '; requires connectors state/watermark from earlier steps',
  'connectors-after-restart': SNAPSHOT_REASON + '; requires connector records from earlier steps',
  'model-selection': SHARED_REASON + '; depends on member/session ids and prior stub script state',
});

export function classifyStep(name) {
  const supported = SUPPORTED_STEPS.find((step) => step.name === name);
  if (supported) return supported;
  if (Object.prototype.hasOwnProperty.call(UNSUPPORTED_STEPS, name)) {
    fail('unsupported-step', 'step "' + name + '" is not supported for debug replay: ' + UNSUPPORTED_STEPS[name] + '. Use --list to see supported steps.');
  }
  fail('unknown-step', 'unknown verify step "' + name + '". Use --list to see supported steps.');
}

export function parseArgs(argv) {
  if (!Array.isArray(argv)) fail('usage', 'invalid arguments');
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { help: true };
  if (argv.length === 1 && argv[0] === '--list') return { list: true };
  if (argv.length === 2 && !argv[0].startsWith('-') && !argv[1].startsWith('-')) return { runId: argv[0], step: argv[1] };
  fail('usage', 'expected --help, --list, or <run-id> <step>');
}

export function helpText() {
  return [
    'Usage: node scripts/verify/debug.mjs <run-id> <step>',
    '       node scripts/verify/debug.mjs --list',
    '       node scripts/verify/debug.mjs --help',
    '',
    'Debug-only, restricted replay of ONE supported step from a retained verify run.',
    'NOT acceptance evidence and never a substitute for a fresh full verify.mjs run.',
    '',
    'Requires Node 24+ (and Docker with Linux containers + browser for browser steps).',
    'Original run directory is read-only: its run.json and evidence are never modified.',
    'Creates a fresh debug id, image, container and .verify/debug/<debug-id>/run;',
    'only that debug container/image is cleaned up. Debug output is kept under',
    '.verify/debug/<debug-id>/debug.json and evidence/ + logs/.',
    '',
    'Retained install/plugin/harness/config and DSH_HOME profile config are reused;',
    'product runtime data, logs, evidence, control and mock state are fresh, so',
    'standalone scenarios create their own projects/tasks. Steps that need shared',
    'in-process state or pre-restart snapshots are rejected explicitly.',
    'No host DSH fallback. No real profile mount. Only the debug run dir is mounted.',
    '',
    'Run --list for the supported steps and their prerequisites.',
  ].join('\n');
}

export function listText() {
  const lines = ['Supported debug replay steps (debug-only, not acceptance):'];
  for (const step of SUPPORTED_STEPS) {
    lines.push('- ' + step.name + ' [' + step.kind + (step.restarts ? ', restarts DSH Web' : '') + ']');
    lines.push('    ' + step.summary);
    lines.push('    prerequisites: ' + step.prerequisites);
  }
  lines.push('');
  lines.push('Not supported (explicitly rejected): ' + Object.keys(UNSUPPORTED_STEPS).join(', '));
  lines.push('Use --help for usage and isolation/cleanup contract.');
  return lines.join('\n');
}

export function runDocker(args, { timeoutMs = 60000, cwd = REPO_ROOT } = {}) {
  const env = { ...process.env };
  delete env.NODE_EXTRA_CA_CERTS;
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env, cwd });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error ?? null };
}

function dockerResultOrFail(result, args, kind = 'docker') {
  if (result.error || result.status !== 0) {
    const detail = result.error ? (result.error.message || String(result.error)) : truncate((result.stderr || result.stdout).trim(), 500);
    const failureKind = looksLikeDockerUnavailable(detail) ? 'docker-unavailable' : kind;
    fail(failureKind, 'docker ' + args[0] + ' failed: ' + detail);
  }
  return result;
}

function parseInspectArray(result, label) {
  let parsed;
  try { parsed = JSON.parse(result.stdout); } catch { fail('docker-inspect', label + ': docker inspect output is not JSON'); }
  if (!Array.isArray(parsed) || parsed.length !== 1 || !parsed[0] || typeof parsed[0] !== 'object') fail('docker-inspect', label + ': docker inspect returned unexpected shape');
  return parsed[0];
}

export function preflightDocker(docker = runDocker) {
  const result = docker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 30000 });
  if (result.error || result.status !== 0 || !result.stdout.trim()) {
    const detail = result.error ? (result.error.message || String(result.error)) : truncate((result.stderr || result.stdout).trim(), 400);
    fail(looksLikeDockerUnavailable(detail) || !result.stdout.trim() ? 'docker-unavailable' : 'docker-unavailable', 'Docker is required for debug replay (no host fallback): ' + detail);
  }
  return result.stdout.trim();
}

function lstatOrFail(target, label) {
  try { return fs.lstatSync(target); } catch { fail('retained-state', label + ' is missing: ' + target); }
}
function assertRealDirectory(target, label) {
  const stat = lstatOrFail(target, label);
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('unsafe-path', label + ' must be a real directory (not a symlink/junction/file): ' + target);
  return fs.realpathSync.native(target);
}
function assertPathInside(child, parent, label) {
  if (!isInsidePath(child, parent) && !samePath(child, parent)) fail('unsafe-path', label + ' escapes the expected root: ' + child);
}

export function prepareDebugWorkspace(verifyRoot, debugId) {
  if (typeof debugId !== 'string' || !/^[0-9]{8}T[0-9]{6}-[0-9a-f]{8}$/.test(debugId)) fail('usage', 'debug id must match YYYYMMDDTHHMMSS-xxxxxxxx');
  const realRoot = assertRealDirectory(path.resolve(verifyRoot), 'verify root');
  const debugBase = path.join(realRoot, 'debug');
  if (!fs.existsSync(debugBase)) fs.mkdirSync(debugBase);
  const realBase = assertRealDirectory(debugBase, 'debug root');
  if (!samePath(path.dirname(realBase), realRoot)) fail('unsafe-path', 'debug root must be a direct child of the verify root');
  const workspace = path.join(debugBase, debugId);
  try { fs.mkdirSync(workspace); } catch (error) {
    if (error.code === 'EEXIST') fail('debug-workspace-exists', 'debug workspace already exists for ' + debugId + ': ' + workspace);
    throw error;
  }
  const realWorkspace = assertRealDirectory(workspace, 'debug workspace');
  if (!samePath(path.dirname(realWorkspace), realBase)) fail('unsafe-path', 'debug workspace must be a direct child of the debug root');
  const runDir = path.join(workspace, 'run');
  fs.mkdirSync(runDir);
  const realRunDir = assertRealDirectory(runDir, 'debug run dir');
  if (!samePath(path.dirname(realRunDir), realWorkspace)) fail('unsafe-path', 'debug run dir must be a direct child of the debug workspace');
  return { workspace: realWorkspace, runDir: realRunDir, debugRoot: realBase };
}

export function validateRetainedRun(verifyRoot, runId) {
  let resolved;
  try { resolved = resolveOwnedRunDir(path.resolve(verifyRoot), runId); }
  catch (error) { fail('invalid-retained-run', 'retained run rejected: ' + (error?.message || String(error))); }
  const { runDir, realRunDir } = resolved;
  const manifestPath = path.join(realRunDir, 'run.json');
  const manifestStat = lstatOrFail(manifestPath, 'retained run.json');
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) fail('invalid-retained-run', 'retained run.json must be a regular file');
  let record;
  try { record = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')); }
  catch { fail('invalid-retained-run', 'retained run.json is not valid JSON'); }
  if (!record || record.schema !== 'mira.verify.run/v1' || record.runId !== runId) fail('invalid-retained-run', 'retained run.json schema/runId does not match this verify run');
  if (record.status === 'running' || !['passed', 'failed'].includes(record.status)) fail('invalid-retained-run', 'retained run is not a finished verify run (status=' + record.status + ')');
  const requiredFiles = [
    'install/node_modules/@deepseek-ai/dsh/lib/bin.js', 'plugin/package.json', 'harness/Dockerfile',
    'harness/container/container-main.mjs', 'config/verify.patch.yml', 'dsh-home/profiles/web/package.json',
  ];
  const requiredDirs = ['install', 'plugin', 'harness', 'dsh-home/profiles'];
  for (const rel of requiredDirs) {
    const item = path.join(realRunDir, rel);
    const stat = lstatOrFail(item, 'retained ' + rel);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('invalid-retained-run', 'retained ' + rel + ' must be a real directory');
    assertPathInside(fs.realpathSync.native(item), realRunDir, 'retained ' + rel);
  }
  for (const rel of requiredFiles) {
    const item = path.join(realRunDir, rel);
    const stat = lstatOrFail(item, 'retained ' + rel);
    if (stat.isSymbolicLink() || !stat.isFile()) fail('invalid-retained-run', 'retained ' + rel + ' must be a regular file');
    assertPathInside(fs.realpathSync.native(item), realRunDir, 'retained ' + rel);
  }
  const credentials = path.join(realRunDir, 'dsh-home/.credentials.yaml');
  if (fs.existsSync(credentials)) {
    const stat = fs.lstatSync(credentials);
    if (stat.isSymbolicLink() || !stat.isFile()) fail('invalid-retained-run', 'retained dsh-home/.credentials.yaml must be a regular file');
    assertPathInside(fs.realpathSync.native(credentials), realRunDir, 'retained credentials');
  }
  return { runId, runDir, realRunDir, record, status: record.status };
}

function scanAllowedCopyLinks(sourceRoot, allowedRoots) {
  const stack = [sourceRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        const rawTarget = fs.readlinkSync(full);
        const resolved = path.resolve(path.dirname(full), rawTarget);
        let realTarget;
        try { realTarget = fs.realpathSync.native(resolved); } catch { fail('unsafe-symlink', 'retained state contains a broken symlink: ' + path.relative(sourceRoot, full)); }
        const allowed = allowedRoots.some((root) => isInsidePath(realTarget, root) || samePath(realTarget, root));
        if (!allowed) fail('unsafe-symlink', 'retained symlink escapes the allowed copied state: ' + path.relative(sourceRoot, full));
        continue;
      }
      if (stat.isDirectory()) stack.push(full);
    }
  }
}

function assertNoLinks(dir, label) {
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) fail('unsafe-copy', label + ' copy contains a symlink/junction: ' + path.relative(dir, full));
      if (stat.isDirectory()) stack.push(full);
    }
  }
}

// fs.cpSync({dereference:true}) on Windows leaves copied file symlinks pointing at the
// retained run. Copy through resolved targets ourselves so the debug tree is self-contained.
function copyTreeDereferenced(sourceDir, destDir, ancestors = new Set()) {
  const realSource = fs.realpathSync.native(sourceDir);
  const key = process.platform === 'win32' ? realSource.toLowerCase() : realSource;
  if (ancestors.has(key)) fail('unsafe-symlink', 'retained state contains a symlink directory cycle: ' + realSource);
  ancestors.add(key);
  try {
    fs.mkdirSync(destDir, { mode: fs.statSync(realSource).mode & 0o777 });
    for (const entry of fs.readdirSync(realSource)) {
      const source = path.join(realSource, entry);
      const dest = path.join(destDir, entry);
      const lstat = fs.lstatSync(source);
      let target = source; let stat = lstat;
      if (lstat.isSymbolicLink()) {
        try { target = fs.realpathSync.native(source); stat = fs.statSync(target); }
        catch { fail('unsafe-symlink', 'retained state contains a broken symlink: ' + path.basename(source)); }
      }
      if (stat.isDirectory()) copyTreeDereferenced(target, dest, ancestors);
      else if (stat.isFile()) {
        fs.copyFileSync(target, dest, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(dest, stat.mode & 0o777);
      } else fail('unsafe-copy', 'retained state contains an unsupported non-file entry: ' + entry);
    }
  } finally { ancestors.delete(key); }
}

export function cloneRetainedState(sourceRunDir, destRunDir) {
  const realSource = assertRealDirectory(sourceRunDir, 'retained run dir');
  const realDest = assertRealDirectory(destRunDir, 'debug run dir');
  if (isInsidePath(realSource, realDest) || isInsidePath(realDest, realSource) || samePath(realSource, realDest)) fail('unsafe-path', 'debug run dir must be outside the retained run dir');
  const allowedRoots = ['install', 'plugin', 'harness', 'dsh-home/profiles'].map((rel) => path.join(realSource, rel));
  const dirs = [['install', 'install'], ['plugin', 'plugin'], ['harness', 'harness'], ['dsh-home/profiles', 'dsh-home/profiles']];
  for (const root of allowedRoots) {
    const stat = fs.lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('retained-state', 'retained copy source must be a real directory: ' + root);
  }
  for (const root of allowedRoots) scanAllowedCopyLinks(root, allowedRoots);
  for (const [fromRel, toRel] of dirs) {
    const from = path.join(realSource, fromRel);
    const to = path.join(realDest, toRel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    copyTreeDereferenced(from, to);
  }
  fs.mkdirSync(path.join(realDest, 'config'), { recursive: true });
  const patchSource = path.join(realSource, 'config', 'verify.patch.yml');
  const patchStat = fs.lstatSync(patchSource);
  if (patchStat.isSymbolicLink() || !patchStat.isFile()) fail('retained-state', 'retained config/verify.patch.yml must be a regular file');
  fs.copyFileSync(patchSource, path.join(realDest, 'config', 'verify.patch.yml'), fs.constants.COPYFILE_EXCL);
  const credentialsSource = path.join(realSource, 'dsh-home', '.credentials.yaml');
  if (fs.existsSync(credentialsSource)) {
    const stat = fs.lstatSync(credentialsSource);
    if (stat.isSymbolicLink() || !stat.isFile()) fail('retained-state', 'retained credentials must be a regular file');
    fs.copyFileSync(credentialsSource, path.join(realDest, 'dsh-home', '.credentials.yaml'), fs.constants.COPYFILE_EXCL);
  }
  fs.mkdirSync(path.join(realDest, 'dsh-home'), { recursive: true });
  for (const rel of ['install', 'plugin', 'harness', 'config', 'dsh-home']) assertNoLinks(path.join(realDest, rel), rel);
  return { copied: ['install', 'plugin', 'harness', 'config/verify.patch.yml', 'dsh-home/profiles', ...(fs.existsSync(path.join(realDest, 'dsh-home', '.credentials.yaml')) ? ['dsh-home/.credentials.yaml'] : [])], reset: ['dsh-home/mira-projects', 'dsh-home/sessions', 'dsh-home/storages', 'logs', 'evidence', 'control', 'mock-gitlab', 'mock-t16', 't13-repo', 't14-repo', 'browser*'] };
}

export function selectRestartGeneration(initialStatus, generation, runId) {
  if (!initialStatus || typeof initialStatus !== 'object' || initialStatus.runId !== runId || initialStatus.state !== 'started' || !Number.isInteger(initialStatus.newPid) || initialStatus.newPid <= 0 || !Number.isInteger(initialStatus.generation)) {
    fail('web-restart', 'unexpected initial supervisor status for debug run');
  }
  const next = generation === undefined || generation === null ? initialStatus.generation + 1 : generation;
  if (!Number.isInteger(next) || next <= initialStatus.generation) fail('web-restart', 'restart generation ' + next + ' must be newer than running generation ' + initialStatus.generation);
  return { oldPid: initialStatus.newPid, generation: next };
}

export function validateLoopbackLaunchUrl(raw, { hostPort, origin }) {
  let parsed;
  try { parsed = new URL(raw); } catch { fail('web-restart', 'restarted DSH Web launch URL is not a valid URL'); }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.port !== String(hostPort) || parsed.origin !== origin || parsed.pathname !== '/' || !parsed.searchParams.get('token')) {
    fail('web-restart', 'restarted DSH Web launch URL is outside the verified loopback origin: ' + parsed.origin + parsed.pathname + '?<redacted>');
  }
  return parsed;
}

export function assertEvidenceName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:json|txt|html)$/.test(name) || name.includes('..')) fail('unsafe-path', 'unsafe debug evidence filename: ' + name);
  return name;
}

const DOCKER_NO_SUCH = /no such (container|image|object)/i;
export function teardownDebug({ runId, containerName, imageTag, imageId = null, containerAttempted, imageAttempted, docker = runDocker }) {
  const result = {
    ok: true,
    container: { name: containerName, attempted: Boolean(containerAttempted), removed: false, reason: null },
    image: { tag: imageTag, attempted: Boolean(imageAttempted), removed: false, reason: null },
  };
  const failTeardown = (part, reason) => { result.ok = false; result[part].reason = reason; };
  let containerGone = true;
  if (containerAttempted) {
    const inspected = docker(['container', 'inspect', containerName], { timeoutMs: 30000 });
    if (inspected.error) { failTeardown('container', 'inspect failed: ' + truncate(inspected.error.message || inspected.error, 300)); containerGone = false; }
    else if (inspected.status === 0) {
      let obj = null;
      try { obj = parseInspectArray(inspected, 'container'); } catch { obj = null; }
      if (!obj) { failTeardown('container', 'inspect output was not a single JSON object; refusing removal'); containerGone = false; }
      else if (obj.Name !== '/' + containerName || !ownsResourceLabels(obj.Config?.Labels, runId)) { failTeardown('container', 'name or ownership labels do not match debug run; refusing removal'); containerGone = false; }
      else {
        const removed = docker(['rm', '-f', containerName], { timeoutMs: 60000 });
        if (removed.error || removed.status !== 0) { failTeardown('container', 'rm failed: ' + truncate(removed.error?.message || removed.stderr || removed.stdout, 300)); containerGone = false; }
        else result.container.removed = true;
      }
    } else if (DOCKER_NO_SUCH.test(inspected.stderr || '')) result.container.reason = 'not-created';
    else { failTeardown('container', 'inspect failed: ' + truncate(inspected.stderr || inspected.stdout, 300)); containerGone = false; }
  }
  if (imageAttempted) {
    if (!containerGone) result.image.reason = 'skipped: debug container was not verified removed';
    else {
      const inspected = docker(['image', 'inspect', imageTag], { timeoutMs: 30000 });
      if (inspected.error) failTeardown('image', 'inspect failed: ' + truncate(inspected.error.message || inspected.error, 300));
      else if (inspected.status === 0) {
        let obj = null;
        try { obj = parseInspectArray(inspected, 'image'); } catch { obj = null; }
        if (!obj) failTeardown('image', 'inspect output was not a single JSON object; refusing removal');
        else if (!ownsResourceLabels(obj.Config?.Labels, runId) || (imageId && obj.Id !== imageId) || !Array.isArray(obj.RepoTags) || !obj.RepoTags.includes(imageTag)) failTeardown('image', 'ownership labels/id/tag do not match this debug build; refusing removal');
        else {
          const removed = docker(['image', 'rm', imageTag], { timeoutMs: 60000 });
          if (removed.error || removed.status !== 0) failTeardown('image', 'rm failed: ' + truncate(removed.error?.message || removed.stderr || removed.stdout, 300));
          else result.image.removed = true;
        }
      } else if (DOCKER_NO_SUCH.test(inspected.stderr || '')) result.image.reason = 'not-created';
      else failTeardown('image', 'inspect failed: ' + truncate(inspected.stderr || inspected.stdout, 300));
    }
  }
  return result;
}

function readJsonFile(file) { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
function dockerJsonOrFail(docker, args, kind, label) {
  const result = dockerResultOrFail(docker(args), args, kind);
  return parseInspectArray(result, label);
}

function writeJsonAtomic(file, value) {
  const temp = file + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n');
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(temp, file); break; } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 40) throw error;
      sleepSync(50);
    }
  }
}
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function ensureBaseImage(docker, log) {
  let result = docker(['image', 'inspect', NODE_IMAGE_TAG], { timeoutMs: 60000 });
  let base = null;
  if (result.error) fail(looksLikeDockerUnavailable(result.error.message || String(result.error)) ? 'docker-unavailable' : 'docker-command', 'base image inspect failed: ' + truncate(result.error.message || result.error, 300));
  if (result.status === 0) base = parseInspectArray(result, 'base image');
  else {
    log('Pinned Node 24 base image not present locally; pulling the pinned digest reference.');
    const pull = docker(['pull', NODE_IMAGE_DIGEST_REF], { timeoutMs: 900000 });
    dockerResultOrFail(pull, ['pull', NODE_IMAGE_DIGEST_REF], 'docker-command');
    base = dockerJsonOrFail(docker, ['image', 'inspect', NODE_IMAGE_DIGEST_REF], 'docker-command', 'base image');
  }
  if (!base || base.Id !== NODE_IMAGE_DIGEST || !Array.isArray(base.RepoDigests) || !base.RepoDigests.includes(NODE_IMAGE_DIGEST_REF)) {
    fail('base-image', 'base Node image does not match the pinned digest/RepoDigests required by this debug lane');
  }
  return { id: base.Id, tag: NODE_IMAGE_TAG, ref: NODE_IMAGE_DIGEST_REF };
}

async function httpRequest(url, { headers = {}, timeoutMs = 30000 } = {}) {
  const response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  const responseHeaders = {};
  for (const [key, value] of response.headers) if (key.toLowerCase() !== 'set-cookie') responseHeaders[key] = value;
  return { status: response.status, headers: responseHeaders, location: response.headers.get('location'), setCookies: response.headers.getSetCookie ? response.headers.getSetCookie() : [], text };
}
async function fetchWithRetry(url, options = {}, attempts = 20, delayMs = 1000) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try { return await httpRequest(url, options); } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      await sleep(delayMs);
    }
  }
  throw lastError;
}

export async function runDebug({ repoRoot = REPO_ROOT, runId, stepName, stdout = process.stdout } = {}) {
  const plan = classifyStep(stepName);
  const verifyRoot = path.join(repoRoot, '.verify');
  const debugId = newRunId();
  const docker = runDocker;
  const original = validateRetainedRun(verifyRoot, runId);
  const workspaceInfo = prepareDebugWorkspace(verifyRoot, debugId);
  const { workspace, runDir } = workspaceInfo;
  const evidenceDir = path.join(runDir, 'evidence');
  const logsDir = path.join(runDir, 'logs');
  const containerName = expectedContainerName(debugId);
  const imageTag = expectedImageTag(debugId);
  const debugJsonPath = path.join(workspace, 'debug.json');
  const hostLogPath = path.join(workspace, 'host.log');
  const startedAt = nowIso();
  const startMs = Date.now();
  const labels = { 'mira.verify.owned': 'true', 'mira.verify.run-id': debugId, 'mira.verify.ticket': '16' };
  const log = (message) => {
    const line = '[' + nowIso() + '] ' + message + '\n';
    fs.appendFileSync(hostLogPath, line);
    stdout.write(line);
  };
  const writeEvidence = (name, content) => {
    assertEvidenceName(name);
    fs.writeFileSync(path.join(evidenceDir, name), content);
  };
  const record = {
    schema: 'mira.verify.debug/v1', debug: true, acceptance: false,
    note: 'Debug replay only. Not acceptance evidence. Original retained run was read-only; debug uses a fresh image/container/id and fresh product runtime data.',
    sourceRunId: runId, sourceRunStatus: original.status, sourceRunDir: original.runDir,
    debugId, step: plan.name, stepKind: plan.kind, status: 'preparing',
    startedAt, finishedAt: null, durationMs: null,
    host: { hostname: os.hostname(), platform: process.platform, node: process.version, repoRoot },
    originalUntouched: true, productStateReset: ['dsh-home/mira-projects', 'dsh-home/sessions', 'dsh-home/storages', 'logs', 'evidence', 'control', 'mock-gitlab', 'mock-t16', 't13-repo', 't14-repo', 'browser*'],
    workspace, runDir, paths: { debugJson: debugJsonPath, hostLog: hostLogPath, evidenceDir, logsDir, mountedRunDir: '/verify' },
    images: { base: null, debug: { tag: imageTag, id: null, labels } }, container: null,
    isolation: { initial: null, inContainer: null, final: null }, web: null, phases: [], evidence: {}, failure: null, teardown: null,
  };
  const persist = () => writeJsonAtomic(debugJsonPath, record);
  persist();
  let imageAttempted = false; let containerAttempted = false; let imageId = null;
  let exitCode = 1;

  const phase = async (name, fn) => {
    const entry = { name, status: 'running', startedAt: nowIso() };
    record.phases.push(entry); persist();
    const phaseStart = Date.now();
    try {
      const value = await fn();
      entry.status = 'passed'; entry.finishedAt = nowIso(); entry.durationMs = Date.now() - phaseStart; persist();
      return value;
    } catch (error) {
      entry.status = 'failed'; entry.finishedAt = nowIso(); entry.durationMs = Date.now() - phaseStart; entry.error = truncate(redactSecrets(error?.message || error), 1000); persist();
      throw error;
    }
  };

  try {
    log('Debug replay ' + debugId + ' for retained run ' + runId + ' step ' + plan.name + ' (debug-only; not acceptance)');
    log('Original run is read-only: ' + original.runDir);

    await phase('docker-preflight', async () => {
      const version = preflightDocker(docker);
      record.dockerServerVersion = version;
      log('Docker server ' + version + ' available.');
    });

    await phase('clone-retained-state', async () => {
      const cloned = cloneRetainedState(original.realRunDir, runDir);
      record.retainedState = cloned;
      for (const rel of ['logs', 'evidence', 'control', 'home', 'tmp', 'npm-cache', 'pnpm-store', 'pnpm-home']) fs.mkdirSync(path.join(runDir, rel), { recursive: true });
      log('Cloned retained install/plugin/harness/config and DSH_HOME profile; reset product runtime data.');
    });

    await phase('base-image', async () => {
      record.images.base = ensureBaseImage(docker, log);
      log('Pinned base image digest verified.');
    });

    await phase('image-build', async () => {
      imageAttempted = true;
      const contextDir = path.join(runDir, 'harness');
      const args = ['build', '-f', path.join(contextDir, 'Dockerfile'), '-t', imageTag, '--network', 'host',
        '--label', 'mira.verify.owned=true', '--label', 'mira.verify.run-id=' + debugId, '--label', 'mira.verify.ticket=16', contextDir];
      log('Building debug-only image ' + imageTag + ' from retained harness/Dockerfile.');
      const built = docker(args, { timeoutMs: 900000 });
      dockerResultOrFail(built, ['build'], 'docker-build');
      const image = dockerJsonOrFail(docker, ['image', 'inspect', imageTag], 'docker-inspect', 'debug image');
      if (!ownsResourceLabels(image.Config?.Labels, debugId) || typeof image.Id !== 'string') fail('image-ownership', 'built debug image is missing its owned labels for ' + debugId);
      imageId = image.Id;
      record.images.debug.id = imageId;
      record.images.debug.labels = image.Config?.Labels ?? labels;
      log('Built own debug image ' + imageId + '.');
    });

    await phase('container-create', async () => {
      containerAttempted = true;
      const args = ['run', '-d', '--name', containerName,
        '--label', 'mira.verify.owned=true', '--label', 'mira.verify.run-id=' + debugId, '--label', 'mira.verify.ticket=16',
        '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--read-only',
        '--publish', '127.0.0.1::' + WEB_CONTAINER_PORT + '/tcp',
        '--mount', 'type=bind,source=' + runDir + ',target=/verify', '--workdir', '/verify',
        ...Object.entries(REQUIRED_CONTAINER_ENV).flatMap(([key, value]) => ['--env', key + '=' + value]),
        '--env', 'MIRA_STUB_API_KEY=' + STUB_API_KEY, '--env', 'GITLAB_TOKEN=' + GITLAB_MOCK_TOKEN,
        '--env', 'npm_config_registry=' + NPM_REGISTRY, '--env', 'npm_config_update_notifier=false',
        '--env', 'npm_config_fund=false', '--env', 'npm_config_audit=false', '--env', 'CI=true', '--env', 'NO_COLOR=1',
        '--entrypoint', 'node', imageTag, CONTAINER_SCRIPT];
      log('Creating own isolated debug container ' + containerName + ' (only debug run dir mounted at /verify).');
      const created = docker(args, { timeoutMs: 90000 });
      dockerResultOrFail(created, ['run'], 'docker-run');
      const inspected = dockerResultOrFail(docker(['inspect', containerName], { timeoutMs: 60000 }), ['inspect'], 'docker-inspect');
      writeEvidence('docker-inspect-initial.json', inspected.stdout);
      const container = parseInspectArray(inspected, 'debug container');
      const verdict = inspectIsolation(container, { runId: debugId, runDir, imageId });
      if (verdict.problems.length > 0) fail('isolation', 'debug container isolation check failed: ' + verdict.problems.join('; '));
      if (!verdict.hostPort || !verdict.containerIp) fail('isolation', 'debug container inspect did not report host port/container IP');
      record.container = {
        name: containerName, id: container.Id ?? created.stdout.trim(), labels: container.Config?.Labels ?? labels,
        published: { hostIp: '127.0.0.1', hostPort: String(verdict.hostPort), containerPort: WEB_CONTAINER_PORT, protocol: 'tcp' },
        containerIp: verdict.containerIp,
      };
      record.isolation.initial = { ok: true, problems: [], hostPort: String(verdict.hostPort), containerIp: verdict.containerIp, evidence: 'evidence/docker-inspect-initial.json' };
      const runtime = { runId: debugId, hostPort: String(verdict.hostPort), containerIp: verdict.containerIp, writtenAt: nowIso() };
      fs.writeFileSync(path.join(runDir, 'runtime.json'), JSON.stringify(runtime, null, 2) + '\n');
      log('Debug container isolation verified; host port ' + verdict.hostPort + ', container IP ' + verdict.containerIp + '.');
    });

    const state = { launchUrl: '', launchOrigin: '', cookieHeader: '', hostPort: record.container.published.hostPort };
    const loadContainer = () => parseInspectArray(dockerResultOrFail(docker(['inspect', containerName], { timeoutMs: 60000 }), ['inspect'], 'docker-inspect'), 'debug container');
    const assertContainerAlive = (context) => {
      const alive = docker(['inspect', '--format', '{{.State.Running}}', containerName], { timeoutMs: 15000 });
      if (alive.status !== 0 || !alive.stdout.trim().startsWith('true')) fail('container-stopped', 'debug container stopped ' + context + ' (inspect: ' + truncate(alive.stderr || alive.stdout, 300) + ')');
    };

    await phase('web-startup', async () => {
      const logPath = path.join(runDir, WEB_LOG_PATH);
      // ponytail: same generous fixed cold-start ceiling as verify.mjs; replace with progress events if startup ever reports them.
      const deadline = Date.now() + 480000;
      let launchUrl = null;
      while (Date.now() < deadline) {
        if (fs.existsSync(logPath)) {
          const match = fs.readFileSync(logPath, 'utf8').match(LAUNCH_PATTERN);
          if (match) { launchUrl = match[0]; break; }
        }
        assertContainerAlive('while waiting for Web startup');
        await sleep(1000);
      }
      if (!launchUrl) fail('web-startup', 'debug DSH Web did not log a launch URL within 480 s');
      const parsed = new URL(launchUrl);
      if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.port !== state.hostPort || parsed.pathname !== '/' || !parsed.searchParams.get('token')) {
        fail('web-startup', 'debug DSH Web launch URL is outside the debug loopback origin: ' + redactSecrets(launchUrl));
      }
      state.launchUrl = launchUrl; state.launchOrigin = parsed.origin;
      writeEvidence('web-startup.txt', 'Debug DSH Web startup: launch URL ' + parsed.origin + '/?token=<redacted> (debug-only)\n');
      record.web = { origin: parsed.origin, launchUrlRedacted: parsed.origin + '/?token=<redacted>', startup: 'evidence/web-startup.txt' };
      log('Debug DSH Web logged a loopback launch URL for port ' + state.hostPort + ' (token redacted).');
    });

    await phase('web-auth-handshake', async () => {
      const launch = await fetchWithRetry(state.launchUrl, {}, 20, 1000);
      if (![302, 303, 307].includes(launch.status) || !launch.location) fail('web-auth', 'debug launch token exchange expected redirect+Location, got status ' + launch.status);
      const cookies = (launch.setCookies ?? []).map((raw) => {
        const [pair, ...attributeParts] = raw.split(';').map((part) => part.trim()).filter(Boolean);
        const index = pair.indexOf('=');
        const attributes = {};
        for (const part of attributeParts) {
          const eq = part.indexOf('=');
          const key = (eq >= 0 ? part.slice(0, eq) : part).toLowerCase();
          attributes[key] = eq >= 0 ? part.slice(eq + 1) : true;
        }
        return { name: pair.slice(0, index), value: pair.slice(index + 1), attributes };
      });
      const session = cookies.find((cookie) => cookie.name.startsWith('dsh-auth-') && cookie.value.length > 0 && cookie.attributes.httponly === true);
      if (!session) fail('web-auth', 'debug launch token exchange did not issue an HttpOnly dsh-auth-* session cookie');
      const flags = { httpOnly: session.attributes.httponly === true, sameSite: session.attributes.samesite ?? null, path: session.attributes.path ?? null, maxAge: session.attributes['max-age'] ?? null };
      if (String(flags.sameSite).toLowerCase() !== 'strict' || flags.path !== '/' || !flags.httpOnly) fail('web-auth', 'debug session cookie flags are weaker than expected: ' + JSON.stringify(flags));
      const launchEvidence = { checkedAt: nowIso(), launchUrlRedacted: state.launchOrigin + '/?token=<redacted>', status: launch.status, location: launch.location, sessionCookie: { name: session.name, value: '<redacted>', flags }, note: 'Debug-only bootstrap. Session cookie value and launch token are not persisted here.' };
      writeEvidence('web-launch.json', JSON.stringify(launchEvidence, null, 2) + '\n');
      const origin = new URL('/', state.launchUrl).origin;
      const unauthenticated = await httpRequest(origin + '/');
      if (unauthenticated.status !== 401) fail('web-auth', 'unauthenticated GET / must be 401, got ' + unauthenticated.status);
      if (/<div id="root"/.test(unauthenticated.text)) fail('web-auth', 'unauthenticated GET / unexpectedly returned the application shell');
      const nextUrl = new URL(launch.location, state.launchUrl);
      if (nextUrl.origin !== origin) fail('web-auth', 'launch redirect leaves the debug origin');
      const authenticated = await fetchWithRetry(nextUrl.href, { headers: { cookie: session.name + '=' + session.value } }, 20, 1000);
      if (authenticated.status !== 200) fail('web-auth', 'authenticated debug GET expected 200, got ' + authenticated.status);
      if (!/text\/html/.test(authenticated.headers['content-type'] ?? '')) fail('web-auth', 'authenticated debug GET is not HTML');
      const markers = { rootElement: authenticated.text.includes('<div id="root"'), moduleScript: authenticated.text.includes('type="module"'), documentTitle: /<title>DeepSeek Harness<\/title>/.test(authenticated.text) };
      const missing = Object.entries(markers).filter(([, present]) => !present).map(([name]) => name);
      if (missing.length > 0) fail('web-auth', 'authenticated debug index is missing app shell markers: ' + missing.join(', '));
      writeEvidence('web-index.html', authenticated.text);
      writeEvidence('web-index.headers.json', JSON.stringify(authenticated.headers, null, 2) + '\n');
      const sessionEvidence = { checkedAt: nowIso(), origin, unauthenticated: { request: 'GET /', status: unauthenticated.status, bytes: Buffer.byteLength(unauthenticated.text) }, authenticated: { request: 'GET ' + nextUrl.pathname, status: authenticated.status, contentType: authenticated.headers['content-type'], bytes: Buffer.byteLength(authenticated.text), markers }, launch: launchEvidence, debug: true, acceptance: false };
      writeEvidence('web-session.json', JSON.stringify(sessionEvidence, null, 2) + '\n');
      state.cookieHeader = session.name + '=' + session.value;
      record.web = { ...record.web, status: 'ok', origin, launchStatus: launch.status, sessionCookie: { name: session.name, flags }, unauthenticatedStatus: unauthenticated.status, authenticatedStatus: authenticated.status, markers, evidence: ['evidence/web-launch.json', 'evidence/web-session.json', 'evidence/web-index.html'] };
      log('Debug Web auth handshake passed: unauthenticated 401, authenticated 200 HTML shell, HttpOnly SameSite=Strict cookie.');
    });

    async function restartWeb({ generation, evidenceName = 'web-restart.json', envOverrides = null } = {}) {
      assertEvidenceName(evidenceName);
      if (!state.launchUrl || !state.launchOrigin || !state.cookieHeader) fail('web-restart', 'debug Web origin/launch URL/session cookie is missing before restart');
      const webLogPath = path.join(runDir, WEB_LOG_PATH);
      const controlDir = path.join(runDir, 'control');
      fs.mkdirSync(controlDir, { recursive: true });
      const started = Date.now();
      const statusPath = path.join(controlDir, 'restart-status.json');
      let initialStatus;
      try { initialStatus = readJsonFile(statusPath); } catch (error) { fail('web-restart', 'debug supervisor status is missing/unreadable: ' + truncate(error?.message || error, 300)); }
      const { oldPid, generation: nextGeneration } = selectRestartGeneration(initialStatus, generation, debugId);
      const logBefore = fs.statSync(webLogPath).size;
      const requestPath = path.join(controlDir, 'restart-request.json');
      const tmpRequest = requestPath + '.tmp';
      const env = envOverrides && typeof envOverrides === 'object' ? envOverrides : {};
      fs.writeFileSync(tmpRequest, JSON.stringify({ generation: nextGeneration, runId: debugId, requestedAt: nowIso(), env }, null, 2) + '\n');
      // PID 1 polls this bind-mounted file; on Windows an atomic replace can briefly hit EPERM/EACCES/EBUSY.
      for (let attempt = 0; ; attempt += 1) {
        try { fs.renameSync(tmpRequest, requestPath); break; } catch (error) {
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 40) throw error;
          await sleep(50);
        }
      }
      log('web-restart: requested supervisor generation ' + nextGeneration + ' (stop only debug DSH Web pid ' + oldPid + '; container, stubs and debug /verify data stay).');
      let status = null;
      const deadline = Date.now() + 300000;
      while (Date.now() < deadline) {
        try { status = readJsonFile(statusPath); } catch { status = null; }
        if (status && status.generation === nextGeneration && (status.state === 'started' || status.state === 'failed')) break;
        assertContainerAlive('during DSH Web restart');
        await sleep(500);
      }
      if (!status || status.generation !== nextGeneration || status.state !== 'started' || !Number.isInteger(status.newPid)) fail('web-restart', 'debug supervisor did not report a started generation ' + nextGeneration + ': ' + redactSecrets(truncate(JSON.stringify(status), 800)));
      if (status.oldPid !== oldPid) fail('web-restart', 'restart stopped unexpected pid ' + status.oldPid + ' (expected ' + oldPid + ')');
      if (status.newPid === oldPid) fail('web-restart', 'restarted debug DSH Web kept the same pid ' + oldPid);
      let nextLaunchUrl = null;
      const nextDeadline = Date.now() + 480000;
      while (Date.now() < nextDeadline) {
        const currentSize = fs.statSync(webLogPath).size;
        if (currentSize >= logBefore) {
          const tail = fs.readFileSync(webLogPath).subarray(logBefore, currentSize).toString('utf8');
          const match = tail.match(LAUNCH_PATTERN);
          if (match) { nextLaunchUrl = match[0]; break; }
        }
        assertContainerAlive('while waiting for the restarted debug DSH Web launch URL');
        await sleep(1000);
      }
      if (!nextLaunchUrl) fail('web-restart', 'restarted debug DSH Web did not append a new launch URL within 480 s');
      const parsed = validateLoopbackLaunchUrl(nextLaunchUrl, { hostPort: state.hostPort, origin: state.launchOrigin });
      const exchangeDeadline = Date.now() + 480000;
      let exchange = null; let exchangeError = null; let exchangeAttempts = 0;
      while (Date.now() < exchangeDeadline) {
        exchangeAttempts += 1;
        try {
          const response = await fetch(nextLaunchUrl, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
          await response.text();
          exchange = response; exchangeError = null; break;
        } catch (error) { exchangeError = error; await sleep(1000); }
      }
      if (!exchange) fail('web-restart', 'restarted debug DSH Web launch token exchange did not answer within 480 s: ' + truncate(exchangeError?.message || exchangeError, 300));
      let newSession = null;
      if ([302, 303, 307].includes(exchange.status)) {
        for (const raw of exchange.headers.getSetCookie()) {
          const [pair, ...rest] = raw.split(';').map((part) => part.trim()).filter(Boolean);
          const index = pair.indexOf('=');
          if (index <= 0) continue;
          const name = pair.slice(0, index); const value = pair.slice(index + 1); const attrs = {};
          for (const part of rest) { const eq = part.indexOf('='); const key = (eq >= 0 ? part.slice(0, eq) : part).toLowerCase(); attrs[key] = eq >= 0 ? part.slice(eq + 1) : true; }
          if (name.startsWith('dsh-auth-') && value.length > 0 && attrs.httponly === true) newSession = { name, value, attrs };
        }
      }
      if (!newSession) fail('web-restart', 'restarted debug DSH Web token exchange expected redirect + HttpOnly dsh-auth-* cookie, got status ' + exchange.status);
      if (String(newSession.attrs.samesite ?? '').toLowerCase() !== 'strict' || newSession.attrs.path !== '/') fail('web-restart', 'restarted debug DSH Web session cookie flags are weaker than expected: ' + JSON.stringify(newSession.attrs));
      const cookieFlags = { httpOnly: newSession.attrs.httponly === true, sameSite: newSession.attrs.samesite ?? null, path: newSession.attrs.path ?? null };
      const stateDeadline = Date.now() + 480000;
      let stateAfter = null; let stateError = null; let stateAttempts = 0;
      while (Date.now() < stateDeadline) {
        stateAttempts += 1;
        try {
          const response = await fetch(state.launchOrigin + '/api/mira-projects/state', { headers: { accept: 'application/json', cookie: newSession.name + '=' + newSession.value }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
          await response.text();
          stateAfter = response; stateError = null;
          if (response.status === 200) break;
        } catch (error) { stateAfter = null; stateError = error; }
        await sleep(2000);
      }
      if (!stateAfter || stateAfter.status !== 200) fail('web-restart', 'debug state API after restart did not return HTTP 200 within 480 s (last: ' + (stateAfter ? 'HTTP ' + stateAfter.status : truncate(stateError?.message || stateError, 300)) + ')');
      state.launchUrl = nextLaunchUrl;
      state.cookieHeader = newSession.name + '=' + newSession.value;
      const evidence = {
        schema: 'mira.verify.debug.web-restart/v1', debug: true, acceptance: false, durationMs: Date.now() - started,
        checkedIn: 'debug container PID 1 supervisor (control/restart-status.json)', container: containerName,
        generation: nextGeneration, oldPid, newPid: status.newPid, oldExit: status.oldExit,
        sameContainer: true, supervisorAndModelStubKeptRunning: true, logOffsetBefore: logBefore,
        logBytesAfter: fs.statSync(webLogPath).size - logBefore, launchTokenIssued: true,
        launchUrlRedacted: parsed.origin + '/?token=<redacted>', exchangeStatus: exchange.status,
        tokenExchangeAttempts: exchangeAttempts, sessionCookie: { name: newSession.name, value: '<redacted>', flags: cookieFlags },
        authenticatedStateStatus: stateAfter.status, stateProbeAttempts: stateAttempts, stateProbe: '/api/mira-projects/state (debug: no owner project asserted)',
        supervisorStatus: { generation: status.generation, state: status.state, oldPid: status.oldPid, newPid: status.newPid, oldExit: status.oldExit },
        envOverrides: env, evidence: evidenceName,
        note: 'Debug-only: only the DSH Web child process of the debug container supervisor restarted in the same debug container and debug /verify data. No owner project is reconstructed; the state route is asserted only for HTTP 200. Token and cookie value are never written to this evidence.',
      };
      writeEvidence(evidenceName, JSON.stringify(evidence, null, 2) + '\n');
      log('web-restart: debug DSH Web pid ' + oldPid + ' -> ' + status.newPid + ' in same debug container; new token/cookie exchanged, state API HTTP ' + stateAfter.status + ' (debug-only).');
      return evidence;
    }

    const buildContext = {
      debugId, runId: runId, runDir, evidenceDir, logsDir, plan, log, writeEvidence, docker,
      state, restartWeb, record, requireBrowser: () => findBrowserExecutable(),
    };

    const replay = await phase(plan.name, async () => {
      const result = await runSupportedStep(buildContext);
      record.evidence[plan.name] = summarizeResult(result);
      return result;
    });
    record.replay = { name: plan.name, kind: plan.kind, status: 'passed', result: summarizeResult(replay) };
    record.status = 'debug-passed';
    log('Debug replay passed: ' + plan.name + '. Debug-only result; NOT acceptance. Debug record: ' + debugJsonPath);
    exitCode = 0;
  } catch (error) {
    record.status = 'debug-failed';
    record.failure = { kind: error?.kind ?? error?.name ?? 'debug-error', message: truncate(redactSecrets(error?.message || error), 2500) };
    if (record.replay) record.replay.status = 'failed';
    log('Debug replay FAILED: ' + record.failure.kind + ': ' + record.failure.message);
    exitCode = 1;
  } finally {
    if (imageAttempted || containerAttempted) {
      try {
        record.teardown = teardownDebug({ runId: debugId, containerName, imageTag, imageId, containerAttempted, imageAttempted, docker });
        if (!record.teardown.ok) {
          record.status = 'debug-failed';
          if (!record.failure) record.failure = { kind: 'teardown', message: 'debug container/image cleanup was not fully verified; see teardown' };
          exitCode = 1;
          log('Debug cleanup incomplete: ' + JSON.stringify(record.teardown));
        } else {
          log('Debug cleanup verified: own debug container=' + (record.teardown.container.removed ? 'removed' : record.teardown.container.reason) + ', own debug image=' + (record.teardown.image.removed ? 'removed' : record.teardown.image.reason) + '.');
        }
      } catch (error) {
        record.status = 'debug-failed';
        record.teardown = { ok: false, error: truncate(redactSecrets(error?.message || error), 1000) };
        if (!record.failure) record.failure = { kind: 'teardown', message: 'debug cleanup threw: ' + record.teardown.error };
        exitCode = 1;
        log('Debug cleanup FAILED: ' + record.teardown.error);
      }
    } else {
      record.teardown = { ok: true, note: 'no debug container or image was created' };
    }
    record.finishedAt = nowIso();
    record.durationMs = Date.now() - startMs;
    if (record.web) delete record.web.launchUrlRedacted;
    persist();
    stdout.write('Debug record: ' + debugJsonPath + ' (status=' + record.status + ', acceptance=false)\n');
  }
  return { exitCode, debugId, workspace, record };
}

function summarizeResult(result) {
  if (!result || typeof result !== 'object') return { value: result ?? null };
  const summary = {};
  for (const key of ['status', 'checksPassed', 'checksTotal', 'evidence', 'restarts', 'checks', 'bodyShape', 'matches', 'lineCount', 'processRunning', 'logHasListeningLine', 'processStillRunning', 'noErrorLines', 'generation', 'oldPid', 'newPid', 'oldExit', 'sameContainer', 'exchangeStatus', 'authenticatedStateStatus', 'sessionCookie', 'isolation']) {
    if (result[key] !== undefined) summary[key] = result[key];
  }
  if (summary.sessionCookie && typeof summary.sessionCookie === 'object') summary.sessionCookie = { name: summary.sessionCookie.name, value: '<redacted>', flags: summary.sessionCookie.flags };
  return summary;
}

async function withBrowser(ctx, { dir, run }) {
  const executablePath = ctx.requireBrowser();
  let browser = null; let page = null;
  try {
    browser = await launchBrowser({ executablePath, userDataDir: path.join(ctx.runDir, 'browser-' + dir), headless: true });
    page = await browser.newPage();
    await page.goto(ctx.state.launchUrl, { timeoutMs: 60000 });
    return await run(page);
  } finally {
    try { if (page) await page.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
  }
}

async function runSupportedStep(ctx) {
  const { plan, state, runDir, evidenceDir } = ctx;
  const { log, docker, writeEvidence } = ctx;
  if (plan.name === 'http-route-roundtrip') {
    if (!state.launchOrigin || !state.cookieHeader) fail('http-route', 'debug Web origin or session cookie is missing');
    const route = '/api/mira-projects/state';
    const started = Date.now();
    const response = await fetch(state.launchOrigin + route, { headers: { accept: 'application/json', cookie: state.cookieHeader }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    const text = await response.text();
    let body = null; try { body = JSON.parse(text); } catch {}
    const checks = { statusOk: response.status === 200, jsonContentType: /application\/json/i.test(response.headers.get('content-type') ?? ''), numericRev: typeof body?.rev === 'number', projectsArray: Array.isArray(body?.projects), dockObject: body?.dock !== null && typeof body?.dock === 'object' };
    const evidence = { checkedAt: nowIso(), debug: true, acceptance: false, request: { method: 'GET', path: route, origin: state.launchOrigin, authentication: 'debug same-origin session cookie from the debug auth handshake' }, response: { status: response.status, contentType: response.headers.get('content-type') ?? null, bytes: Buffer.byteLength(text), durationMs: Date.now() - started }, bodyShape: { keys: body && typeof body === 'object' ? Object.keys(body).slice(0, 50) : [], rev: typeof body?.rev === 'number' ? body.rev : null, projectsCount: Array.isArray(body?.projects) ? body.projects.length : null, dockPresent: body?.dock !== undefined }, checks };
    writeEvidence('http-route-roundtrip.json', JSON.stringify(evidence, null, 2) + '\n');
    const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
    if (failed.length > 0) fail('http-route', 'debug plugin HTTP route check failed: ' + failed.join(', ') + ' (status ' + response.status + ', bytes ' + Buffer.byteLength(text) + ')');
    log('Debug plugin HTTP route GET ' + route + ' returned ' + response.status + ' JSON (rev ' + evidence.bodyShape.rev + ', ' + evidence.bodyShape.projectsCount + ' projects).');
    return { evidence: 'evidence/http-route-roundtrip.json', checks, bodyShape: evidence.bodyShape };
  }
  if (plan.name === 'web-restart') {
    const evidence = await ctx.restartWeb({ generation: 2, evidenceName: 'web-restart.json' });
    return { evidence: 'evidence/web-restart.json', ...evidence };
  }
  if (plan.name === 'gitlab-integration') {
    const result = await withBrowser(ctx, { dir: 'gitlab', run: (page) => runGitlabScenario(page, { evidenceDir, origin: state.launchOrigin, cookie: state.cookieHeader, runDir, scriptPath: path.join(runDir, 'config', 'stub-script.json'), stubLogPath: path.join(runDir, 'logs', 'model-stub.log'), prefix: 'gitlab' }) });
    log('Debug GitLab scenario reports ' + (result.checksPassed ?? '?') + '/' + (result.checksTotal ?? '?') + ' checks; evidence gitlab-integration.json.');
    return result;
  }
  if (plan.name === 'device-observation-computers') {
    const result = await withBrowser(ctx, { dir: 'device', run: (page) => runDeviceBeforeRestart(page, { evidenceDir, origin: state.launchOrigin, cookie: state.cookieHeader, prefix: 'device', stubLogPath: path.join(runDir, 'logs', 'model-stub.log'), dshHome: path.join(runDir, 'dsh-home'), runDir }) });
    log('Debug device scenario reports ' + (result.checksPassed ?? '?') + '/' + (result.checksTotal ?? '?') + ' checks; evidence device-observation-computers.json.');
    return result;
  }
  if (plan.name === 'external-runners') {
    const restarts = [];
    const result = await withBrowser(ctx, { dir: 'external', run: (page) => runExternalRunners(page, { evidenceDir, origin: state.launchOrigin, cookie: state.cookieHeader, prefix: 'external', controlPath: path.join(runDir, 'control'), externalStubLogPath: path.join(runDir, 'logs', 'external-cli-stub.jsonl'), scriptPath: path.join(runDir, 'config', 'stub-script.json'), stubLogPath: path.join(runDir, 'logs', 'model-stub.log'), runDir, restart: async (name) => {
      if (!/^[a-z0-9-]+$/i.test(String(name))) fail('web-restart', 'unsafe external restart name');
      const file = 'external-restart-' + name + '.json';
      const evidence = await ctx.restartWeb({ generation: undefined, evidenceName: file });
      restarts.push({ name, file: 'evidence/' + file, generation: evidence.generation, oldPid: evidence.oldPid, newPid: evidence.newPid, oldExit: evidence.oldExit, sameContainer: evidence.sameContainer });
      return { launchUrl: state.launchUrl, cookie: state.cookieHeader };
    } }) });
    log('Debug external runners scenario reports ' + (result.checksPassed ?? '?') + '/' + (result.checksTotal ?? '?') + ' checks across ' + restarts.length + ' real debug Web restart(s); evidence external-runners.json.');
    return { ...result, restarts };
  }
  if (plan.name === 'startup-log-check') {
    const logPath = path.join(runDir, WEB_LOG_PATH);
    if (!fs.existsSync(logPath)) fail('startup-log', 'debug DSH Web log is missing: ' + WEB_LOG_PATH);
    const raw = fs.readFileSync(logPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const signatures = [
      { name: 'error-level', re: /(^|\s)(ERROR|FATAL|TypeError|ReferenceError|SyntaxError|RangeError|Error:|unhandledRejection|Uncaught)\b/i },
      { name: 'plugin-load', re: /failed to load plugin|bundle activation rejected|plugin[^\n]*(?:failed|error|cannot|rejected)/i },
      { name: 'dependency-resolution', re: /ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|Cannot find (?:module|package)|does not provide an export named|Failed to resolve/i },
      { name: 'registration-injection', re: /cannot resolve (?:service|plugin|module)|missing required (?:service|inject|export)|not a registered service|inject[^\n]*(?:missing|unsatisfied|not found)/i },
      { name: 'log-level', re: /\[(?:error|fatal|warn)\]/i },
    ];
    const matches = [];
    for (let index = 0; index < lines.length; index += 1) {
      const kinds = signatures.filter((signature) => signature.re.test(lines[index])).map((signature) => signature.name);
      if (kinds.length > 0) matches.push({ line: index + 1, kinds, text: redactSecrets(lines[index]).slice(0, 500) });
    }
    const inspected = docker(['inspect', '--format', '{{.State.Running}} {{.State.Status}}', ctx.record.container.name], { timeoutMs: 30000 });
    const processInfo = inspected.status === 0 ? inspected.stdout.trim() : '';
    const processRunning = processInfo.startsWith('true');
    const listening = lines.some((line) => /dsh web: listening on/i.test(line));
    const checks = { logHasListeningLine: listening, processStillRunning: processRunning, noErrorLines: matches.length === 0 };
    const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
    const evidence = { checkedAt: nowIso(), debug: true, acceptance: false, logFile: WEB_LOG_PATH, bytes: Buffer.byteLength(raw), lineCount: lines.length, redactedTail: lines.slice(-25).map((line) => redactSecrets(line).slice(0, 700)), signatures: signatures.map((signature) => ({ name: signature.name, pattern: String(signature.re) })), matches, process: { running: processRunning, info: processInfo || null }, checks, note: 'Debug-only scan of this debug run Web log; launch tokens redacted.' };
    writeEvidence('startup-log-check.json', JSON.stringify(evidence, null, 2) + '\n');
    if (failed.length > 0) fail('startup-log', failed.join(', ') + '; ' + matches.length + ' suspicious debug log line(s), first: ' + (matches[0]?.text ?? 'n/a'));
    log('Debug DSH Web log clean: ' + lines.length + ' line(s), 0 error/plugin-load/dependency/registration matches, process running, listening line present.');
    return { evidence: 'evidence/startup-log-check.json', logHasListeningLine: listening, processStillRunning: processRunning, noErrorLines: matches.length === 0, checks, matches: matches.length, lineCount: lines.length };
  }
  if (plan.name === 'isolation-evidence') {
    const envFile = path.join(runDir, 'logs', 'container-env-isolation.json');
    const mountinfoFile = path.join(runDir, 'logs', 'container-mountinfo.txt');
    if (!fs.existsSync(envFile) || !fs.existsSync(mountinfoFile)) fail('isolation', 'debug in-container isolation evidence is missing');
    const containerSelf = readJsonFile(envFile);
    const mountinfo = fs.readFileSync(mountinfoFile, 'utf8');
    const inContainer = inContainerProblems({ uid: containerSelf.uid, env: containerSelf.env, mountinfo });
    if (inContainer.length > 0) fail('isolation', 'debug in-container isolation evidence is invalid: ' + inContainer.join('; '));
    const inspected = dockerResultOrFail(docker(['inspect', ctx.record.container.name], { timeoutMs: 60000 }), ['inspect'], 'docker-inspect');
    writeEvidence('docker-inspect-final.json', inspected.stdout);
    const container = parseInspectArray(inspected, 'debug container');
    const verdict = inspectIsolation(container, { runId: ctx.debugId, runDir, imageId: ctx.record.images.debug.id, hostPort: state.hostPort });
    if (verdict.problems.length > 0) fail('isolation', 'debug container isolation re-check failed: ' + verdict.problems.join('; '));
    ctx.record.isolation.inContainer = { ok: true, problems: [], uid: containerSelf.uid, gid: containerSelf.gid, node: containerSelf.node, mountinfo: 'logs/container-mountinfo.txt', env: 'logs/container-env-isolation.json' };
    ctx.record.isolation.final = { ok: true, problems: [], hostPort: verdict.hostPort, containerIp: verdict.containerIp, evidence: 'evidence/docker-inspect-final.json' };
    log('Debug isolation evidence validated: inspect (initial + final) and in-container env/mountinfo pass for the debug container only.');
    return { evidence: 'evidence/docker-inspect-final.json', isolation: { initial: true, inContainer: true, final: true } };
  }
  fail('unsupported-step', 'internal error: supported step not implemented: ' + plan.name);
}

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const major = Number.parseInt(String(process.versions.node).split('.')[0], 10);
  if (!Number.isInteger(major) || major < 24) {
    stderr.write('verify debug replay requires Node 24+ (current ' + process.versions.node + '). No host fallback.\n');
    return 2;
  }
  let parsed;
  try { parsed = parseArgs(argv); } catch (error) {
    stderr.write((error.message || String(error)) + '\n\n' + helpText() + '\n');
    return 2;
  }
  if (parsed.help) { stdout.write(helpText() + '\n'); return 0; }
  if (parsed.list) { stdout.write(listText() + '\n'); return 0; }
  let plan;
  try { plan = classifyStep(parsed.step); } catch (error) {
    stderr.write((error.message || String(error)) + '\n');
    return error.kind === 'unsupported-step' || error.kind === 'unknown-step' ? 2 : 1;
  }
  try {
    const result = await runDebug({ repoRoot: REPO_ROOT, runId: parsed.runId, stepName: plan.name, stdout });
    return result.exitCode;
  } catch (error) {
    stderr.write('Debug replay could not start: ' + redactSecrets(error?.message || error) + '\n');
    return error?.kind === 'usage' ? 2 : 1;
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(String(error?.stack || error) + '\n'); process.exitCode = 1; });
}
