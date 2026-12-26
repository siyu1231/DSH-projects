// Ticket #6 — task execution: a real DSH 0.3 worker session is woken by an inbox relay, runs under the
// project's serial rule, reports back and publishes what it wrote in its own worktree; state is shown in
// the real UI, survives a page refresh, and pending / running work survives a full supervised Web restart.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { settleShell, gotoProjectsIndex, clickTab } from './owner-scenario.mjs';

export const EXEC = {
  projectName: '执行验收项目',
  instructions: '票据 #6 执行验收：成员到岗、串行唤醒、交付与重启恢复',
  containerRepo: '/verify/t6-repo',
  workerName: '评审员',
  persona: '负责评审登录页的交互与可访问性，并把结论写成交付文件',
  taskTitle: '登录页评审交付',
  taskBrief: '评审登录页并产出交付文件',
  round1Text: 'MIRA_T6_ROUND1_TEXT 第一段完成：评审报告已写入 deliverables/report.md。',
  round2Reply: 'MIRA_T6_ROUND2_REPLY 第二段完成：已复核并更新交付摘要。',
  round3Text: 'MIRA_T6_ROUND3_TEXT 第三段完成：重启后已恢复并写入 deliverables/after-restart.md。',
  round34Text: 'MIRA_T6_ROUND34_TEXT 第三段与第四段都已完成：重启后恢复并写入 deliverables/after-restart.md。',
  round4Text: 'MIRA_T6_ROUND4_TEXT 第四段完成：追加要求已处理。',
  report: { path: 'deliverables/report.md', body: '# T6 report\n\n评审结论：登录页交互与可访问性通过。\n' },
  summary: { path: 'deliverables/summary.md', body: '# T6 summary\n\n第二段复核完成：已更新交付摘要。\n' },
  after: { path: 'deliverables/after-restart.md', body: '# T6 after restart\n\n重启后继续完成：第三段交付已写入。\n' },
};

const RELAYS = {
  1: '第一段：请开始评审登录页，并把报告写进交付文件。',
  2: '第二段：请复核并更新交付摘要，再用 post_message 回复。',
  3: '第三段：请写重启后的交付文件并回复。',
  4: '第四段：追加要求，重启后也要处理。',
};

// write1WaitMs must outlast trigger1 → worker running → UI refresh → trigger2 → relay2 committed (measured ~19s on a slow run); 50s leaves ample margin so relay2 is provably committed while round 1 is still in flight.
const T = { write1WaitMs: 50000, write2WaitMs: 3000, postWaitMs: 500, slowWriteMs: 25000, fastWriteMs: 350 };

// Leading sentence of DSH session-auto-resume's host-authored continuation request (CONTINUATION_TEXT in dsh-session-auto-resume/src/domain.ts).
const CONTINUATION_MARK = 'The Harness was restarted while you were working in this session.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
// Project events carry epoch-ms `at`; stub-model log entries carry ISO strings.
const atMs = (v) => typeof v === 'number' ? v : Date.parse(v);

export function readStubLog(logPath) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

function collectSessionDirs(rootDir) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      let files = []; try { files = fs.readdirSync(full, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name); } catch { /* unreadable */ }
      if (files.some((n) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(n) || n === 'session.lock' || n === 'session.jsonl')) out.push({ dir: full, name: ent.name, files });
      walk(full, depth + 1);
    }
  };
  walk(rootDir, 0);
  return out;
}

function sessionStoreInfo(dshHome, sessionId) {
  const rootSessions = path.join(dshHome, 'sessions');
  const dirs = collectSessionDirs(rootSessions);
  const target = dirs.find((d) => d.name === sessionId) || null;
  const targetFiles = target ? target.files.map((name) => { let size = 0; try { size = fs.statSync(path.join(target.dir, name)).size; } catch { /* gone */ } return { name, size }; }).sort((a, b) => a.name.localeCompare(b.name)) : [];
  const isData = (name) => /^session\.v\d+\.jsonl/.test(name) || name === 'session.jsonl';
  const targetBytes = targetFiles.filter((f) => isData(f.name)).reduce((sum, f) => sum + f.size, 0);
  return { dirCount: dirs.length, targetDir: target ? path.basename(target.dir) : null, targetFiles, targetBytes };
}

export function readEvents(dshHome, projectId) {
  const file = path.join(dshHome, 'mira-projects', projectId, 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

export async function callPage(page, fn, ...args) {
  return page.evaluate('(' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')');
}

export async function waitUntil(check, timeoutMs, description, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await check(); if (last) return last; } catch (error) { last = String(error && error.message ? error.message : error); }
    await sleep(intervalMs);
  }
  throw new Error('timed out after ' + timeoutMs + ' ms waiting for ' + description + ' (last: ' + JSON.stringify(last) + ')');
}

export async function serverSnapshot(auth, projectId) {
  const url = auth.origin + '/api/mira-projects/state' + (projectId ? '?project=' + encodeURIComponent(projectId) : '');
  const response = await fetch(url, { headers: { accept: 'application/json', cookie: auth.cookie }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('state API ' + url.split('?')[0] + ' returned HTTP ' + response.status);
  return response.json();
}

export async function waitPane(page, selector, timeoutMs, description) {
  return waitUntil(async () => {
    const ok = await callPage(page, (sel) => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
      return Boolean(pane && pane.querySelector(sel));
    }, selector);
    return ok ? selector : null;
  }, timeoutMs, description);
}

export async function paneErrors(page) {
  return callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
    if (!pane) return [];
    return Array.from(pane.querySelectorAll('.mp-error')).map((e) => String(e.innerText || '').trim()).filter(Boolean);
  });
}

async function rowInfo(page, taskId) {
  return callPage(page, (id) => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
    if (!pane) return null;
    const row = pane.querySelector('.mp4-trow[data-task-id="' + id + '"]');
    if (!row) return null;
    const svg = row.querySelector('svg.mp4-status');
    const nowEl = row.querySelector('.mp4-row-now');
    const grp = row.closest('.mp4-tgroup');
    const head = grp ? grp.querySelector('.mp4-tgroup-head') : null;
    const outs = Array.from(row.querySelectorAll('.mp4-trow-out')).map((b) => b.getAttribute('aria-label') || b.getAttribute('title') || '');
    return { id, label: svg ? svg.getAttribute('aria-label') : null, text: nowEl ? String(nowEl.innerText || '').replace(/\s+/g, ' ').trim() : '', state: row.getAttribute('data-state'), group: head ? String(head.innerText || '').replace(/\s+/g, ' ').trim() : '', outputs: outs };
  }, taskId);
}

async function installSampler(page) {
  const ok = await callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    window.__t6 = window.__t6 || { samples: [], timer: null };
    if (window.__t6.timer) clearInterval(window.__t6.timer);
    window.__t6.samples = [];
    window.__t6.timer = setInterval(() => {
      const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
      if (!pane) return;
      const now = Date.now();
      for (const row of pane.querySelectorAll('.mp4-trow[data-task-id]')) {
        const svg = row.querySelector('svg.mp4-status');
        const label = svg ? svg.getAttribute('aria-label') : null;
        const nowEl = row.querySelector('.mp4-row-now');
        const text = nowEl ? String(nowEl.innerText || '').replace(/\s+/g, ' ').trim() : '';
        const grp = row.closest('.mp4-tgroup');
        const head = grp ? String((grp.querySelector('.mp4-tgroup-head') || {}).innerText || '').replace(/\s+/g, ' ').trim() : '';
        const samples = window.__t6.samples;
        const last = samples[samples.length - 1];
        if (!last || last.id !== row.getAttribute('data-task-id') || last.label !== label || last.text !== text || last.head !== head) {
          samples.push({ t: now, id: row.getAttribute('data-task-id'), label, text, head, state: row.getAttribute('data-state') });
        }
      }
    }, 25);
    return true;
  });
  if (!ok) throw new Error('could not install state sampler');
}

async function takeSamples(page) {
  return callPage(page, () => (window.__t6 && Array.isArray(window.__t6.samples)) ? window.__t6.samples.slice() : []);
}

async function composerText(page) {
  return callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const el = Array.from(document.querySelectorAll('[data-composer-input]')).find(vis);
    return el ? String(el.innerText || el.value || '') : null;
  });
}

export async function sendCoordinatorMessage(page, ev, auth, stubLogPath, text) {
  const before = readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions').length;
  await waitUntil(async () => { const t = await composerText(page); return t !== null ? true : null; }, 20000, 'composer present');
  await page.click('[data-composer-input]');
  await page.type('[data-composer-input]', text);
  ev.data.interactions.push('ui:type:' + text);
  await sleep(300);
  const typed = await composerText(page);
  ev.check('composer.draftTyped.' + text, String(typed || '').includes(text), typed, text);
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  ev.data.interactions.push('ui:key:Enter:' + text);
  const submitted = await waitUntil(async () => {
    const t = await composerText(page);
    if (t !== null && !String(t).includes(text)) return true;
    const entries = readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions');
    return entries.length > before && entries.slice(before).some((e) => String(e.prompt && e.prompt.lastUserSnippet || '').includes(text)) ? true : null;
  }, 5000, 'composer submit').catch(() => false);
  if (!submitted) {
    try { await page.click('button[aria-label="发送消息"]'); ev.data.interactions.push('ui:click:send-button'); } catch { /* no button */ }
    await waitUntil(async () => { const t = await composerText(page); return t !== null && !String(t).includes(text) ? true : null; }, 8000, 'composer cleared after send button');
  }
  ev.check('composer.submitted.' + text, true, true, true);
}

export function prepareRepo(runDir, opts = {}) {
  const dirName = opts.dirName || 't6-repo';
  const repo = path.join(runDir, dirName);
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), opts.readme || '# T6 execution repository\n\nIsolated git repository for ticket #6.\n');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Mira Verify', GIT_AUTHOR_EMAIL: 'mira@local.invalid', GIT_COMMITTER_NAME: 'Mira Verify', GIT_COMMITTER_EMAIL: 'mira@local.invalid' };
  const git = (args) => { const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' }); if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout)); return r.stdout; };
  if (!fs.existsSync(path.join(repo, '.git'))) git(['init', '-q']);
  git(['add', '-A']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', opts.message || 'ticket #6 initial repository']);
  return repo;
}

function buildScript(threadId, mode) {
  const slowWriteMs = mode && mode.slowWriteMs !== undefined ? mode.slowWriteMs : T.slowWriteMs;
  const worker = { role: 'worker', threadId };
  // Scope coordinator rules to this project so replayed wakeups of other projects use the default stub reply.
  const coord = { role: 'coordinator', systemIncludes: EXEC.projectName };
  const rules = [];
  rules.push({ id: 'coord-digest', match: { ...coord, lastUserIncludes: '<mira-wake', calledToolsExclude: ['no_reply'] }, action: { type: 'tool_call', tool: 'no_reply', arguments: { reason: 'digest read' }, chunkDelayMs: 80 } });
  // After no_reply's tool result the coordinator's turn still asks the model once more; answer it plainly so the turn can end.
  rules.push({ id: 'coord-digest-done', match: { ...coord, calledTools: ['no_reply'] }, action: { type: 'final_text', text: '已读', chunkDelayMs: 0 } });
  for (const round of [1, 2, 3, 4]) {
    const token = 'MIRA_T6_TRIGGER_' + round;
    rules.push({ id: 'coord-' + round + '-call', match: { ...coord, lastUserIncludes: token, calledToolsExclude: ['message_thread'] }, action: { type: 'tool_call', tool: 'message_thread', arguments: { thread_id: threadId, text: RELAYS[round] }, chunkDelayMs: 80 } });
    rules.push({ id: 'coord-' + round + '-final', match: { ...coord, lastUserIncludes: token, calledTools: ['message_thread'], lastRole: 'tool' }, action: { type: 'final_text', text: '协调者已派发第' + round + '段。', chunkDelayMs: 30 } });
  }
  // Worker: woken -> inbox_read -> round-specific work. Tool results after the wake user message tell which round(s) this turn read.
  rules.push({ id: 'w1-wake', match: { ...worker, lastUserIncludes: '<mira-wake', calledToolsExclude: ['inbox_read'] }, action: { type: 'tool_call', tool: 'inbox_read', arguments: {}, chunkDelayMs: 60 } });
  // Round 1: write deliverables/report.md, then answer in plain assistant text (no platform tool).
  rules.push({ id: 'w2-report', match: { ...worker, calledTools: ['inbox_read'], calledToolsExclude: ['write', 'post_message'], toolResultIncludes: '第一段', toolResultExcludes: ['第二段', '第三段', '第四段'] }, action: { type: 'tool_call', tool: 'write', arguments: { file_path: EXEC.report.path, content: EXEC.report.body }, waitMs: T.write1WaitMs, chunkDelayMs: 100 } });
  rules.push({ id: 'w3-r1-text', match: { ...worker, calledTools: ['inbox_read', 'write'], calledToolsExclude: ['post_message'], toolResultIncludes: '第一段', toolResultExcludes: ['第二段', '第三段', '第四段'] }, action: { type: 'final_text', text: EXEC.round1Text, chunks: ['MIRA_T6_ROUND1_TEXT ', '第一段完成：评审报告已写入 ', 'deliverables/report.md。'], chunkDelayMs: 70 } });
  // Round 2: write summary, reply through post_message, then a trailing text that must NOT be mirrored a second time.
  rules.push({ id: 'w4-summary', match: { ...worker, calledTools: ['inbox_read'], calledToolsExclude: ['write', 'post_message'], toolResultIncludes: '第二段', toolResultExcludes: ['第三段', '第四段'] }, action: { type: 'tool_call', tool: 'write', arguments: { file_path: EXEC.summary.path, content: EXEC.summary.body }, waitMs: T.write2WaitMs, chunkDelayMs: 100 } });
  rules.push({ id: 'w5-reply', match: { ...worker, calledTools: ['inbox_read', 'write'], calledToolsExclude: ['post_message'], toolResultIncludes: '第二段', toolResultExcludes: ['第三段', '第四段'] }, action: { type: 'tool_call', tool: 'post_message', arguments: { text: EXEC.round2Reply }, waitMs: T.postWaitMs, chunkDelayMs: 60 } });
  rules.push({ id: 'w6-r2-done', match: { ...worker, calledTools: ['post_message'], toolResultIncludes: '第二段', toolResultExcludes: ['第三段', '第四段'] }, action: { type: 'final_text', text: 'MIRA_T6_ROUND2_DONE', waitMs: 80, chunkDelayMs: 0 } });
  // Round 4 alone (when round 3 was already acknowledged and round 4 is woken as the next serial round).
  rules.push({ id: 'w9-r4-only', match: { ...worker, calledTools: ['inbox_read'], calledToolsExclude: ['write', 'post_message'], toolResultIncludes: '第四段', toolResultExcludes: ['第三段'] }, action: { type: 'final_text', text: EXEC.round4Text, chunkDelayMs: 60 } });
  // Round 3 (or 3+4 together after a cut): slow write is interrupted by the supervised Web restart; resumed with the fast script.
  rules.push({ id: 'w7-after', match: { ...worker, calledTools: ['inbox_read'], calledToolsExclude: ['write', 'post_message'], toolResultIncludes: '第三段' }, action: { type: 'tool_call', tool: 'write', arguments: { file_path: EXEC.after.path, content: EXEC.after.body }, waitMs: slowWriteMs, chunkDelayMs: 100 } });
  rules.push({ id: 'w8-both', match: { ...worker, calledTools: ['inbox_read', 'write'], calledToolsExclude: ['post_message'], toolResultIncludes: ['第三段', '第四段'] }, action: { type: 'final_text', text: EXEC.round34Text, chunkDelayMs: 60 } });
  rules.push({ id: 'w8-r3', match: { ...worker, calledTools: ['inbox_read', 'write'], calledToolsExclude: ['post_message'], toolResultIncludes: '第三段', toolResultExcludes: ['第四段'] }, action: { type: 'final_text', text: EXEC.round3Text, chunkDelayMs: 60 } });
  // DSH host auto-resume (policy 'resume' after a settled host) continues the interrupted turn itself with a
  // host-authored continuation request instead of re-sending the wake. The member then finishes the same
  // work (write the round-3 deliverable, answer) without a second wake; the queued round 4 is read next.
  const cont = { ...worker, lastUserIncludes: CONTINUATION_MARK };
  rules.push({ id: 'w7-after', match: { ...cont, calledToolsExclude: ['write', 'post_message'] }, action: { type: 'tool_call', tool: 'write', arguments: { file_path: EXEC.after.path, content: EXEC.after.body }, waitMs: slowWriteMs, chunkDelayMs: 100 } });
  rules.push({ id: 'w9-r4-only', match: { ...cont, calledTools: ['write'], calledToolsExclude: ['post_message'], toolResultIncludes: '第四段', toolResultExcludes: ['第三段'] }, action: { type: 'final_text', text: EXEC.round4Text, chunkDelayMs: 60 } });
  rules.push({ id: 'w8-r3', match: { ...cont, calledTools: ['write'], calledToolsExclude: ['post_message'] }, action: { type: 'final_text', text: EXEC.round3Text, chunkDelayMs: 60 } });
  return { ticket: 6, generatedAt: new Date().toISOString(), slowWriteMs, rules };
}

const SCRIPT_RENAME_RETRY_MS = [50, 100, 200, 400, 800, 1000, 1000];

export function writeScript(scriptPath, script) {
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  const tmp = scriptPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(script, null, 2) + '\n');
  // The container reads this file through the Windows bind mount; a rename over a briefly open target can throw EPERM/EACCES/EBUSY. Keep tmp and retry the same atomic replace for a bounded time.
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(tmp, scriptPath); return; } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt >= SCRIPT_RENAME_RETRY_MS.length) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SCRIPT_RENAME_RETRY_MS[attempt]);
    }
  }
}

class Evidence {
  constructor(options) {
    this.evidenceDir = options.evidenceDir;
    this.data = {
      schema: 'mira.verify.task-execution/v1', startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      interactions: [], checks: [], phases: [], screenshots: {}, failure: null,
      projectId: null, taskId: null, workerId: null, project: {}, samples: [], probe: {},
    };
  }
  save() {
    this.data.checksPassed = this.data.checks.filter((c) => c.ok).length;
    this.data.checksTotal = this.data.checks.length;
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(this.evidenceDir, 'task-execution.json'), JSON.stringify(this.data, null, 2) + '\n');
  }
  check(name, condition, actual, expected) {
    const ok = Boolean(condition);
    this.data.checks.push({ name, ok, actual: actual === undefined ? null : actual, expected: expected === undefined ? null : expected });
    if (!ok) throw new Error('assertion failed: ' + name + ' (actual ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected) + ')');
    return ok;
  }
  phase(name, detail) {
    this.data.phases.push({ name, at: new Date().toISOString(), ...(detail || {}) });
  }
  async shot(page, name) {
    const rel = 'exec-' + name + '.png';
    await page.screenshot(path.join(this.evidenceDir, rel));
    this.data.screenshots[name] = rel;
    return rel;
  }
}

async function openProjectByName(page, name) {
  const point = await callPage(page, (wanted) => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const rows = Array.from(document.querySelectorAll('.mp4-index .mp4-prow')).filter(vis);
    const row = rows.find((r) => { const n = r.querySelector('.mp4-prow-name'); return (n ? String(n.innerText || '').trim() : String(r.innerText || '').trim()) === wanted; });
    if (!row) return null;
    row.scrollIntoView({ block: 'center' });
    const r = row.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, name);
  if (!point) throw new Error('project row not found: ' + name);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
  await page.waitFor("Boolean(document.querySelector('.mp4-tabpane') || document.querySelector('.mp4-frame'))", { timeoutMs: 30000, intervalMs: 200, description: 'project opens after clicking ' + name });
  await sleep(700);
}

export async function enterProjectTasks(page, actions, name) {
  await settleShell(page, actions);
  await gotoProjectsIndex(page, actions);
  await openProjectByName(page, name);
  await clickTab(page, '项目任务', actions);
  await waitPane(page, '.mp4-tgroups', 25000, '项目任务 task list');
}

export async function createProjectUi(page, ev, auth, actions, spec = EXEC) {
  await settleShell(page, actions);
  await gotoProjectsIndex(page, actions);
  await sleep(700);
  const hasCreateForm = await callPage(page, () => Boolean(document.querySelector('.mp4-index form.mp-create input[placeholder]')));
  if (!hasCreateForm) await page.click('.mp4-index-head button');
  await page.waitFor("document.querySelector('.mp4-index form.mp-create input[placeholder]') ? true : null", { timeoutMs: 10000, description: 'create project form' });
  await page.fill('.mp4-index form.mp-create input[placeholder]', spec.projectName);
  await page.fill('.mp4-index form.mp-create textarea', spec.instructions);
  await page.fill('.mp4-index form.mp-create input[placeholder*="~/Projects"]', spec.containerRepo);
  const iso = await callPage(page, () => {
    const label = Array.from(document.querySelectorAll('label')).find((l) => String(l.innerText || '').includes('每个任务用自己的工作副本'));
    if (!label) return { found: false };
    const input = label.querySelector('input[type="checkbox"]');
    return { found: true, checked: Boolean(input && input.checked) };
  });
  ev.check('project.isolatedOptionFound', iso.found, iso, { found: true });
  if (!iso.checked) { await page.clickNamed('每个任务用自己的工作副本', { selector: 'label', contains: true, timeoutMs: 8000 }); await sleep(300); }
  const projectId = await waitUntil(async () => {
    const snap = await serverSnapshot(auth, null);
    return ((snap.projects || []).find((p) => p.name === spec.projectName) || {}).id || null;
  }, 5000, 'project row in state API before creation').catch(() => null);
  ev.check('project.didNotExistBeforeCreate', projectId === null, projectId, null);
  await page.clickText('创建项目', { timeoutMs: 8000 });
  await waitUntil(async () => {
    const r = await callPage(page, () => {
      const errs = Array.from(document.querySelectorAll('.mp-error')).map((e) => String(e.innerText || '').trim()).filter(Boolean);
      if (errs.length > 0) return { error: errs.join('; ') };
      return (document.querySelector('.mp4-tabpane') || document.querySelector('.mp4-frame')) ? { ok: true } : null;
    });
    if (r && r.error) throw new Error('createProject: ' + r.error);
    return r && r.ok;
  }, 30000, 'project created in UI');
  await sleep(800);
  const id = await waitUntil(async () => {
    const snap = await serverSnapshot(auth, null);
    const hit = (snap.projects || []).find((p) => p.name === spec.projectName);
    return hit ? hit.id : null;
  }, 20000, 'created project in state API');
  ev.data.projectId = id;
  ev.data.interactions.push('ui:create-project:' + spec.projectName);
  return id;
}

export async function addWorkerUi(page, actions, name, persona, spec = EXEC) {
  await clickTab(page, '项目设置', actions);
  await waitPane(page, 'form.mp-project-settings', 20000, '项目设置 form');
  await waitUntil(async () => { const v = await callPage(page, () => { const el = document.querySelector('.mp4-tabpane form.mp-project-settings input[aria-label="项目名"]'); return el ? String(el.value || '') : null; }); return v === spec.projectName ? true : null; }, 10000, 'settings form keyed to project');
  const open = await callPage(page, () => { const d = document.querySelector('.mp4-tabpane form.mp-project-settings details.mp-workers-fold'); return Boolean(d && d.hasAttribute('open')); });
  if (!open) { await page.clickNamed('做事说明', { selector: '.mp4-tabpane form.mp-project-settings details.mp-workers-fold > summary', contains: true, timeoutMs: 8000 }); await sleep(350); }
  await page.clickText('+ 添加做事说明', { timeoutMs: 8000 });
  await sleep(500);
  const base = '.mp4-tabpane form.mp-project-settings details.mp-workers-fold > fieldset.mp-member-settings[data-member-id="new"]:nth-last-of-type(1)';
  await page.fill(base + ' input', name);
  await page.fill(base + ' textarea', persona);
  actions.push('ui:add-worker:' + name);
  await page.clickText('保存项目设置', { timeoutMs: 8000 });
  await waitUntil(async () => {
    const r = await callPage(page, () => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
      const errs = pane ? Array.from(pane.querySelectorAll('.mp-error')).map((e) => String(e.innerText || '').trim()).filter(Boolean) : [];
      const form = pane ? pane.querySelector('form.mp-project-settings') : null;
      if (errs.length > 0) return { error: errs.join('; ') };
      return form ? null : { ok: true };
    });
    if (r && r.error) throw new Error('save settings: ' + r.error);
    return r && r.ok;
  }, 20000, 'project settings saved and closed');
  await sleep(900);
  await waitUntil(async () => callPage(page, () => Boolean(document.querySelector('[data-dockkit-tab], [data-sidebar-right-guide]'))), 15000, 'dock tabs after saving settings');
  await clickTab(page, '项目任务', actions);
  await waitPane(page, '.mp4-tgroups', 25000, '项目任务 list after saving settings');
}

export async function createTaskUi(page, actions, title, brief, workerName) {
  // Opening the task form is local UI state on a freshly shown pane. A real CDP click can land on the
  // button as the dock/pane rerenders, leaving the old button's click unapplied. Retry a fresh visible
  // click only while the button is still there; filling and creating the task remain strictly required.
  let attempts = 0;
  let opened = false;
  for (let n = 1; n <= 3; n += 1) {
    const button = await callPage(page, () => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
      const el = pane ? Array.from(pane.querySelectorAll('button')).find((b) => vis(b) && !b.disabled && String(b.innerText || '').trim() === '新建任务') : null;
      return el ? true : null;
    });
    if (!button) break;
    await page.clickText('新建任务', { timeoutMs: 8000 });
    attempts += 1;
    if (n > 1) actions.push('ui:retry:open-new-task:' + n);
    try {
      await waitPane(page, 'form[aria-label="新建任务"]', 3500, '新建任务 form');
      opened = true;
      break;
    } catch (error) {
      if (n === 3) throw error;
    }
  }
  if (!opened) await waitPane(page, 'form[aria-label="新建任务"]', 15000, '新建任务 form');
  await page.fill('.mp4-tabpane form[aria-label="新建任务"] [aria-label="新任务标题"]', title);
  await page.fill('.mp4-tabpane form[aria-label="新建任务"] [aria-label="新任务说明"]', brief);
  await page.selectOption('[aria-label="新任务优先级"]', 'P1');
  await page.selectOption('[aria-label="新任务负责人"]', workerName);
  await page.clickText('创建任务', { timeoutMs: 8000 });
  actions.push('ui:create-task:' + title);
  await waitUntil(async () => {
    const r = await callPage(page, () => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
      const errs = pane ? Array.from(pane.querySelectorAll('.mp-error')).map((e) => String(e.innerText || '').trim()).filter(Boolean) : [];
      const form = pane ? pane.querySelector('form[aria-label="新建任务"]') : null;
      const row = pane ? pane.querySelector('.mp4-trow') : null;
      if (errs.length > 0) return { error: errs.join('; ') };
      return row && !form ? { ok: true } : null;
    });
    if (r && r.error) throw new Error('createTask: ' + r.error);
    return r && r.ok;
  }, 20000, 'task created in UI');
  return attempts;
}

export async function openTaskDetail(page, taskId) {
  await page.click('.mp4-trow[data-task-id="' + taskId + '"] button.mp4-row');
  await waitPane(page, '.mp4-task-manage', 20000, '任务详情');
  await sleep(700);
}

async function taskDetail(page) {
  return callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
    if (!pane) return null;
    const files = Array.from(pane.querySelectorAll('.mp4-dfile')).map((d) => ({ text: String(d.innerText || '').replace(/\s+/g, ' ').trim(), buttons: Array.from(d.querySelectorAll('button,a')).map((b) => b.getAttribute('aria-label') || ''), preview: d.querySelector('.mp4-dfile-preview') ? String(d.querySelector('.mp4-dfile-preview').innerText || '').trim() : null }));
    const lines = Array.from(pane.querySelectorAll('ol.mp4-tline li')).map((li) => String(li.innerText || '').replace(/\s+/g, ' ').trim());
    const more = pane.querySelector('button.mp4-tline-more');
    const now = pane.querySelector('p.mp4-now');
    return { files, lines, more: more ? String(more.innerText || '').trim() : null, now: now ? String(now.innerText || '').trim() : null, text: String(pane.innerText || '').slice(0, 6000) };
  });
}

async function clickButtonByAria(page, prefix, includes) {
  const point = await callPage(page, (pre, inc) => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
    if (!pane) return null;
    const btn = Array.from(pane.querySelectorAll('button')).find((b) => { const a = b.getAttribute('aria-label') || ''; return vis(b) && a.startsWith(pre) && a.includes(inc); });
    if (!btn) return null;
    btn.scrollIntoView({ block: 'center' });
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, prefix, includes);
  if (!point) throw new Error('aria button not found: ' + prefix + ' ' + includes);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
}

async function backToList(page, actions) {
  // With a real session the task opens in the native session view; return to the project's task list through the index.
  await enterProjectTasks(page, actions, EXEC.projectName);
}

async function fetchFileBytes(auth, projectId, fileId) {
  const url = auth.origin + '/api/mira-projects/file?projectId=' + encodeURIComponent(projectId) + '&fileId=' + encodeURIComponent(fileId);
  const res = await fetch(url, { headers: { cookie: auth.cookie }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error('file API returned HTTP ' + res.status + ' for ' + url);
  return Buffer.from(await res.arrayBuffer()).toString('utf8');
}

function fileSummary(snap, projectId) {
  return (snap.project.files || []).map((f) => ({ id: f.id, path: f.path, sha256: f.sha256, size: f.size, revision: f.revision, byThread: f.by ? f.by.threadId : null, byKey: f.by ? f.by.key : null }));
}

function cardSummary(snap, threadId) {
  const t = (snap.project.threads || []).find((x) => x.id === threadId);
  if (!t) return null;
  return {
    id: t.id, title: t.title, status: t.status, state: t.state, assignee: t.assignee, assigneeName: t.assigneeName,
    sessionId: t.sessionId, dshSessionId: t.dshSessionId, workspace: t.workspace ? { status: t.workspace.status, mode: t.workspace.mode, cwd: t.workspace.cwd, path: t.workspace.path, branch: t.workspace.branch, baseCommit: t.workspace.baseCommit } : null,
    experience: t.experience || null, lastTurn: t.lastTurn || null, attachments: t.attachments || [],
    timeline: (t.timeline || []).map((x) => ({ kind: x.kind, authorKind: x.author ? x.author.kind : null, authorId: x.author ? x.author.id : null, text: x.text ? String(x.text).slice(0, 300) : null, from: x.from || null })),
  };
}

function workerEntries(entries, threadId) {
  return entries.filter((e) => e.event === 'chat.completions' && e.prompt && e.prompt.roleKind === 'worker' && (!threadId || e.prompt.workerThreadId === threadId));
}

export async function runExecution(page, options) {
  const ev = new Evidence(options);
  const actions = ev.data.interactions;
  const auth = { origin: options.origin, cookie: options.cookie };
  const stubLogPath = options.stubLogPath;
  const dshHome = options.dshHome;
  const scriptPath = options.scriptPath;
  const actionsRef = actions;
  const entriesFrom = () => readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions');
  const endsFrom = () => readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions.end');
  const endOf = (requestId) => endsFrom().find((e) => e.requestId === requestId) || null;

  let samples = [];
  const collectSamples = async () => { try { samples = samples.concat(await takeSamples(page)); } catch { /* navigated away */ } };

  try {
    // ---------- 0. host-side isolated git repository + real UI: project, member, task ----------
    prepareRepo(options.runDir);
    ev.phase('setup');
    ev.data.projectId = await createProjectUi(page, ev, auth, actionsRef);
    const projectId = ev.data.projectId;
    ev.data.interactions.push('ui:project-created');
    await addWorkerUi(page, actionsRef, EXEC.workerName, EXEC.persona);
    ev.data.taskCreateOpenAttempts = await createTaskUi(page, actionsRef, EXEC.taskTitle, EXEC.taskBrief, EXEC.workerName);
    await sleep(500);

    let snap = await serverSnapshot(auth, projectId);
    const project = snap.project;
    const thread = (project.threads || []).find((t) => t.title === EXEC.taskTitle);
    const worker = (project.members || []).find((m) => m.name === EXEC.workerName && m.role === 'worker');
    ev.check('project.createdWithWorktreeWorkspace', project.workspace && project.workspace.mode === 'worktree' && String(project.workspace.repository || '').includes('t6-repo'), project.workspace, { mode: 'worktree', repositoryIncludes: 't6-repo' });
    ev.check('project.memberCreated', Boolean(worker), project.members, EXEC.workerName);
    ev.check('project.taskAssignedToMember', Boolean(thread) && thread.assignee === worker.id, thread ? { id: thread.id, assignee: thread.assignee, title: thread.title } : null, worker.id);
    const TA = thread.id;
    const workerId = worker.id;
    ev.data.taskId = TA;
    ev.data.workerId = workerId;
    await sleep(400);
    const initialInfo = await rowInfo(page, TA);
    ev.check('ui.initialTaskIdle', Boolean(initialInfo) && initialInfo.label === '空闲', initialInfo, { label: '空闲' });
    ev.check('api.initialTaskIdle', thread.status === 'idle' && thread.experience && thread.experience.execution && thread.experience.execution.phase === 'idle', { status: thread.status, execution: thread.experience && thread.experience.execution }, { status: 'idle', phase: 'idle' });

    const coordBefore = project.coordinator || {};
    const coordSid = coordBefore.sessionId || null;
    ev.check('project.coordinatorSessionBound', Boolean(coordSid), coordSid, 'session id');
    ev.check('project.coordinatorNotWorker', coordSid !== (thread.sessionId || null), { coordSid, workerSession: thread.sessionId || null }, 'different sessions');

    writeScript(scriptPath, buildScript(TA, { slowWriteMs: T.slowWriteMs }));
    await installSampler(page);
    await ev.shot(page, '00-created');
    ev.data.project.initial = { projectId, workerId, threadId: TA, coordSid, workspace: project.workspace, member: { id: worker.id, name: worker.name, role: worker.role, persona: worker.persona }, thread: cardSummary(snap, TA) };
    ev.phase('created', { projectId, threadId: TA, coordSid });

    // ---------- 1. round 1: trigger -> coordinator relay -> worker session arrives and runs slowly ----------
    await sendCoordinatorMessage(page, ev, auth, stubLogPath, 'MIRA_T6_TRIGGER_1');
    ev.phase('trigger1-sent');
    const w2Entry = await waitUntil(async () => entriesFrom().find((e) => e.ruleId === 'w2-report') || null, 90000, 'worker round 1 write request (w2-report) at stub');
    // While the slow write request is held: real UI + API must both show running, worker must be a real 0.3 session.
    const runningNow = await waitUntil(async () => {
      const info = await rowInfo(page, TA);
      const s = await serverSnapshot(auth, projectId);
      const card = (s.project.threads || []).find((t) => t.id === TA);
      return info && card && info.label === '进行中' && card.status === 'running' && card.experience && card.experience.execution && card.experience.execution.active === true ? { info, card } : null;
    }, 20000, 'UI and API report running while worker is in the slow tool call');
    ev.check('ui.round1RunningLabel', runningNow.info.label === '进行中' && runningNow.info.group.includes('进行中'), runningNow.info, { label: '进行中' });
    ev.check('api.round1Running', runningNow.card.status === 'running' && runningNow.card.experience.execution.active === true && runningNow.card.experience.execution.phase === 'running', { status: runningNow.card.status, execution: runningNow.card.experience.execution }, { status: 'running', active: true });
    const workerSessionId = runningNow.card.sessionId;
    ev.check('session.workerBoundToRealDshSession', Boolean(workerSessionId) && workerSessionId !== coordSid, { workerSessionId, coordSid }, 'distinct session id');
    const sessionInfoRunning = sessionStoreInfo(dshHome, workerSessionId);
    ev.check('session.dshSessionFileExistsWhileRunning', sessionInfoRunning.targetDir === workerSessionId && sessionInfoRunning.targetBytes > 0, sessionInfoRunning, { targetDir: workerSessionId, targetBytes: '> 0' });
    const wsRunning = runningNow.card.workspace;
    // The API reports the container path (/verify/...); the host sees the same run dir under options.runDir.
    const wtHost = path.join(options.runDir, ...String(wsRunning && wsRunning.cwd || '').replace(/^\/verify\/?/, '').split('/'));
ev.check('workspace.worktreeReady', Boolean(wsRunning) && wsRunning.status === 'ready' && wsRunning.branch === 'codex/mira/' + projectId + '/' + TA && 'repository' in wsRunning && wsRunning.repository === EXEC.containerRepo && String(wsRunning.cwd || '').includes(['mira-projects', projectId, 'worktrees', TA].join('/')), wsRunning, { status: 'ready', branch: 'codex/mira/' + projectId + '/' + TA, repository: EXEC.containerRepo, cwdIncludes: ['mira-projects', projectId, 'worktrees', TA].join('/') });
    ev.check('workspace.worktreeOnDisk', fs.existsSync(path.join(wtHost, '.git')) && fs.existsSync(wtHost), { container: wsRunning.cwd, host: wtHost }, 'git worktree directory');
    ev.data.session = { coordSid, workerSessionId, sessionInfoRunning, workspace: wsRunning };
    await ev.shot(page, '01-round1-running');

    // First worker request of the batch: own role prompt, own tool list, thread id, wake reason.
    const firstWorker = entriesFrom().filter((e) => e.prompt && e.prompt.roleKind === 'worker').at(-1) || null;
    ev.check('worker.stubSawWorkerRole', Boolean(firstWorker), firstWorker ? firstWorker.prompt : null, 'roleKind worker');
    const firstWorkerAll = entriesFrom().find((e) => e.ruleId === 'w1-wake');
    ev.check('worker.firstWakeRequestObserved', Boolean(firstWorkerAll) && firstWorkerAll.prompt.roleKind === 'worker' && firstWorkerAll.prompt.workerThreadId === TA, firstWorkerAll ? { ruleId: firstWorkerAll.ruleId, prompt: firstWorkerAll.prompt } : null, { ruleId: 'w1-wake', roleKind: 'worker', workerThreadId: TA });
    const roleText = String(firstWorkerAll.prompt.roleSnippet || '');
    const roleHeadingText = String(firstWorkerAll.prompt.roleHeadingSnippet || '');
    ev.check('worker.ownRolePrompt', roleHeadingText.includes('## 你是执行者') && roleText.includes(EXEC.workerName) && roleText.includes(EXEC.persona.slice(0, 12)), { roleSnippet: roleText, roleHeadingSnippet: roleHeadingText }, 'executor role section with this worker persona');
    const toolsOffered = Array.isArray(firstWorkerAll.tools) ? firstWorkerAll.tools : [];
    ev.check('worker.ownTools', ['inbox_read', 'post_message', 'no_reply', 'write'].every((n) => toolsOffered.includes(n)), toolsOffered, ['inbox_read', 'post_message', 'no_reply', 'write']);
    ev.check('worker.wakeByInboxRelay', firstWorkerAll.prompt.wakeReason === 'relay' || firstWorkerAll.prompt.lastUserSnippet.includes('<mira-wake'), { wakeReason: firstWorkerAll.prompt.wakeReason, lastUserSnippet: String(firstWorkerAll.prompt.lastUserSnippet || '').slice(0, 120) }, 'mira-wake reason relay');
    ev.data.project.firstWorkerRequest = { ruleId: firstWorkerAll.ruleId, at: firstWorkerAll.at, tools: toolsOffered, prompt: firstWorkerAll.prompt, delayMs: firstWorkerAll.delayMs || 0 };

    // Refresh the page while the worker is still running the slow tool call: state must agree with reality.
    await collectSamples();
    await page.reload({ timeoutMs: 45000 });
    await sleep(700);
    await enterProjectTasks(page, actionsRef, EXEC.projectName);
    await installSampler(page);
    const afterReload = await waitUntil(async () => {
      const info = await rowInfo(page, TA);
      const s = await serverSnapshot(auth, projectId);
      const card = (s.project.threads || []).find((t) => t.id === TA);
      return info && card && (info.label === '进行中' || info.label === '排队中') && card.status !== 'idle' ? { info, card } : null;
    }, 20000, 'task still shown as active after refresh');
    const stillRunning = afterReload.info.label === '进行中' && afterReload.card.status === 'running';
    ev.check('refresh.whileRunningUiMatchesApi', stillRunning || (afterReload.card.status === 'idle' && (afterReload.info.label === '空闲')), { ui: afterReload.info, api: { status: afterReload.card.status, execution: afterReload.card.experience.execution } }, '进行中 / running while in flight');
    ev.check('refresh.whileRunningStillRunning', stillRunning, { uiLabel: afterReload.info.label, apiStatus: afterReload.card.status, workerHeldAtStub: !endOf(w2Entry.requestId) }, { uiLabel: '进行中', apiStatus: 'running' });
    ev.check('refresh.worktreeAndSessionUnchanged', JSON.stringify(afterReload.card.workspace) === JSON.stringify(wsRunning) && afterReload.card.sessionId === workerSessionId, { sessionId: afterReload.card.sessionId, cwd: afterReload.card.workspace && afterReload.card.workspace.cwd }, { sessionId: workerSessionId });
    await ev.shot(page, '02-after-refresh-running');
    ev.phase('refreshed-while-running');

    // ---------- 2. second wakeup while the first round is still running: serial, queued, then delivered ----------
    await sendCoordinatorMessage(page, ev, auth, stubLogPath, 'MIRA_T6_TRIGGER_2');
    ev.phase('trigger2-sent');
    // Coordinator relays 第二段; the worker is still busy -> must be queued behind the running round.
    const relay2 = await waitUntil(async () => {
      const events = readEvents(dshHome, projectId);
      return events.find((e) => e.type === 'relay.sent' && e.toThreadId === TA && String(e.text || '').includes('第二段')) || null;
    }, 60000, 'relay.sent 第二段 committed to worker inbox');
    ev.data.project.relay2 = { seq: relay2.seq, at: relay2.at, from: relay2.from, toThreadId: relay2.toThreadId, text: relay2.text };
    const round1Ends = endsFrom().filter((e) => ['w3-r1-text'].includes(e.ruleId));
    // Queue evidence: at the moment 第二段 arrived the worker was running round 1 (no w3-r1-text end yet).
    ev.check('serial.secondWakeArrivedWhileFirstStillRunning', !round1Ends.some((e) => atMs(e.at) < atMs(relay2.at)) && atMs(relay2.at) < Date.now(), { relay2At: relay2.at, round1Ends: round1Ends.map((e) => e.at) }, 'round 1 not finished when relay 2 committed');
    // Wait until round 2 has finished (stub w6 end) and the task is idle again.
    await waitUntil(async () => endsFrom().find((e) => e.ruleId === 'w6-r2-done') || null, 120000, 'worker round 2 final response (w6-r2-done) at stub');
    const idleAfterRounds = await waitUntil(async () => {
      const s = await serverSnapshot(auth, projectId);
      const card = (s.project.threads || []).find((t) => t.id === TA);
      const events = readEvents(dshHome, projectId);
      const ended = events.filter((e) => e.type === 'turn.ended' && e.key === 'w:' + TA).length;
      return card && card.status === 'idle' && card.experience && card.experience.execution && card.experience.execution.phase === 'idle' && card.experience.execution.active === false && ended >= 2 ? { s, card, ended } : null;
    }, 30000, 'task idle in API after two serial rounds');
    await sleep(600);
    await collectSamples();
    ev.data.samples = samples;
    const uiIdle = await rowInfo(page, TA);
    ev.check('ui.idleAfterRounds', Boolean(uiIdle) && uiIdle.label === '空闲', uiIdle, { label: '空闲' });
    ev.check('api.idleAfterRounds', idleAfterRounds.card.status === 'idle' && idleAfterRounds.card.experience.execution.phase === 'idle', { status: idleAfterRounds.card.status, execution: idleAfterRounds.card.experience.execution }, { status: 'idle', phase: 'idle' });
    await ev.shot(page, '03-idle-after-rounds');

    const allEntries = entriesFrom();
    const ends = endsFrom();
    const wEntries = workerEntries(allEntries, TA);
    const endTime = (e) => { const end = ends.find((x) => x.requestId === e.requestId); return end ? Date.parse(end.at) : null; };
    const startTime = (e) => Date.parse(e.at);
    const r1Rules = ['w1-wake', 'w2-report', 'w3-r1-text'];
    const r2Rules = ['w4-summary', 'w5-reply', 'w6-r2-done'];
    // Round 1 ends with its final plain-text request; everything after it is round 2 (both rounds open with the same
    // stub rule id w1-wake, so the rounds are split by serial order, not by rule id alone).
    const r1EndIndex = wEntries.findIndex((e) => e.ruleId === 'w3-r1-text');
    const r1Entries = r1EndIndex >= 0 ? wEntries.slice(0, r1EndIndex + 1) : [];
    const r2Entries = r1EndIndex >= 0 ? wEntries.slice(r1EndIndex + 1) : [];
    ev.check('round1.requestSequenceNoNudge', r1Entries.map((e) => e.ruleId).join(',') === 'w1-wake,w2-report,w3-r1-text', r1Entries.map((e) => ({ ruleId: e.ruleId, requestId: e.requestId, at: e.at, end: endOf(e.requestId) ? endOf(e.requestId).at : null })), 'w1-wake,w2-report,w3-r1-text (exactly one model request per step, no NUDGE turn)');
    ev.check('round2.requestSequence', r2Entries.map((e) => e.ruleId).join(',') === 'w1-wake,w4-summary,w5-reply,w6-r2-done', r2Entries.map((e) => ({ ruleId: e.ruleId, requestId: e.requestId, at: e.at, end: endOf(e.requestId) ? endOf(e.requestId).at : null })), 'w1-wake,w4-summary,w5-reply,w6-r2-done');
    const r1LastEnd = Math.max(...r1Entries.map(endTime));
    const r2FirstStart = Math.min(...r2Entries.map(startTime));
    ev.check('serial.round2StartedOnlyAfterRound1Ended', r2FirstStart >= r1LastEnd, { r1LastEnd: new Date(r1LastEnd).toISOString(), r2FirstStart: new Date(r2FirstStart).toISOString(), gapMs: r2FirstStart - r1LastEnd }, 'round 2 first request after round 1 last response');
    ev.check('serial.noOverlapWithinRounds', r1Entries.every((e, i) => i === 0 || startTime(e) >= endTime(r1Entries[i - 1]) - 5) && r2Entries.every((e, i) => i === 0 || startTime(e) >= endTime(r2Entries[i - 1]) - 5), { r1: r1Entries.map((e) => [startTime(e), endTime(e)]), r2: r2Entries.map((e) => [startTime(e), endTime(e)]) }, 'each request starts at/after previous ended');
    ev.data.workerRequests = { round1: r1Entries.map((e) => e.ruleId), round2: r2Entries.map((e) => e.ruleId) };

    // queued must have been visibly shown for this task at least once (the 250ms debounce / hand-off window).
    const taskSamples = samples.filter((x) => x.id === TA);
    const queuedSamples = taskSamples.filter((x) => x.label === '排队中');
    ev.check('ui.queuedLabelObserved', queuedSamples.length > 0, { labels: [...new Set(taskSamples.map((x) => x.label))], queuedCount: queuedSamples.length, samples: taskSamples.slice(0, 30) }, 'at least one sampled 排队中 for the task');
    ev.data.samples = samples;

    // ---------- 3. delivery: files auto-collected from the real worktree + replies attributed to this task ----------
    snap = await serverSnapshot(auth, projectId);
    const files = snap.project.files || [];
    const reportFile = files.find((f) => f.path === EXEC.report.path) || null;
    const summaryFile = files.find((f) => f.path === EXEC.summary.path) || null;
    const checkDelivered = async (label, file, def) => {
      ev.check(label + '.published', Boolean(file), files.map((f) => ({ path: f.path, revision: f.revision, by: f.by })), def.path);
      ev.check(label + '.ownedByTask', file.by && file.by.threadId === TA, file.by, { threadId: TA });
      ev.check(label + '.contentHash', file.sha256 === sha256(def.body) && file.size === Buffer.byteLength(def.body, 'utf8'), { sha256: file.sha256, size: file.size, revision: file.revision }, { sha256: sha256(def.body), size: Buffer.byteLength(def.body, 'utf8') });
      const bytes = await fetchFileBytes(auth, projectId, file.id);
      ev.check(label + '.fileApiMatchesStorageContent', bytes === def.body, bytes, def.body);
      const onDisk = path.join(wtHost, def.path);
      ev.check(label + '.producedInWorkerWorktree', fs.existsSync(onDisk) && fs.readFileSync(onDisk, 'utf8') === def.body, onDisk, def.body);
    };
    await checkDelivered('delivery.report', reportFile, EXEC.report);
    await checkDelivered('delivery.summary', summaryFile, EXEC.summary);
    const round2Card = (snap.project.threads || []).find((t) => t.id === TA);
    const attachments = round2Card.attachments || [];
    ev.check('delivery.attachedToTaskCard', attachments.some((a) => a.fileId === reportFile.id) && attachments.some((a) => a.fileId === summaryFile.id), attachments, [reportFile.id, summaryFile.id]);
    ev.check('delivery.reportSingleRevision', (files.filter((f) => f.path === EXEC.report.path).length === 1) && reportFile.versions.length === 1 && reportFile.revision === 1, { revision: reportFile.revision, versions: reportFile.versions }, { revision: 1, versions: 1 });
    // project.chat only holds project-level (threadId === null) messages; a task's replies live in its own timeline.
    const taskMessages = (card) => (card.timeline || []).filter((x) => x.kind === 'message');
    const chat = taskMessages(round2Card);
    const chatText = chat.map((m) => ({ seq: m.seq, authorId: m.author && m.author.id, authorKind: m.author && m.author.kind, threadId: m.threadId, native: m.native === true, trust: m.trust, text: m.text }));
    const r1Chat = chat.filter((m) => String(m.text || '') === EXEC.round1Text);
    const r2Chat = chat.filter((m) => String(m.text || '') === EXEC.round2Reply);
    ev.check('reply.plainTextPersistedOnce', r1Chat.length === 1 && r1Chat[0].threadId === TA && r1Chat[0].author && r1Chat[0].author.kind === 'assistant', r1Chat.map((m) => ({ seq: m.seq, author: m.author, threadId: m.threadId, text: m.text })), { count: 1, threadId: TA, authorKind: 'assistant' });
    ev.check('reply.postMessagePersistedOnce', r2Chat.length === 1 && r2Chat[0].threadId === TA && r2Chat[0].author && r2Chat[0].author.kind === 'assistant', r2Chat.map((m) => ({ seq: m.seq, author: m.author, threadId: m.threadId, text: m.text })), { count: 1, threadId: TA, authorKind: 'assistant' });
    ev.check('reply.noTrailingDuplicateText', !chat.some((m) => String(m.text || '').includes('MIRA_T6_ROUND2_DONE')), chat.filter((m) => String(m.text || '').includes('ROUND2_DONE')), 'trailing text after post_message not mirrored');
    const eventsAfterRounds = readEvents(dshHome, projectId);
    const mirrored = eventsAfterRounds.filter((e) => e.type === 'message.posted' && e.threadId === TA && String(e.text || '') === EXEC.round1Text);
    ev.check('reply.mirroredAsTaskMessageOnce', mirrored.length === 1 && mirrored[0].author && mirrored[0].author.kind === 'assistant', mirrored.map((e) => ({ seq: e.seq, author: e.author, threadId: e.threadId })), { count: 1, threadId: TA });
    const timeline = round2Card.timeline || [];
    const timelineText = timeline.map((x) => String(x.text || ''));
    ev.check('reply.inTaskTimeline', timelineText.some((x) => x.includes(EXEC.round1Text)) && timelineText.some((x) => x.includes(EXEC.round2Reply)), timelineText.slice(-12), 'both replies in task timeline');
    ev.check('reply.noFailureTurn', !eventsAfterRounds.some((e) => e.type === 'turn.failed' && e.key === 'w:' + TA), eventsAfterRounds.filter((e) => e.type === 'turn.failed').map((e) => ({ key: e.key, error: e.error })), 'no turn.failed');
    ev.data.project.afterRounds = { files: fileSummary(snap, projectId), card: cardSummary(snap, TA), chat: chatText, events: eventsAfterRounds.map((e) => ({ seq: e.seq, type: e.type, key: e.key, threadId: e.threadId, sessionId: e.sessionId, cursor: e.cursor, text: typeof e.text === 'string' ? e.text.slice(0, 160) : undefined, at: e.at })) };

    // Task detail UI: deliverables listed and previewed from the real file API; replies shown on the task timeline.
    await openTaskDetail(page, TA);
    let detail = await taskDetail(page);
    if (detail && detail.more) {
      try { await page.click('button.mp4-tline-more'); await sleep(500); detail = await taskDetail(page); } catch { /* already expanded */ }
    }
    ev.check('ui.detailListsDeliverables', detail.files.some((f) => f.buttons.some((b) => b.includes('report.md'))) && detail.files.some((f) => f.buttons.some((b) => b.includes('summary.md'))), detail.files.map((f) => ({ text: f.text.slice(0, 160), buttons: f.buttons })), ['report.md', 'summary.md']);
    ev.check('ui.detailShowsBothReplies', detail.lines.some((x) => x.includes(EXEC.round1Text)) && detail.lines.some((x) => x.includes(EXEC.round2Reply)), detail.lines, [EXEC.round1Text, EXEC.round2Reply]);
    await clickButtonByAria(page, '预览', 'report.md');
    const preview = await waitUntil(async () => { const d = await taskDetail(page); const f = d.files.find((x) => x.preview && x.preview.includes('登录页交互与可访问性通过')); return f ? f.preview : null; }, 15000, 'report.md preview rendered with stored content');
    ev.check('ui.detailPreviewFromStorage', preview.includes('评审结论') && preview.includes('登录页交互与可访问性通过'), preview, 'stored report content');
    await ev.shot(page, '04-task-detail');
    await backToList(page, actionsRef);
    ev.phase('delivered-and-reviewed');

    // Refresh after idle: still idle, files/replies still belong to the same task.
    await collectSamples();
    await page.reload({ timeoutMs: 45000 });
    await sleep(700);
    await enterProjectTasks(page, actionsRef, EXEC.projectName);
    await installSampler(page);
    await waitUntil(async () => { const i = await rowInfo(page, TA); return i && i.label === '空闲' ? i : null; }, 15000, 'task idle after second refresh');
    const snapAfterRefresh = await serverSnapshot(auth, projectId);
    const cardAfterRefresh = (snapAfterRefresh.project.threads || []).find((t) => t.id === TA);
    ev.check('refresh.afterIdleKeepsFiles', (snapAfterRefresh.project.files || []).filter((f) => f.by && f.by.threadId === TA).map((f) => f.path).sort().join(',') === 'deliverables/report.md,deliverables/summary.md', fileSummary(snapAfterRefresh, projectId), ['deliverables/report.md', 'deliverables/summary.md']);
    ev.check('refresh.afterIdleKeepsReplies', cardAfterRefresh.timeline.some((x) => String(x.text || '').includes(EXEC.round1Text)) && cardAfterRefresh.timeline.some((x) => String(x.text || '').includes(EXEC.round2Reply)) && cardAfterRefresh.sessionId === workerSessionId, { sessionId: cardAfterRefresh.sessionId, timeline: (cardAfterRefresh.timeline || []).slice(-8).map((x) => String(x.text || '').slice(0, 120)) }, { sessionId: workerSessionId });
    await ev.shot(page, '05-after-idle-refresh');
    ev.phase('refreshed-after-idle');

    // ---------- 4. full supervised restart with a pending wakeup (coordinator digest from worker replies) ----------
    const prePending = await serverSnapshot(auth, projectId);
    const prePendingEvents = readEvents(dshHome, projectId);
    const prePendingWorkerCalls = workerEntries(entriesFrom(), TA).length;
    ev.data.project.beforePendingRestart = { card: cardSummary(prePending, TA), fileRevisions: fileSummary(prePending, projectId).map((f) => ({ path: f.path, revision: f.revision, sha256: f.sha256 })), workerCallCount: prePendingWorkerCalls, eventCount: prePendingEvents.length, coordSessionId: (prePending.project.coordinator || {}).sessionId || null, chatCount: (prePending.project.chat || []).length };
    const pendingMark = new Date().toISOString();
    const pendingRestart = await options.restart('pending');
    auth.cookie = pendingRestart.cookie;
    await page.goto(pendingRestart.launchUrl, { timeoutMs: 45000 });
    await sleep(800);
    // Pending digest wakeup is replayed once after the restart and acknowledged; the worker gets no new wake.
    const digestEntry = await waitUntil(async () => entriesFrom().find((e) => e.ruleId === 'coord-digest' && Date.parse(e.at) >= Date.parse(pendingMark)) || null, 60000, 'coordinator pending digest wakeup replayed after restart');
    await waitUntil(async () => { const end = endOf(digestEntry.requestId); return end || null; }, 30000, 'coordinator digest wakeup turn finished');
    await sleep(2000);
    await enterProjectTasks(page, actionsRef, EXEC.projectName);
    await installSampler(page);
    const pendingIdle = await waitUntil(async () => {
      const info = await rowInfo(page, TA);
      const s = await serverSnapshot(auth, projectId);
      const card = (s.project.threads || []).find((t) => t.id === TA);
      const coord = s.project.coordinator || {};
      const events = readEvents(dshHome, projectId);
      const acked = events.some((e) => (e.type === 'inbox.acked' && e.key === 'coordinator' && atMs(e.at) >= Date.parse(pendingMark)) || (e.type === 'turn.ended' && e.key === 'coordinator' && e.cursor > 0 && atMs(e.at) >= Date.parse(pendingMark)));
      return info && card && info.label === '空闲' && card.status === 'idle' && coord.status === 'idle' && acked ? { info, card, coord, acked, events, s } : null;
    }, 30000, 'after pending restart: worker idle, coordinator digest acknowledged');
    const afterPendingEvents = pendingIdle.events;
    const afterPendingWorkerCalls = workerEntries(entriesFrom(), TA).length;
    ev.check('pendingRestart.digestWakeReplayedExactlyOnce', entriesFrom().filter((e) => e.ruleId === 'coord-digest' && Date.parse(e.at) >= Date.parse(pendingMark)).length === 1 && endsFrom().filter((e) => e.ruleId === 'coord-digest' && Date.parse(e.at) >= Date.parse(pendingMark)).length === 1, entriesFrom().filter((e) => e.ruleId === 'coord-digest').map((e) => ({ requestId: e.requestId, at: e.at, end: endOf(e.requestId) ? endOf(e.requestId).at : null })), { count: 1 });
    ev.check('pendingRestart.digestAcknowledged', pendingIdle.acked === true && !afterPendingEvents.some((e) => e.type === 'turn.failed'), { acked: pendingIdle.acked, recentEvents: afterPendingEvents.slice(-6).map((e) => ({ seq: e.seq, type: e.type, key: e.key, cursor: e.cursor })) }, 'inbox cursor advanced / turn.ended cursor');
    ev.check('pendingRestart.workerNotWokenAgain', afterPendingWorkerCalls === prePendingWorkerCalls, { before: prePendingWorkerCalls, after: afterPendingWorkerCalls }, prePendingWorkerCalls);
    const pendingCardAfter = (pendingIdle.s.project.threads || []).find((t) => t.id === TA);
    const pendingFiles = pendingIdle.s.project.files || [];
    ev.check('pendingRestart.historyAndDeliverablesPreserved', pendingCardAfter.sessionId === workerSessionId && pendingCardAfter.timeline.some((x) => String(x.text || '').includes(EXEC.round1Text)) && pendingCardAfter.timeline.some((x) => String(x.text || '').includes(EXEC.round2Reply)) && pendingFiles.some((f) => f.path === EXEC.report.path && f.sha256 === sha256(EXEC.report.body) && f.revision === 1) && pendingFiles.some((f) => f.path === EXEC.summary.path && f.sha256 === sha256(EXEC.summary.body) && f.revision === 1), { sessionId: pendingCardAfter.sessionId, files: fileSummary(pendingIdle.s, projectId), timeline: (pendingCardAfter.timeline || []).slice(-8).map((x) => String(x.text || '').slice(0, 120)) }, { sessionId: workerSessionId });
    const sessionInfoAfterPending = sessionStoreInfo(dshHome, workerSessionId);
    ev.check('pendingRestart.sessionStorePersisted', sessionInfoAfterPending.targetDir === workerSessionId && sessionInfoAfterPending.targetBytes >= sessionInfoRunning.targetBytes && sessionInfoAfterPending.targetBytes > 0, { before: sessionInfoRunning.targetBytes, after: sessionInfoAfterPending.targetBytes, files: sessionInfoAfterPending.targetFiles }, { targetDir: workerSessionId });
    await ev.shot(page, '06-after-pending-restart');
    ev.data.project.afterPendingRestart = { card: cardSummary(pendingIdle.s, TA), coordinator: { sessionId: pendingIdle.coord.sessionId, status: pendingIdle.coord.status }, digestRequestId: digestEntry.requestId, workerCallsBefore: prePendingWorkerCalls, workerCallsAfter: afterPendingWorkerCalls, sessionBytesBefore: sessionInfoRunning.targetBytes, sessionBytesAfter: sessionInfoAfterPending.targetBytes, events: afterPendingEvents.slice(-12).map((e) => ({ seq: e.seq, type: e.type, key: e.key, cursor: e.cursor, at: e.at })) };
    ev.phase('pending-restart-verified', { digestRequestId: digestEntry.requestId });

    // ---------- 5. full supervised restart while the worker is running, with a fourth wakeup already queued ----------
    writeScript(scriptPath, buildScript(TA, { slowWriteMs: T.slowWriteMs }));
    const workerCountBeforeR3 = workerEntries(entriesFrom(), TA).length;
    await sendCoordinatorMessage(page, ev, auth, stubLogPath, 'MIRA_T6_TRIGGER_3');
    ev.phase('trigger3-sent');
    const slowEntry = await waitUntil(async () => entriesFrom().find((e) => e.ruleId === 'w7-after' && e.requestId && !endOf(e.requestId) && workerEntries([e], TA).length === 1) || null, 90000, 'worker round 3 slow write request held at stub');
    const running3 = await waitUntil(async () => {
      const info = await rowInfo(page, TA);
      const s = await serverSnapshot(auth, projectId);
      const card = (s.project.threads || []).find((t) => t.id === TA);
      return info && card && info.label === '进行中' && card.status === 'running' && card.experience && card.experience.execution && card.experience.execution.active === true ? { info, card } : null;
    }, 20000, 'task running in round 3 before the restart');
    ev.check('restart.runningBeforeRestart', running3.card.status === 'running' && running3.card.sessionId === workerSessionId, { ui: running3.info, status: running3.card.status, sessionId: running3.card.sessionId }, { status: 'running', sessionId: workerSessionId });
    await ev.shot(page, '07-round3-running-before-restart');
    // A fourth relay arrives while round 3 is still in flight: queued work that must survive the restart.
    await sendCoordinatorMessage(page, ev, auth, stubLogPath, 'MIRA_T6_TRIGGER_4');
    const relay4 = await waitUntil(async () => readEvents(dshHome, projectId).find((e) => e.type === 'relay.sent' && e.toThreadId === TA && String(e.text || '').includes('第四段')) || null, 60000, 'relay.sent 第四段 committed while round 3 is running');
    ev.check('restart.queuedWakeCommittedWhileRunning', atMs(relay4.at) < Date.now() && !endOf(slowEntry.requestId), { relay4At: relay4.at, slowRequestStillHeld: !endOf(slowEntry.requestId), slowRequestId: slowEntry.requestId }, 'relay 4 committed before restart while slow round 3 request held');
    // Switch the script to the fast write so the resumed request completes promptly; then restart the whole Web process via PID1.
    writeScript(scriptPath, buildScript(TA, { slowWriteMs: T.fastWriteMs }));
    const runningMark = new Date().toISOString();
    const runningRestart = await options.restart('running');
    auth.cookie = runningRestart.cookie;
    await page.goto(runningRestart.launchUrl, { timeoutMs: 45000 });
    await sleep(800);
    // Wait for recovery to finish both round 3 (or 3+4 merged) and round 4, and for the task to settle idle.
    const post = (event) => readStubLog(stubLogPath).filter((e) => e.event === event && Date.parse(e.at) >= Date.parse(runningMark));
    const finished = await waitUntil(async () => {
      const log = readStubLog(stubLogPath);
      const calls = log.filter((e) => e.event === 'chat.completions' && Date.parse(e.at) >= Date.parse(runningMark));
      const wcalls = workerEntries(calls, TA);
      const wends = log.filter((e) => e.event === 'chat.completions.end' && Date.parse(e.at) >= Date.parse(runningMark));
      const endIds = new Set(wends.map((e) => e.requestId));
      const allEnded = wcalls.length > 0 && wcalls.every((e) => endIds.has(e.requestId));
      const r3Done = wends.some((e) => e.ruleId === 'w8-both');
      const r3ThenR4 = wends.some((e) => e.ruleId === 'w8-r3') && wends.some((e) => e.ruleId === 'w9-r4-only');
      if (!(allEnded && (r3Done || r3ThenR4))) return null;
      const events = readEvents(dshHome, projectId);
      const last = events.filter((e) => (e.type === 'turn.ended' || e.type === 'turn.failed' || e.type === 'turn.cut') && e.key === 'w:' + TA).at(-1);
      if (!last || last.type !== 'turn.ended' || atMs(last.at) < Date.parse(runningMark)) return null;
      if (events.some((e) => e.type === 'turn.failed' && e.key === 'w:' + TA && atMs(e.at) >= Date.parse(runningMark))) return { failed: events.filter((e) => e.type === 'turn.failed') };
      const s = await serverSnapshot(auth, projectId);
      const card = (s.project.threads || []).find((t) => t.id === TA);
      if (!card || card.status !== 'idle' || !card.experience || card.experience.execution.phase !== 'idle') return null;
      return { s, card, wcalls, wends, events };
    }, 150000, 'recovery after running restart finished and task settled idle');
    ev.check('runningRestart.noTurnFailed', !finished.failed, finished.failed || 'none', 'no turn.failed');
    const postEvents = finished.events;
    const postCalls = post('chat.completions');
    const wPost = workerEntries(postCalls, TA);
    const wPostEnds = post('chat.completions.end');
    const restartRequests = wPost.map((e) => ({ ruleId: e.ruleId, requestId: e.requestId, at: e.at, end: (post('chat.completions.end').find((x) => x.requestId === e.requestId) || {}).at || null, wakeReason: e.prompt.wakeReason, calledTools: e.prompt.calledToolsAfterUser }));
    ev.data.project.afterRunningRestart = { restartMark: runningMark, workerRequestsAfterRestart: restartRequests, card: cardSummary(finished.s, TA), files: fileSummary(finished.s, projectId), events: postEvents.map((e) => ({ seq: e.seq, type: e.type, key: e.key, threadId: e.threadId, sessionId: e.sessionId, cursor: e.cursor, error: e.error, from: e.from, at: e.at })) };
    // Serial after restart: every post-restart worker request starts after the previous one ended.
    const intervals = wPost.map((e) => ({ ruleId: e.ruleId, start: Date.parse(e.at), end: (wPostEnds.find((x) => x.requestId === e.requestId) || {}).end || Date.parse((wPostEnds.find((x) => x.requestId === e.requestId) || {}).at) }));
    let serialOk = true, overlap = null;
    for (let i = 0; i < intervals.length; i += 1) {
      for (let j = i + 1; j < intervals.length; j += 1) {
        if (intervals[j].start < intervals[i].end - 5) { serialOk = false; overlap = [intervals[i], intervals[j]]; }
      }
    }
    ev.check('runningRestart.serialNoOverlap', serialOk, { intervals: intervals.map((x) => ({ ruleId: x.ruleId, start: new Date(x.start).toISOString(), end: new Date(x.end).toISOString() })), overlap }, 'no two worker model requests overlap after restart');
    ev.check('runningRestart.onlyUnfinishedWorkWasResumed', !wPost.some((e) => ['w2-report', 'w3-r1-text', 'w4-summary', 'w5-reply', 'w6-r2-done'].includes(e.ruleId)), wPost.map((e) => e.ruleId), 'no re-dispatch of already completed rounds 1/2');
    ev.check('runningRestart.afterRestartFileNotRedoneTwice', wPost.filter((e) => e.ruleId === 'w7-after').length <= 1 && wPost.filter((e) => e.ruleId === 'w8-both' || e.ruleId === 'w8-r3').length <= 1 && wPost.filter((e) => e.ruleId === 'w9-r4-only').length <= 1, wPost.map((e) => e.ruleId), 'at most one resumed write and one final per in-flight round');
    ev.check('runningRestart.round3RequestResumed', wPost.some((e) => e.ruleId === 'w7-after'), restartRequests, 'w7-after request after restart');

    // After restart: files and replies still belong to the task; the interrupted round's deliverable is there.
    snap = finished.s;
    const filesAfter = snap.project.files || [];
    const afterFile = filesAfter.find((f) => f.path === EXEC.after.path) || null;
    ev.check('runningRestart.afterRestartDeliverablePublished', Boolean(afterFile), fileSummary(snap, projectId), EXEC.after.path);
    ev.check('runningRestart.afterFileOwnedByTask', afterFile.by && afterFile.by.threadId === TA && afterFile.revision === 1, { by: afterFile.by, revision: afterFile.revision, versions: afterFile.versions }, { threadId: TA, revision: 1 });
    ev.check('runningRestart.afterFileContentHash', afterFile.sha256 === sha256(EXEC.after.body) && afterFile.size === Buffer.byteLength(EXEC.after.body, 'utf8'), { sha256: afterFile.sha256, size: afterFile.size }, { sha256: sha256(EXEC.after.body), size: Buffer.byteLength(EXEC.after.body, 'utf8') });
    const afterBytes = await fetchFileBytes(auth, projectId, afterFile.id);
    ev.check('runningRestart.afterFileApiContent', afterBytes === EXEC.after.body, afterBytes, EXEC.after.body);
    ev.check('runningRestart.afterFileInWorktree', fs.existsSync(path.join(wtHost, EXEC.after.path)) && fs.readFileSync(path.join(wtHost, EXEC.after.path), 'utf8') === EXEC.after.body, path.join(wtHost, EXEC.after.path), EXEC.after.body);
    const reportAfter = filesAfter.find((f) => f.path === EXEC.report.path);
    const summaryAfter = filesAfter.find((f) => f.path === EXEC.summary.path);
    ev.check('runningRestart.completedDeliverablesUnchanged', reportAfter && summaryAfter && reportAfter.revision === 1 && summaryAfter.revision === 1 && reportAfter.sha256 === sha256(EXEC.report.body) && summaryAfter.sha256 === sha256(EXEC.summary.body) && filesAfter.filter((f) => f.path === EXEC.report.path).length === 1 && filesAfter.filter((f) => f.path === EXEC.summary.path).length === 1, { report: reportAfter ? { revision: reportAfter.revision, sha256: reportAfter.sha256 } : null, summary: summaryAfter ? { revision: summaryAfter.revision, sha256: summaryAfter.sha256 } : null }, { revision: 1 });
    const cardAfter = finished.card;
    const timelineAfterTexts = (cardAfter.timeline || []).map((x) => String(x.text || ''));
    const chatAfter = taskMessages(cardAfter);
    const chatAfterText = chatAfter.map((m) => String(m.text || ''));
    const hasAfterR3 = chatAfterText.some((t) => t.includes(EXEC.round3Text) || t.includes(EXEC.round34Text));
    const hasAfterR4 = chatAfterText.some((t) => t.includes(EXEC.round4Text) || t.includes(EXEC.round34Text));
    ev.check('runningRestart.replyAfterRestartPersistedToTask', hasAfterR3 && hasAfterR4 && timelineAfterTexts.some((t) => t.includes(EXEC.round3Text) || t.includes(EXEC.round34Text)) && timelineAfterTexts.some((t) => t.includes(EXEC.round4Text) || t.includes(EXEC.round34Text)), { r3: hasAfterR3, r4: hasAfterR4, timelineTail: timelineAfterTexts.slice(-10) }, 'both interrupted-round and queued-round replies on task');
    ev.check('runningRestart.earlierRepliesNotDuplicated', chatAfter.filter((m) => String(m.text || '') === EXEC.round1Text).length === 1 && chatAfter.filter((m) => String(m.text || '') === EXEC.round2Reply).length === 1, { round1: chatAfter.filter((m) => String(m.text || '') === EXEC.round1Text).length, round2: chatAfter.filter((m) => String(m.text || '') === EXEC.round2Reply).length }, { round1: 1, round2: 1 });
    ev.check('runningRestart.sameWorkerSessionResumed', cardAfter.sessionId === workerSessionId && cardAfter.workspace && cardAfter.workspace.cwd === wsRunning.cwd, { sessionId: cardAfter.sessionId, cwd: cardAfter.workspace && cardAfter.workspace.cwd }, { sessionId: workerSessionId, cwd: wsRunning.cwd });
    const sessionEndInfo = sessionStoreInfo(dshHome, workerSessionId);
    ev.check('runningRestart.dshSessionStorePersisted', sessionEndInfo.targetDir === workerSessionId && sessionEndInfo.targetBytes > sessionInfoRunning.targetBytes, { before: sessionInfoRunning.targetBytes, after: sessionEndInfo.targetBytes, files: sessionEndInfo.targetFiles }, { targetDir: workerSessionId, grew: true });
    const turnsForWorker = postEvents.filter((e) => ['turn.started', 'turn.replied', 'turn.ended', 'turn.cut', 'turn.failed'].includes(e.type) && e.key === 'w:' + TA);
    ev.check('runningRestart.turnRecoveryEventsDeterministic', turnsForWorker.filter((e) => e.type === 'turn.ended' && e.cursor > 0).length >= 1 + (wPost.some((e) => e.ruleId === 'w8-r3') ? 1 : 0), turnsForWorker.map((e) => ({ seq: e.seq, type: e.type, sessionId: e.sessionId, cursor: e.cursor, error: e.error })), 'turn.ended with cursor for recovered round(s)');

    // Real UI after the restart: idle, preview after-restart.md from storage, timeline shows recovered replies, then refresh keeps it.
    await enterProjectTasks(page, actionsRef, EXEC.projectName);
    await installSampler(page);
    const uiFinal = await waitUntil(async () => { const i = await rowInfo(page, TA); return i && i.label === '空闲' && i.outputs.some((o) => o.includes('after-restart.md')) ? i : null; }, 20000, 'final UI idle with after-restart.md output on the task row');
    ev.data.project.finalRow = uiFinal;
    await ev.shot(page, '08-after-running-restart-idle');
    await openTaskDetail(page, TA);
    let finalDetail = await taskDetail(page);
    if (finalDetail && finalDetail.more) { try { await page.click('button.mp4-tline-more'); await sleep(500); finalDetail = await taskDetail(page); } catch { /* expanded */ } }
    ev.check('ui.finalDetailListsAllDeliverables', ['report.md', 'summary.md', 'after-restart.md'].every((n) => finalDetail.files.some((f) => f.buttons.some((b) => b.includes(n)))), finalDetail.files.map((f) => ({ text: f.text.slice(0, 160), buttons: f.buttons })), ['report.md', 'summary.md', 'after-restart.md']);
    ev.check('ui.finalDetailShowsAfterRestartReply', finalDetail.lines.some((x) => x.includes(EXEC.round3Text) || x.includes(EXEC.round34Text)) && finalDetail.lines.some((x) => x.includes(EXEC.round4Text) || x.includes(EXEC.round34Text)), finalDetail.lines, 'recovered + queued replies');
    ev.check('ui.finalDetailShowsEarlierReplies', finalDetail.lines.some((x) => x.includes(EXEC.round1Text)) && finalDetail.lines.some((x) => x.includes(EXEC.round2Reply)), finalDetail.lines.map((x) => x.slice(0, 140)), 'earlier replies still in task timeline');
    await clickButtonByAria(page, '预览', 'after-restart.md');
    const afterPreview = await waitUntil(async () => { const d = await taskDetail(page); const f = d.files.find((x) => x.preview && x.preview.includes('第三段交付已写入')); return f ? f.preview : null; }, 15000, 'after-restart.md preview rendered from stored content');
    ev.check('ui.finalDetailPreviewAfterRestartFromStorage', afterPreview.includes('重启后继续完成'), afterPreview, 'stored after-restart content');
    await ev.shot(page, '09-final-task-detail');
    await backToList(page, actionsRef);
    // Second refresh: final state still idle and deliverables still attributed.
    await collectSamples();
    await page.reload({ timeoutMs: 45000 });
    await sleep(700);
    await enterProjectTasks(page, actionsRef, EXEC.projectName);
    await waitUntil(async () => { const i = await rowInfo(page, TA); return i && i.label === '空闲' ? i : null; }, 15000, 'final idle after final refresh');
    const snapFinal = await serverSnapshot(auth, projectId);
    const cardFinal = (snapFinal.project.threads || []).find((t) => t.id === TA);
    ev.check('refresh.finalDeliverablesAttributed', ['deliverables/report.md', 'deliverables/summary.md', 'deliverables/after-restart.md'].every((p) => (snapFinal.project.files || []).some((f) => f.path === p && f.by && f.by.threadId === TA)), fileSummary(snapFinal, projectId), 'all three deliverables owned by task');
    ev.check('refresh.finalHistoryAttributed', cardFinal.sessionId === workerSessionId && (cardFinal.timeline || []).some((x) => String(x.text || '').includes(EXEC.round1Text)) && (cardFinal.timeline || []).some((x) => String(x.text || '').includes(EXEC.round34Text) || (String(x.text || '').includes(EXEC.round3Text) && (cardFinal.timeline || []).some((y) => String(y.text || '').includes(EXEC.round4Text)))), { sessionId: cardFinal.sessionId, timelineTail: (cardFinal.timeline || []).slice(-10).map((x) => String(x.text || '').slice(0, 140)) }, { sessionId: workerSessionId });
    await ev.shot(page, '10-final-after-refresh');
    ev.data.project.final = { card: cardSummary(snapFinal, TA), files: fileSummary(snapFinal, projectId), chat: (snapFinal.project.chat || []).map((m) => ({ seq: m.seq, authorId: m.author && m.author.id, authorKind: m.author && m.author.kind, threadId: m.threadId, native: m.native === true, text: String(m.text || '').slice(0, 220) })) };
    await collectSamples();
    ev.data.samples = samples;
    ev.data.probes = {
      gitOnHost: { repo: path.join(options.runDir, 't6-repo'), exists: fs.existsSync(path.join(options.runDir, 't6-repo', '.git')) },
      worktreeOnHost: { cwd: wsRunning.cwd, host: wtHost, exists: fs.existsSync(wtHost), reportOnDisk: fs.existsSync(path.join(wtHost, EXEC.report.path)), afterOnDisk: fs.existsSync(path.join(wtHost, EXEC.after.path)) },
      sessionStore: { workerSessionId, coordSid, afterRunning: sessionEndInfo },
      stubLogFile: path.basename(stubLogPath),
    };

    // Final probe: the whole stub dialogue for the worker (post-restart included) and the project events, kept as evidence.
    const fullLog = readStubLog(stubLogPath);
    ev.data.stubDialogue = fullLog.filter((e) => (e.event === 'chat.completions' || e.event === 'chat.completions.end') && ((e.ruleId && String(e.ruleId).startsWith('w')) || (e.prompt && e.prompt.roleKind === 'worker') || (e.roleKind === 'worker'))).map((e) => e.event === 'chat.completions' ? { event: e.event, at: e.at, requestId: e.requestId, ruleId: e.ruleId, decision: e.decision, toolCall: e.toolCall ? { name: e.toolCall.name, arguments: String(e.toolCall.arguments || '').slice(0, 260) } : null, delayMs: e.delayMs || 0, prompt: e.prompt ? { roleKind: e.prompt.roleKind, workerThreadId: e.prompt.workerThreadId, wakeReason: e.prompt.wakeReason, calledToolsAfterUser: e.prompt.calledToolsAfterUser, roleSnippet: String(e.prompt.roleSnippet || '').slice(0, 120), lastUserSnippet: String(e.prompt.lastUserSnippet || '').slice(0, 100), toolResultSnippet: String(e.prompt.toolResultSnippet || '').slice(-160) } : null } : { event: e.event, at: e.at, requestId: e.requestId, ruleId: e.ruleId, decision: e.decision, durationMs: e.durationMs });
    ev.data.project.eventTypes = readEvents(dshHome, projectId).reduce((acc, e) => { acc[e.type] = (acc[e.type] || 0) + 1; return acc; }, {});
    ev.data.status = 'passed';
    ev.data.finishedAt = new Date().toISOString();
    ev.save();
    return { evidence: 'evidence/task-execution.json', checksPassed: ev.data.checksPassed, checksTotal: ev.data.checksTotal, projectId, threadId: TA, workerSessionId, screenshots: ev.data.screenshots };
  } catch (error) {
    try { await collectSamples(); } catch { /* ignore */ }
    ev.data.samples = samples;
    ev.data.status = 'failed';
    ev.data.failure = String(error && error.stack ? error.stack : error).slice(0, 4000);
    try {
      ev.data.project.failureProbe = {
        stubTail: readStubLog(stubLogPath).slice(-14).map((e) => e.event === 'chat.completions' ? { event: e.event, at: e.at, requestId: e.requestId, ruleId: e.ruleId, decision: e.decision, toolCall: e.toolCall ? e.toolCall.name : null, prompt: e.prompt ? { roleKind: e.prompt.roleKind, workerThreadId: e.prompt.workerThreadId, wakeReason: e.prompt.wakeReason, roleSnippet: String(e.prompt.roleSnippet || '').slice(0, 160), lastUserSnippet: String(e.prompt.lastUserSnippet || '').slice(0, 160), toolResultSnippet: String(e.prompt.toolResultSnippet || '').slice(-200), calledToolsAfterUser: e.prompt.calledToolsAfterUser } : null, tools: e.tools } : { event: e.event, at: e.at, requestId: e.requestId, ruleId: e.ruleId, decision: e.decision, durationMs: e.durationMs }),
        eventsTail: ev.data.projectId ? readEvents(dshHome, ev.data.projectId).slice(-12).map((e) => ({ seq: e.seq, type: e.type, key: e.key, threadId: e.threadId, sessionId: e.sessionId, cursor: e.cursor, error: e.error, text: typeof e.text === 'string' ? e.text.slice(0, 140) : undefined })) : [],
        pageErrors: (page.errors || []).slice(-10),
        paneErrors: await paneErrors(page).catch(() => []),
      };
    } catch { /* probe is best effort */ }
    try { await ev.shot(page, 'failure'); } catch { /* ignore */ }
    try { ev.save(); } catch { /* ignore */ }
    throw error;
  }
}
