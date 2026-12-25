// Ticket #15 verification scenario: real project automations created from the Web UI and action API,
// registered through the genuine DSH 0.3 schedule service, delivered on their real due time to the project
// coordinator, paused/re-enabled with native deletion + a fresh generation, and reconciled across a full Web restart.
import fs from 'node:fs';
import path from 'node:path';
import { OWNER, settleShell, gotoProjectsIndex, openProjectRow, clickTab } from './owner-scenario.mjs';
import { waitUntil, readStubLog, sessionStoreInfo, dshNativeEmptyHubDrafts } from './chat-scenario.mjs';

export const REPLY_TOKEN = 'MIRA_T15_AUTOMATION_REPLY_OK';
export const TITLE_A = 't15 每分钟巡检';
export const TITLE_B = 't15 一次投递';
export const TITLE_C = 't15 停用不触发';
export const TITLE_D = 't15 重启后投递';
export const PROMPT_A = '每轮巡检结束后用固定标记回复项目会话（' + REPLY_TOKEN + '）。';
export const PROMPT_B = '一次性提醒：执行投递检查并回复 ' + REPLY_TOKEN;
export const PROMPT_C = '这个计划会在到期前停用；重新启用后只投递一次，回复 ' + REPLY_TOKEN;
export const PROMPT_D = '完整重启后仍在有效期内的提醒：投递一次并回复 ' + REPLY_TOKEN;
export const RULE_READ = 't15-automation-read';
export const RULE_REPLY = 't15-automation-reply';
export const B_AFTER_SECONDS = 5;
export const C_AFTER_SECONDS = 20;
export const D_AFTER_SECONDS = 360;
export const GRACE_MS = 8000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const norm = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const errorText = (error) => String(error && error.message ? error.message : error);

async function sleepUntil(timestamp) {
  const wait = timestamp - Date.now();
  if (wait > 0) await sleep(wait);
}

function automationRules() {
  return [
    {
      id: RULE_READ,
      match: { role: 'coordinator', lastUserIncludes: ['<mira-wake', 'reason="automation"'], calledToolsExclude: ['inbox_read'] },
      action: { type: 'tool_call', tool: 'inbox_read', arguments: {} },
    },
    {
      id: RULE_REPLY,
      match: { role: 'coordinator', lastUserIncludes: ['<mira-wake', 'reason="automation"'], calledTools: ['inbox_read'], toolResultIncludes: ['automation_triggered', REPLY_TOKEN] },
      action: { type: 'final_text', text: REPLY_TOKEN },
    },
  ];
}

// Keep every rule already written by earlier scenarios in place; the two automation rules are additive and first,
// so they only claim coordinator turns that carry the automation wake and the delivered project inbox item.
export function buildAutomationScript(existing) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const rules = Array.isArray(base.rules) ? base.rules : [];
  const others = rules.filter((rule) => !rule || (rule.id !== RULE_READ && rule.id !== RULE_REPLY));
  return { ...base, rules: [...automationRules(), ...others] };
}

export function automationChatReplies(chat, token = REPLY_TOKEN) {
  return (Array.isArray(chat) ? chat : []).filter((m) => m && m.native === true && m.threadId === null && m.author && m.author.kind === 'assistant' && m.author.id === 'coordinator' && m.text === token);
}

export function triggeredFor(events, automationId) {
  return (Array.isArray(events) ? events : []).filter((event) => event && event.type === 'automation.triggered' && event.automationId === automationId);
}

function timerMarker(task) {
  return 'MIRA_PROJECTS_TIMER:' + task.id + ':' + task.epoch;
}

function callPage(page, fn, ...args) {
  return page.evaluate('(' + fn.toString() + ')(' + args.map((arg) => JSON.stringify(arg)).join(',') + ')');
}

class AutomationEvidence {
  constructor(phase, options) {
    this.prefix = options.prefix || 'automation';
    this.evidenceDir = options.evidenceDir;
    this.data = {
      schema: 'mira.verify.automations/v1', phase, startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      interactions: [], checks: [], screenshots: {}, probes: {}, timeline: [], failure: null,
    };
  }
  fileName() { return this.prefix === 'automation' ? 'automation.json' : 'automation-after-restart.json'; }
  check(name, cond, actual, expected) {
    this.data.checks.push({ name, ok: Boolean(cond), actual: actual === undefined ? null : actual, expected: expected === undefined ? true : expected });
    if (!cond) throw new Error('assertion failed: ' + name + ' (actual ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected) + ')');
  }
  noteInteract(value) { this.data.interactions.push(value); }
  note(value) { this.data.timeline.push({ at: new Date().toISOString(), value }); }
  async shot(page, name) {
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    const file = this.prefix + '-' + name + '.png';
    await page.screenshot(path.join(this.evidenceDir, file));
    this.data.screenshots[name] = file;
  }
  save() {
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    if (this.data.status === 'running') this.data.status = this.data.failure ? 'failed' : 'passed';
    this.data.finishedAt = new Date().toISOString();
    this.data.checksPassed = this.data.checks.filter((c) => c.ok).length;
    this.data.checksTotal = this.data.checks.length;
    fs.writeFileSync(path.join(this.evidenceDir, this.fileName()), JSON.stringify(this.data, null, 2) + '\n');
  }
}

async function request(options, route, init = {}) {
  const headers = { accept: 'application/json', cookie: options.cookie || '', ...(init.headers || {}) };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(options.origin + route, { method: init.method || 'GET', body: init.body, headers, signal: AbortSignal.timeout(init.timeoutMs ?? 30000) });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: response.status, ok: response.ok, text, json };
}

async function apiGet(options, route) {
  const payload = await request(options, route);
  if (!payload.ok || !payload.json) throw new Error('GET ' + route + ' returned HTTP ' + payload.status + ': ' + payload.text.slice(0, 200));
  return payload.json;
}

async function act(options, body, timeoutMs = 30000) {
  const payload = await request(options, '/api/mira-projects/action', { method: 'POST', body: JSON.stringify(body), timeoutMs });
  if (!payload.ok || !payload.json || payload.json.error) throw new Error('action ' + body.op + ' returned HTTP ' + payload.status + ': ' + (payload.json && payload.json.error ? JSON.stringify(payload.json.error) : payload.text.slice(0, 300)));
  return payload.json;
}

function readEventsFile(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

function readProjectEvents(options, projectId) {
  return readEventsFile(path.join(options.dshHome, 'mira-projects', projectId, 'events.jsonl'));
}

async function projectState(options, projectId) {
  const snapshot = await apiGet(options, '/api/mira-projects/state?project=' + encodeURIComponent(projectId));
  if (!snapshot.project) throw new Error('state snapshot has no project ' + projectId);
  return snapshot.project;
}

function taskById(project, id) {
  return (project.automations || []).find((task) => task.id === id) || null;
}

function taskDigest(task) {
  if (!task) return null;
  return {
    id: task.id, title: task.title, status: task.status, enabled: task.enabled, epoch: task.epoch, nativeId: task.nativeId || null,
    schedule: task.schedule ? { kind: task.schedule.kind, status: task.schedule.status, scheduledAt: task.schedule.scheduledAt || null, everySeconds: task.schedule.everySeconds ?? null, afterSeconds: task.schedule.afterSeconds ?? null } : null,
    lastRun: task.lastRun ? { at: task.lastRun.at, scheduledAt: task.lastRun.scheduledAt } : null, error: task.error || null,
  };
}

function stubCounts(logPath) {
  const entries = readStubLog(logPath).filter((entry) => entry && entry.event === 'chat.completions' && (entry.ruleId === RULE_READ || entry.ruleId === RULE_REPLY));
  return { reads: entries.filter((entry) => entry.ruleId === RULE_READ).length, replies: entries.filter((entry) => entry.ruleId === RULE_REPLY).length };
}

async function deliveryCounts(options, projectId) {
  const project = await projectState(options, projectId);
  return { ...stubCounts(options.stubLogPath), chatReplies: automationChatReplies(project.chat).length };
}

async function waitCounts(options, projectId, ready, description, timeoutMs = 60000) {
  let last = null;
  try {
    await waitUntil(async () => { last = await deliveryCounts(options, projectId); return ready(last); }, timeoutMs, description, 250);
  } catch (error) {
    throw new Error(errorText(error) + ' [last delivery counts ' + JSON.stringify(last) + ']');
  }
  return last;
}

async function waitTaskBy(options, projectId, pick, ready, description, timeoutMs = 30000, intervalMs = 250) {
  let last = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const project = await projectState(options, projectId);
    const task = (project.automations || []).find(pick) || null;
    last = taskDigest(task);
    if (task && ready(task)) return task;
    await sleep(intervalMs);
  }
  throw new Error('timed out after ' + timeoutMs + ' ms waiting for ' + description + ' [last task ' + JSON.stringify(last) + ']');
}

function waitTask(options, projectId, id, ready, description, timeoutMs = 30000) {
  return waitTaskBy(options, projectId, (task) => task.id === id, ready, description, timeoutMs);
}

function waitTaskByTitle(options, projectId, title, ready, description, timeoutMs = 30000) {
  return waitTaskBy(options, projectId, (task) => task.title === title, ready, description, timeoutMs);
}

const inAutomationRows = () => {
  const text = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden';
  };
  const section = Array.from(document.querySelectorAll('section[aria-label="自动任务"]')).filter(visible)[0] || null;
  if (!section) return null;
  return Array.from(section.querySelectorAll('.mp-member-settings[data-automation-id]')).map((row) => ({
    id: row.getAttribute('data-automation-id'),
    title: text(row.querySelector('strong') ? row.querySelector('strong').innerText : ''),
    hint: text(row.querySelector('.mp-hint') ? row.querySelector('.mp-hint').innerText : ''),
    text: text(row.innerText),
    buttons: Array.from(row.querySelectorAll('button')).filter(visible).map((button) => ({
      label: text(button.getAttribute('aria-label') || button.innerText),
      disabled: Boolean(button.disabled) || button.getAttribute('aria-disabled') === 'true',
    })).filter((button) => button.label),
  }));
};

async function readAutomationRows(page) {
  return await callPage(page, inAutomationRows);
}

async function sectionText(page) {
  return await page.evaluate('(() => { const el = Array.from(document.querySelectorAll("section[aria-label=\\"自动任务\\"]")).find((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }); return el ? String(el.innerText || "") : ""; })()');
}

async function waitRow(page, id, ready, description, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let rows = null;
  let last = null;
  while (Date.now() < deadline) {
    rows = await readAutomationRows(page);
    last = Array.isArray(rows) ? rows.find((row) => row.id === id) || null : null;
    if (last && ready(last)) return last;
    await sleep(200);
  }
  throw new Error('timed out after ' + timeoutMs + ' ms waiting for ' + description + ' [automation ' + id + '; last row ' + JSON.stringify(last) + '; rows ' + JSON.stringify(rows) + ']');
}

function readScript(file) {
  if (!fs.existsSync(file)) return { rules: [] };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { rules: [] };
}

function writeScript(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(temporary, file);
}

function replyShape(reply) {
  if (!reply) return null;
  return { seq: reply.seq, native: reply.native, threadId: reply.threadId, author: reply.author, text: reply.text, trust: reply.trust };
}

function replyOk(reply) {
  return Boolean(reply) && reply.native === true && reply.threadId === null && reply.author && reply.author.kind === 'assistant' && reply.author.id === 'coordinator' && reply.text === REPLY_TOKEN;
}

export async function runAutomationBeforeRestart(page, options) {
  const ev = new AutomationEvidence('before-restart', options);
  const shared = options.shared || {};
  const projectName = OWNER.projectNameEdited;
  let projectId = shared.projectId || null;
  let idA = null;
  let idB = null;
  let idC = null;
  let idD = null;
  try {
    await settleShell(page, ev.data.interactions);
    await gotoProjectsIndex(page, ev.data.interactions);
    if (!projectId) {
      const snapshot = await apiGet(options, '/api/mira-projects/state');
      const found = (snapshot.projects || []).find((p) => p.name === projectName);
      projectId = found ? found.id : null;
    }
    if (!projectId) throw new Error('owner project id is missing from the shared verification context');
    shared.projectId = projectId;
    ev.data.probes.projectId = projectId;
    await openProjectRow(page, projectName, ev.data.interactions);
    await clickTab(page, '自动任务', ev.data.interactions);
    await page.waitFor('Boolean(Array.from(document.querySelectorAll(\'section[aria-label="自动任务"]\')).find((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }))', { timeoutMs: 30000, description: 'project automation panel is visible' });
    const emptyPanel = await sectionText(page);
    ev.check('project automation panel is opened from the real project dock', emptyPanel.includes('安排任务') && emptyPanel.includes('到点让项目助理或记忆助理去做一件事。') && emptyPanel.includes('新建任务'), emptyPanel.slice(0, 400), '安排任务 empty state with 新建任务 in section[aria-label="自动任务"]');
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'panel-open' });

    const dirsAtStart = sessionStoreInfo(options.dshHome, null).dirs;
    const script = readScript(options.scriptPath);
    const nextScript = buildAutomationScript(script);
    writeScript(options.scriptPath, nextScript);
    ev.data.probes.scriptRules = (nextScript.rules || []).map((rule) => rule && rule.id).filter(Boolean);
    ev.check('automation script rules are installed ahead of the existing rules without removing them', (nextScript.rules || []).slice(0, 2).map((rule) => rule.id).join(',') === RULE_READ + ',' + RULE_REPLY && (script.rules || []).filter((rule) => rule && rule.id !== RULE_READ && rule.id !== RULE_REPLY).every((rule) => nextScript.rules.includes(rule)), ev.data.probes.scriptRules, [RULE_READ, RULE_REPLY, '...existing rules']);

    // A: the every-minute plan is created through the real Web form (no action API shortcut).
    await page.clickText('新建任务', { timeoutMs: 15000 });
    ev.noteInteract('ui:click:新建任务');
    await page.waitFor('Boolean(Array.from(document.querySelectorAll(\'form[aria-label="新建自动任务"]\')).find((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }))', { timeoutMs: 15000, description: 'new automation form is visible' });
    await page.fill('input[aria-label="任务名"]', TITLE_A);
    await page.fill('textarea[aria-label="任务说明"]', PROMPT_A);
    const targetPick = await page.selectOption('select[aria-label="唤醒对象"]', 'coordinator');
    const kindPick = await page.selectOption('select[aria-label="时间规则"]', 'every');
    await page.fill('input[aria-label="间隔分钟"]', '1');
    ev.data.probes.formA = { target: targetPick, kind: kindPick };
    await page.waitFor('(() => { const b = Array.from(document.querySelectorAll("form.mp-create button")).find((e) => String(e.innerText || "").trim() === "创建自动任务"); return Boolean(b) && !b.disabled; })()', { timeoutMs: 8000, description: 'create automation submit is enabled' });
    const requestedAt = Date.now();
    await page.clickText('创建自动任务', { timeoutMs: 8000 });
    ev.noteInteract('ui:create-automation:' + TITLE_A);
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'create-A-requested' });
    const taskA0 = await waitTaskByTitle(options, projectId, TITLE_A, (task) => task.status === 'active' && task.enabled === true && Boolean(task.nativeId), 'UI-created every-minute automation is registered natively', 40000);
    idA = taskA0.id;
    let events = readProjectEvents(options, projectId);
    const boundA = events.find((event) => event.type === 'automation.bound' && event.automationId === idA) || null;
    const dueA1 = Date.parse(taskA0.schedule ? taskA0.schedule.scheduledAt : '');
    const courier = taskA0.schedule && taskA0.schedule.target && taskA0.schedule.target.kind === 'session' ? taskA0.schedule.target.sessionId : null;
    ev.data.probes.aCreated = { task: taskDigest(taskA0), rule: taskA0.rule, prompt: taskA0.prompt, target: taskA0.target, epoch: taskA0.epoch, dueA1: new Date(dueA1).toISOString(), boundAt: boundA ? boundA.at : null, courier };
    ev.check('UI-created automation stores the requested every-minute coordinator plan and DSH native id', taskA0.title === TITLE_A && taskA0.prompt === PROMPT_A && taskA0.target === 'coordinator' && taskA0.epoch === 1 && taskA0.rule && taskA0.rule.kind === 'every' && taskA0.rule.minutes === 1 && typeof taskA0.nativeId === 'string' && taskA0.nativeId.length > 0, { id: taskA0.id, title: taskA0.title, target: taskA0.target, rule: taskA0.rule, epoch: taskA0.epoch, nativeId: taskA0.nativeId }, { title: TITLE_A, prompt: PROMPT_A, target: 'coordinator', rule: { kind: 'every', minutes: 1 }, epoch: 1, nativeId: 'non-empty' });
    ev.check('native schedule row is an active every plan one minute from its real registration time', taskA0.schedule && taskA0.schedule.kind === 'every' && taskA0.schedule.everySeconds === 60 && taskA0.schedule.status === 'active' && taskA0.schedule.target && taskA0.schedule.target.kind === 'session' && taskA0.schedule.target.sessionId === courier && typeof courier === 'string' && courier.length > 0 && taskA0.schedule.title === '项目定时 · ' + TITLE_A && String(taskA0.schedule.prompt || '').startsWith(timerMarker(taskA0)) && Number.isFinite(dueA1) && Boolean(boundA) && boundA.nativeId === taskA0.nativeId && Math.abs(dueA1 - boundA.at - 60000) <= 5000 && dueA1 >= requestedAt + 55000 && dueA1 <= requestedAt + 90000, taskA0.schedule ? { kind: taskA0.schedule.kind, everySeconds: taskA0.schedule.everySeconds, status: taskA0.schedule.status, scheduledAt: taskA0.schedule.scheduledAt, target: taskA0.schedule.target, title: taskA0.schedule.title, boundAt: boundA ? boundA.at : null, requestedAt } : null, 'active every 60s native session schedule due ~60s after registration');
    ev.check('DSH native registration belongs to a real courier session and marker generation 1', Boolean(boundA) && boundA.sessionId === courier && String(boundA.schedule && boundA.schedule.prompt || '').startsWith('MIRA_PROJECTS_TIMER:' + idA + ':1'), boundA ? { sessionId: boundA.sessionId, marker: String(boundA.schedule && boundA.schedule.prompt || '').slice(0, 80) } : null, { sessionId: courier, marker: 'MIRA_PROJECTS_TIMER:' + idA + ':1' });
    const rowA0 = await waitRow(page, idA, (row) => row.hint.includes('已启用') && row.text.includes('下次：'), 'created row shows enabled and next due', 30000);
    ev.check('automation panel shows the created plan with its prompt, enabled state and next due', rowA0.title === TITLE_A && rowA0.text.includes(PROMPT_A) && rowA0.text.includes('最近投递：') === false && rowA0.buttons.some((button) => button.label === '暂停'), rowA0, { title: TITLE_A, hint: '已启用', shows: ['下次：', TITLE_A, PROMPT_A], button: '暂停' });
    await ev.shot(page, 'created');
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'A-active' });

    // Create short real-time plans B and C through the same action API the UI uses.
    const baseline0 = await deliveryCounts(options, projectId);
    const createB = await act(options, { op: 'createAutomation', projectId, title: TITLE_B, prompt: PROMPT_B, target: 'coordinator', rule: { kind: 'after', seconds: B_AFTER_SECONDS }, requestId: 't15-verify-auto-b-1' });
    ev.noteInteract('action:createAutomation:B');
    ev.check('creating a short one-shot automation through the action API succeeds', createB.ok === true && typeof createB.automationId === 'string' && createB.status === 'active', createB, { ok: true, automationId: 'string', status: 'active' });
    idB = createB.automationId;
    const taskB0 = await waitTask(options, projectId, idB, (task) => task.status === 'active' && task.enabled === true && Boolean(task.schedule && task.schedule.scheduledAt), 'one-shot B is registered natively on the same courier', 30000);
    events = readProjectEvents(options, projectId);
    const boundB = events.find((event) => event.type === 'automation.bound' && event.automationId === idB) || null;
    const dueB = Date.parse(taskB0.schedule.scheduledAt);
    ev.check('one-shot B is a real after plan on the same native courier with native id and generation 1', taskB0.epoch === 1 && taskB0.nativeId !== taskA0.nativeId && taskB0.schedule.kind === 'after' && taskB0.schedule.afterSeconds === B_AFTER_SECONDS && taskB0.schedule.status === 'active' && taskB0.schedule.target.sessionId === courier && Boolean(boundB) && boundB.nativeId === taskB0.nativeId && boundB.schedule.id === boundB.nativeId && Math.abs(dueB - boundB.at - B_AFTER_SECONDS * 1000) <= 3000, { task: taskDigest(taskB0), boundAt: boundB ? boundB.at : null, dueB: new Date(dueB).toISOString() }, { kind: 'after', afterSeconds: B_AFTER_SECONDS, nativeId: 'new', target: { kind: 'session', sessionId: courier } });

    const createC = await act(options, { op: 'createAutomation', projectId, title: TITLE_C, prompt: PROMPT_C, target: 'coordinator', rule: { kind: 'after', seconds: C_AFTER_SECONDS }, requestId: 't15-verify-auto-c-1' });
    ev.noteInteract('action:createAutomation:C');
    ev.check('creating the plan C to be paused succeeds through the action API', createC.ok === true && typeof createC.automationId === 'string' && createC.status === 'active', createC, { ok: true, automationId: 'string', status: 'active' });
    idC = createC.automationId;
    const taskC0 = await waitTask(options, projectId, idC, (task) => task.status === 'active' && task.enabled === true && Boolean(task.schedule && task.schedule.scheduledAt), 'one-shot C is registered natively', 30000);
    events = readProjectEvents(options, projectId);
    const boundC = events.find((event) => event.type === 'automation.bound' && event.automationId === idC) || null;
    const dueC = Date.parse(taskC0.schedule.scheduledAt);
    const originalNativeC = taskC0.nativeId;
    ev.check('one-shot C is a real after plan due before its pause deadline', taskC0.epoch === 1 && taskC0.schedule.kind === 'after' && taskC0.schedule.afterSeconds === C_AFTER_SECONDS && taskC0.schedule.status === 'active' && taskC0.schedule.target.sessionId === courier && Boolean(boundC) && boundC.nativeId === taskC0.nativeId && Math.abs(dueC - boundC.at - C_AFTER_SECONDS * 1000) <= 3000 && Date.now() < dueC, { task: taskDigest(taskC0), boundAt: boundC ? boundC.at : null, dueC: new Date(dueC).toISOString() }, { kind: 'after', afterSeconds: C_AFTER_SECONDS, dueInFuture: true });

    // Pause C before it is due: native deletion via edit(action:'delete') and no delivery afterwards.
    const cPauseRequestedAt = Date.now();
    const pauseC = await act(options, { op: 'pauseAutomation', projectId, automationId: idC });
    ev.noteInteract('action:pauseAutomation:C');
    ev.check('pausing C returns ok from the real action route', pauseC.ok === true, pauseC, { ok: true });
    const taskCPaused = await waitTask(options, projectId, idC, (task) => task.status === 'paused' && task.enabled === false, 'C is paused', 30000);
    ev.check('C is paused before its original native due time', Date.now() < dueC && taskCPaused.enabled === false && taskCPaused.status === 'paused' && taskCPaused.nativeId === originalNativeC, { pausedAt: new Date().toISOString(), dueC: new Date(dueC).toISOString(), task: taskDigest(taskCPaused) }, { pausedBeforeDue: true, status: 'paused', enabled: false });
    events = readProjectEvents(options, projectId);
    const cStop = events.filter((event) => event.automationId === idC && event.type === 'automation.stop.requested').at(-1) || null;
    const cStopped = events.filter((event) => event.automationId === idC && event.type === 'automation.stopped').at(-1) || null;
    ev.check('pausing C records a native stop and successful native deletion', Boolean(cStop) && cStop.deleted === false && cStop.at >= cPauseRequestedAt && Boolean(cStopped) && cStopped.deleted === false && cStopped.at >= cStop.at, { stop: cStop, stopped: cStopped }, 'stop.requested + stopped(deleted=false)');

    // B: wait for the real DSH due time, then for the coordinator wake + mirrored project reply.
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'wait-B-due' });
    const taskB1 = await waitTask(options, projectId, idB, (task) => task.status === 'complete' && task.enabled === false && Boolean(task.lastRun), 'one-shot B fires at its real due time and completes', Math.max(30000, dueB - Date.now() + 90000));
    events = readProjectEvents(options, projectId);
    const triggersB = triggeredFor(events, idB);
    const triggerB = triggersB[0] || null;
    ev.check('B one-shot completes with ended native schedule still anchored at its real due time', taskB1.schedule && taskB1.schedule.status === 'ended' && Date.parse(taskB1.schedule.scheduledAt) === dueB && taskB1.nativeId === taskB0.nativeId && taskB1.epoch === 1 && taskB1.enabled === false && taskB1.status === 'complete', taskDigest(taskB1), { status: 'complete', enabled: false, scheduleStatus: 'ended', scheduledAt: new Date(dueB).toISOString() });
    ev.check('B fires exactly once with the saved plan text at the native due instant', triggersB.length === 1 && Boolean(triggerB) && Date.parse(triggerB.scheduledAt) === dueB && triggerB.nativeId === taskB0.nativeId && triggerB.title === TITLE_B && triggerB.prompt === PROMPT_B && triggerB.target === 'coordinator' && Array.isArray(triggerB.to) && triggerB.to.includes('coordinator') && triggerB.occurrenceId === taskB0.nativeId + '|' + taskB1.lastRun.scheduledAt && Date.parse(taskB1.lastRun.scheduledAt) === dueB && taskB1.lastRun.at >= dueB, { triggers: triggersB.map((t) => ({ scheduledAt: t.scheduledAt, nativeId: t.nativeId, title: t.title, target: t.target, occurrenceId: t.occurrenceId })), lastRun: taskB1.lastRun }, { triggers: 1, scheduledAt: new Date(dueB).toISOString(), title: TITLE_B, target: 'coordinator' });
    ev.data.probes.bDelivered = { dueB: new Date(dueB).toISOString(), deliveredAt: new Date(taskB1.lastRun.at).toISOString(), trigger: triggerB };
    const countsAfterB = await waitCounts(options, projectId, (c) => c.reads === baseline0.reads + 1 && c.replies === baseline0.replies + 1 && c.chatReplies === baseline0.chatReplies + 1, 'B due delivery wakes the coordinator through the project inbox and mirrors one reply', 90000);
    ev.check('the due delivery makes the real coordinator call inbox_read once and answer once through the stub', countsAfterB.reads === baseline0.reads + 1 && countsAfterB.replies === baseline0.replies + 1 && countsAfterB.chatReplies === baseline0.chatReplies + 1, { baseline: baseline0, after: countsAfterB }, { reads: baseline0.reads + 1, replies: baseline0.replies + 1, chatReplies: baseline0.chatReplies + 1 });
    let projectAfterB = await projectState(options, projectId);
    let replyB = automationChatReplies(projectAfterB.chat)[baseline0.chatReplies] || null;
    ev.check('coordinator reply to the due automation is mirrored as a native project-chat assistant message', replyOk(replyB), replyShape(replyB), { native: true, threadId: null, author: { kind: 'assistant', id: 'coordinator' }, text: REPLY_TOKEN });
    const rowB1 = await waitRow(page, idB, (row) => row.hint.includes('已结束') && row.text.includes('最近投递：'), 'B row shows completed after real delivery', 30000);
    ev.check('automation panel shows B ended with its last delivery and no next due', rowB1.title === TITLE_B && rowB1.hint.includes('已结束') && rowB1.text.includes(PROMPT_B) && rowB1.buttons[0] && rowB1.buttons[0].label === '再次启用' && rowB1.text.includes('下次：') === false, rowB1, { title: TITLE_B, hint: '已结束', shows: '最近投递：', button: '再次启用' });
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'B-delivered' });
    ev.data.probes.bCounts = { baseline: baseline0, after: countsAfterB, reply: replyShape(replyB) };

    // C must remain silent across its original due time (B's legitimate wake is already in the baseline).
    const beforeSilenceC = countsAfterB;
    await sleepUntil(dueC + GRACE_MS);
    const afterSilenceC = await deliveryCounts(options, projectId);
    events = readProjectEvents(options, projectId);
    projectAfterB = await projectState(options, projectId);
    const cAtSilence = taskById(projectAfterB, idC);
    const aAtSilence = taskById(projectAfterB, idA);
    ev.check('paused C never triggers and the model receives no automation call during its would-be due window', Date.now() >= dueC + GRACE_MS && afterSilenceC.reads === beforeSilenceC.reads && afterSilenceC.replies === beforeSilenceC.replies && afterSilenceC.chatReplies === beforeSilenceC.chatReplies && triggeredFor(events, idC).length === 0 && Boolean(cAtSilence) && cAtSilence.status === 'paused' && cAtSilence.enabled === false && Boolean(aAtSilence) && !aAtSilence.lastRun, { checkedAt: new Date().toISOString(), dueC: new Date(dueC).toISOString(), before: beforeSilenceC, after: afterSilenceC, triggersC: triggeredFor(events, idC).length, c: taskDigest(cAtSilence), aHasRun: Boolean(aAtSilence && aAtSilence.lastRun) }, { countsUnchanged: beforeSilenceC, triggersC: 0, c: { status: 'paused', enabled: false } });
    ev.data.probes.cPauseSilence = { dueC: new Date(dueC).toISOString(), pauseRequestedAt: cPauseRequestedAt, checkedAt: new Date().toISOString(), before: beforeSilenceC, after: afterSilenceC, triggersC: 0 };

    // A first every-minute occurrence: real periodic schedule instant, real wake and reply.
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'wait-A-first-due' });
    const baseA = afterSilenceC;
    const taskA1 = await waitTask(options, projectId, idA, (task) => task.enabled === true && task.status === 'active' && Boolean(task.lastRun) && Date.parse(task.lastRun.scheduledAt) === dueA1, 'every-minute A fires its first real due occurrence', Math.max(30000, dueA1 - Date.now() + 90000));
    events = readProjectEvents(options, projectId);
    const triggersA1 = triggeredFor(events, idA);
    const triggerA1 = triggersA1[0] || null;
    ev.check('A periodic occurrence fires at its native scheduled instant and advances the next due by one interval', triggersA1.length === 1 && Boolean(triggerA1) && Date.parse(triggerA1.scheduledAt) === dueA1 && triggerA1.nativeId === taskA0.nativeId && triggerA1.title === TITLE_A && triggerA1.prompt === PROMPT_A && triggerA1.target === 'coordinator' && Array.isArray(triggerA1.to) && triggerA1.to.includes('coordinator') && triggerA1.occurrenceId === taskA0.nativeId + '|' + taskA1.lastRun.scheduledAt && Date.parse(taskA1.lastRun.scheduledAt) === dueA1 && taskA1.lastRun.at >= dueA1 && taskA1.schedule && taskA1.schedule.status === 'active' && Date.parse(taskA1.schedule.scheduledAt) === dueA1 + 60000 && taskA1.nativeId === taskA0.nativeId && taskA1.epoch === 1, { triggers: triggersA1.map((t) => ({ scheduledAt: t.scheduledAt, title: t.title, nativeId: t.nativeId })), lastRun: taskA1.lastRun, next: taskA1.schedule ? taskA1.schedule.scheduledAt : null, firstDue: new Date(dueA1).toISOString() }, { firstDue: new Date(dueA1).toISOString(), next: new Date(dueA1 + 60000).toISOString(), triggers: 1 });
    ev.data.probes.aFirstDelivery = { dueA1: new Date(dueA1).toISOString(), deliveredAt: new Date(taskA1.lastRun.at).toISOString(), nextDue: taskA1.schedule.scheduledAt, trigger: triggerA1 };
    const countsAfterA1 = await waitCounts(options, projectId, (c) => c.reads === baseA.reads + 1 && c.replies === baseA.replies + 1 && c.chatReplies === baseA.chatReplies + 1, 'A every-minute wake reaches the coordinator and mirrors one reply', 90000);
    projectAfterB = await projectState(options, projectId);
    const replyA1 = automationChatReplies(projectAfterB.chat)[baseA.chatReplies] || null;
    ev.check('the periodic coordinator reply is mirrored to the project conversation exactly once', replyOk(replyA1) && countsAfterA1.reads === baseA.reads + 1 && countsAfterA1.replies === baseA.replies + 1 && countsAfterA1.chatReplies === baseA.chatReplies + 1, { baseline: baseA, after: countsAfterA1, reply: replyShape(replyA1) }, { reads: baseA.reads + 1, replies: baseA.replies + 1, chatReplies: baseA.chatReplies + 1, reply: REPLY_TOKEN });
    const rowA1 = await waitRow(page, idA, (row) => row.hint.includes('已启用') && row.text.includes('下次：') && row.text.includes('最近投递：') && row.buttons[0] && row.buttons[0].label === '暂停', 'A row shows enabled, last delivery and the next due', 30000);
    ev.check('automation panel shows A enabled with its delivery receipt and next due after the real trigger', rowA1.title === TITLE_A && rowA1.hint.includes('已启用') && rowA1.text.includes('最近投递：') && rowA1.text.includes('下次：'), rowA1, { title: TITLE_A, hint: '已启用', shows: ['最近投递：', '下次：'], button: '暂停' });
    await ev.shot(page, 'triggered');
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'A-first-delivered' });

    // Pause A from the real UI. Native deletion must stop future occurrences.
    const nextDue = Date.parse(taskA1.schedule.scheduledAt);
    ev.check('A next due is still in the future when pausing from the UI', nextDue === dueA1 + 60000 && Date.now() < nextDue, { now: new Date().toISOString(), nextDue: new Date(nextDue).toISOString() }, { nextDue: new Date(dueA1 + 60000).toISOString(), inFuture: true });
    const pauseARequestedAt = Date.now();
    await page.click('.mp-member-settings[data-automation-id="' + idA + '"] button');
    ev.noteInteract('ui:pause:' + TITLE_A);
    const taskAPaused = await waitTask(options, projectId, idA, (task) => task.status === 'paused' && task.enabled === false, 'pausing A from the UI stops it', 30000);
    events = readProjectEvents(options, projectId);
    const stopA = events.filter((event) => event.automationId === idA && event.type === 'automation.stop.requested').at(-1) || null;
    const stoppedA = events.filter((event) => event.automationId === idA && event.type === 'automation.stopped').at(-1) || null;
    ev.check('pausing A is a real native deletion of its registered DSH row before the next due', Date.now() < nextDue && taskAPaused.status === 'paused' && taskAPaused.enabled === false && taskAPaused.nativeId === taskA0.nativeId && Boolean(stopA) && stopA.deleted === false && stopA.at >= pauseARequestedAt && Boolean(stoppedA) && stoppedA.deleted === false && stoppedA.at >= stopA.at, { pausedAt: new Date().toISOString(), nextDue: new Date(nextDue).toISOString(), task: taskDigest(taskAPaused), stop: stopA, stopped: stoppedA }, { status: 'paused', enabled: false, deleted: false, beforeNextDue: true });
    const rowAPaused = await waitRow(page, idA, (row) => row.hint.includes('已暂停') && row.buttons[0] && row.buttons[0].label === '再次启用', 'paused A row shows paused with re-enable', 30000);
    ev.check('automation panel shows A paused and removes its next-due line', rowAPaused.hint.includes('已暂停') && rowAPaused.text.includes('下次：') === false && rowAPaused.text.includes('最近投递：') && rowAPaused.buttons[0].label === '再次启用', rowAPaused, { hint: '已暂停', noNextDue: true, shows: '最近投递：', button: '再次启用' });
    await ev.shot(page, 'paused');
    ev.data.probes.aPaused = { requestedAt: pauseARequestedAt, pausedAt: taskAPaused.lastRun ? undefined : Date.now(), nextDue: new Date(nextDue).toISOString(), task: taskDigest(taskAPaused) };

    // Stay paused across the whole would-be occurrence (and the C window): no wake, no stub call, no reply.
    const silenceBefore = await deliveryCounts(options, projectId);
    const windowEndsAt = nextDue + GRACE_MS;
    await sleepUntil(windowEndsAt);
    const silenceAfter = await deliveryCounts(options, projectId);
    events = readProjectEvents(options, projectId);
    const projectAtSilence = await projectState(options, projectId);
    const aSilent = taskById(projectAtSilence, idA);
    const cSilent = taskById(projectAtSilence, idC);
    ev.check('paused A and C stay silent through A would-be due and grace: no trigger, stub turn or mirrored reply', Date.now() >= windowEndsAt && silenceAfter.reads === silenceBefore.reads && silenceAfter.replies === silenceBefore.replies && silenceAfter.chatReplies === silenceBefore.chatReplies && triggeredFor(events, idA).length === 1 && triggeredFor(events, idC).length === 0 && Boolean(aSilent) && aSilent.status === 'paused' && aSilent.enabled === false && Boolean(cSilent) && cSilent.status === 'paused' && cSilent.enabled === false, { checkedAt: new Date().toISOString(), windowEndsAt: new Date(windowEndsAt).toISOString(), before: silenceBefore, after: silenceAfter, triggersA: triggeredFor(events, idA).length, triggersC: triggeredFor(events, idC).length, a: taskDigest(aSilent), c: taskDigest(cSilent) }, { countsUnchanged: silenceBefore, triggersA: 1, triggersC: 0, a: { status: 'paused', enabled: false }, c: { status: 'paused', enabled: false } });
    ev.data.probes.pauseSilence = { nextDue: new Date(nextDue).toISOString(), dueC: new Date(dueC).toISOString(), checkedAt: new Date().toISOString(), windowEndsAt: new Date(windowEndsAt).toISOString(), before: silenceBefore, after: silenceAfter, triggersA: triggeredFor(events, idA).length, triggersC: triggeredFor(events, idC).length };
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'pause-silence-verified' });

    // Re-enable A from the real UI: fresh generation, fresh native registration, new future every-minute due.
    await waitRow(page, idA, (row) => row.hint.includes('已暂停') && row.buttons[0] && row.buttons[0].label === '再次启用', 'paused A row is ready to re-enable', 15000);
    const resumeARequestedAt = Date.now();
    await page.click('.mp-member-settings[data-automation-id="' + idA + '"] button');
    ev.noteInteract('ui:resume:' + TITLE_A);
    const taskA2 = await waitTask(options, projectId, idA, (task) => task.status === 'active' && task.enabled === true && task.epoch === 2 && Boolean(task.nativeId) && task.nativeId !== taskA0.nativeId, 're-enabled A registers generation 2', 45000);
    events = readProjectEvents(options, projectId);
    const resumedA = events.filter((event) => event.automationId === idA && event.type === 'automation.resumed');
    const boundsA = events.filter((event) => event.automationId === idA && event.type === 'automation.bound');
    const boundA2 = boundsA[boundsA.length - 1] || null;
    const dueA2 = Date.parse(taskA2.schedule ? taskA2.schedule.scheduledAt : '');
    ev.check('re-enabling A from the UI records generation 2 and a fresh native id', resumedA.length === 1 && resumedA[0].epoch === 2 && resumedA[0].by && resumedA[0].by.kind === 'human' && taskA2.epoch === 2 && taskA2.nativeId !== taskA0.nativeId, { resumed: resumedA, task: taskDigest(taskA2), previousNativeId: taskA0.nativeId }, { epoch: 2, nativeId: 'new', by: 'human' });
    ev.check('re-enabling A registers a second native every-minute row on the same courier', boundsA.length === 2 && Boolean(boundA2) && boundA2.nativeId === taskA2.nativeId && boundA2.sessionId === courier && taskA2.schedule && taskA2.schedule.kind === 'every' && taskA2.schedule.everySeconds === 60 && taskA2.schedule.status === 'active' && taskA2.schedule.target && taskA2.schedule.target.sessionId === courier && taskA2.schedule.title === '项目定时 · ' + TITLE_A && String(taskA2.schedule.prompt || '').startsWith('MIRA_PROJECTS_TIMER:' + idA + ':2'), { bounds: boundsA.map((b) => ({ nativeId: b.nativeId, sessionId: b.sessionId, at: b.at })), schedule: taskA2.schedule ? { id: taskA2.schedule.id, kind: taskA2.schedule.kind, everySeconds: taskA2.schedule.everySeconds, status: taskA2.schedule.status, scheduledAt: taskA2.schedule.scheduledAt, target: taskA2.schedule.target } : null }, { registrations: 2, generation: 2, everySeconds: 60, sessionId: courier });
    ev.check('re-enabled A gets a fresh future every-minute due anchored to its new native registration', Number.isFinite(dueA2) && Boolean(boundA2) && Math.abs(dueA2 - boundA2.at - 60000) <= 5000 && dueA2 >= resumeARequestedAt + 55000 && dueA2 <= resumeARequestedAt + 90000 && dueA2 > Date.now(), { dueA2: new Date(dueA2).toISOString(), resumedAt: new Date(resumeARequestedAt).toISOString(), boundAt: boundA2 ? new Date(boundA2.at).toISOString() : null }, 'new due ~60s after re-enable, still pending for the restart');
    const rowA2 = await waitRow(page, idA, (row) => row.hint.includes('已启用') && row.text.includes('下次：') && row.buttons[0] && row.buttons[0].label === '暂停', 're-enabled A row shows enabled and a next due', 30000);
    ev.check('automation panel reflects re-enabled A generation 2 as enabled with a next due', rowA2.title === TITLE_A && rowA2.hint.includes('已启用') && rowA2.text.includes('下次：') && rowA2.buttons[0].label === '暂停', rowA2, { title: TITLE_A, hint: '已启用', button: '暂停', shows: '下次：' });
    await ev.shot(page, 'resumed');
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'A-resumed-gen2' });

    // Pause A again through the real UI before restart: this keeps the rest of the E2E suite quiet and leaves A
    // as a persisted, disabled generation-2 plan for the post-restart checks.
    const rowABeforeHandoffPause = await waitRow(page, idA, (row) => row.buttons[0] && row.buttons[0].label === '暂停', 'resumed A row offers pause before restart', 15000);
    const handoffPauseARequestedAt = Date.now();
    await page.click('.mp-member-settings[data-automation-id="' + idA + '"] button');
    ev.noteInteract('ui:pause-before-restart:' + TITLE_A);
    const taskAHandoff = await waitTask(options, projectId, idA, (task) => task.status === 'paused' && task.enabled === false && task.epoch === 2 && task.nativeId === taskA2.nativeId, 'resumed A is paused again before restart', 30000);
    events = readProjectEvents(options, projectId);
    const stopsAHandoff = events.filter((event) => event.automationId === idA && (event.type === 'automation.stop.requested' || event.type === 'automation.stopped'));
    const stopAHandoff = stopsAHandoff[stopsAHandoff.length - 1] || null;
    const rowAHandoff = await waitRow(page, idA, (row) => row.hint.includes('已暂停') && row.buttons[0] && row.buttons[0].label === '再次启用', 'A row shows paused before restart', 30000);
    ev.check('pausing re-enabled A from the UI before restart is a native deletion that keeps its generation-2 record', stopsAHandoff.filter((event) => event.type === 'automation.stopped').length === 2 && Boolean(stopAHandoff) && stopAHandoff.type === 'automation.stopped' && stopAHandoff.deleted === false && stopAHandoff.at >= handoffPauseARequestedAt && taskAHandoff.status === 'paused' && taskAHandoff.enabled === false && taskAHandoff.epoch === 2 && taskAHandoff.nativeId === taskA2.nativeId && taskAHandoff.schedule && taskAHandoff.schedule.kind === 'every' && taskAHandoff.schedule.everySeconds === 60 && taskAHandoff.schedule.scheduledAt === taskA2.schedule.scheduledAt && rowAHandoff.title === TITLE_A && rowAHandoff.hint.includes('已暂停') && rowAHandoff.text.includes('下次：') === false && rowAHandoff.text.includes('最近投递：'), { task: taskDigest(taskAHandoff), row: rowAHandoff, stops: stopsAHandoff.map((event) => ({ type: event.type, deleted: event.deleted, at: event.at })) }, { status: 'paused', enabled: false, epoch: 2, nativeId: taskA2.nativeId, stoppedDeletes: 2, lastDeleted: false, noNextDue: true, keepsLastDelivery: true });
    ev.data.probes.aPausedBeforeHandoff = { requestedAt: handoffPauseARequestedAt, task: taskDigest(taskAHandoff), row: rowAHandoff };

    // D: a fresh one-shot with a six-minute real delay, registered right before restart. It is still comfortably
    // before its due when the next Web generation becomes reachable, so the restarted service itself must fire it.
    const dRequestedAt = Date.now();
    const createdD = await act(options, { op: 'createAutomation', projectId, title: TITLE_D, prompt: PROMPT_D, target: 'coordinator', rule: { kind: 'after', seconds: D_AFTER_SECONDS }, requestId: 't15-verify-auto-d-1' });
    ev.check('action API registers the long-delay D plan with the native service', createdD.ok === true && typeof createdD.automationId === 'string' && createdD.status === 'active', createdD, { ok: true, status: 'active' });
    idD = createdD.automationId;
    const taskD0 = await waitTask(options, projectId, idD, (task) => task.status === 'active' && task.enabled === true && task.epoch === 1 && Boolean(task.nativeId) && task.nativeId !== taskA2.nativeId && task.nativeId !== taskB0.nativeId, 'D registers as a fresh active plan before restart', 30000);
    events = readProjectEvents(options, projectId);
    const createdEventsD = events.filter((event) => event.automationId === idD && event.type === 'automation.created');
    const boundsD = events.filter((event) => event.automationId === idD && event.type === 'automation.bound');
    const boundD = boundsD[0] || null;
    const dueD = Date.parse(taskD0.schedule ? taskD0.schedule.scheduledAt : '');
    ev.check('D is recorded as a coordinator one-shot with its own prompt and six-minute rule', createdEventsD.length === 1 && createdEventsD[0].title === TITLE_D && createdEventsD[0].prompt === PROMPT_D && createdEventsD[0].target === 'coordinator' && createdEventsD[0].epoch === 1 && createdEventsD[0].rule && createdEventsD[0].rule.kind === 'after' && createdEventsD[0].rule.seconds === D_AFTER_SECONDS, createdEventsD.map((event) => ({ title: event.title, prompt: event.prompt, target: event.target, epoch: event.epoch, rule: event.rule })), { title: TITLE_D, prompt: PROMPT_D, target: 'coordinator', epoch: 1, rule: { kind: 'after', seconds: D_AFTER_SECONDS } });
    ev.check('D binds one native after row on the existing project courier with the generation-1 marker', boundsD.length === 1 && Boolean(boundD) && boundD.nativeId === taskD0.nativeId && boundD.sessionId === courier && taskD0.schedule && taskD0.schedule.kind === 'after' && taskD0.schedule.afterSeconds === D_AFTER_SECONDS && taskD0.schedule.status === 'active' && taskD0.schedule.target && taskD0.schedule.target.sessionId === courier && taskD0.schedule.title === '项目定时 · ' + TITLE_D && String(taskD0.schedule.prompt || '').startsWith('MIRA_PROJECTS_TIMER:' + idD + ':1') && !taskD0.lastRun, { bound: boundD ? { nativeId: boundD.nativeId, sessionId: boundD.sessionId, at: boundD.at } : null, schedule: taskD0.schedule, lastRun: taskD0.lastRun }, { nativeId: taskD0.nativeId, sessionId: courier, kind: 'after', afterSeconds: D_AFTER_SECONDS, status: 'active', title: '项目定时 · ' + TITLE_D, markerPrefix: 'MIRA_PROJECTS_TIMER:' + idD + ':1', lastRun: null });
    ev.check('D gets a real future due about six minutes after its native registration', Number.isFinite(dueD) && Boolean(boundD) && Math.abs(dueD - boundD.at - D_AFTER_SECONDS * 1000) <= 3000 && dueD >= dRequestedAt + D_AFTER_SECONDS * 1000 - 3000 && dueD <= dRequestedAt + D_AFTER_SECONDS * 1000 + 15000 && dueD - Date.now() >= 300000, { dueD: new Date(dueD).toISOString(), requestedAt: new Date(dRequestedAt).toISOString(), boundAt: boundD ? new Date(boundD.at).toISOString() : null }, { afterSeconds: D_AFTER_SECONDS, pendingForRestartAtLeastMs: 300000 });
    const rowD0 = await waitRow(page, idD, (row) => row.hint.includes('已启用') && row.text.includes('下次：') && row.text.includes('最近投递：') === false && row.buttons[0] && row.buttons[0].label === '暂停', 'D row shows enabled with a future next due and no delivery', 30000);
    ev.check('automation panel shows D enabled and waiting for its persisted due', rowD0.title === TITLE_D && rowD0.hint.includes('已启用') && rowD0.text.includes('下次：') && rowD0.text.includes(PROMPT_D) && rowD0.buttons[0].label === '暂停' && rowD0.text.includes('最近投递：') === false, rowD0, { title: TITLE_D, hint: '已启用', button: '暂停', shows: ['下次：', PROMPT_D], noLastDelivery: true });
    await ev.shot(page, 'pending-restart');
    ev.data.probes.dPending = { requestedAt: dRequestedAt, dueD: new Date(dueD).toISOString(), task: taskDigest(taskD0), row: rowD0 };
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'A-paused-D-pending-for-restart' });

    const dirsAfter = sessionStoreInfo(options.dshHome, null).dirs;
    const added = dirsAfter.filter((name) => !dirsAtStart.includes(name));
    const emptyDrafts = dshNativeEmptyHubDrafts(options.dshHome);
    const automationDirs = added.filter((name) => !emptyDrafts.includes(name));
    ev.data.probes.sessionDirs = { before: dirsAtStart, after: dirsAfter, added, emptyHubDrafts: emptyDrafts, automationDirs, courier };
    ev.check('automation flow adds exactly its durable project courier session (ignoring metadata-only hub drafts)', automationDirs.length === 1 && automationDirs[0] === courier, { automationDirs, courier, added, emptyHubDrafts: emptyDrafts }, [courier]);

    const countsAtHandoff = await deliveryCounts(options, projectId);
    const finalProject = await projectState(options, projectId);
    const chatReplies = automationChatReplies(finalProject.chat).length;
    ev.check('handoff to the Web restart keeps counts unchanged with A paused and D still pending', countsAtHandoff.reads === countsAfterA1.reads && countsAtHandoff.replies === countsAfterA1.replies && countsAtHandoff.chatReplies === countsAfterA1.chatReplies && dueD > Date.now() && dueD - Date.now() >= 300000, { countsAfterA1, countsAtHandoff, dDue: new Date(dueD).toISOString(), now: new Date().toISOString() }, { unchangedSinceFirstA: true, pendingForRestart: true });
    shared.automation = {
      projectId, projectName, courierSessionId: courier, sessionStoreDirs: [courier],
      a: { id: idA, title: TITLE_A, nativeId: taskA2.nativeId, previousNativeId: taskA0.nativeId, epoch: 2, statusAtHandoff: taskAHandoff.status, scheduledAt: taskA2.schedule.scheduledAt, firstDue: new Date(dueA1).toISOString(), nextBeforePause: new Date(nextDue).toISOString(), resumedAt: resumeARequestedAt, lastRun: taskA2.lastRun || null },
      b: { id: idB, title: TITLE_B, nativeId: taskB0.nativeId, due: new Date(dueB).toISOString(), occurrenceId: triggersB[0].occurrenceId, lastRun: taskB1.lastRun },
      c: { id: idC, title: TITLE_C, originalNativeId: originalNativeC, due: new Date(dueC).toISOString(), lastRun: null },
      d: { id: idD, title: TITLE_D, nativeId: taskD0.nativeId, due: new Date(dueD).toISOString(), firstDue: new Date(dueD).toISOString(), afterSeconds: D_AFTER_SECONDS, createdAt: dRequestedAt },
      countsAtHandoff, chatReplies, dirsAtStart, automationDirs,
    };
    ev.data.probes.handoff = shared.automation;
    ev.data.probes.countsAtHandoff = countsAtHandoff;
    ev.save();
    return { status: 'passed', evidence: ev.fileName(), checksPassed: ev.data.checksPassed, checksTotal: ev.data.checksTotal, screenshots: ev.data.screenshots, automations: 4, projectId, ids: { a: idA, b: idB, c: idC, d: idD } };
  } catch (error) {
    ev.data.failure = { message: errorText(error).slice(0, 4000), stack: String(error && error.stack || '').slice(0, 4000) };
    ev.save();
    throw error;
  }
}

export async function runAutomationAfterRestart(page, options) {
  const ev = new AutomationEvidence('after-restart', { ...options, prefix: options.prefix || 'automation-restart' });
  const shared = options.shared || {};
  const saved = shared.automation;
  if (!saved || !saved.a || !saved.b || !saved.c || !saved.d) throw new Error('automation scenario handoff is missing from the shared verification context');
  const projectId = saved.projectId;
  const savedA = saved.a;
  const savedB = saved.b;
  const savedC = saved.c;
  const savedD = saved.d;
  const courier = saved.courierSessionId;
  let idA = savedA.id;
  let idB = savedB.id;
  let idC = savedC.id;
  let idD = savedD.id;
  try {
    const script = readScript(options.scriptPath);
    writeScript(options.scriptPath, buildAutomationScript(script));
    const startedAt = Date.now();
    const project0 = await projectState(options, projectId);
    const phaseStartCounts = await deliveryCounts(options, projectId);
    const dueD = Date.parse(savedD.due);
    ev.data.probes.phaseStart = { startedAt: new Date(startedAt).toISOString(), dDue: savedD.due, stillBeforeDue: startedAt < dueD, counts: phaseStartCounts };
    ev.check('restarted Web is reached before the pending D persisted due occurrence', startedAt < dueD, { startedAt: new Date(startedAt).toISOString(), savedDue: savedD.due }, { beforeDue: true });
    const taskA = taskById(project0, idA);
    const taskB = taskById(project0, idB);
    const taskC = taskById(project0, idC);
    const taskD = taskById(project0, idD);
    ev.data.probes.reconciledAtStart = { a: taskDigest(taskA), b: taskDigest(taskB), c: taskDigest(taskC), d: taskDigest(taskD) };
    ev.check('reconciled A after restart stays the disabled generation-2 every-minute plan without losing its record', Boolean(taskA) && taskA.status === 'paused' && taskA.enabled === false && taskA.epoch === 2 && taskA.nativeId === savedA.nativeId && taskA.schedule && taskA.schedule.kind === 'every' && taskA.schedule.everySeconds === 60 && taskA.schedule.scheduledAt === savedA.scheduledAt && taskA.schedule.target && taskA.schedule.target.sessionId === courier && Boolean(taskA.lastRun) && taskA.lastRun.scheduledAt === savedA.lastRun.scheduledAt && taskA.lastRun.at === savedA.lastRun.at && triggeredFor(readProjectEvents(options, projectId), idA).length === 1, taskDigest(taskA), { status: 'paused', enabled: false, epoch: 2, nativeId: savedA.nativeId, kind: 'every', everySeconds: 60, scheduledAt: savedA.scheduledAt, lastRunScheduledAt: savedA.lastRun.scheduledAt, triggers: 1 });
    ev.check('reconciled B keeps its completed one-shot record and last delivery', Boolean(taskB) && taskB.status === 'complete' && taskB.enabled === false && taskB.epoch === 1 && taskB.nativeId === savedB.nativeId && taskB.schedule && taskB.schedule.status === 'ended' && taskB.schedule.scheduledAt === savedB.due && Boolean(taskB.lastRun) && taskB.lastRun.scheduledAt === savedB.due, taskDigest(taskB), { status: 'complete', enabled: false, epoch: 1, nativeId: savedB.nativeId, scheduleStatus: 'ended', scheduledAt: savedB.due, lastRun: savedB.lastRun });
    ev.check('reconciled C stays paused with its original native id and never delivered', Boolean(taskC) && taskC.status === 'paused' && taskC.enabled === false && taskC.epoch === 1 && taskC.nativeId === savedC.originalNativeId && taskC.schedule && Date.parse(taskC.schedule.scheduledAt) === Date.parse(savedC.due) && !taskC.lastRun, taskDigest(taskC), { status: 'paused', enabled: false, epoch: 1, nativeId: savedC.originalNativeId, due: savedC.due, lastRun: null });
    ev.check('reconciled D is still an active, never-delivered native one-shot at its persisted due', Boolean(taskD) && taskD.status === 'active' && taskD.enabled === true && taskD.epoch === 1 && taskD.nativeId === savedD.nativeId && !taskD.lastRun && taskD.schedule && taskD.schedule.status === 'active' && taskD.schedule.kind === 'after' && taskD.schedule.afterSeconds === savedD.afterSeconds && taskD.schedule.scheduledAt === savedD.due && taskD.schedule.target && taskD.schedule.target.sessionId === courier && taskD.schedule.title === '项目定时 · ' + TITLE_D && String(taskD.schedule.prompt || '').startsWith('MIRA_PROJECTS_TIMER:' + idD + ':1'), taskDigest(taskD), { status: 'active', enabled: true, epoch: 1, nativeId: savedD.nativeId, noLastRun: true, scheduleStatus: 'active', kind: 'after', afterSeconds: savedD.afterSeconds, scheduledAt: savedD.due, target: courier, title: '项目定时 · ' + TITLE_D, promptPrefix: 'MIRA_PROJECTS_TIMER:' + idD + ':1' });
    let events = readProjectEvents(options, projectId);
    ev.check('restart reconciliation neither replays nor adds automation trigger events', triggeredFor(events, idA).length === 1 && triggeredFor(events, idB).length === 1 && triggeredFor(events, idC).length === 0 && triggeredFor(events, idD).length === 0, { a: triggeredFor(events, idA).length, b: triggeredFor(events, idB).length, c: triggeredFor(events, idC).length, d: triggeredFor(events, idD).length }, { a: 1, b: 1, c: 0, d: 0 });
    ev.check('restart reconciliation does not call the model', phaseStartCounts.reads === saved.countsAtHandoff.reads && phaseStartCounts.replies === saved.countsAtHandoff.replies && phaseStartCounts.chatReplies === saved.countsAtHandoff.chatReplies, { phaseStart: phaseStartCounts, handoff: saved.countsAtHandoff }, saved.countsAtHandoff);
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'restart-state-reconciled' });

    // Inspect the reconciled plans through the real automation panel in a fresh browser profile.
    await settleShell(page, ev.data.interactions);
    await gotoProjectsIndex(page, ev.data.interactions);
    await openProjectRow(page, saved.projectName, ev.data.interactions);
    await clickTab(page, '自动任务', ev.data.interactions);
    await page.waitFor('Boolean(Array.from(document.querySelectorAll(\'section[aria-label="自动任务"]\')).find((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }))', { timeoutMs: 30000, description: 'automation panel is visible after restart' });
    const text0 = await sectionText(page);
    ev.check('automation panel after restart is the persisted project automation view with all four plans', text0.includes(TITLE_A) && text0.includes(TITLE_B) && text0.includes(TITLE_C) && text0.includes(TITLE_D) && text0.includes('新建任务'), text0.slice(0, 900), { includes: [TITLE_A, TITLE_B, TITLE_C, TITLE_D, '新建任务'] });
    const rowA = await waitRow(page, idA, (row) => row.hint.includes('已暂停') && row.buttons[0] && row.buttons[0].label === '再次启用', 'A reconciled row shows paused with re-enable', 30000);
    const rowB = await waitRow(page, idB, (row) => row.hint.includes('已结束') && row.text.includes('最近投递：'), 'B reconciled row shows completed and last delivery', 30000);
    const rowC = await waitRow(page, idC, (row) => row.hint.includes('已暂停') && row.buttons[0] && row.buttons[0].label === '再次启用', 'C reconciled row shows paused with re-enable', 30000);
    const rowD = await waitRow(page, idD, (row) => row.hint.includes('已启用') && row.text.includes('下次：') && row.buttons[0] && row.buttons[0].label === '暂停', 'D reconciled row shows enabled and its future due', 30000);
    ev.check('fresh-browser automation panel reconciles A disabled generation 2, B completed, C paused and D active pending', rowA.title === TITLE_A && rowA.hint.includes('已暂停') && rowA.buttons[0].label === '再次启用' && rowA.text.includes('下次：') === false && rowA.text.includes('最近投递：') && rowB.title === TITLE_B && rowB.hint.includes('已结束') && rowB.buttons[0].label === '再次启用' && rowB.text.includes('下次：') === false && rowB.text.includes('最近投递：') && rowC.title === TITLE_C && rowC.hint.includes('已暂停') && rowC.buttons[0].label === '再次启用' && rowC.text.includes('下次：') === false && rowC.text.includes('最近投递：') === false && rowD.title === TITLE_D && rowD.hint.includes('已启用') && rowD.buttons[0].label === '暂停' && rowD.text.includes('下次：') && rowD.text.includes(PROMPT_D) && rowD.text.includes('最近投递：') === false, { a: rowA, b: rowB, c: rowC, d: rowD }, { a: { hint: '已暂停', button: '再次启用', noDue: true, keepsLastDelivery: true }, b: { hint: '已结束', button: '再次启用', noDue: true, keepsLastDelivery: true }, c: { hint: '已暂停', button: '再次启用', noDue: true, noLastDelivery: true }, d: { hint: '已启用', button: '暂停', shows: ['下次：', PROMPT_D], noLastDelivery: true } });
    await ev.shot(page, 'reconciled');
    ev.data.probes.uiReconciled = { a: rowA, b: rowB, c: rowC, d: rowD };
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'restart-reconciled-in-panel' });

    // Wait for D's persisted one-shot due. The restarted DSH 0.3 schedule service itself must fire it,
    // while the plans that were already completed or disabled before the restart stay untouched.
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'wait-D-after-restart-due' });
    const baseD2 = phaseStartCounts;
    const taskD1 = await waitTask(options, projectId, idD, (task) => task.status === 'complete' && task.enabled === false && task.epoch === 1 && Boolean(task.lastRun) && Date.parse(task.lastRun.scheduledAt) === dueD, 'persisted D one-shot fires at its real due after restart and completes', Math.max(30000, dueD - Date.now() + 90000));
    events = readProjectEvents(options, projectId);
    const triggersD = triggeredFor(events, idD);
    const triggerD = triggersD[0] || null;
    ev.check('after restart D fires its persisted due exactly once and completes under its original native id', triggersD.length === 1 && Boolean(triggerD) && Date.parse(triggerD.scheduledAt) === dueD && triggerD.nativeId === savedD.nativeId && triggerD.title === TITLE_D && triggerD.prompt === PROMPT_D && triggerD.target === 'coordinator' && Array.isArray(triggerD.to) && triggerD.to.includes('coordinator') && triggerD.occurrenceId === savedD.nativeId + '|' + taskD1.lastRun.scheduledAt && Date.parse(taskD1.lastRun.scheduledAt) === dueD && taskD1.lastRun.at >= dueD && taskD1.schedule && taskD1.schedule.status === 'ended' && Date.parse(taskD1.schedule.scheduledAt) === dueD && taskD1.nativeId === savedD.nativeId && taskD1.epoch === 1 && taskD1.schedule.kind === 'after' && taskD1.schedule.afterSeconds === savedD.afterSeconds && triggeredFor(events, idA).length === 1 && triggeredFor(events, idB).length === 1 && triggeredFor(events, idC).length === 0, { triggers: triggersD.map((t) => ({ scheduledAt: t.scheduledAt, nativeId: t.nativeId, title: t.title, to: t.to })), lastRun: taskD1.lastRun, schedule: taskD1.schedule ? { kind: taskD1.schedule.kind, afterSeconds: taskD1.schedule.afterSeconds, status: taskD1.schedule.status, scheduledAt: taskD1.schedule.scheduledAt } : null, dueD: new Date(dueD).toISOString(), otherTriggers: { a: triggeredFor(events, idA).length, b: triggeredFor(events, idB).length, c: triggeredFor(events, idC).length } }, { triggers: 1, due: new Date(dueD).toISOString(), title: TITLE_D, prompt: PROMPT_D, nativeId: savedD.nativeId, scheduleStatus: 'ended', otherTriggers: { a: 1, b: 1, c: 0 } });
    ev.data.probes.dRestartDelivery = { dueD: new Date(dueD).toISOString(), deliveredAt: new Date(taskD1.lastRun.at).toISOString(), trigger: triggerD };
    const countsAfterD = await waitCounts(options, projectId, (c) => c.reads === baseD2.reads + 1 && c.replies === baseD2.replies + 1 && c.chatReplies === baseD2.chatReplies + 1, 'restarted D wake reaches coordinator through inbox and mirrors one reply', 90000);
    const projectAfterD = await projectState(options, projectId);
    const replyD = automationChatReplies(projectAfterD.chat)[baseD2.chatReplies] || null;
    ev.check('the restarted D due delivery wakes the real coordinator once and mirrors its reply to project chat', countsAfterD.reads === baseD2.reads + 1 && countsAfterD.replies === baseD2.replies + 1 && countsAfterD.chatReplies === baseD2.chatReplies + 1 && replyOk(replyD), { baseline: baseD2, after: countsAfterD, reply: replyShape(replyD) }, { reads: baseD2.reads + 1, replies: baseD2.replies + 1, chatReplies: baseD2.chatReplies + 1, reply: REPLY_TOKEN });
    const rowD1 = await waitRow(page, idD, (row) => row.hint.includes('已结束') && row.text.includes('最近投递：'), 'D row updates to completed with its restarted delivery', 30000);
    ev.check('automation panel after the restarted trigger shows D ended with a last delivery and no next due', rowD1.text !== rowD.text && rowD1.title === TITLE_D && rowD1.hint.includes('已结束') && rowD1.buttons[0] && rowD1.buttons[0].label === '再次启用' && rowD1.text.includes('最近投递：') && rowD1.text.includes('下次：') === false && rowD1.text.includes(PROMPT_D), { before: rowD.text, after: rowD1.text }, { changed: true, hint: '已结束', button: '再次启用', shows: '最近投递：', noNextDue: true });
    await ev.shot(page, 'triggered');
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'D-restart-delivery-verified' });
    ev.data.probes.dRestartCounts = { baseline: baseD2, after: countsAfterD, reply: replyShape(replyD) };

    // Re-enable the plan that stayed paused across the restart, from the real UI.
    const beforeCRestore = await deliveryCounts(options, projectId);
    const rowCBefore = await waitRow(page, idC, (row) => row.hint.includes('已暂停') && row.buttons[0] && row.buttons[0].label === '再次启用', 'paused C row is ready to re-enable after restart', 15000);
    const resumeCRequestedAt = Date.now();
    await page.click('.mp-member-settings[data-automation-id="' + idC + '"] button');
    ev.noteInteract('ui:resume-after-restart:' + TITLE_C);
    const taskC2 = await waitTask(options, projectId, idC, (task) => task.epoch === 2 && task.enabled === true && task.status === 'active' && Boolean(task.nativeId) && task.nativeId !== savedC.originalNativeId, 'UI re-enable restores paused C as generation 2', 45000);
    events = readProjectEvents(options, projectId);
    const resumedC = events.filter((event) => event.automationId === idC && event.type === 'automation.resumed');
    const boundsC = events.filter((event) => event.automationId === idC && event.type === 'automation.bound');
    const boundC2 = boundsC[boundsC.length - 1] || null;
    const dueC2 = Date.parse(taskC2.schedule ? taskC2.schedule.scheduledAt : '');
    ev.check('re-enabling paused C after restart records generation 2 and a fresh native id', resumedC.length === 1 && resumedC[0].epoch === 2 && resumedC[0].by && resumedC[0].by.kind === 'human' && taskC2.epoch === 2 && taskC2.nativeId !== savedC.originalNativeId, { resumed: resumedC, task: taskDigest(taskC2), previousNativeId: savedC.originalNativeId }, { epoch: 2, nativeId: 'new', by: 'human' });
    ev.check('re-enabled C registers a fresh native after plan on the same courier with its original delay', boundsC.length === 2 && Boolean(boundC2) && boundC2.nativeId === taskC2.nativeId && boundC2.sessionId === courier && taskC2.schedule && taskC2.schedule.kind === 'after' && taskC2.schedule.afterSeconds === C_AFTER_SECONDS && taskC2.schedule.status === 'active' && taskC2.schedule.target && taskC2.schedule.target.sessionId === courier && taskC2.schedule.title === '项目定时 · ' + TITLE_C && String(taskC2.schedule.prompt || '').startsWith('MIRA_PROJECTS_TIMER:' + idC + ':2'), { bounds: boundsC.map((b) => ({ nativeId: b.nativeId, sessionId: b.sessionId, at: b.at })), schedule: taskC2.schedule ? { id: taskC2.schedule.id, kind: taskC2.schedule.kind, afterSeconds: taskC2.schedule.afterSeconds, status: taskC2.schedule.status, scheduledAt: taskC2.schedule.scheduledAt, target: taskC2.schedule.target } : null, originalNativeId: savedC.originalNativeId }, { registrations: 2, generation: 2, kind: 'after', afterSeconds: C_AFTER_SECONDS, sessionId: courier });
    ev.check('re-enabled C due is a fresh future twenty-second instant anchored to its new native registration', Number.isFinite(dueC2) && Boolean(boundC2) && Math.abs(dueC2 - boundC2.at - C_AFTER_SECONDS * 1000) <= 3000 && dueC2 >= resumeCRequestedAt + 18000 && dueC2 <= resumeCRequestedAt + 45000 && dueC2 > Date.now(), { dueC2: new Date(dueC2).toISOString(), resumedAt: new Date(resumeCRequestedAt).toISOString(), boundAt: boundC2 ? new Date(boundC2.at).toISOString() : null }, 'fresh after due ~20s after re-enable');
    const rowC2 = await waitRow(page, idC, (row) => row.hint.includes('已启用') && row.text.includes('下次：') && row.buttons[0] && row.buttons[0].label === '暂停', 're-enabled C row shows enabled and a new next due', 30000);
    ev.check('automation panel reflects re-enabled C as enabled with a next due and no stale delivery', rowC2.title === TITLE_C && rowC2.hint.includes('已启用') && rowC2.text.includes('下次：') && rowC2.text.includes('最近投递：') === false && rowC2.hint.includes('已暂停') === false, rowC2, { title: TITLE_C, hint: '已启用', button: '暂停', shows: '下次：', noLastDelivery: true });
    await ev.shot(page, 'resumed');
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'C-resumed-after-restart' });

    // The newly registered C one-shot fires at its real due time and is delivered to the coordinator.
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'wait-C-due' });
    const taskC3 = await waitTask(options, projectId, idC, (task) => task.status === 'complete' && task.enabled === false && task.epoch === 2 && Boolean(task.lastRun) && Date.parse(task.lastRun.scheduledAt) === dueC2, 're-enabled C fires after its real twenty-second delay and completes', Math.max(30000, dueC2 - Date.now() + 90000));
    events = readProjectEvents(options, projectId);
    const triggersC2 = triggeredFor(events, idC);
    const triggerC2 = triggersC2[0] || null;
    ev.check('newly registered C one-shot completes at its real due with the saved plan and generation-2 native id', triggersC2.length === 1 && Boolean(triggerC2) && Date.parse(triggerC2.scheduledAt) === dueC2 && triggerC2.nativeId === taskC2.nativeId && triggerC2.title === TITLE_C && triggerC2.prompt === PROMPT_C && triggerC2.target === 'coordinator' && Array.isArray(triggerC2.to) && triggerC2.to.includes('coordinator') && triggerC2.occurrenceId === taskC2.nativeId + '|' + taskC3.lastRun.scheduledAt && Date.parse(taskC3.lastRun.scheduledAt) === dueC2 && taskC3.lastRun.at >= dueC2 && taskC3.schedule && taskC3.schedule.status === 'ended' && Date.parse(taskC3.schedule.scheduledAt) === dueC2 && taskC3.nativeId === taskC2.nativeId && taskC3.schedule.kind === 'after' && taskC3.schedule.afterSeconds === C_AFTER_SECONDS, { triggers: triggersC2.map((t) => ({ scheduledAt: t.scheduledAt, nativeId: t.nativeId, title: t.title })), lastRun: taskC3.lastRun, schedule: taskC3.schedule ? { kind: taskC3.schedule.kind, status: taskC3.schedule.status, scheduledAt: taskC3.schedule.scheduledAt } : null, dueC2: new Date(dueC2).toISOString() }, { triggers: 1, scheduledAt: new Date(dueC2).toISOString(), title: TITLE_C, nativeId: taskC2.nativeId });
    ev.data.probes.cRestoredDelivery = { dueC2: new Date(dueC2).toISOString(), deliveredAt: new Date(taskC3.lastRun.at).toISOString(), trigger: triggerC2 };
    const countsAfterC = await waitCounts(options, projectId, (c) => c.reads === beforeCRestore.reads + 1 && c.replies === beforeCRestore.replies + 1 && c.chatReplies === beforeCRestore.chatReplies + 1, 're-enabled C delivers exactly one wake and mirrored reply after restart', 90000);
    const projectAfterC = await projectState(options, projectId);
    const replyC2 = automationChatReplies(projectAfterC.chat)[beforeCRestore.chatReplies] || null;
    ev.check('re-enabled C adds a real coordinator wake and reply to the project conversation', countsAfterC.reads === beforeCRestore.reads + 1 && countsAfterC.replies === beforeCRestore.replies + 1 && countsAfterC.chatReplies === beforeCRestore.chatReplies + 1 && replyOk(replyC2), { before: beforeCRestore, after: countsAfterC, reply: replyShape(replyC2) }, { reads: beforeCRestore.reads + 1, replies: beforeCRestore.replies + 1, chatReplies: beforeCRestore.chatReplies + 1, reply: REPLY_TOKEN });
    const rowC3 = await waitRow(page, idC, (row) => row.hint.includes('已结束') && row.text.includes('最近投递：'), 'C row shows completed with the restored delivery', 30000);
    ev.check('automation panel shows restored C ended with its last delivery and no next due', rowC3.title === TITLE_C && rowC3.hint.includes('已结束') && rowC3.buttons[0] && rowC3.buttons[0].label === '再次启用' && rowC3.text.includes('下次：') === false && rowC3.text.includes('最近投递：'), rowC3, { title: TITLE_C, hint: '已结束', button: '再次启用', shows: '最近投递：' });
    await ev.shot(page, 'completed');
    ev.data.timeline.push({ at: new Date().toISOString(), value: 'C-completed-after-restart' });
    ev.data.probes.cRestoreCounts = { before: beforeCRestore, after: countsAfterC, reply: replyShape(replyC2) };

    const projectFinal = await projectState(options, projectId);
    const aStill = taskById(projectFinal, idA);
    const bStill = taskById(projectFinal, idB);
    const cStill = taskById(projectFinal, idC);
    const dStill = taskById(projectFinal, idD);
    events = readProjectEvents(options, projectId);
    const resumesA = events.filter((event) => event.automationId === idA && event.type === 'automation.resumed');
    ev.check('after D and C deliveries, A remains the persisted paused generation-2 plan with its single pre-restart trigger and no later wake', Boolean(aStill) && aStill.status === 'paused' && aStill.enabled === false && aStill.epoch === 2 && aStill.nativeId === savedA.nativeId && aStill.schedule && aStill.schedule.kind === 'every' && aStill.schedule.everySeconds === 60 && aStill.schedule.scheduledAt === savedA.scheduledAt && triggeredFor(events, idA).length === 1 && resumesA.length === 1 && resumesA[0].epoch === 2, { a: taskDigest(aStill), aTriggers: triggeredFor(events, idA).length, aResumes: resumesA.map((event) => event.epoch) }, { status: 'paused', enabled: false, epoch: 2, nativeId: savedA.nativeId, scheduledAt: savedA.scheduledAt, triggers: 1, resumes: 1 });
    ev.check('after C completes, B, C and D keep their completed records and each one-shot fired exactly once', Boolean(bStill) && bStill.status === 'complete' && bStill.enabled === false && bStill.epoch === 1 && bStill.nativeId === savedB.nativeId && triggeredFor(events, idB).length === 1 && Boolean(dStill) && dStill.status === 'complete' && dStill.enabled === false && dStill.epoch === 1 && dStill.nativeId === savedD.nativeId && triggeredFor(events, idD).length === 1 && Boolean(cStill) && cStill.status === 'complete' && cStill.enabled === false && cStill.epoch === 2 && cStill.nativeId === taskC2.nativeId && triggeredFor(events, idC).length === 1, { b: taskDigest(bStill), c: taskDigest(cStill), d: taskDigest(dStill), triggers: { a: triggeredFor(events, idA).length, b: triggeredFor(events, idB).length, c: triggeredFor(events, idC).length, d: triggeredFor(events, idD).length } }, { b: { status: 'complete', epoch: 1, triggers: 1 }, c: { status: 'complete', epoch: 2, triggers: 1 }, d: { status: 'complete', epoch: 1, triggers: 1 } });

    shared.automation.afterRestart = { restoreDue: new Date(dueC2).toISOString(), dDue: savedD.due, dDeliveredAt: new Date(taskD1.lastRun.at).toISOString(), finalAStatus: aStill.status };
    ev.data.probes.finalStates = { a: taskDigest(aStill), b: taskDigest(bStill), c: taskDigest(cStill), d: taskDigest(dStill) };
    ev.save();
    return { status: 'passed', evidence: ev.fileName(), checksPassed: ev.data.checksPassed, checksTotal: ev.data.checksTotal, screenshots: ev.data.screenshots, projectId, ids: { a: idA, b: idB, c: idC, d: idD } };
  } catch (error) {
    ev.data.failure = { message: errorText(error).slice(0, 4000), stack: String(error && error.stack || '').slice(0, 4000) };
    ev.save();
    throw error;
  }
}
