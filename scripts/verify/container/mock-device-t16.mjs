// Ticket #16: in-container mock device + mock computer for the real isolated Web lane.
// Runs as uid 1000 inside the verify container (spawned by container-main). It only talks to the
// loopback device entrance (127.0.0.1:18199) and writes under /verify, never to a real host device.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { Link } from '../../plugin/computer/link.mjs';
import { Settings } from '../../plugin/computer/settings.mjs';

const VERIFY = '/verify';
const CONTROL = process.env.MIRA_T16_CONTROL_DIR || join(VERIFY, 'control');
const REQUEST = join(CONTROL, 't16-mock-request.json');
const RESPONSE = join(CONTROL, 't16-mock-response.json');
const GATEWAY = process.env.MIRA_T16_GATEWAY || 'http://127.0.0.1:18199';
const DEVICE_ID = process.env.MIRA_T16_DEVICE_ID || 'dev-t16-mock';
const DEVICE_NAME = process.env.MIRA_T16_DEVICE_NAME || 'T16-MOCK 同步设备';
const DEVICE_TOKEN = process.env.MIRA_T16_DEVICE_TOKEN || 'mira-t16-mock-device-token-0001';
const MOCK_ROOT = process.env.MIRA_T16_MOCK_ROOT || join(VERIFY, 'mock-t16');
const COMPUTER_NAME = process.env.MIRA_T16_COMPUTER_NAME || 'T16-MOCK 验收电脑';
const COMPUTER_REPLY = 'MIRA_T16_COMPUTER_REPLY 已在 T16-MOCK 电脑上完成任务。';
const TOOLS = join(VERIFY, 'plugin', 'computer', 'tools.mjs');

const log = (message, extra) => {
  const line = `[${new Date().toISOString()}] [mock-t16] ${message}` + (extra === undefined ? '' : ' ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)));
  console.log(line);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------ gateway client (loopback only)
async function gateway(path, { method = 'POST', body, token, headers = {}, timeoutMs = 30000 } = {}) {
  const bearer = token === undefined ? DEVICE_TOKEN : token;
  const response = await fetch(GATEWAY + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: response.status, ok: response.ok, body: json ?? text.slice(0, 4000) };
}

// ------------------------------------------------------------------ mock computer (real product Link, fake agent turn)
function toolClient(pipe, token) {
  const child = spawn(process.execPath, [TOOLS, pipe, token], { stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let nextId = 0;
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const waiter = waiting.get(message.id);
    if (!waiter) return;
    waiting.delete(message.id);
    if (message.error) waiter.reject(new Error(String(message.error.message ?? JSON.stringify(message.error))));
    else waiter.resolve(message.result);
  });
  child.stderr.on('data', (chunk) => log('computer tools stderr', String(chunk).slice(0, 400)));
  child.on('exit', (code) => { for (const waiter of waiting.values()) waiter.reject(new Error('computer tools exited ' + code)); waiting.clear(); });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return {
    rpc,
    call: async (name, args) => {
      const result = await rpc('tools/call', { name, arguments: args });
      return { error: result?.isError === true, text: String(result?.content?.[0]?.text ?? JSON.stringify(result)) };
    },
    end() { try { child.stdin.end(); } catch {} try { child.kill(); } catch {} },
  };
}

function mockComputerTurn({ runtime, pipe, token, report, resume, cwd }) {
  const done = (async () => {
    const tools = toolClient(pipe, token);
    try {
      await tools.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
      report({ t: 'session', id: resume ?? 't16-mock-agent-session-1' });
      report({ t: 'started' });
      log('computer run started', { runtime, cwd });
      const inbox = await tools.call('inbox_read', {});
      log('computer tool inbox_read', inbox.text.slice(0, 500));
      const posted = await tools.call('post_message', { text: COMPUTER_REPLY });
      log('computer tool post_message', posted.text.slice(0, 500));
      if (posted.error) return { ok: false, error: 'post_message failed: ' + posted.text.slice(0, 300) };
      return { ok: true, output: COMPUTER_REPLY };
    } catch (error) {
      log('computer turn error', String(error?.stack ?? error).slice(0, 1200));
      return { ok: false, error: String(error?.message ?? error) };
    } finally { tools.end(); }
  })();
  return { done, stop: (why) => log('computer turn stop requested', String(why)) };
}

let link = null;
let computer = null;

async function startComputer({ code, name = COMPUTER_NAME }) {
  if (link) return { alreadyRunning: true, ...computer };
  const paired = await gateway('/api/desktop/computer/pair', { token: '', body: { code, name, platform: 'linux' } });
  if (!paired.ok || !paired.body?.computerId || !paired.body?.key) throw new Error('computer pair failed HTTP ' + paired.status + ': ' + JSON.stringify(paired.body).slice(0, 300));
  const home = join(MOCK_ROOT, 'computer');
  const work = join(home, 'work');
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const settings = new Settings(home);
  settings.save({ base: GATEWAY, computerId: paired.body.computerId, name: paired.body.name ?? name, workspace: work });
  settings.setKey(paired.body.key);
  settings.addFolder(work, { label: 'T16-MOCK工作区', write: true });
  link = new Link(settings, {
    version: '0.16.0-t16-mock',
    detectAgents: async () => ({ codex: { version: '0.16.0-mock', models: ['t16-mock-model'] } }),
    turn: mockComputerTurn,
  });
  computer = { computerId: paired.body.computerId, name: paired.body.name ?? name, folderId: settings.value.folders[0]?.id ?? null };
  void link.start();
  log('mock computer paired and polling', { computerId: computer.computerId, name: computer.name });
  // Wait until the first poll has been accepted so the host sees it online immediately.
  for (let waited = 0; waited < 15000 && !link.online; waited += 100) await sleep(100);
  return { ...computer, online: link.online };
}

// ------------------------------------------------------------------ RPC loop over the control file
async function handle(request) {
  const { command, args = {} } = request;
  if (command === 'ping') {
    return { deviceId: DEVICE_ID, deviceName: DEVICE_NAME, gateway: GATEWAY, computer: computer ? { ...computer, online: Boolean(link?.online) } : null, tokenFile: Boolean(process.env.MIRA_DEVICE_TOKEN_FILE && existsSync(process.env.MIRA_DEVICE_TOKEN_FILE)) };
  }
  if (command === 'hello') {
    return await gateway('/api/desktop/observation/hello', { body: { deviceId: DEVICE_ID, name: DEVICE_NAME, report: { clientVersion: 't16-mock-device/1', localNow: Date.now(), queueEvents: 0, queueBytes: 0, captured: 0, filtered: 0, networkBytes: 0, ...(args.report ?? {}) } } });
  }
  if (command === 'chunk') return await gateway('/api/desktop/observation/chunk', { body: { revision: args.revision, data: args.data } });
  if (command === 'ingest') return await gateway('/api/desktop/observation/ingest', { body: { revision: args.revision, events: args.events } });
  if (command === 'shot-ask') return await gateway('/api/desktop/shot/ask', { body: { image: args.image, text: args.text, app: args.app, title: args.title }, timeoutMs: 45000 });
  if (command === 'shot-say') return await gateway('/api/desktop/shot/say', { body: { id: args.id, text: args.text, requestId: args.requestId, first: args.first !== false } });
  if (command === 'shot-reply') return await gateway('/api/desktop/shot/reply', { body: { id: args.id, messageId: args.messageId }, timeoutMs: 40000 });
  if (command === 'raw') return await gateway(args.path, { method: args.method ?? 'POST', body: typeof args.body === 'string' ? args.body : args.body, token: args.token, headers: args.headers ?? {}, timeoutMs: args.timeoutMs ?? 20000 });
  if (command === 'computer-start') return await startComputer(args);
  if (command === 'computer-status') return { paired: Boolean(computer), ...(computer ?? {}), online: Boolean(link?.online), runs: link ? Array.from(link.runs.keys()) : [] };
  throw new Error('unknown mock-t16 command: ' + String(command));
}

const writeResponse = (payload) => {
  const temp = RESPONSE + '.tmp';
  writeFileSync(temp, JSON.stringify(payload) + '\n', { mode: 0o600 });
  renameSync(temp, RESPONSE);
};

log('mock-t16 starting', { gateway: GATEWAY, deviceId: DEVICE_ID, name: DEVICE_NAME, mockRoot: MOCK_ROOT });
mkdirSync(MOCK_ROOT, { recursive: true, mode: 0o700 });
let lastId = null;
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { stopping = true; try { link?.stop?.(); } catch {} process.exit(0); });
while (!stopping) {
  await sleep(80);
  let request;
  try { request = JSON.parse(readFileSync(REQUEST, 'utf8')); } catch { continue; }
  if (!request || typeof request.id !== 'string' || request.id === lastId) continue;
  lastId = request.id;
  log('request', { id: request.id, command: request.command });
  try {
    const result = await handle(request);
    const ok = !(result && typeof result.status === 'number' && result.status >= 400);
    writeResponse({ id: request.id, ok, result, error: ok ? null : 'HTTP ' + result.status });
    log('response', { id: request.id, command: request.command, ok, status: result?.status ?? null });
  } catch (error) {
    log('error', { id: request.id, command: request.command, message: String(error?.message ?? error) });
    writeResponse({ id: request.id, ok: false, error: String(error?.message ?? error) });
  }
}
