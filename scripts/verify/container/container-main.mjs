// PID 1 inside the verification container. Starts the local deterministic model
// stub, waits for the host to finish preparing the run (npm install + runtime
// facts), then launches the real DSH Web server on the container's bridge IP.
// Everything it writes lives under /verify; the root filesystem is read-only.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startStub, STUB_MODEL_ID } from './stub-model.mjs';
import { startMockGitlab, MOCK_GITLAB_PORT } from './mock-gitlab.mjs';
import { startConnectorMock, ensureConnectorPrivateFiles } from './connector-mock.mjs';
import { REQUIRED_CONTAINER_ENV, STUB_PORT, VERIFY_DIR, WEB_CONTAINER_PORT, inContainerProblems } from '../lib/safety.mjs';

const logsDir = path.join(VERIFY_DIR, 'logs');
fs.mkdirSync(logsDir, { recursive: true });
const mainLogPath = path.join(logsDir, 'container-main.log');
function log(message) {
  const line = `[${new Date().toISOString()}] [container] ${message}`;
  fs.appendFileSync(mainLogPath, line + '\n');
  process.stdout.write(line + '\n');
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function mountinfo() {
  try { return fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return ''; }
}
function containerIpv4() {
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const info of infos ?? []) if (info.family === 'IPv4' && !info.internal) return info.address;
  }
  return null;
}
function fail(message) {
  log(`FATAL ${message}`);
  process.exitCode = 1;
  return 1;
}

try {
  const mounts = mountinfo();
  fs.writeFileSync(path.join(logsDir, 'container-mountinfo.txt'), mounts);
  const isolatedEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (/^(DSH_HOME|TMPDIR|npm_config_cache|HOME|XDG_|MIRA_STUB_API_KEY|DSH_TELEMETRY_MODE)/i.test(key)) isolatedEnv[key] = value;
  fs.writeFileSync(path.join(logsDir, 'container-env-isolation.json'), JSON.stringify({ uid: process.getuid?.(), gid: process.getgid?.(), node: process.version, env: isolatedEnv }, null, 2) + '\n');
  const problems = inContainerProblems({ uid: process.getuid?.(), env: process.env, mountinfo: mounts });
  if (problems.length > 0) {
    log(`isolation self-check FAILED: ${problems.join('; ')}`);
    process.exit(1);
  }
  log(`isolation self-check OK uid=${process.getuid?.()} gid=${process.getgid?.()} node=${process.version} required=${Object.keys(REQUIRED_CONTAINER_ENV).length}`);

  // Ticket #11: background scenario control (success / invalid-json / http-500 / slow) lives in the control dir.
  const controlDir = path.join(VERIFY_DIR, 'control');
  fs.mkdirSync(controlDir, { recursive: true });
  // Ticket #14: local Claude Code / Codex CLI stubs. Only these wrappers are put in front of
  // the Web process PATH; they exec the deterministic stub inside /verify, never a real CLI.
  const binDir = path.join(VERIFY_DIR, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const cliStub = path.join(VERIFY_DIR, 'harness', 'container', 'external-cli-stub.mjs');
  const wrappers = {};
  for (const provider of ['claude', 'codex']) {
    const wrapper = path.join(binDir, provider);
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${cliStub}" ${provider} "$@"\n`);
    fs.chmodSync(wrapper, 0o755);
    wrappers[provider] = wrapper;
  }
  fs.writeFileSync(path.join(logsDir, 'external-cli-wrappers.json'), JSON.stringify({ node: process.execPath, stub: cliStub, wrappers, pathPrefix: binDir }, null, 2) + '\n');
  const stub = await startStub({ port: STUB_PORT, host: '127.0.0.1', logPath: path.join(logsDir, 'model-stub.log'), controlPath: path.join(controlDir, 'stub-scenario.json'), scriptPath: path.join(VERIFY_DIR, 'config', 'stub-script.json') });
  log(`model stub listening on 127.0.0.1:${stub.port} model=${STUB_MODEL_ID}`);
  // Ticket #13: local deterministic GitLab stub; only loopback inside this run's container.
  const mockGitlab = await startMockGitlab({ root: path.join(VERIFY_DIR, 'mock-gitlab'), token: process.env.GITLAB_TOKEN });
  log(`mock GitLab listening on 127.0.0.1:${mockGitlab.port} (expected ${MOCK_GITLAB_PORT}, local deterministic stub)`);
  // Ticket #12: connector settings/credentials are private files owned by this container uid (0700/0600).
  // The Feishu and mail mocks are local loopback services kept alive across DSH Web restarts.
  let connectorMock = null;
  // Ticket #16: the in-container mock device / mock computer. It is a child of PID 1 so it
  // survives DSH Web restarts exactly like a real device would, and never touches a host device.
  let mockT16 = null;
  const closeServices = async () => {
    try { mockT16?.kill('SIGTERM'); } catch {}
    try { await connectorMock?.close(); } catch {}
    try { await mockGitlab.close(); } catch {}
    try { await stub.close(); } catch {}
  };
  try {
    ensureConnectorPrivateFiles();
    connectorMock = await startConnectorMock({ controlPath: path.join(controlDir, 'connector-scenario.json'), logPath: path.join(logsDir, 'connector-mock.log') });
    log(`connector mock listening on 127.0.0.1:${connectorMock.ports.feishu} feishu, 127.0.0.1:${connectorMock.ports.mail} mail`);
  } catch (error) {
    await closeServices();
    process.exit(fail(`connector mock startup failed: ${error.stack ?? error}`));
  }
  // Ticket #16: local mock device credentials live only inside this run's /verify (0600, uid 1000).
  // The device gateway uses the regular product entrance; optional device bridges stay unconfigured.
  const t16DeviceId = process.env.MIRA_T16_DEVICE_ID || 'dev-t16-mock';
  const t16DeviceName = process.env.MIRA_T16_DEVICE_NAME || 'T16-MOCK 同步设备';
  const t16DeviceToken = 'mira-t16-mock-device-token-0001';
  const t16DevicePort = String(process.env.MIRA_DEVICE_PORT || '18199');
  const t16TokenFile = path.join(VERIFY_DIR, 'config', 'device-tokens.json');
  fs.mkdirSync(path.dirname(t16TokenFile), { recursive: true });
  fs.writeFileSync(t16TokenFile, JSON.stringify({ devices: [{ deviceId: t16DeviceId, name: t16DeviceName, tokenSha256: createHash('sha256').update(t16DeviceToken).digest('hex') }] }, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(t16TokenFile, 0o600);
  process.env.MIRA_DEVICE_TOKEN_FILE = t16TokenFile;
  process.env.MIRA_DEVICE_PORT = t16DevicePort;
  fs.writeFileSync(path.join(logsDir, 'device-token-file.json'), JSON.stringify({ path: t16TokenFile, mode: '0600', uid: process.getuid?.(), devices: [{ deviceId: t16DeviceId, name: t16DeviceName, tokenSha256: createHash('sha256').update(t16DeviceToken).digest('hex') }], optionalDeviceBridge: 'not-configured' }, null, 2) + '\n');
  const t16LogFd = fs.openSync(path.join(logsDir, 'mock-device-t16.log'), 'a');
  mockT16 = spawn(process.execPath, [path.join(VERIFY_DIR, 'harness', 'container', 'mock-device-t16.mjs')], {
    cwd: VERIFY_DIR,
    env: { ...process.env, MIRA_T16_GATEWAY: `http://127.0.0.1:${t16DevicePort}`, MIRA_T16_DEVICE_ID: t16DeviceId, MIRA_T16_DEVICE_NAME: t16DeviceName, MIRA_T16_DEVICE_TOKEN: t16DeviceToken, MIRA_T16_CONTROL_DIR: controlDir, MIRA_T16_MOCK_ROOT: path.join(VERIFY_DIR, 'mock-t16') },
    stdio: ['ignore', t16LogFd, t16LogFd],
  });
  mockT16.on('error', (error) => log(`mock-t16 spawn failed: ${error.stack ?? error}`));
  mockT16.on('exit', (code, signal) => log(`mock-t16 exited code=${code} signal=${signal}`));
  log(`mock device/computer supervisor child pid=${mockT16.pid}; device entrance port=${t16DevicePort}; token file=${t16TokenFile}`);

  // The host writes runtime.json only after it has inspected the container,
  // finished npm install and dumped the composed config.
  const runtimePath = path.join(VERIFY_DIR, 'runtime.json');
  const waitStarted = Date.now();
  while (!fs.existsSync(runtimePath)) {
    if (Date.now() - waitStarted > 45 * 60 * 1000) {
      await closeServices();
      process.exit(fail('timed out waiting for runtime.json'));
    }
    await sleep(250);
  }
  const runtime = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
  const hostPort = String(runtime.hostPort ?? '');
  if (!/^[0-9]+$/.test(hostPort) || Number(hostPort) <= 0) {
    await closeServices();
    process.exit(fail(`invalid host port in runtime.json: ${JSON.stringify(runtime.hostPort)}`));
  }
  const ip = containerIpv4();
  if (!ip) {
    await closeServices();
    process.exit(fail('no non-internal IPv4 interface found for the DSH Web listener'));
  }
  const dshEntry = path.join(VERIFY_DIR, 'install', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (!fs.existsSync(dshEntry)) {
    await closeServices();
    process.exit(fail(`DSH entry not found after install: ${dshEntry}`));
  }
  const origin = `http://127.0.0.1:${hostPort}`;
  const args = [
    dshEntry,
    '--profile', 'web',
    '--patch', path.join(VERIFY_DIR, 'config', 'verify.patch.yml'),
    '--host', ip,
    '--port', String(WEB_CONTAINER_PORT),
    '--no-open',
    '--public-url', origin + '/',
    '--trusted-host', `127.0.0.1:${hostPort}`,
  ];
  fs.writeFileSync(path.join(logsDir, 'dsh-command.txt'), JSON.stringify({ node: process.execPath, args, origin }, null, 2) + '\n');
  const webLog = fs.createWriteStream(path.join(logsDir, 'dsh-web.log'), { flags: 'a' });
  const requestPath = path.join(controlDir, 'restart-request.json');
  const statusPath = path.join(controlDir, 'restart-status.json');
  const writeStatus = (status) => {
    const tmp = statusPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ runId: runtime.runId ?? null, ...status }, null, 2) + '\n');
    fs.renameSync(tmp, statusPath);
  };
  let current = null;
  let restarting = false;
  // Ticket #8: host-selected, whitelisted runtime knobs carried across supervised restarts.
  const webEnv = {};
  const ENV_ALLOW = { MIRA_DIGEST_QUIET_MS: /^\d+$/, MIRA_DIGEST_MAX_MS: /^\d+$/ };
  const spawnWeb = (gen) => {
    log(`starting DSH Web generation=${gen}: node ${args.join(' ')} deviceEntrance=127.0.0.1:${t16DevicePort}`);
    // Ticket #14: the Web process (and every generation after a restart) sees /verify/bin first on PATH,
    // so Runtime.available() and the external runtime find the local CLI stubs.
    const child = spawn(process.execPath, args, { cwd: VERIFY_DIR, env: { ...process.env, ...webEnv, PATH: `${binDir}${process.env.PATH ? ':' + process.env.PATH : ''}` }, stdio: ['ignore', 'pipe', 'pipe'] });
    current = child;
    log(`DSH Web generation=${gen} spawned pid=${child.pid}`);
    child.stdout.on('data', (chunk) => { webLog.write(chunk); process.stdout.write(chunk); });
    child.stderr.on('data', (chunk) => { webLog.write(chunk); process.stderr.write(chunk); });
    child.on('error', (error) => { log(`failed to spawn DSH generation=${gen}: ${error.stack ?? error}`); });
    child.on('exit', async (code, signal) => {
      log(`DSH exited generation=${gen} pid=${child.pid} code=${code} signal=${signal}`);
      // A supervised restart owns this exit; the watcher below starts the next generation.
      if (stopping || restarting) return;
      await closeServices();
      webLog.end(() => process.exit(code ?? 1));
    });
    return child;
  };
  let stopping = false;
  spawnWeb(1);
  writeStatus({ generation: 1, state: 'started', oldPid: null, newPid: current.pid, oldExit: null });
  // Restart control: the host drops control/restart-request.json {generation}; PID 1
  // stops only its own DSH child and starts a fresh Web process on the same /verify data.
  // The model stub and this supervisor stay alive, so the restart is the Web process only.
  let handled = 0;
  setInterval(async () => {
    if (stopping || restarting) return;
    let request;
    try {
      if (!fs.existsSync(requestPath)) return;
      request = JSON.parse(fs.readFileSync(requestPath, 'utf8'));
    } catch { return; }
    const gen = Number(request.generation);
    if (!Number.isInteger(gen) || gen <= handled) return;
    handled = gen;
    if (request.env && typeof request.env === 'object') {
      for (const [key, value] of Object.entries(ENV_ALLOW)) {
        if (typeof request.env[key] === 'string' && value.test(request.env[key])) webEnv[key] = request.env[key];
      }
      log(`restart env overrides: ${JSON.stringify(webEnv)}`);
    }
    restarting = true;
    const old = current;
    const oldPid = old?.pid ?? null;
    writeStatus({ generation: gen, state: 'stopping', oldPid });
    log(`restart requested generation=${gen}; stopping DSH pid=${oldPid}`);
    try {
      let exitInfo = { code: old?.exitCode ?? null, signal: old?.signalCode ?? null };
      if (old && old.exitCode === null && old.signalCode === null) {
        exitInfo = await new Promise((resolve) => {
          let settled = false;
          const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
          const timer = setTimeout(() => { log(`DSH pid=${oldPid} did not exit after SIGTERM; sending SIGKILL`); try { old.kill('SIGKILL'); } catch {} }, 8000);
          old.once('exit', (code, signal) => finish({ code, signal }));
          try { old.kill('SIGTERM'); } catch { finish({ code: old.exitCode, signal: old.signalCode }); }
        });
      }
      if (stopping) return;
      const next = spawnWeb(gen);
      restarting = false;
      writeStatus({ generation: gen, state: 'started', oldPid, newPid: next.pid, oldExit: exitInfo });
      log(`restart complete generation=${gen}: old pid=${oldPid} exited code=${exitInfo.code} signal=${exitInfo.signal}; new pid=${next.pid}`);
    } catch (error) {
      restarting = false;
      writeStatus({ generation: gen, state: 'failed', oldPid, error: String(error?.stack ?? error) });
      log(`restart generation=${gen} FAILED: ${error.stack ?? error}`);
    }
  }, 200);
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    log(`received ${signal}; stopping DSH, model stub and mock GitLab`);
    try { current?.kill('SIGTERM'); } catch {}
    try { mockT16?.kill('SIGTERM'); } catch {}
    try { mockGitlab.close(); } catch {}
    setTimeout(() => { try { current?.kill('SIGKILL'); } catch {} process.exit(0); }, 8000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
} catch (error) {
  log(`FATAL ${error.stack ?? error}`);
  process.exit(1);
}
