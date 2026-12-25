// Local deterministic Claude Code / Codex CLI stub for the ticket #14 external-runner lane.
// It lives only inside the isolated verification container: /verify/bin/{claude,codex} are
// tiny shell wrappers that exec this file with the provider name as argv[2].
// Nothing here talks to a real CLI, account, network or model.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const VERIFY_DIR = '/verify';
const CONTROL_DIR = path.join(VERIFY_DIR, 'control');
const CONTROL_PATH = path.join(CONTROL_DIR, 'external-stub.json');
const STATE_PATH = path.join(CONTROL_DIR, 'external-stub-state.json');
const RELEASE_PATH = path.join(CONTROL_DIR, 'external-release.json');
const LOG_PATH = path.join(VERIFY_DIR, 'logs', 'external-cli-stub.jsonl');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const provider = process.argv[2] === 'codex' ? 'codex' : 'claude';
const argv = process.argv.slice(3);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function log(record) {
  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  fs.appendFileSync(LOG_PATH, JSON.stringify(record) + '\n');
}
function emit(line) { fs.writeSync(1, JSON.stringify(line) + '\n'); }

const control = readJson(CONTROL_PATH, {});
const configured = control[provider] ?? ['ok'];
const entries = Array.isArray(configured) ? configured : [configured];
const state = readJson(STATE_PATH, {});
const invocation = (Number(state[provider]) || 0) + 1;
const raw = entries[Math.min(invocation - 1, entries.length - 1)] ?? 'ok';
const entry = typeof raw === 'string' ? { mode: raw } : raw;
const mode = String(entry.mode ?? 'ok');
const finalText = typeof entry.final === 'string' && entry.final ? entry.final : `外部 CLI stub 输出（${provider} #${invocation}）`;
const record = {
  at: new Date().toISOString(), provider, invocation, mode, pid: process.pid,
  argv, cwd: process.cwd(), prompt: '',
  execPath: process.execPath, script: process.argv[1],
  env: { HOME: process.env.HOME ?? null, TMPDIR: process.env.TMPDIR ?? null, PATH: process.env.PATH ?? null, USER: process.env.USER ?? null },
};

// A real outside CLI reads the task's inbox through the project's MCP bridge before it reports. The stub finds that
// bridge the same way the CLI would (Claude's --mcp-config file, Codex's -c mcp_servers.mira-project.args), calls
// inbox_read once, and keeps the text: that is what acks the inbox, so a later Web restart does not re-wake the task.
function mcpTarget() {
  if (provider === 'claude') {
    const i = argv.indexOf('--mcp-config');
    if (i < 0) return null;
    try {
      const server = JSON.parse(fs.readFileSync(argv[i + 1], 'utf8'))?.mcpServers?.['mira-project'];
      return server && Array.isArray(server.args) ? { command: server.command || process.execPath, args: server.args } : null;
    } catch { return null; }
  }
  const hit = argv.find((a) => typeof a === 'string' && a.startsWith('mcp_servers.mira-project.args='));
  if (!hit) return null;
  try {
    const [mcpPath, socketPath] = JSON.parse(hit.slice('mcp_servers.mira-project.args='.length));
    return { command: process.execPath, args: [mcpPath, socketPath] };
  } catch { return null; }
}

function readInbox() {
  return new Promise((resolve, reject) => {
    const target = mcpTarget();
    if (!target) { reject(new Error('mcp target not found in argv')); return; }
    const child = spawn(target.command, target.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    const pending = new Map();
    const rpc = (id, method, params) => new Promise((res) => { pending.set(id, res); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('inbox_read timed out')); }, 20000);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        try { const msg = JSON.parse(line); const done = pending.get(msg.id); if (done) { pending.delete(msg.id); done(msg); } } catch {}
      }
    });
    (async () => {
      await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mira-external-cli-stub', version: '1.0.0' } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const reply = await rpc(2, 'tools/call', { name: 'inbox_read', arguments: {} });
      clearTimeout(timer);
      try { child.stdin.end(); child.kill(); } catch {}
      const result = reply?.result;
      if (!result || result.isError) { reject(new Error(result?.content?.[0]?.text || reply?.error?.message || 'inbox_read failed')); return; }
      resolve(String(result.content?.[0]?.text ?? ''));
    })().catch((error) => { clearTimeout(timer); try { child.kill(); } catch {} reject(error); });
  });
}

function commit() {  state[provider] = invocation;
  fs.writeFileSync(STATE_PATH, JSON.stringify(state) + '\n');
}

function fail(message, code) {
  record.exit = code;
  record.stderr = message;
  log(record);
  commit();
  fs.writeSync(2, message);
  process.exit(code);
}

async function claude() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const first = await Promise.race([
    new Promise((resolve) => rl.once('line', resolve)),
    sleep(15000).then(() => null),
  ]);
  rl.close();
  if (first) {
    try { record.prompt = JSON.parse(first)?.message?.content?.map((b) => b.text ?? '').join('') ?? ''; } catch { record.prompt = String(first); }
  }
  const sessionId = typeof entry.session === 'string' && entry.session ? entry.session : 'stub-claude-session-1';
  // argv is logged for signed-out and failing turns too: it proves whether the CLI was asked to resume a session.
  // A signed-out CLI emits nothing; a failing turn still starts like the real CLI (one init event names the session,
  // then the process dies nonzero), so the product does not silently re-open it as a fresh session.
  record.resume = argv.includes('--resume');
  record.resumeId = argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] ?? null : null;
  if (mode === 'signed_out') fail('Not logged in. Please run claude login to authenticate.\n', 1);
  if (mode === 'fail') {
    record.sessionId = sessionId;
    emit({ type: 'system', subtype: 'init', session_id: sessionId });
    fail('stub cli failed: simulated backend error\n', 3);
  }
  if (!record.prompt) fail('stub cli received no prompt on stdin\n', 2);
  record.sessionId = sessionId;
  emit({ type: 'system', subtype: 'init', session_id: sessionId });
  emit({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'tool_use', id: `toolu_stub_${invocation}`, name: 'Bash', input: { command: 'echo stub' } }] } });
  try { record.inbox = await readInbox(); } catch (error) { fail(`stub cli inbox_read failed: ${error?.message ?? error}\n`, 6); }
  if (mode === 'hold') {
    record.hold = true;
    log(record);
    commit();
    const token = String(entry.release ?? 'release-1');
    const deadline = Date.now() + 150000;
    let released = false;
    while (Date.now() < deadline) {
      try { if (fs.readFileSync(RELEASE_PATH, 'utf8').trim() === token) { released = true; break; } } catch {}
      await sleep(80);
    }
    if (!released) fail('stub cli hold timed out waiting for release\n', 4);
    log({ at: new Date().toISOString(), provider, invocation, phase: 'released', release: token });
  } else {
    log(record);
    commit();
  }
  emit({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text: finalText }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result: finalText, session_id: sessionId });
  process.exit(0);
}

async function codex() {
  record.prompt = argv[argv.length - 1] ?? '';
  const threadId = typeof entry.session === 'string' && entry.session ? entry.session : 'stub-codex-thread-1';
  record.resume = argv[1] === 'resume' || argv.includes('resume');
  record.resumeId = argv[1] === 'resume' ? argv[2] ?? null : null;
  if (mode === 'signed_out') fail('Not logged in. Run codex login to authenticate.\n', 1);
  record.sessionId = threadId;
  if (mode === 'fail') {
    emit({ type: 'thread.started', thread_id: threadId });
    fail('stub cli failed: simulated backend error\n', 3);
  }
  try { record.inbox = await readInbox(); } catch (error) { fail(`stub cli inbox_read failed: ${error?.message ?? error}\n`, 6); }
  log(record);
  commit();
  emit({ type: 'thread.started', thread_id: threadId });
  emit({ type: 'turn.started' });
  emit({ type: 'item.completed', item: { id: `item_${invocation}_1`, item_type: 'command_execution', command: 'echo stub', status: 'completed' } });
  emit({ type: 'item.completed', item: { id: `item_${invocation}_2`, item_type: 'agentMessage', text: finalText } });
  emit({ type: 'turn.completed', usage: {} });
  process.exit(0);
}

if (provider === 'codex') codex().catch((error) => fail(`stub cli crashed: ${error?.stack ?? error}\n`, 5));
else claude().catch((error) => fail(`stub cli crashed: ${error?.stack ?? error}\n`, 5));
