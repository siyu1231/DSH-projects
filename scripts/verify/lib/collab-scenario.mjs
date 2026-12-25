// Ticket #8 — model collaboration: a running DSH 0.3 worker session accepts a mid-round steer typed in the real
// Web composer (delivered / processed receipts), spawns a real subagent that the parallel view shows with its
// owner and run/persisted state, and a quiet task digest wakes the coordinator who writes a follow-up back into
// the original task conversation without opening a second task or session.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { settleShell, gotoProjectsIndex, clickTab } from './owner-scenario.mjs';

export const COLLAB = {
  projectName: '协作验收项目',
  instructions: '票据 #8 协作验收：运行中追加指示、并行子智能体、静默摘要唤醒与写回',
  containerRepo: '/verify/collab-repo',
  workerName: '协作工程师',
  persona: '负责推进协作任务，需要并行探查时派生子智能体，并及时向协调者汇报进展',
  taskTitle: '协作推进任务',
  taskBrief: '按协调者要求推进任务、派生并行子智能体并及时汇报进展',
  steerText: 'MIRA_STEER_1 请补充边界情况检查，并在回复里确认。',
  relay1: 'MIRA_RELAY_1 请开始协作推进任务，先做第一段并保持执行。',
  relay2: 'MIRA_RELAY_2 请派生一个子智能体做并行探查，并继续收尾。',
  relay3: 'MIRA_RELAY_3 请用 post_message 汇报当前任务进展。',
  progress: 'MIRA_TASK_PROGRESS_1 子智能体 probe 已派出，任务第一段已经完成，请协调者安排后续动作。',
  followup: 'MIRA_FOLLOWUP_1 请继续完成第二段，并用 post_message 回报。',
  steerAck: 'MIRA_STEER_ACK_1 已按追加指示补充边界情况检查。',
  followupDone: 'MIRA_FOLLOWUP_DONE 第二段已完成。',
  childPrompt: '[MIRA_CHILD] 请并行探查边界情况，完成后简要回报。',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readStubLog(logPath) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

function readEvents(dshHome, projectId) {
  const file = path.join(dshHome, 'mira-projects', projectId, 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

async function callPage(page, fn, ...args) {
  return page.evaluate('(' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')');
}

async function waitUntil(check, timeoutMs, description, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await check(); if (last) return last; } catch (error) { last = String(error && error.message ? error.message : error); }
    await sleep(intervalMs);
  }
  throw new Error('timed out after ' + timeoutMs + ' ms waiting for ' + description + ' (last: ' + JSON.stringify(last) + ')');
}

async function serverSnapshot(auth, projectId) {
  const url = auth.origin + '/api/mira-projects/state' + (projectId ? '?project=' + encodeURIComponent(projectId) : '');
  const response = await fetch(url, { headers: { accept: 'application/json', cookie: auth.cookie }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('state API ' + url.split('?')[0] + ' returned HTTP ' + response.status);
  return response.json();
}

async function waitPane(page, selector, timeoutMs, description) {
  return waitUntil(async () => {
    const ok = await callPage(page, (sel) => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
      return Boolean(pane && pane.querySelector(sel));
    }, selector);
    return ok ? selector : null;
  }, timeoutMs, description);
}

async function paneErrors(page) {
  return callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
    if (!pane) return [];
    return Array.from(pane.querySelectorAll('.mp-error')).map((e) => String(e.innerText || '').trim()).filter(Boolean);
  });
}

async function composerText(page) {
  return callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const el = Array.from(document.querySelectorAll('[data-composer-input]')).find(vis);
    return el ? String(el.innerText || el.value || '') : null;
  });
}

async function sendComposerMessage(page, ev, auth, stubLogPath, text) {
  const before = readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions').length;
  await waitUntil(async () => { const t = await composerText(page); return t !== null ? true : null; }, 20000, 'composer present');
  await page.click('[data-composer-input]');
  await page.type('[data-composer-input]', text);
  ev.data.interactions.push('ui:type:' + text);
  await sleep(300);
  const typed = await composerText(page);
  ev.check('composer.draftTyped.' + text.split(' ')[0], String(typed || '').includes(text), typed, text);
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  ev.data.interactions.push('ui:key:Enter:' + text.split(' ')[0]);
  const submitted = await waitUntil(async () => {
    const t = await composerText(page);
    if (t !== null && !String(t).includes(text)) return true;
    const entries = readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions');
    return entries.length > before && entries.slice(before).some((e) => String(e.prompt && e.prompt.lastUserSnippet || '').includes(text) || String(e.lastUser || '').includes(text)) ? true : null;
  }, 5000, 'composer submit').catch(() => false);
  if (!submitted) {
    try { await page.click('button[aria-label="发送消息"]'); ev.data.interactions.push('ui:click:send-button'); } catch { /* no button */ }
    await waitUntil(async () => { const t = await composerText(page); return t !== null && !String(t).includes(text) ? true : null; }, 8000, 'composer cleared after send button');
  }
  ev.check('composer.submitted.' + text.split(' ')[0], true, true, true);
}

function prepareRepo(runDir) {
  const repo = path.join(runDir, 'collab-repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# T8 collaboration repository\n\nIsolated git repository for ticket #8.\n');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Mira Verify', GIT_AUTHOR_EMAIL: 'mira@local.invalid', GIT_COMMITTER_NAME: 'Mira Verify', GIT_COMMITTER_EMAIL: 'mira@local.invalid' };
  const git = (args) => { const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' }); if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout)); return r.stdout; };
  if (!fs.existsSync(path.join(repo, '.git'))) git(['init', '-q']);
  git(['add', '-A']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'ticket #8 initial repository']);
  return repo;
}

function buildScript(threadId) {
  const worker = { role: 'worker', threadId };
  const coord = { role: 'coordinator', systemIncludes: COLLAB.projectName };
  const rules = [];
  // Child request first: a spawned DSH subagent gets the standard preset (not the project worker role), and the
  // only thing that identifies it is the prompt the parent's subagent tool was given.
  const childChunks = ['MIRA_CHILD_DONE '];
  for (let i = 1; i <= 9; i += 1) childChunks.push('并行子智能体探查中（第 ' + i + ' 步）…… ');
  childChunks.push('边界情况探查完成。');
  rules.push({ id: 'child-slow', match: { lastUserIncludes: '[MIRA_CHILD]' }, action: { type: 'final_text', text: 'MIRA_CHILD_DONE 并行探查完成。', chunks: childChunks, chunkDelayMs: 900 } });
  // Coordinator: two direct triggers (dispatch relay 1, relay 2), a third trigger after the restart (relay 3),
  // and the quiet task digest flow (read the digest, then answer the task through message_thread).
  const triggers = [
    { round: 1, relay: COLLAB.relay1 },
    { round: 2, relay: COLLAB.relay2 },
    { round: 3, relay: COLLAB.relay3 },
  ];
  for (const t of triggers) {
    const token = 'MIRA_T8_TRIGGER_' + t.round;
    rules.push({ id: 'coord-' + t.round + '-call', match: { ...coord, lastUserIncludes: token, calledToolsExclude: ['message_thread'] }, action: { type: 'tool_call', tool: 'message_thread', arguments: { thread_id: threadId, text: t.relay }, chunkDelayMs: 80 } });
    rules.push({ id: 'coord-' + t.round + '-final', match: { ...coord, lastUserIncludes: token, calledTools: ['message_thread'], lastRole: 'tool' }, action: { type: 'final_text', text: '协调者已派发第' + t.round + '次转达。', chunkDelayMs: 30 } });
  }
  rules.push({ id: 'coord-digest-read', match: { ...coord, wakeReason: 'digest', lastUserIncludes: '<mira-wake', calledToolsExclude: ['inbox_read'] }, action: { type: 'tool_call', tool: 'inbox_read', arguments: {}, chunkDelayMs: 60 } });
  rules.push({ id: 'coord-digest-relay', match: { ...coord, calledTools: ['inbox_read'], toolResultIncludes: 'MIRA_TASK_PROGRESS_1', calledToolsExclude: ['message_thread'] }, action: { type: 'tool_call', tool: 'message_thread', arguments: { thread_id: threadId, text: COLLAB.followup }, chunkDelayMs: 80 } });
  rules.push({ id: 'coord-digest-final', match: { ...coord, calledTools: ['inbox_read', 'message_thread'], toolResultIncludes: 'MIRA_TASK_PROGRESS_1', lastRole: 'tool' }, action: { type: 'final_text', text: '已把后续动作写回任务对话。', chunkDelayMs: 30 } });
  rules.push({ id: 'coord-digest-ack', match: { ...coord, wakeReason: 'digest', calledTools: ['inbox_read'], toolResultExcludes: ['MIRA_TASK_PROGRESS_1'] }, action: { type: 'final_text', text: '已读摘要。', chunkDelayMs: 20 } });
  rules.push({ id: 'coord-fallback', match: { ...coord }, action: { type: 'final_text', text: '收到。', chunkDelayMs: 20 } });
  // Worker: every wake starts with inbox_read; then the tool results after that wake tell which turn this is.
  rules.push({ id: 'w-wake', match: { ...worker, lastUserIncludes: '<mira-wake', calledToolsExclude: ['inbox_read'] }, action: { type: 'tool_call', tool: 'inbox_read', arguments: {}, chunkDelayMs: 60 } });
  // Relay 1: a long streamed answer; the steer is typed in the real Web composer while this stream is open.
  const firstChunks = ['MIRA_W1_FIRST ', '协作首轮进行中：正在梳理任务范围…… '];
  for (let i = 1; i <= 12; i += 1) firstChunks.push('继续推进第 ' + i + ' 步…… ');
  firstChunks.push('MIRA_W1_DONE');
  rules.push({ id: 'w-first-slow', match: { ...worker, lastUserIncludes: '<mira-wake', calledTools: ['inbox_read'], calledToolsExclude: ['post_message', 'subagent'], toolResultIncludes: 'MIRA_RELAY_1', toolResultExcludes: ['MIRA_RELAY_2', 'MIRA_RELAY_3', 'MIRA_FOLLOWUP_1', 'MIRA_STEER_1'] }, action: { type: 'final_text', text: 'MIRA_W1_FIRST 协作首轮进行中。MIRA_W1_DONE', chunks: firstChunks, chunkDelayMs: 1000 } });
  // Steer consumed as the next step of the same running turn: the last user message IS the typed steer.
  rules.push({ id: 'w-steer-ack', match: { ...worker, lastUserIncludes: 'MIRA_STEER_1', calledToolsExclude: ['post_message'] }, action: { type: 'tool_call', tool: 'post_message', arguments: { text: COLLAB.steerAck }, chunkDelayMs: 80 } });
  rules.push({ id: 'w-steer-done', match: { ...worker, lastUserIncludes: 'MIRA_STEER_1', calledTools: ['post_message'], lastRole: 'tool' }, action: { type: 'final_text', text: 'MIRA_W1_TURN_DONE', chunkDelayMs: 30 } });
  // Relay 2: spawn a real DSH subagent (the standard preset's subagent tool), then report in the same turn.
  rules.push({ id: 'w-relay2-child', match: { ...worker, calledTools: ['inbox_read'], calledToolsExclude: ['subagent'], toolResultIncludes: 'MIRA_RELAY_2' }, action: { type: 'tool_call', tool: 'subagent', arguments: { description: 'probe child run', name: 'probe', prompt: COLLAB.childPrompt }, chunkDelayMs: 80 } });
  rules.push({ id: 'w-relay2-after-child', match: { ...worker, calledTools: ['subagent'], calledToolsExclude: ['post_message'], lastRole: 'tool' }, action: { type: 'final_text', text: 'MIRA_PARENT_AFTER_CHILD 子智能体已在并行探查。', chunkDelayMs: 40 } });
  // Relay 3: report progress through post_message (digest:true) so the quiet task digest fires for the coordinator.
  rules.push({ id: 'w-relay3-progress', match: { ...worker, calledTools: ['inbox_read'], calledToolsExclude: ['post_message'], toolResultIncludes: 'MIRA_RELAY_3' }, action: { type: 'tool_call', tool: 'post_message', arguments: { text: COLLAB.progress }, chunkDelayMs: 80 } });
  rules.push({ id: 'w-progress-done', match: { ...worker, lastUserIncludes: '<mira-wake', calledTools: ['post_message'], lastRole: 'tool', toolResultIncludes: 'MIRA_RELAY_3' }, action: { type: 'final_text', text: 'MIRA_PROGRESS_POSTED', chunkDelayMs: 30 } });
  // Coordinator's follow-up written back into the task conversation wakes the same worker session again.
  rules.push({ id: 'w-followup-wake', match: { ...worker, calledTools: ['inbox_read'], calledToolsExclude: ['post_message'], toolResultIncludes: 'MIRA_FOLLOWUP_1' }, action: { type: 'tool_call', tool: 'post_message', arguments: { text: COLLAB.followupDone }, chunkDelayMs: 80 } });
  rules.push({ id: 'w-followup-done', match: { ...worker, lastRole: 'tool', calledTools: ['post_message'], toolResultIncludes: 'MIRA_FOLLOWUP_1' }, action: { type: 'final_text', text: 'MIRA_T8_FOLLOWUP_TURN_DONE', chunkDelayMs: 30 } });
  rules.push({ id: 'w-fallback', match: { ...worker }, action: { type: 'final_text', text: 'MIRA_W_FALLBACK', chunkDelayMs: 30 } });
  return { ticket: 8, generatedAt: new Date().toISOString(), rules };
}

function writeScript(scriptPath, script) {
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  const tmp = scriptPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(script, null, 2) + '\n');
  fs.renameSync(tmp, scriptPath);
}

class Evidence {
  constructor(options) {
    this.evidenceDir = options.evidenceDir;
    this.data = {
      schema: 'mira.verify.collab/v1', startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      interactions: [], checks: [], phases: [], screenshots: {}, failure: null,
      projectId: null, taskId: null, workerId: null, project: {}, receiptsDom: [], children: [], stubRequests: [], events: [],
    };
  }
  save() {
    this.data.checksPassed = this.data.checks.filter((c) => c.ok).length;
    this.data.checksTotal = this.data.checks.length;
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(this.evidenceDir, 'collab.json'), JSON.stringify(this.data, null, 2) + '\n');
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
    const rel = 'collab-' + name + '.png';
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

async function enterProjectTasks(page, actions, name) {
  await settleShell(page, actions);
  await gotoProjectsIndex(page, actions);
  await openProjectByName(page, name);
  await clickTab(page, '项目任务', actions);
  await waitPane(page, '.mp4-tgroups', 25000, '项目任务 task list');
}

async function createProjectUi(page, ev, auth, actions) {
  await settleShell(page, actions);
  await gotoProjectsIndex(page, actions);
  await sleep(700);
  const hasCreateForm = await callPage(page, () => Boolean(document.querySelector('.mp4-index form.mp-create input[placeholder]')));
  if (!hasCreateForm) await page.click('.mp4-index-head button');
  await page.waitFor("document.querySelector('.mp4-index form.mp-create input[placeholder]') ? true : null", { timeoutMs: 10000, description: 'create project form' });
  await page.fill('.mp4-index form.mp-create input[placeholder]', COLLAB.projectName);
  await page.fill('.mp4-index form.mp-create textarea', COLLAB.instructions);
  await page.fill('.mp4-index form.mp-create input[placeholder*="~/Projects"]', COLLAB.containerRepo);
  const iso = await callPage(page, () => {
    const label = Array.from(document.querySelectorAll('label')).find((l) => String(l.innerText || '').includes('每个任务用自己的工作副本'));
    if (!label) return { found: false };
    const input = label.querySelector('input[type="checkbox"]');
    return { found: true, checked: Boolean(input && input.checked) };
  });
  ev.check('project.isolatedOptionFound', iso.found, iso, { found: true });
  if (!iso.checked) { await page.clickNamed('每个任务用自己的工作副本', { selector: 'label', contains: true, timeoutMs: 8000 }); await sleep(300); }
  const before = await waitUntil(async () => {
    const snap = await serverSnapshot(auth, null);
    return ((snap.projects || []).find((p) => p.name === COLLAB.projectName) || {}).id || null;
  }, 5000, 'project row in state API before creation').catch(() => null);
  ev.check('project.didNotExistBeforeCreate', before === null, before, null);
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
    const hit = (snap.projects || []).find((p) => p.name === COLLAB.projectName);
    return hit ? hit.id : null;
  }, 20000, 'created project in state API');
  ev.data.projectId = id;
  ev.data.interactions.push('ui:create-project:' + COLLAB.projectName);
  return id;
}

async function addWorkerUi(page, actions, name, persona) {
  await clickTab(page, '项目设置', actions);
  await waitPane(page, 'form.mp-project-settings', 20000, '项目设置 form');
  await waitUntil(async () => { const v = await callPage(page, () => { const el = document.querySelector('.mp4-tabpane form.mp-project-settings input[aria-label="项目名"]'); return el ? String(el.value || '') : null; }); return v === COLLAB.projectName ? true : null; }, 10000, 'settings form keyed to project');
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

async function createTaskUi(page, actions, title, brief, workerName) {
  await page.clickText('新建任务', { timeoutMs: 8000 });
  await waitPane(page, 'form[aria-label="新建任务"]', 15000, '新建任务 form');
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
}

async function installReceiptSampler(page) {
  await callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    window.__t8 = { receipts: [], timer: null };
    window.__t8.timer = setInterval(() => {
      for (const el of document.querySelectorAll('.mp4-tabpane .mp-msg-receipt')) {
        if (!vis(el)) continue;
        const state = el.getAttribute('data-receipt');
        const text = String(el.innerText || '').replace(/\s+/g, ' ').trim();
        const arr = window.__t8.receipts;
        const last = arr[arr.length - 1];
        if (!last || last.state !== state || last.text !== text) arr.push({ t: Date.now(), state, text });
      }
    }, 80);
    return true;
  });
}

async function takeReceipts(page) {
  return callPage(page, () => ((window.__t8 && window.__t8.receipts) || []).slice());
}

async function openTaskNative(page, taskId, actions) {
  await waitUntil(async () => callPage(page, (id) => Boolean(document.querySelector('.mp4-trow[data-task-id="' + id + '"] button.mp4-row')), taskId), 15000, 'task row in list');
  await page.click('.mp4-trow[data-task-id="' + taskId + '"] button.mp4-row');
  actions.push('ui:open-task:' + taskId);
  await waitPane(page, '.mp4-tab-title', 25000, 'task tab opened for task ' + taskId);
  await waitUntil(async () => { const t = await composerText(page); return t !== null ? true : null; }, 20000, 'native task session composer');
  await sleep(300);
}

async function agentsRows(page) {
  return callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const panes = Array.from(document.querySelectorAll('.mp4-tabpane')).filter(vis);
    const out = { panes: panes.length, rows: [], main: [], text: '' };
    for (const pane of panes) {
      for (const r of pane.querySelectorAll('.mp4-row-child')) out.rows.push({ id: r.getAttribute('data-child-id'), state: r.getAttribute('data-child-state'), text: String(r.innerText || '').replace(/\s+/g, ' ').trim() });
      for (const r of pane.querySelectorAll('.mp4-row-static')) out.main.push(String(r.innerText || '').replace(/\s+/g, ' ').trim());
      if (pane.querySelector('.mp4-row')) out.text += String(pane.innerText || '').slice(0, 1200) + '\n';
    }
    return out;
  });
}

async function receiptDom(page) {
  return callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const panes = Array.from(document.querySelectorAll('.mp4-tabpane')).filter(vis);
    return panes.map((pane) => ({ title: (pane.querySelector('.mp4-tab-title') ? String(pane.querySelector('.mp4-tab-title').innerText || '') : '').trim(), receipts: Array.from(pane.querySelectorAll('.mp-msg-receipt')).map((el) => ({ state: el.getAttribute('data-receipt'), text: String(el.innerText || '').replace(/\s+/g, ' ').trim() })), timeline: Array.from(pane.querySelectorAll('li.mp4-tline')).map((li) => String(li.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 200)), text: String(pane.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 900) }));
  });
}

function cardOf(snap, threadId) {
  const t = (snap.project.threads || []).find((x) => x.id === threadId);
  if (!t) return null;
  return {
    id: t.id, title: t.title, status: t.status, state: t.state, assignee: t.assignee, assigneeName: t.assigneeName,
    sessionId: t.sessionId, dshSessionId: t.dshSessionId, children: t.children || [], experience: t.experience || null,
    timeline: (t.timeline || []).map((x) => ({ kind: x.kind, authorKind: x.author ? x.author.kind : null, text: x.text ? String(x.text).slice(0, 160) : null, receipt: x.receipt || null })),
  };
}

export async function runCollab(page, options) {
  const ev = new Evidence(options);
  const actions = ev.data.interactions;
  const auth = { origin: options.origin, cookie: options.cookie };
  const stubLogPath = options.stubLogPath;
  const dshHome = options.dshHome;
  const scriptPath = options.scriptPath;
  const entriesFrom = () => readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions');
  const endsFrom = () => readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions.end');
  const endOf = (requestId) => endsFrom().find((e) => e.requestId === requestId) || null;
  const eventsNow = () => ev.data.projectId ? readEvents(dshHome, ev.data.projectId) : [];
  const waitEntry = (ruleId, timeoutMs, description) => waitUntil(() => entriesFrom().find((e) => e.ruleId === ruleId) || null, timeoutMs, description || ('stub rule ' + ruleId));

  try {
    // ---------- 0. isolated git repository + real UI: project, member, task ----------
    prepareRepo(options.runDir);
    ev.phase('setup');
    ev.data.projectId = await createProjectUi(page, ev, auth, actions);
    const projectId = ev.data.projectId;
    await addWorkerUi(page, actions, COLLAB.workerName, COLLAB.persona);
    await createTaskUi(page, actions, COLLAB.taskTitle, COLLAB.taskBrief, COLLAB.workerName);
    await sleep(500);
    let snap = await serverSnapshot(auth, projectId);
    const project = snap.project;
    const thread = (project.threads || []).find((t) => t.title === COLLAB.taskTitle);
    const worker = (project.members || []).find((m) => m.name === COLLAB.workerName && m.role === 'worker');
    ev.check('project.createdWithWorktreeWorkspace', project.workspace && project.workspace.mode === 'worktree' && String(project.workspace.repository || '').includes('collab-repo'), project.workspace, { mode: 'worktree', repositoryIncludes: 'collab-repo' });
    ev.check('project.memberCreated', Boolean(worker), (project.members || []).map((m) => m.name), COLLAB.workerName);
    ev.check('project.taskAssignedToMember', Boolean(thread) && thread.assignee === worker.id, thread ? { id: thread.id, assignee: thread.assignee, title: thread.title } : null, worker.id);
    const TA = thread.id;
    const workerId = worker.id;
    ev.data.taskId = TA;
    ev.data.workerId = workerId;
    const coordSid = (project.coordinator || {}).sessionId || null;
    ev.check('project.coordinatorSessionBound', Boolean(coordSid), coordSid, 'session id');
    const threadsAtStart = (project.threads || []).length;
    const activeBefore = await waitUntil(async () => (await takeReceipts(page)).length >= 0, 1000, 'sampler live');
    writeScript(scriptPath, buildScript(TA));
    await installReceiptSampler(page);
    await ev.shot(page, '00-created');

    // ---------- 1. steer typed into the running task's real DSH 0.3 session ----------
    ev.phase('steer');
    await sendComposerMessage(page, ev, auth, stubLogPath, 'MIRA_T8_TRIGGER_1 请开始协作推进任务。');
    await waitEntry('coord-1-call', 20000);
    const workerWake = await waitEntry('w-wake', 30000);
    ev.check('steer.workerWokenByRelay', workerWake.prompt.roleKind === 'worker' && workerWake.prompt.workerThreadId === TA, { ruleId: workerWake.ruleId, roleKind: workerWake.prompt.roleKind, workerThreadId: workerWake.prompt.workerThreadId, wakeReason: workerWake.prompt.wakeReason }, { roleKind: 'worker', workerThreadId: TA });
    const firstSlow = await waitEntry('w-first-slow', 20000);
    const workerSessionId = await waitUntil(async () => { const s = await serverSnapshot(auth, projectId); const t = (s.project.threads || []).find((x) => x.id === TA); return t && t.sessionId ? t.sessionId : null; }, 20000, 'worker session bound to task');
    ev.data.workerSessionId = workerSessionId;
    ev.check('steer.coordinatorNotWorker', coordSid !== workerSessionId, { coordSid, workerSessionId }, 'different sessions');
    const pickSnap = await serverSnapshot(auth, projectId);
    ev.check('steer.singleThreadSoFar', (pickSnap.project.threads || []).length === threadsAtStart && threadsAtStart === 1, (pickSnap.project.threads || []).map((t) => t.title), { threads: threadsAtStart });
    await openTaskNative(page, TA, actions);
    const stillStreaming = !endOf(firstSlow.requestId);
    ev.check('steer.slowStreamOpenWhenSteerTyped', stillStreaming, { firstSlowRequestId: firstSlow.requestId, ended: Boolean(endOf(firstSlow.requestId)) }, 'stream still open');
    await ev.shot(page, '08-task-session-before-steer');
    await sendComposerMessage(page, ev, auth, stubLogPath, COLLAB.steerText);
    const deliveredEvent = await waitUntil(() => eventsNow().find((e) => e.type === 'steer.delivered' && e.key === 'w:' + TA) || null, 15000, 'steer.delivered event');
    ev.check('steer.deliveredFields', deliveredEvent.sessionId === workerSessionId && Number.isSafeInteger(deliveredEvent.seq) && Boolean(deliveredEvent.messageId), { key: deliveredEvent.key, sessionId: deliveredEvent.sessionId, seq: deliveredEvent.seq, messageId: deliveredEvent.messageId }, { sessionId: workerSessionId, seq: 'integer', messageId: 'id' });
    const humanSteer = eventsNow().filter((e) => e.type === 'message.posted' && e.native === true && e.author && e.author.kind === 'human' && String(e.text || '').includes('MIRA_STEER_1'));
    ev.check('steer.mirroredOnceIntoTimeline', humanSteer.length === 1 && humanSteer[0].threadId === TA, humanSteer.map((e) => ({ seq: e.seq, messageId: e.messageId, threadId: e.threadId, text: String(e.text || '').slice(0, 80) })), 1);
    ev.check('steer.deliveredMatchesMirroredMessage', humanSteer[0].messageId === deliveredEvent.messageId && deliveredEvent.seq === humanSteer[0].seq, { eventMessageId: deliveredEvent.messageId, mirroredMessageId: humanSteer[0].messageId, eventSeq: deliveredEvent.seq, mirroredSeq: humanSteer[0].seq }, 'same messageId and seq');
    const deliveredDom = await waitUntil(async () => (await takeReceipts(page)).find((r) => r.state === 'delivered') || null, 15000, 'task panel DOM shows delivered receipt');
    ev.check('steer.deliveredShownInTaskPanel', String(deliveredDom.text || '').includes('已送达执行者'), deliveredDom, 'text 已送达执行者');
    ev.data.receiptDomAtDelivered = await receiptDom(page);
    await ev.shot(page, '09-steer-delivered');
    const firstSlowEnd = await waitUntil(() => endOf(firstSlow.requestId), 30000, 'first slow worker stream finished');
    ev.check('steer.firstStreamCompletedNotAborted', firstSlowEnd.aborted === false && Number.isFinite(firstSlowEnd.finishedAt) && firstSlowEnd.finishedAt - firstSlow.startedAt > 5000, { aborted: firstSlowEnd.aborted, durationMs: firstSlowEnd.durationMs, finishedAt: firstSlowEnd.finishedAt, startedAt: firstSlow.startedAt }, { aborted: false, heldOpen: '> 5000ms' });
    const processedEvent = await waitUntil(() => eventsNow().find((e) => e.type === 'steer.processed' && e.messageId === humanSteer[0].messageId) || null, 30000, 'steer.processed event');
    ev.check('steer.processedFields', processedEvent.key === 'w:' + TA && processedEvent.sessionId === workerSessionId && processedEvent.seq === deliveredEvent.seq, { key: processedEvent.key, sessionId: processedEvent.sessionId, seq: processedEvent.seq }, { key: 'w:' + TA, sessionId: workerSessionId, seq: deliveredEvent.seq });
    const steerEntry = await waitUntil(() => entriesFrom().find((e) => e.ruleId === 'w-steer-ack') || null, 25000, 'worker model request that consumed the steer');
    // The scripted rule w-steer-ack only matches when the joined wake/steer user text carries MIRA_STEER_1, and the
    // reply is the post_message tool call with the steer acknowledgement: proof the same worker session consumed it.
    ev.check('steer.textReachedSameWorkerSession', steerEntry.ruleId === 'w-steer-ack' && steerEntry.prompt.roleKind === 'worker' && steerEntry.prompt.workerThreadId === TA && String(steerEntry.prompt.lastUserFull || '').includes('MIRA_STEER_1') && Boolean(steerEntry.toolCall) && steerEntry.toolCall.name === 'post_message' && String(steerEntry.toolCall.arguments || '').includes('MIRA_STEER_ACK_1'), { ruleId: steerEntry.ruleId, roleKind: steerEntry.prompt.roleKind, workerThreadId: steerEntry.prompt.workerThreadId, wakeReason: steerEntry.prompt.wakeReason, toolCall: steerEntry.toolCall ? { name: steerEntry.toolCall.name, arguments: String(steerEntry.toolCall.arguments).slice(0, 240) } : null, lastUserFull: String(steerEntry.prompt.lastUserFull || '').slice(0, 400) }, { ruleId: 'w-steer-ack', roleKind: 'worker', workerThreadId: TA, lastUserFullIncludes: 'MIRA_STEER_1', toolCall: 'post_message', argumentsInclude: 'MIRA_STEER_ACK_1' });
    ev.check('steer.consumedAfterPreviousStepFinished', steerEntry.startedAt >= firstSlowEnd.finishedAt, { steerStartedAt: steerEntry.startedAt, firstFinishedAt: firstSlowEnd.finishedAt }, '>= first finished');
    const processedDom = await waitUntil(async () => (await takeReceipts(page)).find((r) => r.state === 'processed') || null, 20000, 'task panel DOM shows processed receipt');
    ev.check('steer.processedShownInTaskPanel', String(processedDom.text || '').includes('已处理'), processedDom, 'text 已处理');
    ev.data.receiptDomAtProcessed = await receiptDom(page);
    await ev.shot(page, '10-steer-processed');
    const steerDone = await waitUntil(() => entriesFrom().find((e) => e.ruleId === 'w-steer-done') || null, 25000, 'worker finished the steered step');
    const steerAckEnd = await waitUntil(() => endOf(steerDone.requestId), 15000, 'steer follow-up stream finished');
    ev.check('steer.workerAnsweredAfterSteer', steerAckEnd.aborted === false, { aborted: steerAckEnd.aborted, ruleId: steerDone.ruleId }, { aborted: false });
    const turn1 = await waitUntil(() => eventsNow().find((e) => e.type === 'turn.ended' && e.key === 'w:' + TA && e.seq > deliveredEvent.seq) || null, 30000, 'worker turn ended after steer');
    ev.check('steer.sameSessionReusedForTurn', turn1.sessionId === workerSessionId, turn1.sessionId, workerSessionId);
    const evs1 = eventsNow();
    const boundForTask = evs1.filter((e) => e.type === 'session.bound' && e.key === 'w:' + TA);
    ev.check('steer.singleSessionBindingForTask', boundForTask.length === 1 && boundForTask[0].sessionId === workerSessionId, boundForTask.map((e) => ({ seq: e.seq, sessionId: e.sessionId })), { count: 1, sessionId: workerSessionId });
    const openedForTask = evs1.filter((e) => e.type === 'thread.opened' && e.threadId === TA);
    ev.check('steer.singleThreadOpened', openedForTask.length === 1, openedForTask.length, 1);
    const receiptsDom = await takeReceipts(page);
    ev.data.receiptsDom = receiptsDom;
    ev.data.project.afterSteer = { card: cardOf(await serverSnapshot(auth, projectId), TA), events: evs1.filter((e) => ['message.posted', 'steer.delivered', 'steer.processed', 'turn.ended', 'inbox.acked'].includes(e.type)).map((e) => ({ seq: e.seq, type: e.type, key: e.key, messageId: e.messageId, threadId: e.threadId, sessionId: e.sessionId, authorId: e.author && e.author.id, authorKind: e.author && e.author.kind, cursor: e.cursor, text: typeof e.text === 'string' ? e.text.slice(0, 100) : undefined })) };

    // ---------- 2. real DSH 0.3 subagent: running -> ended after refresh -> persisted after Web restart ----------
    ev.phase('subagent');
    await enterProjectTasks(page, actions, COLLAB.projectName);
    await sendComposerMessage(page, ev, auth, stubLogPath, 'MIRA_T8_TRIGGER_2 请让执行者派生一个子智能体做并行探查。');
    await waitEntry('coord-2-call', 20000);
    await waitEntry('w-relay2-child', 30000);
    const childEntry = await waitEntry('child-slow', 30000);
    ev.check('subagent.childRequestIsRealModelCall', Boolean(childEntry) && childEntry.ruleId === 'child-slow' && String(childEntry.prompt.lastUserFull || '').includes('[MIRA_CHILD]') && childEntry.decision === 'final_text', { ruleId: childEntry.ruleId, roleKind: childEntry.prompt.roleKind, workerThreadId: childEntry.prompt.workerThreadId, lastUserFull: String(childEntry.prompt.lastUserFull || '').slice(0, 240) }, { ruleId: 'child-slow', lastUserFullIncludes: '[MIRA_CHILD]' });
    const childNow = await waitUntil(async () => {
      const s = await serverSnapshot(auth, projectId);
      const t = (s.project.threads || []).find((x) => x.id === TA);
      const ch = (t && t.children) || [];
      const hit = ch.find((c) => String(c.label || c.name || '').toLowerCase().includes('probe'));
      return hit ? { children: ch, thread: { id: t.id, sessionId: t.sessionId, status: t.status, state: t.state } } : null;
    }, 20000, 'task children include the probe subagent in /state');
    const child = childNow.children.find((c) => String(c.label || c.name || '').toLowerCase().includes('probe'));
    ev.check('subagent.childRunningInState', child.running === true || child.status === 'running', { id: child.id, label: child.label, name: child.name, mode: child.mode, running: child.running, status: child.status, detail: child.detail, parentId: child.parentId, rootSessionId: child.rootSessionId, depth: child.depth }, { running: true });
    ev.check('subagent.childBelongsToWorkerSession', child.rootSessionId === workerSessionId && String(child.parentId || '') === workerSessionId && Number(child.depth) >= 1, { rootSessionId: child.rootSessionId, parentId: child.parentId, depth: child.depth }, { rootSessionId: workerSessionId, parentId: workerSessionId, depth: '>= 1' });
    ev.check('subagent.childModeIsReal', typeof child.mode === 'string' && ['one-shot', 'continuable', 'external', 'unknown'].includes(child.mode), child.mode, 'DSH subagent mode');
    ev.check('subagent.threadSessionUnchanged', childNow.thread.sessionId === workerSessionId, childNow.thread.sessionId, workerSessionId);
    ev.data.children.push({ phase: 'running', child, at: new Date().toISOString() });
    // UI: open the task and its 并行执行 tab while the subagent is still running.
    await openTaskNative(page, TA, actions);
    await clickTab(page, '并行执行', actions);
    await waitPane(page, '.mp4-row-child', 15000, '并行执行 child row');
    const runningRows = await waitUntil(async () => { const r = await agentsRows(page); return r.rows.some((x) => String(x.text).includes('probe')) ? r : null; }, 10000, 'child row labelled probe');
    const runningRow = runningRows.rows.find((x) => String(x.text).includes('probe'));
    ev.check('subagent.uiRowShowsChildRunningForOwner', runningRow.state === 'running' && runningRow.text.includes('运行中') && runningRow.text.includes(COLLAB.workerName), runningRows, { state: 'running', textIncludes: ['运行中', COLLAB.workerName] });
    ev.check('subagent.uiShowsMainSessionRow', runningRows.main.some((m) => m.includes('主会话')), runningRows.main, '主会话 row');
    ev.data.agentsDomRunning = runningRows;
    await ev.shot(page, '20-subagent-running');
    const childEnd = await waitUntil(() => endOf(childEntry.requestId), 40000, 'child model stream finished');
    ev.check('subagent.childStreamCompletedNotAborted', childEnd.aborted === false && childEnd.finishedAt - childEntry.startedAt > 3000, { aborted: childEnd.aborted, durationMs: childEnd.durationMs, finishedAt: childEnd.finishedAt, startedAt: childEntry.startedAt }, { aborted: false, heldOpen: '> 3000ms' });
    const childIdle = await waitUntil(async () => {
      const s = await serverSnapshot(auth, projectId);
      const t = (s.project.threads || []).find((x) => x.id === TA);
      const hit = ((t && t.children) || []).find((c) => c.id === child.id);
      if (!hit) return { gone: true, children: (t && t.children) || [] };
      return hit.running === false && hit.status !== 'running' ? { hit, children: t.children } : null;
    }, 30000, 'child no longer running after its stream ended (children TTL)');
    ev.check('subagent.childStillListedAfterEnd', Boolean(childIdle.hit) && childIdle.hit.id === child.id, childIdle.children, child.id);
    ev.data.children.push({ phase: 'ended', child: childIdle.hit, at: new Date().toISOString() });
    // Refresh the page: the child stays visible under the same owner, now ended (not running).
    await page.reload({ timeoutMs: 45000 });
    await sleep(900);
    await enterProjectTasks(page, actions, COLLAB.projectName);
    await openTaskNative(page, TA, actions);
    await clickTab(page, '并行执行', actions);
    await waitPane(page, '.mp4-row-child', 15000, '并行执行 child row after refresh');
    const endedRows = await waitUntil(async () => { const r = await agentsRows(page); return r.rows.some((x) => String(x.text).includes('probe')) ? r : null; }, 10000, 'child row after refresh');
    const endedRow = endedRows.rows.find((x) => String(x.text).includes('probe'));
    ev.check('subagent.uiRowAfterRefreshShowsChildEnded', ['ended', 'persisted', 'stopping'].includes(endedRow.state) && endedRow.state !== 'running' && endedRow.text.includes(COLLAB.workerName) && !endedRow.text.includes('运行中'), endedRows, { state: 'not running', textIncludes: COLLAB.workerName });
    ev.data.agentsDomEnded = endedRows;
    await ev.shot(page, '21-subagent-ended-after-refresh');
    // Restart only DSH Web (same container, same /verify): the session store is not loaded in memory, the child is
    // rebuilt from DSH's own subagent catalog and shown as persisted.
    const persistedRestart = await options.restart('persisted');
    auth.cookie = persistedRestart.cookie;
    await page.goto(persistedRestart.launchUrl, { timeoutMs: 60000 });
    await sleep(1200);
    await installReceiptSampler(page);
    await enterProjectTasks(page, actions, COLLAB.projectName);
    await openTaskNative(page, TA, actions);
    await clickTab(page, '并行执行', actions);
    await waitPane(page, '.mp4-row-child', 20000, '并行执行 child row after Web restart');
    const persistedRows = await waitUntil(async () => { const r = await agentsRows(page); return r.rows.some((x) => String(x.text).includes('probe')) ? r : null; }, 15000, 'persisted child row after restart');
    const persistedRow = persistedRows.rows.find((x) => String(x.text).includes('probe'));
    ev.check('subagent.uiRowAfterRestartShowsPersisted', persistedRow.state === 'persisted' && persistedRow.text.includes('已保存') && persistedRow.text.includes(COLLAB.workerName) && !persistedRow.text.includes('运行中'), persistedRows, { state: 'persisted', textIncludes: ['已保存', COLLAB.workerName] });
    ev.data.agentsDomPersisted = persistedRows;
    const persistedSnap = await serverSnapshot(auth, projectId);
    const persistedThread = (persistedSnap.project.threads || []).find((x) => x.id === TA);
    const persistedChild = (persistedThread.children || []).find((c) => c.id === child.id);
    ev.check('subagent.persistedInStateAfterRestart', Boolean(persistedChild) && persistedChild.running === false && ['not_loaded', 'idle'].includes(persistedChild.status) && persistedThread.sessionId === workerSessionId, persistedChild ? { id: persistedChild.id, label: persistedChild.label, mode: persistedChild.mode, running: persistedChild.running, status: persistedChild.status, rootSessionId: persistedChild.rootSessionId, depth: persistedChild.depth, threadSessionId: persistedThread.sessionId } : null, { running: false, status: 'not_loaded', threadSessionId: workerSessionId });
    ev.data.children.push({ phase: 'persisted-after-restart', child: persistedChild, at: new Date().toISOString() });
    await ev.shot(page, '30-subagent-persisted-after-restart');

    // ---------- 3. quiet task digest wakes the coordinator, who writes a follow-up back into the same task ----------
    ev.phase('digest');
    const coordBefore = (await serverSnapshot(auth, projectId)).project.coordinator || {};
    await enterProjectTasks(page, actions, COLLAB.projectName);
    const progressSeqBefore = Math.max(0, ...eventsNow().filter((e) => typeof e.seq === 'number').map((e) => e.seq));
    await sendComposerMessage(page, ev, auth, stubLogPath, 'MIRA_T8_TRIGGER_3 请让执行者汇报当前任务进展。');
    await waitEntry('coord-3-call', 20000);
    const progressPost = await waitEntry('w-relay3-progress', 30000);
    ev.check('digest.progressPostedThroughPostMessage', String(progressPost.toolCall && progressPost.toolCall.arguments || '').includes('MIRA_TASK_PROGRESS_1'), progressPost.toolCall ? { name: progressPost.toolCall.name, arguments: String(progressPost.toolCall.arguments).slice(0, 240) } : null, { tool: 'post_message', argumentsInclude: 'MIRA_TASK_PROGRESS_1' });
    const progressEvent = await waitUntil(() => eventsNow().find((e) => e.seq > progressSeqBefore && e.type === 'message.posted' && e.threadId === TA && String(e.text || '').includes('MIRA_TASK_PROGRESS_1')) || null, 20000, 'progress message committed to the task');
    ev.check('digest.progressMessageIsDigestibleTaskReply', progressEvent.digest === true && progressEvent.author && progressEvent.author.kind === 'assistant' && progressEvent.threadId === TA, { seq: progressEvent.seq, digest: progressEvent.digest, author: progressEvent.author, threadId: progressEvent.threadId, sessionId: progressEvent.sessionId }, { digest: true, authorKind: 'assistant', threadId: TA });
    const digestWake = await waitUntil(() => entriesFrom().find((e) => e.ruleId === 'coord-digest-read' && String(e.startedAt || 0) >= progressPost.startedAt) || null, 25000, 'coordinator woken by the quiet task digest');
    // coord-digest-read only matches a coordinator wake with wakeReason=digest; the joined wake text must carry the
    // 任务动态 flag that only digest:true events add to a coordinator's wake.
    const digestWakeText = String(digestWake.prompt.lastUserFull || '');
    ev.check('digest.coordinatorWokenWithTaskProgressSummary', digestWake.ruleId === 'coord-digest-read' && digestWake.prompt.roleKind === 'coordinator' && digestWake.prompt.wakeReason === 'digest' && digestWakeText.includes('<mira-wake') && digestWakeText.includes('reason="digest"') && digestWakeText.includes('任务动态'), { ruleId: digestWake.ruleId, roleKind: digestWake.prompt.roleKind, wakeReason: digestWake.prompt.wakeReason, wakeText: digestWakeText.slice(0, 900) }, { ruleId: 'coord-digest-read', roleKind: 'coordinator', wakeReason: 'digest', wakeIncludes: ['<mira-wake', 'reason="digest"', '任务动态'] });
    ev.data.digest = { wakeRequestId: digestWake.requestId, wakeText: digestWakeText.slice(0, 8000), progressAt: progressPost.startedAt, wakeAt: digestWake.startedAt };
    const digestInbox = await waitUntil(() => entriesFrom().find((e) => e.ruleId === 'coord-digest-relay') || null, 20000, 'coordinator read the digest and decided to answer the task');
    const digestToolResults = (digestInbox.toolResults || []).map((r) => String(r && r.content || ''));
    ev.check('digest.inboxReadToolResultCarriesTaskProgress', digestInbox.ruleId === 'coord-digest-relay' && digestInbox.prompt.roleKind === 'coordinator' && (digestInbox.prompt.calledToolsAfterUser || []).includes('inbox_read') && digestToolResults.some((content) => content.includes('<task-digest') && content.includes('MIRA_TASK_PROGRESS_1') && content.includes(`https://task.local/${TA}`) && content.includes(COLLAB.taskTitle)), { ruleId: digestInbox.ruleId, calledToolsAfterUser: digestInbox.prompt.calledToolsAfterUser, toolResults: digestToolResults.map((c) => c.slice(0, 1200)) }, { ruleId: 'coord-digest-relay', toolResultIncludes: ['<task-digest', 'MIRA_TASK_PROGRESS_1', `https://task.local/${TA}`, COLLAB.taskTitle] });
    ev.check('digest.coordinatorWritesFollowupBackToOriginalTask', Boolean(digestInbox.toolCall) && digestInbox.toolCall.name === 'message_thread' && String(digestInbox.toolCall.arguments || '').includes(TA) && String(digestInbox.toolCall.arguments || '').includes('MIRA_FOLLOWUP_1'), digestInbox.toolCall ? { name: digestInbox.toolCall.name, arguments: String(digestInbox.toolCall.arguments).slice(0, 400) } : null, { toolCall: 'message_thread', argumentsInclude: [TA, 'MIRA_FOLLOWUP_1'] });
    ev.check('digest.coordinatorSessionStableDuringDigest', (await serverSnapshot(auth, projectId)).project.coordinator.sessionId === coordSid, (await serverSnapshot(auth, projectId)).project.coordinator.sessionId, coordSid);
    const digestFinal = await waitUntil(() => entriesFrom().find((e) => e.ruleId === 'coord-digest-final') || null, 20000, 'coordinator finished writing back');
    const digestFinalEnd = await waitUntil(() => endOf(digestFinal.requestId), 15000, 'coordinator final stream finished');
    ev.check('digest.coordinatorStreamsCompleted', digestFinalEnd.aborted === false, { aborted: digestFinalEnd.aborted }, { aborted: false });
    const followupPosted = await waitEntry('w-followup-wake', 30000);
    ev.check('digest.workerWokenAgainByIdleSession', followupPosted.prompt.roleKind === 'worker' && followupPosted.prompt.workerThreadId === TA, { ruleId: followupPosted.ruleId, roleKind: followupPosted.prompt.roleKind, workerThreadId: followupPosted.prompt.workerThreadId, wakeReason: followupPosted.prompt.wakeReason }, { roleKind: 'worker', workerThreadId: TA });
    const evsAfterDigest = eventsNow();
    const relays = evsAfterDigest.filter((e) => e.type === 'relay.sent' && e.toThreadId === TA && String(e.text || '').includes('MIRA_FOLLOWUP_1'));
    ev.check('digest.followupWrittenBackAsRelay', relays.length === 1, relays.map((e) => ({ seq: e.seq, relayId: e.relayId, from: e.from, fromThreadId: e.fromThreadId, toThreadId: e.toThreadId, to: e.to, text: String(e.text || '').slice(0, 140) })), 1);
    const relayFrom = relays[0].from;
    ev.check('digest.relayAuthorIsCoordinator', (relayFrom && relayFrom.id === 'coordinator') || relayFrom === 'coordinator', relayFrom, 'coordinator');
    ev.check('digest.relayTargetsOriginalTaskOnly', JSON.stringify(relays[0].to) === JSON.stringify(['w:' + TA]) && relays[0].fromThreadId === undefined, { to: relays[0].to, fromThreadId: relays[0].fromThreadId }, { to: ['w:' + TA], fromThreadId: null });
    const followupDone = await waitEntry('w-followup-done', 30000);
    const followupEnd = await waitUntil(() => endOf(followupDone.requestId), 15000, 'worker completed the coordinator follow-up');
    ev.check('digest.workerCompletedFollowup', followupEnd.aborted === false, { aborted: followupEnd.aborted }, { aborted: false });
    const followupMsg = await waitUntil(() => eventsNow().find((e) => e.seq > relays[0].seq && e.type === 'message.posted' && e.threadId === TA && String(e.text || '').includes('MIRA_FOLLOWUP_DONE')) || null, 20000, 'follow-up reply committed to the original task');
    ev.check('digest.followupReplyInsideOriginalTaskConversation', followupMsg.threadId === TA && followupMsg.author && followupMsg.author.kind === 'assistant' && followupMsg.author.id === progressEvent.author.id, { seq: followupMsg.seq, threadId: followupMsg.threadId, author: followupMsg.author, text: String(followupMsg.text || '').slice(0, 120) }, { threadId: TA, authorKind: 'assistant', authorId: 'same worker author as the task progress reply' });
    const finalSnap = await serverSnapshot(auth, projectId);
    const finalThread = (finalSnap.project.threads || []).find((x) => x.id === TA);
    ev.check('digest.noSecondTaskOrSessionCreated', (finalSnap.project.threads || []).length === threadsAtStart && finalThread.sessionId === workerSessionId, { threads: (finalSnap.project.threads || []).map((t) => ({ id: t.id, title: t.title, sessionId: t.sessionId })), workerSessionId }, { threads: threadsAtStart, sessionId: workerSessionId });
    const boundFinal = eventsNow().filter((e) => e.type === 'session.bound' && e.key === 'w:' + TA);
    ev.check('digest.stillSingleWorkerSessionBinding', boundFinal.length === 1 && boundFinal[0].sessionId === workerSessionId, boundFinal.map((e) => ({ seq: e.seq, sessionId: e.sessionId })), { count: 1, sessionId: workerSessionId });
    ev.check('digest.coordinatorSessionUnchanged', finalSnap.project.coordinator.sessionId === coordSid && coordBefore.sessionId === coordSid, { before: coordBefore.sessionId, after: finalSnap.project.coordinator.sessionId }, coordSid);
    const coordAcked = eventsNow().filter((e) => e.type === 'inbox.acked' && e.key === 'coordinator');
    ev.check('digest.coordinatorInboxCursorAdvanced', coordAcked.length > 0 && coordAcked.some((e) => Number(e.cursor) > 0), coordAcked.map((e) => ({ seq: e.seq, cursor: e.cursor })), 'inbox.acked cursor > 0');
    // The worker's inbox cursor is acknowledged by the driver when its turn ends, a moment after the final stream chunk.
    const workerCursorAdvanced = (e) => Number(e.cursor) >= progressEvent.seq || Number(e.cursor) >= followupMsg.seq;
    const workerAcked = await waitUntil(() => { const acked = eventsNow().filter((e) => e.type === 'inbox.acked' && e.key === 'w:' + TA); return acked.some(workerCursorAdvanced) ? acked : null; }, 15000, 'worker inbox.acked cursor to advance past the task progress reply', 30000).catch(() => eventsNow().filter((e) => e.type === 'inbox.acked' && e.key === 'w:' + TA));
    ev.check('digest.workerInboxCursorAdvanced', workerAcked.some(workerCursorAdvanced), workerAcked.map((e) => ({ seq: e.seq, cursor: e.cursor })), { cursorAtLeast: progressEvent.seq });
    await enterProjectTasks(page, actions, COLLAB.projectName);
    await openTaskNative(page, TA, actions);
    await sleep(500);
    ev.data.taskPanelFinal = await receiptDom(page);
    await ev.shot(page, '40-task-conversation-after-followup');

    // ---------- evidence ----------
    const evsFinal = eventsNow();
    ev.data.events = evsFinal.map((e) => ({ seq: e.seq, at: e.at, type: e.type, key: e.key, threadId: e.threadId, fromThreadId: e.fromThreadId, toThreadId: e.toThreadId, messageId: e.messageId, sessionId: e.sessionId, authorId: e.author && e.author.id, authorKind: e.author && e.author.kind, relayId: e.relayId, state: e.state, cursor: e.cursor, digest: e.digest, native: e.native, text: typeof e.text === 'string' ? e.text.slice(0, 300) : undefined }));
    ev.data.stubRequests = entriesFrom().filter((e) => e.prompt && ['worker', 'coordinator'].includes(e.prompt.roleKind) || e.ruleId === 'child-slow').map((e) => ({ requestId: e.requestId, at: e.at, startedAt: e.startedAt, ruleId: e.ruleId, decision: e.decision, roleKind: e.prompt && e.prompt.roleKind, workerThreadId: e.prompt && e.prompt.workerThreadId, wakeReason: e.prompt && e.prompt.wakeReason, toolCallName: e.toolCall ? e.toolCall.name : null, lastUserTail: String(e.lastUser || '').slice(-260), toolResultSnippet: e.prompt && e.prompt.toolResultSnippet ? String(e.prompt.toolResultSnippet).slice(-200) : null, end: (() => { const end = endOf(e.requestId); return end ? { finishedAt: end.finishedAt, durationMs: end.durationMs, aborted: end.aborted } : null; })() }));
    ev.data.ruleIdsSeen = [...new Set(entriesFrom().map((e) => e.ruleId).filter(Boolean))];
    ev.data.project.final = { card: cardOf(finalSnap, TA), coordinator: finalSnap.project.coordinator, threads: (finalSnap.project.threads || []).map((t) => ({ id: t.id, title: t.title, sessionId: t.sessionId, status: t.status, state: t.state })) };
    ev.data.status = 'passed';
    ev.data.finishedAt = new Date().toISOString();
    ev.save();
    return { evidence: 'evidence/collab.json', checksPassed: ev.data.checksPassed, checksTotal: ev.data.checksTotal, projectId, threadId: TA, workerSessionId, childId: child.id, screenshots: ev.data.screenshots };
  } catch (error) {
    ev.data.status = 'failed';
    ev.data.failure = String(error && error.stack ? error.stack : error).slice(0, 4000);
    try {
      const snap = ev.data.projectId ? await serverSnapshot(auth, ev.data.projectId) : null;
      ev.data.project.failureProbe = {
        stubTail: readStubLog(stubLogPath).slice(-24).map((e) => e.event === 'chat.completions' ? { event: e.event, at: e.at, requestId: e.requestId, startedAt: e.startedAt, ruleId: e.ruleId, decision: e.decision, toolCall: e.toolCall ? { name: e.toolCall.name, arguments: String(e.toolCall.arguments || '').slice(0, 200) } : null, prompt: e.prompt ? { roleKind: e.prompt.roleKind, workerThreadId: e.prompt.workerThreadId, wakeReason: e.prompt.wakeReason, calledToolsAfterUser: e.prompt.calledToolsAfterUser, lastUserSnippet: String(e.prompt.lastUserSnippet || '').slice(0, 260), lastUserTail: String(e.prompt.lastUserTail || '').slice(-260), toolResultSnippet: String(e.prompt.toolResultSnippet || '').slice(-260) } : null, lastUser: String(e.lastUser || '').slice(-600), roles: e.roles } : { event: e.event, at: e.at, requestId: e.requestId, ruleId: e.ruleId, decision: e.decision, durationMs: e.durationMs, aborted: e.aborted }),
        eventsTail: ev.data.projectId ? readEvents(dshHome, ev.data.projectId).slice(-40).map((e) => ({ seq: e.seq, type: e.type, key: e.key, threadId: e.threadId, sessionId: e.sessionId, from: e.from, to: e.to, messageId: e.messageId, author: e.author, digest: e.digest, native: e.native, cursor: e.cursor, text: typeof e.text === 'string' ? e.text.slice(0, 120) : undefined })) : [],
        children: snap ? (((snap.project.threads || []).find((x) => x.id === ev.data.taskId) || {}).children || []) : [],
        card: snap ? cardOf(snap, ev.data.taskId) : null,
        receiptsDom: await takeReceipts(page).catch(() => []),
        pane: await receiptDom(page).catch(() => null),
        agents: await agentsRows(page).catch(() => null),
        pageErrors: (page.errors || []).slice(-10),
        paneErrors: await paneErrors(page).catch(() => []),
      };
    } catch (probeError) {
      ev.data.project.failureProbe = { probeError: String(probeError && probeError.message ? probeError.message : probeError) };
    }
    try { await ev.shot(page, 'failure'); } catch { /* ignore */ }
    ev.save();
    throw error;
  }
}
