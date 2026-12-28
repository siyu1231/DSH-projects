import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DebugError, SUPPORTED_STEPS, SUPPORTED_STEP_NAMES, UNSUPPORTED_STEPS, classifyStep, parseArgs,
  helpText, listText, main, prepareDebugWorkspace, validateRetainedRun, cloneRetainedState,
  selectRestartGeneration, validateLoopbackLaunchUrl, assertEvidenceName, teardownDebug, redactSecrets,
} from './debug.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERIFY_SOURCE = path.join(HERE, 'verify.mjs');
const RUN_ID = '20260101T000000-abcdef12';
const DEBUG_ID = '20260102T010203-0badc0de';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-debug-test-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}
function write(file, content = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function streams() {
  return { out: '', err: '', write(chunk) { this.out += chunk; return true; } };
}
function snapshot(root) {
  const out = {};
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) out[rel] = 'link:' + fs.readlinkSync(full);
      else if (stat.isDirectory()) stack.push(full);
      else if (stat.isFile()) out[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      else out[rel] = 'other';
    }
  }
  return out;
}
function makeRunFixture(base, runId = RUN_ID) {
  const verifyRoot = path.join(base, '.verify');
  const runsRoot = path.join(verifyRoot, 'runs');
  const runDir = path.join(runsRoot, runId);
  write(path.join(runDir, 'install/node_modules/@deepseek-ai/dsh/lib/bin.js'), 'console.log("dsh fixture");\n');
  write(path.join(runDir, 'install/node_modules/.bin/dsh'), 'bin fixture');
  write(path.join(runDir, 'plugin/package.json'), JSON.stringify({ name: 'dsh-mira-projects', version: '0.1.0' }) + '\n');
  write(path.join(runDir, 'plugin/lib/entry.js'), 'export const fixture = true;\n');
  write(path.join(runDir, 'harness/Dockerfile'), 'FROM scratch\nLABEL fixture=true\n');
  write(path.join(runDir, 'harness/container/container-main.mjs'), '// fixture container main\n');
  write(path.join(runDir, 'config/verify.patch.yml'), '- id: agent-default-model\n');
  write(path.join(runDir, 'dsh-home/profiles/web/package.json'), JSON.stringify({ name: 'web', dependencies: { 'dsh-mira-projects': 'link:/verify/plugin' } }) + '\n');
  write(path.join(runDir, 'dsh-home/profiles/web/cordis.yml'), 'fixture: true\n');
  write(path.join(runDir, 'dsh-home/.credentials.yaml'), 'version: 1\nrecords: fixture-not-real\n');
  // Runtime state that must never be copied into a debug replay.
  write(path.join(runDir, 'run.json'), JSON.stringify({ schema: 'mira.verify.run/v1', runId, status: 'failed', ticket: 16, failure: { kind: 'fixture' } }, null, 2) + '\n');
  write(path.join(runDir, 'runtime.json'), JSON.stringify({ runId, hostPort: '1', containerIp: '127.0.0.1' }) + '\n');
  write(path.join(runDir, 'dsh-home/mira-projects/state.json'), '{"projects":[{"name":"stale fixed-name"}]}\n');
  write(path.join(runDir, 'dsh-home/sessions/s1/session.json'), '{"fixture":"session"}\n');
  write(path.join(runDir, 'dsh-home/storages/store.json'), '{"fixture":"storage"}\n');
  write(path.join(runDir, 'evidence/gitlab-integration.json'), '{"stale":"evidence"}\n');
  write(path.join(runDir, 'logs/dsh-web.log'), 'http://127.0.0.1:1/?token=stale-token\n');
  write(path.join(runDir, 'control/restart-status.json'), '{"fixture":"status"}\n');
  write(path.join(runDir, 'mock-gitlab/requests.jsonl'), '{"stale":true}\n');
  write(path.join(runDir, 't13-repo/README.md'), 'stale host repo\n');
  return { verifyRoot, runsRoot, runDir, runId };
}
function tryDirLink(target, link) {
  try { fs.symlinkSync(path.resolve(target), link, 'junction'); return true; }
  catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS', 'UNKNOWN'].includes(error.code)) return false; throw error; }
}

test('CLI parsing and help/list describe debug-only scope', () => {
  assert.deepEqual(parseArgs(['--help']), { help: true });
  assert.deepEqual(parseArgs(['-h']), { help: true });
  assert.deepEqual(parseArgs(['--list']), { list: true });
  assert.deepEqual(parseArgs([RUN_ID, 'web-restart']), { runId: RUN_ID, step: 'web-restart' });
  for (const bad of [[], ['--unknown'], [RUN_ID], [RUN_ID, 'a', 'b'], ['--list', 'x'], ['-x', 'step']]) {
    assert.throws(() => parseArgs(bad), (error) => error instanceof DebugError && error.kind === 'usage');
  }
  const help = helpText();
  for (const marker of ['NOT acceptance', 'No host DSH fallback', 'only that debug container/image is cleaned up', '--list', '<run-id> <step>']) assert.ok(help.includes(marker), marker);
  const list = listText();
  for (const name of SUPPORTED_STEP_NAMES) assert.ok(list.includes('- ' + name + ' '), name);
  assert.ok(list.includes('Not supported (explicitly rejected):'));
  assert.ok(list.includes('connectors-after-restart'));
});

test('CLI main handles help/list and rejects unsupported steps without Docker', async () => {
  const help = streams();
  assert.equal(await main(['--help'], { stdout: help, stderr: streams() }), 0);
  assert.ok(help.out.includes('Debug-only'));
  const list = streams();
  assert.equal(await main(['--list'], { stdout: list, stderr: streams() }), 0);
  assert.ok(list.out.includes('web-restart'));
  const usage = streams();
  assert.equal(await main(['--bogus'], { stdout: streams(), stderr: usage }), 2);
  assert.ok(usage.out.includes('Usage:'));
  const unsupported = streams();
  assert.equal(await main([RUN_ID, 'owner-flow'], { stdout: streams(), stderr: unsupported }), 2);
  assert.ok(unsupported.out.includes('not supported for debug replay'));
  assert.ok(unsupported.out.includes('shared state'));
  const unknown = streams();
  assert.equal(await main([RUN_ID, 'not-a-step'], { stdout: streams(), stderr: unknown }), 2);
  assert.ok(unknown.out.includes('unknown verify step'));
});

test('step table covers every verify step and rejects unsupported ones explicitly', () => {
  assert.deepEqual([...SUPPORTED_STEP_NAMES], [
    'http-route-roundtrip', 'web-restart', 'gitlab-integration', 'device-observation-computers',
    'external-runners', 'startup-log-check', 'isolation-evidence',
  ]);
  const source = fs.readFileSync(VERIFY_SOURCE, 'utf8');
  const verifySteps = [...source.matchAll(/await step\('([a-z0-9-]+)'|await browserStep\(\{\s*name: '([a-z0-9-]+)'/g)].map((match) => match[1] ?? match[2]);
  assert.equal(verifySteps.length, 40);
  const classified = [...SUPPORTED_STEP_NAMES, ...Object.keys(UNSUPPORTED_STEPS)];
  assert.equal(new Set(classified).size, classified.length);
  assert.deepEqual([...classified].sort(), [...verifySteps].sort());
  assert.equal(SUPPORTED_STEPS.every((step) => step.summary && step.prerequisites && step.kind), true);
  assert.equal(SUPPORTED_STEPS.find((step) => step.name === 'web-restart').restarts, true);
  assert.equal(SUPPORTED_STEPS.find((step) => step.name === 'external-runners').restarts, true);
  for (const name of ['owner-flow', 'automations', 'files-web-restart', 'connectors-restart', 'connectors-after-restart', 'task-execution', 'npm-install', 'browser-render']) {
    assert.throws(() => classifyStep(name), (error) => error instanceof DebugError && error.kind === 'unsupported-step' && error.message.includes(name) && error.message.includes('not supported'));
  }
  assert.equal(classifyStep('gitlab-integration').kind, 'browser');
  assert.throws(() => classifyStep('never-existed'), (error) => error.kind === 'unknown-step');
});

test('validateRetainedRun accepts only a real finished verify run with retained installation', (t) => {
  const base = tempDir(t);
  const fixture = makeRunFixture(base);
  const validated = validateRetainedRun(fixture.verifyRoot, fixture.runId);
  assert.equal(validated.runId, fixture.runId);
  assert.equal(validated.status, 'failed');
  assert.equal(validated.realRunDir, fs.realpathSync.native(fixture.runDir));

  assert.throws(() => validateRetainedRun(fixture.verifyRoot, '../' + fixture.runId), (error) => error.kind === 'invalid-retained-run');
  assert.throws(() => validateRetainedRun(fixture.verifyRoot, fixture.runId.toUpperCase()), (error) => error.kind === 'invalid-retained-run');

  const runJson = path.join(fixture.runDir, 'run.json');
  const original = JSON.parse(fs.readFileSync(runJson, 'utf8'));
  const checkRejected = (mutate, label) => {
    const bad = { ...original };
    mutate(bad);
    fs.writeFileSync(runJson, JSON.stringify(bad));
    assert.throws(() => validateRetainedRun(fixture.verifyRoot, fixture.runId), (error) => error.kind === 'invalid-retained-run', label);
  };
  checkRejected((bad) => { bad.status = 'running'; }, 'running');
  checkRejected((bad) => { bad.schema = 'other'; }, 'schema');
  checkRejected((bad) => { bad.runId = '20260101T000000-deadbeef'; }, 'runId mismatch');
  fs.writeFileSync(runJson, JSON.stringify(original));

  fs.rmSync(path.join(fixture.runDir, 'install/node_modules/@deepseek-ai/dsh/lib/bin.js'));
  assert.throws(() => validateRetainedRun(fixture.verifyRoot, fixture.runId), (error) => error.kind === 'retained-state' || error.kind === 'invalid-retained-run');
});

test('prepareDebugWorkspace creates a fresh real debug workspace and rejects symlink/junction roots or reuse', (t) => {
  const base = tempDir(t);
  const verifyRoot = path.join(base, '.verify');
  fs.mkdirSync(verifyRoot, { recursive: true });
  const first = prepareDebugWorkspace(verifyRoot, DEBUG_ID);
  assert.equal(first.workspace, path.join(fs.realpathSync.native(verifyRoot), 'debug', DEBUG_ID));
  assert.equal(first.runDir, path.join(first.workspace, 'run'));
  assert.ok(fs.lstatSync(first.workspace).isDirectory() && !fs.lstatSync(first.workspace).isSymbolicLink());
  assert.throws(() => prepareDebugWorkspace(verifyRoot, DEBUG_ID), (error) => error.kind === 'debug-workspace-exists');
  for (const bad of ['../escape', 'not-an-id', '20260102T010203-0BADC0DE', '20260102T010203-0badc0d', '']) {
    assert.throws(() => prepareDebugWorkspace(verifyRoot, bad), (error) => error.kind === 'usage', bad);
  }

  const secondBase = path.join(base, 'second');
  const secondVerify = path.join(secondBase, '.verify');
  const outside = path.join(secondBase, 'outside');
  fs.mkdirSync(secondVerify, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  if (tryDirLink(outside, path.join(secondVerify, 'debug'))) {
    assert.throws(() => prepareDebugWorkspace(secondVerify, DEBUG_ID), (error) => error.kind === 'unsafe-path');
  }
});

test('cloneRetainedState copies whitelisted installation/profile only and leaves original untouched', (t) => {
  const base = tempDir(t);
  const fixture = makeRunFixture(base);
  const originalRun = validateRetainedRun(fixture.verifyRoot, fixture.runId);
  const dest = prepareDebugWorkspace(fixture.verifyRoot, DEBUG_ID);

  // An internal directory link (like retained node_modules/dsh-mira-projects -> /verify/plugin) is allowed and dereferenced.
  const profileLink = path.join(fixture.runDir, 'dsh-home/profiles/web/node_modules/dsh-mira-projects');
  fs.mkdirSync(path.dirname(profileLink), { recursive: true });
  const linked = tryDirLink(path.join(fixture.runDir, 'plugin'), profileLink);
  if (!linked) t.diagnostic('directory symlink creation unavailable; internal-link dereference not exercised');
  // Real npm installs also contain relative file symlinks in node_modules/.bin (Windows cpSync left these pointing at the source).
  write(path.join(fixture.runDir, 'install/node_modules/tool/bin.js'), '#!/usr/bin/env node\nconsole.log("tool fixture");\n');
  const binLink = path.join(fixture.runDir, 'install/node_modules/.bin/tool');
  let fileLinked = false;
  try { fs.symlinkSync(path.join('..', 'tool', 'bin.js'), binLink, 'file'); fileLinked = true; }
  catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS', 'UNKNOWN'].includes(error.code)) throw error; }
  if (!fileLinked) t.diagnostic('file symlink creation unavailable; relative .bin file-link dereference not exercised');
  const before = snapshot(fixture.runDir);

  const result = cloneRetainedState(originalRun.realRunDir, dest.runDir);
  if (fileLinked) {
    const copiedBin = path.join(dest.runDir, 'install/node_modules/.bin/tool');
    assert.ok(fs.lstatSync(copiedBin).isFile() && !fs.lstatSync(copiedBin).isSymbolicLink());
    assert.equal(fs.readFileSync(copiedBin, 'utf8'), '#!/usr/bin/env node\nconsole.log("tool fixture");\n');
  }
  assert.deepEqual(result.copied.slice(0, 5), ['install', 'plugin', 'harness', 'config/verify.patch.yml', 'dsh-home/profiles']);
  assert.ok(result.reset.includes('dsh-home/mira-projects'));
  assert.equal(fs.readFileSync(path.join(dest.runDir, 'plugin/package.json'), 'utf8'), fs.readFileSync(path.join(fixture.runDir, 'plugin/package.json'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(dest.runDir, 'config/verify.patch.yml'), 'utf8'), fs.readFileSync(path.join(fixture.runDir, 'config/verify.patch.yml'), 'utf8'));
  assert.ok(fs.existsSync(path.join(dest.runDir, 'install/node_modules/@deepseek-ai/dsh/lib/bin.js')));
  assert.ok(fs.existsSync(path.join(dest.runDir, 'dsh-home/profiles/web/package.json')));
  assert.ok(fs.existsSync(path.join(dest.runDir, 'dsh-home/.credentials.yaml')));
  if (linked) {
    const copiedLink = path.join(dest.runDir, 'dsh-home/profiles/web/node_modules/dsh-mira-projects');
    assert.ok(fs.lstatSync(copiedLink).isDirectory() && !fs.lstatSync(copiedLink).isSymbolicLink());
    assert.ok(fs.existsSync(path.join(copiedLink, 'lib/entry.js')));
  }
  for (const excluded of [
    'run.json', 'runtime.json', 'evidence/gitlab-integration.json', 'logs/dsh-web.log', 'control/restart-status.json',
    'dsh-home/mira-projects/state.json', 'dsh-home/sessions/s1/session.json', 'dsh-home/storages/store.json',
    'mock-gitlab/requests.jsonl', 't13-repo/README.md',
  ]) assert.equal(fs.existsSync(path.join(dest.runDir, excluded)), false, 'must not copy ' + excluded);
  // No links (including junctions) survive into the mounted debug run dir.
  for (const [rel, value] of Object.entries(snapshot(dest.runDir))) assert.ok(!value.startsWith('link:'), 'debug copy contains link ' + rel);
  assert.deepEqual(snapshot(fixture.runDir), before, 'original retained run must be byte-for-byte unchanged');
  assert.deepEqual(Object.keys(snapshot(dest.runDir)).sort(), [
    'config/verify.patch.yml', 'dsh-home/.credentials.yaml', 'dsh-home/profiles/web/cordis.yml', 'dsh-home/profiles/web/package.json',
    ...(linked ? ['dsh-home/profiles/web/node_modules/dsh-mira-projects/lib/entry.js', 'dsh-home/profiles/web/node_modules/dsh-mira-projects/package.json'] : []),
    ...(fileLinked ? ['install/node_modules/.bin/tool', 'install/node_modules/tool/bin.js'] : []),
    'harness/Dockerfile', 'harness/container/container-main.mjs', 'install/node_modules/.bin/dsh', 'install/node_modules/@deepseek-ai/dsh/lib/bin.js',
    'plugin/lib/entry.js', 'plugin/package.json',
  ].sort());

  const nestedDest = path.join(fixture.runDir, 'nested-debug');
  fs.mkdirSync(nestedDest);
  assert.throws(() => cloneRetainedState(originalRun.realRunDir, nestedDest), (error) => error.kind === 'unsafe-path');
});

test('cloneRetainedState fails closed on retained links escaping the allowed copy roots', (t) => {
  const base = tempDir(t);
  const fixture = makeRunFixture(base);
  const originalRun = validateRetainedRun(fixture.verifyRoot, fixture.runId);
  const outside = path.join(base, 'outside-secret');
  fs.mkdirSync(outside, { recursive: true });
  write(path.join(outside, 'secret.txt'), 'must-not-copy\n');
  const escapeLink = path.join(fixture.runDir, 'plugin/escape');
  if (!tryDirLink(outside, escapeLink)) { t.skip('directory symlink/junction creation unavailable on this host'); return; }
  const dest = prepareDebugWorkspace(fixture.verifyRoot, DEBUG_ID);
  const before = snapshot(fixture.runDir);
  assert.throws(() => cloneRetainedState(originalRun.realRunDir, dest.runDir), (error) => error.kind === 'unsafe-symlink' && error.message.includes('escapes'));
  assert.equal(fs.existsSync(path.join(dest.runDir, 'plugin/escape/secret.txt')), false);
  assert.deepEqual(snapshot(fixture.runDir), before);
});

test('restart generation and loopback launch URL validation stay strict', () => {
  const initial = { runId: DEBUG_ID, state: 'started', generation: 1, newPid: 101 };
  assert.deepEqual(selectRestartGeneration(initial, undefined, DEBUG_ID), { oldPid: 101, generation: 2 });
  assert.deepEqual(selectRestartGeneration(initial, null, DEBUG_ID), { oldPid: 101, generation: 2 });
  assert.deepEqual(selectRestartGeneration(initial, 3, DEBUG_ID), { oldPid: 101, generation: 3 });
  for (const bad of [1, 0, -1, '2', 2.5, NaN]) {
    assert.throws(() => selectRestartGeneration(initial, bad, DEBUG_ID), (error) => error.kind === 'web-restart', String(bad));
  }
  for (const badInitial of [null, {}, { ...initial, runId: RUN_ID }, { ...initial, state: 'failed' }, { ...initial, state: 'stopping' }, { ...initial, newPid: undefined }, { ...initial, newPid: 0 }, { ...initial, newPid: '101' }, { ...initial, generation: '1' }]) {
    assert.throws(() => selectRestartGeneration(badInitial, undefined, DEBUG_ID), (error) => error.kind === 'web-restart');
  }
  const opts = { hostPort: '4321', origin: 'http://127.0.0.1:4321' };
  assert.equal(validateLoopbackLaunchUrl('http://127.0.0.1:4321/?token=good_TOKEN-123.~%', opts).port, '4321');
  const secret = 'super-secret-token-value';
  for (const badUrl of [
    'https://127.0.0.1:4321/?token=' + secret,
    'http://127.0.0.2:4321/?token=' + secret,
    'http://127.0.0.1:4322/?token=' + secret,
    'http://127.0.0.1:4321/other?token=' + secret,
    'http://127.0.0.1:4321/?other=' + secret,
    'http://example.com:4321/?token=' + secret,
    'not a url token=' + secret,
  ]) {
    assert.throws(() => validateLoopbackLaunchUrl(badUrl, opts), (error) => error.kind === 'web-restart' && !error.message.includes(secret) && (error.message.includes('<redacted>') || error.message.includes('not a valid URL')));
  }
  assert.equal(redactSecrets('prefix http://127.0.0.1:1/?token=abc_SECRET.1&x=2'), 'prefix http://127.0.0.1:1/?token=<redacted>&x=2');
  for (const good of ['web-restart.json', 'external-restart-final.json', 'gitlab_integration.json', 'web-startup.txt', 'web-index.html']) assert.equal(assertEvidenceName(good), good);
  for (const bad of ['../x.json', 'a/b.json', 'a\\b.json', 'x.log', 'x.exe', '.txt', '..json', '', 'x..y.html']) assert.throws(() => assertEvidenceName(bad), (error) => error.kind === 'unsafe-path');
});

function fakeDocker(options = {}) {
  const calls = [];
  const state = {
    container: options.container ?? { name: 'mira-verify-' + DEBUG_ID + '-web', labels: { 'mira.verify.owned': 'true', 'mira.verify.run-id': DEBUG_ID }, present: true },
    image: options.image ?? { tag: 'mira-verify-' + DEBUG_ID.toLowerCase() + '-node24:local', id: 'sha256:deadbeef', labels: { 'mira.verify.owned': 'true', 'mira.verify.run-id': DEBUG_ID }, present: true },
  };
  const docker = (args) => {
    calls.push(args);
    if (args[0] === 'container' && args[1] === 'inspect') {
      if (options.inspectContainerError) return { status: 1, stdout: '', stderr: 'daemon broke', error: null };
      if (options.inspectContainerThrow) return { status: null, stdout: '', stderr: '', error: new Error('spawn docker ENOENT') };
      if (!state.container.present) return { status: 1, stdout: '', stderr: 'Error response from daemon: No such container: ' + args[2], error: null };
      return { status: 0, stdout: JSON.stringify([{ Name: options.containerName ?? '/' + state.container.name, Config: { Labels: options.containerLabels ?? state.container.labels } }]), stderr: '', error: null };
    }
    if (args[0] === 'rm' && args[1] === '-f') {
      if (args[2] !== state.container.name) return { status: 1, stdout: '', stderr: 'No such container', error: null };
      if (options.rmFails) return { status: 1, stdout: '', stderr: 'container busy', error: null };
      state.container.present = false;
      return { status: 0, stdout: args[2] + '\n', stderr: '', error: null };
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      if (!state.image.present) return { status: 1, stdout: '', stderr: 'Error response from daemon: No such image: ' + args[2], error: null };
      return { status: 0, stdout: JSON.stringify([{ Id: options.imageId ?? state.image.id, Config: { Labels: options.imageLabels ?? state.image.labels }, RepoTags: options.repoTags ?? [state.image.tag] }]), stderr: '', error: null };
    }
    if (args[0] === 'image' && args[1] === 'rm') {
      if (args[2] !== state.image.tag) return { status: 1, stdout: '', stderr: 'No such image', error: null };
      if (options.imageRmFails) return { status: 1, stdout: '', stderr: 'image in use', error: null };
      state.image.present = false;
      return { status: 0, stdout: 'Deleted: ' + state.image.id + '\n', stderr: '', error: null };
    }
    return { status: 1, stdout: '', stderr: 'unexpected fake docker command: ' + args.join(' '), error: null };
  };
  return { docker, calls, state };
}

const OWN_DEBUG = DEBUG_ID;
const TEARDOWN_BASE = { runId: OWN_DEBUG, containerName: 'mira-verify-' + OWN_DEBUG + '-web', imageTag: 'mira-verify-' + OWN_DEBUG.toLowerCase() + '-node24:local', imageId: 'sha256:deadbeef', containerAttempted: true, imageAttempted: true };

test('teardownDebug removes only its own labelled debug container then its own built image', () => {
  const fake = fakeDocker();
  const result = teardownDebug({ ...TEARDOWN_BASE, docker: fake.docker });
  assert.equal(result.ok, true);
  assert.equal(result.container.removed, true);
  assert.equal(result.image.removed, true);
  assert.equal(fake.state.container.present, false);
  assert.equal(fake.state.image.present, false);
  assert.deepEqual(fake.calls.map((args) => args.slice(0, 3).join(' ')), [
    'container inspect mira-verify-' + OWN_DEBUG + '-web',
    'rm -f mira-verify-' + OWN_DEBUG + '-web',
    'image inspect ' + TEARDOWN_BASE.imageTag,
    'image rm ' + TEARDOWN_BASE.imageTag,
  ]);
});

test('teardownDebug refuses foreign names/labels and never removes unrelated resources', () => {
  const wrongLabels = fakeDocker({ containerLabels: { 'mira.verify.owned': 'true', 'mira.verify.run-id': '20260101T000000-deadbeef' } });
  const result = teardownDebug({ ...TEARDOWN_BASE, docker: wrongLabels.docker });
  assert.equal(result.ok, false);
  assert.equal(result.container.removed, false);
  assert.match(result.container.reason, /ownership|name/);
  assert.equal(wrongLabels.calls.some((args) => args[0] === 'rm'), false);
  assert.equal(result.image.reason, 'skipped: debug container was not verified removed');
  assert.equal(wrongLabels.calls.some((args) => args[0] === 'image'), false);
  assert.equal(wrongLabels.state.container.present, true);
  assert.equal(wrongLabels.state.image.present, true);

  const wrongName = fakeDocker({ containerName: '/hindsight' });
  const wrongNameResult = teardownDebug({ ...TEARDOWN_BASE, docker: wrongName.docker });
  assert.equal(wrongNameResult.ok, false);
  assert.equal(wrongNameResult.container.removed, false);
  assert.equal(wrongName.calls.some((args) => args[0] === 'rm'), false);

  const foreignImage = fakeDocker({ imageLabels: { 'mira.verify.owned': 'true', 'mira.verify.run-id': 'someone-else' } });
  const foreignResult = teardownDebug({ ...TEARDOWN_BASE, docker: foreignImage.docker });
  assert.equal(foreignResult.ok, false);
  assert.equal(foreignResult.container.removed, true);
  assert.equal(foreignResult.image.removed, false);
  assert.match(foreignResult.image.reason, /ownership|id\/tag/);
  assert.equal(foreignImage.state.image.present, true);

  const wrongImageId = fakeDocker({ imageId: 'sha256:different' });
  const wrongIdResult = teardownDebug({ ...TEARDOWN_BASE, docker: wrongImageId.docker });
  assert.equal(wrongIdResult.ok, false);
  assert.equal(wrongIdResult.image.removed, false);

  const wrongTag = fakeDocker({ repoTags: ['someone-else:latest'] });
  const wrongTagResult = teardownDebug({ ...TEARDOWN_BASE, docker: wrongTag.docker });
  assert.equal(wrongTagResult.ok, false);
  assert.equal(wrongTagResult.image.removed, false);
});

test('teardownDebug fails closed on inspect/rm errors and skips image removal while the container remains', () => {
  const rmFails = fakeDocker({ rmFails: true });
  const rmResult = teardownDebug({ ...TEARDOWN_BASE, docker: rmFails.docker });
  assert.equal(rmResult.ok, false);
  assert.equal(rmResult.container.removed, false);
  assert.equal(rmResult.image.reason, 'skipped: debug container was not verified removed');
  assert.equal(rmFails.calls.some((args) => args[0] === 'image' || args[0] === 'rmi'), false);
  assert.equal(rmFails.state.image.present, true);

  for (const options of [{ inspectContainerError: true }, { inspectContainerThrow: true }]) {
    const fake = fakeDocker(options);
    const result = teardownDebug({ ...TEARDOWN_BASE, docker: fake.docker });
    assert.equal(result.ok, false);
    assert.equal(result.container.removed, false);
    assert.equal(fake.calls.some((args) => args[0] === 'rm' || args[0] === 'image'), false);
  }

  const imageRmFails = fakeDocker({ imageRmFails: true });
  const imageResult = teardownDebug({ ...TEARDOWN_BASE, docker: imageRmFails.docker });
  assert.equal(imageResult.ok, false);
  assert.equal(imageResult.container.removed, true);
  assert.equal(imageResult.image.removed, false);
  assert.match(imageResult.image.reason, /rm failed/);
});

test('teardownDebug handles absent resources and does nothing for an unattempted run', () => {
  const absent = fakeDocker();
  absent.state.container.present = false;
  absent.state.image.present = false;
  const absentResult = teardownDebug({ ...TEARDOWN_BASE, docker: absent.docker });
  assert.equal(absentResult.ok, true);
  assert.equal(absentResult.container.removed, false);
  assert.equal(absentResult.container.reason, 'not-created');
  assert.equal(absentResult.image.removed, false);
  assert.equal(absentResult.image.reason, 'not-created');
  assert.equal(absent.calls.some((args) => args[0] === 'rm' || args[0] === 'image' && args[1] === 'rm'), false);

  // Build failed before creating any image, run never attempted: container absent is fine.
  const noContainer = fakeDocker();
  noContainer.state.container.present = false;
  const onlyImage = teardownDebug({ ...TEARDOWN_BASE, containerAttempted: false, imageAttempted: true, docker: noContainer.docker });
  assert.equal(onlyImage.ok, true);
  assert.equal(onlyImage.container.attempted, false);
  assert.equal(onlyImage.container.removed, false);
  assert.equal(onlyImage.image.removed, true);
  assert.equal(noContainer.calls.some((args) => args[0] === 'container' || args[0] === 'rm'), false);

  const none = fakeDocker();
  const noneResult = teardownDebug({ runId: OWN_DEBUG, containerName: TEARDOWN_BASE.containerName, imageTag: TEARDOWN_BASE.imageTag, containerAttempted: false, imageAttempted: false, docker: none.docker });
  assert.equal(noneResult.ok, true);
  assert.equal(none.calls.length, 0);
});
