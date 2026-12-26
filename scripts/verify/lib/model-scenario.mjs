// Ticket #7 — model catalog and reasoning effort: the real 0.3 Web UI lists the catalog, saves a member
// model + effort, a live worker session switches model and effort through the native model menu while a
// streamed step is in flight (the current step completes; the next request uses the new route), the
// running state is shown on the avatar/task, and task overrides persist across a page refresh.
import fs from 'node:fs';
import path from 'node:path';
import {
  readStubLog, readEvents, callPage, waitUntil, serverSnapshot, waitPane, paneErrors,
  sendCoordinatorMessage, prepareRepo, createProjectUi, addWorkerUi, createTaskUi,
  openTaskDetail, enterProjectTasks,
} from './execution-scenario.mjs';
import { clickTab } from './owner-scenario.mjs';

export const MOD = {
  projectName: '模型验收项目',
  instructions: '票据 #7 模型选择验收：目录、推理强度、运行中切换与回写',
  containerRepo: '/verify/t7-repo',
  workerName: '模型评审员',
  persona: '负责核对模型目录与推理强度，并用真实会话验证切换生效',
  taskTitle: '模型切换验收',
  taskBrief: '按步骤完成切换验收并产出记录',
  token: 'MIRA_T7_TRIGGER_1',
  relay: '开始第一段：先写模型切换记录，再依次进入第二段与最终答复。',
  note: { path: 'deliverables/t7-model-note.md', body: '# T7 model selection\n\n运行中切换模型的验收记录。\n' },
  step2: 'MIRA_T7_STEP2 第二段：已切换模型，继续下一步。',
  final: 'MIRA_T7_FINAL 模型切换验收完成。',
  providerId: 'mira-stub',
  defaultModel: 'mira-stub-model',
  defaultName: 'MIRA Stub Model',
  altModel: 'mira-stub-alt',
  altName: 'MIRA Stub Alt',
  thinkModel: 'mira-stub-think',
  thinkName: 'MIRA Stub Think',
  writeWaitMs: 50000,
  postWaitMs: 50000,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const atMs = (v) => typeof v === 'number' ? v : Date.parse(v);
const normSel = (sel) => sel ? { provider: sel.provider ?? null, model: sel.model ?? null, effort: sel.reasoningEffort || null } : null;

class Evidence {
  constructor(options) {
    this.evidenceDir = options.evidenceDir;
    this.prefix = options.prefix || 'model';
    this.data = {
      schema: 'mira.verify.model-selection/v1', startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      interactions: [], checks: [], phases: [], screenshots: {}, failure: null,
      projectId: null, taskId: null, workerId: null, project: {}, catalog: null, requests: {}, timing: {},
      ui: {}, events: {}, native: {},
    };
  }
  save() {
    this.data.checksPassed = this.data.checks.filter((c) => c.ok).length;
    this.data.checksTotal = this.data.checks.length;
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(this.evidenceDir, 'model-selection.json'), JSON.stringify(this.data, null, 2) + '\n');
  }
  check(name, condition, actual, expected) {
    const ok = Boolean(condition);
    this.data.checks.push({ name, ok, actual: actual === undefined ? null : actual, expected: expected === undefined ? null : expected });
    if (!ok) throw new Error('assertion failed: ' + name + ' (actual ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected) + ')');
    return ok;
  }
  phase(name, detail) { this.data.phases.push({ name, at: new Date().toISOString(), ...(detail || {}) }); }
  async shot(page, name) {
    const rel = this.prefix + '-' + name + '.png';
    await page.screenshot(path.join(this.evidenceDir, rel));
    this.data.screenshots[name] = rel;
    return rel;
  }
}

async function rawClick(page, point) {
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
}

async function fetchCatalog(auth) {
  const url = auth.origin + '/api/mira-projects/models';
  const response = await fetch(url, { headers: { accept: 'application/json', cookie: auth.cookie }, signal: AbortSignal.timeout(30000) });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: response.status, body, text: text.slice(0, 500) };
}

function catalogModels(catalog) {
  const out = [];
  for (const group of (catalog.groups || [])) for (const model of (group.models || [])) out.push({ provider: group.id, groupName: group.name || group.id, model });
  return out;
}

function effortIds(model) {
  const efforts = model && model.reasoning && Array.isArray(model.reasoning.efforts) ? model.reasoning.efforts : [];
  return efforts.map((e) => typeof e === 'string' ? e : (e && (e.id || e.value)) || null).filter(Boolean);
}

async function readSettingsUi(page) {
  return callPage(page, () => {
    // A closed <details> still gives its descendants layout boxes; require real rendered visibility.
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && (typeof el.checkVisibility !== 'function' || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true })); };
    const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
    const form = pane ? pane.querySelector('form.mp-project-settings') : null;
    if (!form) return { missing: true };
    const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    const selects = Array.from(form.querySelectorAll('select')).filter(vis).map((el) => ({
      aria: el.getAttribute('aria-label'), value: el.value, disabled: Boolean(el.disabled),
      label: el.selectedIndex >= 0 && el.options[el.selectedIndex] ? norm(el.options[el.selectedIndex].textContent) : '',
      options: Array.from(el.options).map((o) => ({ value: o.value, label: norm(o.textContent), disabled: Boolean(o.disabled) })),
    }));
    const members = Array.from(form.querySelectorAll('fieldset.mp-member-settings')).map((fs) => ({ id: fs.getAttribute('data-member-id'), name: norm((fs.querySelector('input[aria-label]') || fs.querySelector('input') || {}).value || '') }));
    const errors = Array.from(pane.querySelectorAll('.mp-error')).map((e) => norm(e.innerText)).filter(Boolean);
    return { missing: false, selects, members, errors, text: norm(pane.innerText).slice(0, 1500) };
  });
}

const selectByAria = (settings, aria) => (settings.selects || []).find((s) => s.aria === aria) || null;

// DSH 0.3's native task conversation renders the plugin's SessionProject header slot. The
// worker avatar/model tag components belong to the legacy project page and are not mounted
// here, so read the identity the user actually sees in this native header.
async function readTaskExecutor(page) {
  return callPage(page, () => {
    const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    return Array.from(document.querySelectorAll('.mp4-crumb-who')).map((el) => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      const rendered = r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && (typeof el.checkVisibility !== 'function' || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true }));
      const onScreen = rendered && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
      return { text: norm(el.innerText), title: el.getAttribute('title') || '', rendered, onScreen };
    });
  });
}

// The native task header's real member avatar gets its title from Avatar(member.model): the
// last measured model and effort, not the task's next-run override shown by .mp4-crumb-who.
async function readTaskHeaderAvatars(page) {
  return callPage(page, () => {
    const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    return Array.from(document.querySelectorAll('.mp4-crumb .mp-av')).map((el) => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      const rendered = r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && (typeof el.checkVisibility !== 'function' || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true }));
      const onScreen = rendered && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
      return { title: el.getAttribute('title') || '', text: norm(el.innerText), size: el.getAttribute('data-size') || '', rendered, onScreen };
    });
  });
}

async function awaitTaskHeaderAvatar(page, expectedTitle, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const avatars = await readTaskHeaderAvatars(page);
    const avatar = avatars.find((a) => a.rendered && a.onScreen && a.title.startsWith(MOD.workerName + '，')) || avatars.find((a) => a.rendered && a.onScreen) || avatars[0] || null;
    if ((avatar && avatar.rendered && avatar.onScreen && avatar.title === expectedTitle) || Date.now() >= deadline) return { avatar, avatars };
    await sleep(150);
  }
}

// Reopened project settings mount with the worker fields collapsed. Open the fold with a real
// mouse click before reading/touching member controls, then require the control to be rendered.
async function expandWorkersFold(page, modelAria) {
  const read = () => callPage(page, (aria) => {
    const form = document.querySelector('.mp4-tabpane form.mp-project-settings');
    const details = form ? form.querySelector('details.mp-workers-fold') : null;
    const target = form ? Array.from(form.querySelectorAll('select')).find((el) => el.getAttribute('aria-label') === aria) : null;
    const r = target ? target.getBoundingClientRect() : null;
    const s = target ? getComputedStyle(target) : null;
    const rendered = Boolean(target && r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && (typeof target.checkVisibility !== 'function' || target.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true })));
    return { found: Boolean(details), open: Boolean(details && details.open), memberControlRendered: rendered };
  }, modelAria);
  const before = await read();
  if (!before.found) throw new Error('worker settings fold not found');
  if (!before.open) {
    await page.click('form.mp-project-settings details.mp-workers-fold > summary');
    await waitUntil(async () => (await read()).open, 10000, 'worker details open after real mouse click');
  }
  return { before, after: await read() };
}

async function readTaskRunner(page) {
  return callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
    // TaskRunner's model controls are siblings of TaskManage inside the task pane, not children of its small actions div.
    const root = pane && pane.querySelector('.mp4-task-manage') ? pane : null;
    if (!root) return { missing: true };
    const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    const grab = (aria) => {
      const el = Array.from(root.querySelectorAll('select[aria-label="' + aria + '"]')).find(vis);
      if (!el) return null;
      return {
        value: el.value, disabled: Boolean(el.disabled),
        label: el.selectedIndex >= 0 && el.options[el.selectedIndex] ? norm(el.options[el.selectedIndex].textContent) : '',
        options: Array.from(el.options).map((o) => ({ value: o.value, label: norm(o.textContent) })),
      };
    };
    return { missing: false, model: grab('模型'), effort: grab('推理强度'), errors: Array.from(pane.querySelectorAll('.mp-error')).map((e) => norm(e.innerText)).filter(Boolean) };
  });
}

async function readTrigger(page) {
  return callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    const buttons = Array.from(document.querySelectorAll('button[aria-haspopup="menu"]')).filter(vis);
    const trigger = buttons.find((b) => b.querySelector('[data-model-id]') || /^(选择模型|Select model|请选择模型)/.test(b.getAttribute('aria-label') || ''));
    if (!trigger) return { found: false, buttons: buttons.map((b) => ({ aria: b.getAttribute('aria-label'), text: norm(b.innerText).slice(0, 80) })) };
    const modelSpan = trigger.querySelector('[data-model-id]');
    return {
      found: true, aria: trigger.getAttribute('aria-label') || '', text: norm(trigger.innerText), title: trigger.getAttribute('title') || '',
      modelId: modelSpan ? modelSpan.getAttribute('data-model-id') : null, providerId: modelSpan ? modelSpan.getAttribute('data-provider-id') : null,
    };
  });
}

async function clickNativeTrigger(page) {
  const point = await callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const buttons = Array.from(document.querySelectorAll('button[aria-haspopup="menu"]')).filter(vis);
    const trigger = buttons.find((b) => b.querySelector('[data-model-id]') || /^(选择模型|Select model|请选择模型)/.test(b.getAttribute('aria-label') || ''));
    if (!trigger) return null;
    trigger.scrollIntoView({ block: 'center', inline: 'center' });
    const r = trigger.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, aria: trigger.getAttribute('aria-label') || '' };
  });
  if (!point) throw new Error('native model trigger button not found');
  await rawClick(page, point);
  return point;
}

async function menuTarget(page, kind, wanted) {
  return callPage(page, (kind, wanted) => {
    const root = document.querySelector('[data-model-menu]');
    if (!root) return { error: 'no-menu' };
    const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const buttons = Array.from(root.querySelectorAll('button')).filter(vis);
    let el = null;
    if (kind === 'root-model') {
      // DSH renders the model cell's label and current model as two inline spans (for example “模型MIRA Stub Think”), with the value carrying data-model-id. Select that cell by its label prefix plus the native value span, not by exact text.
      el = buttons.find((b) => { const t = norm(b.innerText).toLowerCase(); const a = norm(b.getAttribute('aria-label')).toLowerCase(); return Boolean(b.querySelector('span[data-model-id]')) && (t.startsWith('模型') || t.startsWith('model') || a.startsWith('模型') || a.startsWith('model')); }) || null;
    } else if (kind === 'root-effort') {
      el = buttons.find((b) => { const t = norm(b.innerText).toLowerCase(); const a = norm(b.getAttribute('aria-label')).toLowerCase(); return t.includes('推理等级') || t.includes('effort') || a.includes('推理等级') || a.includes('effort'); }) || null;
    } else if (kind === 'model-radio') {
      const spans = Array.from(root.querySelectorAll('span[data-model-id]')).filter(vis);
      const span = spans.find((s) => s.getAttribute('data-model-id') === wanted) || null;
      el = span ? (span.closest('button') || span) : null;
    } else if (kind === 'effort-radio') {
      const radios = buttons.filter((b) => b.getAttribute('role') === 'menuitemradio' && !b.querySelector('span[data-model-id]'));
      el = radios.find((b) => norm(b.innerText).toLowerCase().includes(wanted.toLowerCase())) || null;
    }
    if (!el) return { error: 'target-not-found', kind, wanted, html: root.outerHTML.slice(0, 5000) };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: norm(el.innerText), aria: el.getAttribute('aria-label') || '', role: el.getAttribute('role') || '' };
  }, kind, wanted);
}

async function waitMenuTarget(page, kind, wanted, timeoutMs = 10000) {
  return waitUntil(async () => { const t = await menuTarget(page, kind, wanted); return t && !t.error ? t : null; }, timeoutMs, 'native model menu target ' + kind + ' ' + wanted);
}

async function openNativeMenu(page) {
  const triggerPoint = await clickNativeTrigger(page);
  await waitUntil(async () => { const ok = await callPage(page, () => Boolean(document.querySelector('[data-model-menu]'))); return ok ? true : null; }, 10000, 'native model menu opens');
  return triggerPoint;
}

async function waitMenuClosed(page) {
  const state = await waitUntil(async () => {
    const r = await callPage(page, () => { const m = document.querySelector('[data-model-menu]'); return m ? null : { closed: true }; });
    return r;
  }, 10000, 'native model menu closes');
  return state;
}

async function chooseNativeModel(page, modelId) {
  await openNativeMenu(page);
  const rootPoint = await waitMenuTarget(page, 'root-model');
  await rawClick(page, rootPoint);
  const radioPoint = await waitMenuTarget(page, 'model-radio', modelId, 10000);
  const clickedAt = Date.now();
  await rawClick(page, radioPoint);
  await waitMenuClosed(page);
  return { clickedAt, providerId: radioPoint.providerId || null, rootPoint, radioPoint };
}

async function chooseNativeEffort(page, effort) {
  await openNativeMenu(page);
  const rootPoint = await waitMenuTarget(page, 'root-effort');
  await rawClick(page, rootPoint);
  const radioPoint = await waitMenuTarget(page, 'effort-radio', effort, 10000);
  const clickedAt = Date.now();
  await rawClick(page, radioPoint);
  await waitMenuClosed(page);
  return { clickedAt, rootPoint, radioPoint };
}

function buildScript(threadId) {
  const worker = { role: 'worker', threadId };
  const coord = { role: 'coordinator', systemIncludes: MOD.projectName };
  const rules = [];
  rules.push({ id: 'coord-digest', match: { ...coord, lastUserIncludes: '<mira-wake', calledToolsExclude: ['no_reply'] }, action: { type: 'tool_call', tool: 'no_reply', arguments: { reason: 'digest read' }, chunkDelayMs: 80 } });
  rules.push({ id: 'coord-digest-done', match: { ...coord, calledTools: ['no_reply'] }, action: { type: 'final_text', text: '已读', chunkDelayMs: 0 } });
  rules.push({ id: 'coord-1-call', match: { ...coord, lastUserIncludes: MOD.token, calledToolsExclude: ['message_thread'] }, action: { type: 'tool_call', tool: 'message_thread', arguments: { thread_id: threadId, text: MOD.relay }, chunkDelayMs: 80 } });
  rules.push({ id: 'coord-1-final', match: { ...coord, lastUserIncludes: MOD.token, calledTools: ['message_thread'], lastRole: 'tool' }, action: { type: 'final_text', text: '协调者已派发模型切换验收。', chunkDelayMs: 30 } });
  rules.push({ id: 'w1-wake', match: { ...worker, lastUserIncludes: '<mira-wake', calledToolsExclude: ['inbox_read'] }, action: { type: 'tool_call', tool: 'inbox_read', arguments: {}, chunkDelayMs: 60 } });
  rules.push({ id: 'w2-pre', match: { ...worker, calledTools: ['inbox_read'], calledToolsExclude: ['write', 'post_message'] }, action: { type: 'tool_call', tool: 'write', arguments: { file_path: MOD.note.path, content: MOD.note.body }, waitMs: MOD.writeWaitMs, chunkDelayMs: 100 } });
  rules.push({ id: 'w3-slow', match: { ...worker, calledTools: ['inbox_read', 'write'], calledToolsExclude: ['post_message'] }, action: { type: 'tool_call', tool: 'post_message', arguments: { text: MOD.step2 }, waitMs: MOD.postWaitMs, chunkDelayMs: 100 } });
  rules.push({ id: 'w4-final', match: { ...worker, calledTools: ['post_message'] }, action: { type: 'final_text', text: MOD.final, chunks: ['MIRA_T7_FINAL ', '模型切换验收完成。'], chunkDelayMs: 120 } });
  return { ticket: 7, generatedAt: new Date().toISOString(), rules };
}

function writeScript(scriptPath, script) {
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  const tmp = scriptPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(script, null, 2) + '\n');
  fs.renameSync(tmp, scriptPath);
}

function requestSummary(e) {
  if (!e) return null;
  return { requestId: e.requestId, ruleId: e.ruleId, at: e.at, provider: e.provider, model: e.model, reasoningEffort: e.reasoningEffort ?? null, decision: e.decision };
}

export async function runModelSelection(page, options) {
  const ev = new Evidence(options);
  const actions = ev.data.interactions;
  const auth = { origin: options.origin, cookie: options.cookie };
  const stubLogPath = options.stubLogPath;
  const dshHome = options.dshHome;
  const scriptPath = options.scriptPath;
  const entriesFrom = () => readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions');
  const endsFrom = () => readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions.end');
  const endOf = (requestId) => endsFrom().find((e) => e.requestId === requestId) || null;
  const workerEntriesFor = (ruleId) => entriesFrom().filter((e) => e.ruleId === ruleId && e.prompt && e.prompt.workerThreadId === ev.data.taskId);

  try {
    // ---------- 0. isolated repository + real UI project / member / task ----------
    prepareRepo(options.runDir, { dirName: 't7-repo', readme: '# T7 model selection repository\n\nIsolated git repository for ticket #7.\n', message: 'ticket #7 initial repository' });
    ev.phase('setup');
    ev.data.projectId = await createProjectUi(page, ev, auth, actions, MOD);
    const projectId = ev.data.projectId;
    await addWorkerUi(page, actions, MOD.workerName, MOD.persona, MOD);

    // The 0.3 model catalog is served by the plugin through DSH's real model-catalog API.
    const catalogResp = await fetchCatalog(auth);
    ev.check('catalog.httpStatus', catalogResp.status === 200, catalogResp.status, 200);
    const catalog = catalogResp.body;
    ev.check('catalog.shape', Boolean(catalog && catalog.default && Array.isArray(catalog.groups)), catalog ? { default: catalog.default, groupCount: (catalog.groups || []).length, failures: catalog.failures } : catalogResp.text, { default: 'object', groups: 'array' });
    ev.data.catalog = catalog;
    const offered = catalogModels(catalog);
    const modelOf = (id) => offered.find((x) => x.model.id === id) || null;
    const defModel = modelOf(MOD.defaultModel);
    const altModel = modelOf(MOD.altModel);
    const thinkModel = modelOf(MOD.thinkModel);
    const thinkEfforts = effortIds(thinkModel && thinkModel.model);
    ev.check('catalog.failuresEmpty', Array.isArray(catalog.failures) && catalog.failures.length === 0, catalog.failures, []);
    ev.check('catalog.defaultIsStubModel', catalog.default.model === MOD.defaultModel, catalog.default, { model: MOD.defaultModel });
    ev.check('catalog.listsDefaultModel', Boolean(defModel) && defModel.model.name === MOD.defaultName, defModel && { provider: defModel.provider, id: defModel.model.id, name: defModel.model.name }, { id: MOD.defaultModel, name: MOD.defaultName });
    ev.check('catalog.listsAltModel', Boolean(altModel) && altModel.model.name === MOD.altName, altModel && { provider: altModel.provider, id: altModel.model.id, name: altModel.model.name }, { id: MOD.altModel, name: MOD.altName });
    ev.check('catalog.listsThinkModel', Boolean(thinkModel) && thinkModel.model.name === MOD.thinkName, thinkModel && { provider: thinkModel.provider, id: thinkModel.model.id, name: thinkModel.model.name }, { id: MOD.thinkModel, name: MOD.thinkName });
    ev.check('catalog.thinkEffortsFromDsh', ['low', 'medium', 'high'].every((x) => thinkEfforts.includes(x)), thinkEfforts, ['low', 'medium', 'high']);
    const provider = thinkModel.provider;
    const thinkValue = JSON.stringify({ provider, model: MOD.thinkModel });
    const altValue = JSON.stringify({ provider, model: MOD.altModel });
    ev.data.provider = provider;

    // ---------- 1. member settings: catalog options + effort, saved through the real settings form ----------
    await clickTab(page, '项目设置', actions);
    await waitPane(page, 'form.mp-project-settings', 20000, '项目设置 form');
    const modelAria = MOD.workerName + '使用模型';
    const effortAria = MOD.workerName + '推理强度';
    const firstFold = await expandWorkersFold(page, modelAria);
    ev.check('settings.memberControlsAppearOnlyAfterRealFoldExpand', firstFold.before.open === false && firstFold.before.memberControlRendered === false && firstFold.after.open === true && firstFold.after.memberControlRendered === true, firstFold, { before: { open: false, memberControlRendered: false }, after: { open: true, memberControlRendered: true } });
    await waitUntil(async () => {
      const s = await readSettingsUi(page);
      const sel = selectByAria(s, modelAria);
      return sel && sel.options.some((o) => o.label.includes(MOD.thinkName)) ? sel : null;
    }, 20000, 'member model selector lists the real 0.3 catalog');
    let settings = await readSettingsUi(page);
    let memberModelSel = selectByAria(settings, modelAria);
    ev.check('settings.memberModelSelectPresent', Boolean(memberModelSel), memberModelSel, { aria: modelAria });
    const modelOptionLabels = memberModelSel.options.map((o) => o.label);
    ev.check('settings.modelOptionsIncludeDefaultHint', modelOptionLabels.some((l) => l.includes('默认')), modelOptionLabels, 'default option');
    ev.check('settings.modelOptionsListCatalogModels', [MOD.defaultName, MOD.altName, MOD.thinkName].every((n) => modelOptionLabels.some((l) => l.includes(n))), modelOptionLabels, [MOD.defaultName, MOD.altName, MOD.thinkName]);
    ev.check('settings.effortHiddenForModelWithoutReasoning', selectByAria(settings, effortAria) === null, selectByAria(settings, effortAria), null);
    const thinkOption = memberModelSel.options.find((o) => { try { const j = JSON.parse(o.value); return j && j.model === MOD.thinkModel; } catch { return false; } });
    ev.check('settings.thinkOptionValue', Boolean(thinkOption), memberModelSel.options, { value: thinkValue });
    await ev.shot(page, '00-settings-before-member-model-select');
    await page.selectOption('select[aria-label="' + modelAria + '"]', thinkOption.value);
    await ev.shot(page, '00-settings-after-member-model-select');
    await waitUntil(async () => { const s = await readSettingsUi(page); const e2 = selectByAria(s, effortAria); return e2 ? e2 : null; }, 10000, 'effort selector appears for the think model');
    settings = await readSettingsUi(page);
    let effortSel = selectByAria(settings, effortAria);
    const effortValues = effortSel.options.map((o) => o.value);
    ev.check('settings.effortOptionsFromModelCatalog', ['', 'low', 'medium', 'high'].every((v) => effortValues.includes(v)), effortSel.options, ['', 'low', 'medium', 'high']);
    memberModelSel = selectByAria(settings, modelAria);
    ev.check('settings.modelSelectionKeepsThinkChosen', memberModelSel.value === thinkValue, memberModelSel.value, thinkValue);
    await page.selectOption('select[aria-label="' + effortAria + '"]', 'high');
    await sleep(300);
    settings = await readSettingsUi(page);
    memberModelSel = selectByAria(settings, modelAria);
    effortSel = selectByAria(settings, effortAria);
    ev.check('settings.modelChosenInUi', memberModelSel.value === thinkValue, memberModelSel.value, thinkValue);
    ev.check('settings.effortChosenInUi', effortSel.value === 'high', effortSel.value, 'high');
    await ev.shot(page, '00-settings-choose-think-high');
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
    const savedSelection = { provider, model: MOD.thinkModel, reasoningEffort: 'high' };
    const snapshotMemberSelection = await waitUntil(async () => {
      const s = await serverSnapshot(auth, projectId);
      const m = (s.project.members || []).find((x) => x.name === MOD.workerName && x.role === 'worker');
      return m && m.modelSelection ? { s, m } : null;
    }, 10000, 'saved member model selection in state API');
    ev.check('api.memberSelectionSavedWithEffort', JSON.stringify(normSel(snapshotMemberSelection.m.modelSelection)) === JSON.stringify(normSel(savedSelection)) && snapshotMemberSelection.m.modelSelection.reasoningEffort === 'high', snapshotMemberSelection.m.modelSelection, savedSelection);
    ev.phase('member-configured', { memberModelSelection: snapshotMemberSelection.m.modelSelection });

    // ---------- 2. task created; TaskRunner starts on the DSH default model ----------
    await createTaskUi(page, actions, MOD.taskTitle, MOD.taskBrief, MOD.workerName);
    await sleep(600);
    let snap = await serverSnapshot(auth, projectId);
    let project = snap.project;
    let thread = (project.threads || []).find((t) => t.title === MOD.taskTitle) || null;
    const worker = (project.members || []).find((m) => m.name === MOD.workerName && m.role === 'worker') || null;
    ev.check('project.taskCreated', Boolean(thread) && Boolean(worker), { thread: thread && thread.id, worker: worker && worker.id }, { title: MOD.taskTitle, worker: MOD.workerName });
    const TA = thread.id;
    ev.data.taskId = TA;
    ev.data.workerId = worker.id;
    // A new task inherits its assignee instead of copying a selection onto the thread; the worker's real wake and first-step requests below prove the inherited Think/high route took effect.
    ev.check('api.taskSelectionUnsetInheritsMemberAtRun', thread.modelSelection === null, thread.modelSelection, null);
    ev.check('api.memberSelectionRemainsThinkHigh', worker.modelSelection && JSON.stringify(normSel(worker.modelSelection)) === JSON.stringify(normSel(savedSelection)) && worker.modelSelection.reasoningEffort === 'high', worker.modelSelection, savedSelection);
    await openTaskDetail(page, TA);
    await waitUntil(async () => { const r = await readTaskRunner(page); return r && !r.missing && r.model && r.model.value === '' ? r : null; }, 15000, 'TaskRunner shows default model before first run');
    const beforeRunner = await readTaskRunner(page);
    ev.data.ui.taskBeforeRun = beforeRunner;
    ev.check('taskView.defaultModelSelected', beforeRunner.model !== null && beforeRunner.model.value === '', beforeRunner.model, { value: '' });
    ev.check('taskView.defaultOptionFromCatalog', beforeRunner.model.options.some((o) => o.label.includes('默认')), beforeRunner.model.options, 'default option');
    ev.check('taskView.listsCatalogModels', [MOD.defaultName, MOD.altName, MOD.thinkName].every((n) => beforeRunner.model.options.some((o) => o.label.includes(n))), beforeRunner.model.options.map((o) => o.label), [MOD.defaultName, MOD.altName, MOD.thinkName]);
    ev.check('taskView.initialSelectionHasNoEffortControl', beforeRunner.effort === null, beforeRunner.effort, null);
    await ev.shot(page, '01-task-default-model');
    await enterProjectTasks(page, actions, MOD.projectName);
    await waitPane(page, '.mp4-tgroups', 25000, 'task list before starting the worker');

    // ---------- 3. scripted real worker: slow streamed tool-call steps to switch inside ----------
    writeScript(scriptPath, buildScript(TA));
    await sendCoordinatorMessage(page, ev, auth, stubLogPath, MOD.token);
    ev.phase('trigger-sent');
    const w1Entry = await waitUntil(async () => workerEntriesFor('w1-wake')[0] || null, 90000, 'worker first wake request (w1-wake) at stub');
    const r1Entry = await waitUntil(async () => workerEntriesFor('w2-pre')[0] || null, 90000, 'worker slow first-step request (w2-pre) at stub');
    ev.data.requests.w1 = requestSummary(w1Entry);
    ev.data.requests.r1 = requestSummary(r1Entry);
    ev.check('worker.wakeUsedMemberModelWithEffort', w1Entry.model === MOD.thinkModel && w1Entry.reasoningEffort === 'high' && w1Entry.provider === MOD.providerId, requestSummary(w1Entry), { provider: MOD.providerId, model: MOD.thinkModel, reasoningEffort: 'high' });
    ev.check('worker.firstStepUsesSelectedModelWithEffort', r1Entry.model === MOD.thinkModel && r1Entry.reasoningEffort === 'high' && r1Entry.provider === MOD.providerId, requestSummary(r1Entry), { provider: MOD.providerId, model: MOD.thinkModel, reasoningEffort: 'high' });

    // Open the task's real 0.3 session while the first streamed step is held at the stub.
    await openTaskDetail(page, TA);
    const triggerInitial = await waitUntil(async () => { const t = await readTrigger(page); return t.found ? t : null; }, 20000, 'native model menu trigger inside the task session');
    ev.data.native.triggerInitial = triggerInitial;
    ev.check('native.triggerShowsRunningModelAndEffort', /MIRA Stub Think|mira-stub-think/i.test(triggerInitial.aria + ' ' + triggerInitial.text + ' ' + triggerInitial.modelId) && /high/i.test(triggerInitial.aria + ' ' + triggerInitial.text), triggerInitial, { model: thinkModel.model.name, effort: 'high' });
    await ev.shot(page, '02-running-think-high');

    // ----- switch to Alt while step 1 is still streaming: current step must finish, next starts on Alt -----
    ev.check('switch1.step1StillInFlightBeforeClick', endOf(r1Entry.requestId) === null, endOf(r1Entry.requestId), null);
    const switchAlt = await chooseNativeModel(page, MOD.altModel);
    ev.data.timing.altClickedAt = switchAlt.clickedAt;
    ev.data.native.switchAlt = { root: switchAlt.rootPoint, radio: switchAlt.radioPoint };
    const selAfterAlt = await waitUntil(async () => {
      const s = await serverSnapshot(auth, projectId);
      const t = (s.project.threads || []).find((x) => x.id === TA);
      return t && normSel(t.modelSelection) && normSel(t.modelSelection).model === MOD.altModel ? t.modelSelection : null;
    }, 15000, 'session model pick written back to the task as Alt');
    ev.check('writeback.altSavedOnTask', JSON.stringify(normSel(selAfterAlt)) === JSON.stringify({ provider, model: MOD.altModel, effort: null }), selAfterAlt, { provider, model: MOD.altModel });
    const triggerAlt = await waitUntil(async () => { const t = await readTrigger(page); return t.found && /MIRA Stub Alt|mira-stub-alt/i.test(t.aria + ' ' + t.text + ' ' + t.modelId) ? t : null; }, 10000, 'native trigger reflects Alt');
    ev.data.native.triggerAlt = triggerAlt;
    ev.phase('switched-to-alt-while-step1-inflight', { clickedAt: switchAlt.clickedAt });

    // Step 2 must be requested on Alt (no effort), and step 1 must have completed normally after the switch.
    const r2Entry = await waitUntil(async () => workerEntriesFor('w3-slow')[0] || null, 90000, 'worker second-step request (w3-slow) at stub');
    ev.data.requests.r2 = requestSummary(r2Entry);
    ev.check('switch1.nextStepUsesAltWithoutEffort', r2Entry.model === MOD.altModel && r2Entry.reasoningEffort === null && r2Entry.provider === MOD.providerId, requestSummary(r2Entry), { provider: MOD.providerId, model: MOD.altModel, reasoningEffort: null });
    const r1End = await waitUntil(async () => endOf(r1Entry.requestId) || null, 30000, 'first streamed step completes after the switch');
    const r2EndAtArrival = endOf(r2Entry.requestId);
    ev.check('switch1.step1WasNotInterrupted', r1End.decision === 'tool_call' && r1End.ruleId === 'w2-pre' && r1End.durationMs >= MOD.writeWaitMs, { at: r1End.at, durationMs: r1End.durationMs, decision: r1End.decision, ruleId: r1End.ruleId }, { decision: 'tool_call', ruleId: 'w2-pre', minDurationMs: MOD.writeWaitMs });
    ev.check('switch1.step1CompletedAfterSwitchClick', atMs(r1End.at) + 1000 >= switchAlt.clickedAt, { endAt: r1End.at, clickedAt: new Date(switchAlt.clickedAt).toISOString() }, 'end at/after click');
    ev.check('switch1.step2StartedAfterStep1Finished', r2Entry.at && atMs(r2Entry.at) + 1000 >= atMs(r1End.at), { r2At: r2Entry.at, r1EndAt: r1End.at }, 'step2 starts after step1 end');

    // ----- while step 2 is streaming, switch to Think, then raise effort to High -----
    ev.check('switch2.step2StillInFlightBeforeModelClick', endOf(r2Entry.requestId) === null && r2EndAtArrival === null, { end: endOf(r2Entry.requestId), atStep2Arrival: r2EndAtArrival }, null);
    const switchThink = await chooseNativeModel(page, MOD.thinkModel);
    ev.data.timing.thinkClickedAt = switchThink.clickedAt;
    ev.data.native.switchThink = { root: switchThink.rootPoint, radio: switchThink.radioPoint };
    const selAfterThink = await waitUntil(async () => {
      const s = await serverSnapshot(auth, projectId);
      const t = (s.project.threads || []).find((x) => x.id === TA);
      return t && normSel(t.modelSelection) && normSel(t.modelSelection).model === MOD.thinkModel ? t.modelSelection : null;
    }, 15000, 'session model pick written back to the task as Think');
    ev.check('writeback.thinkSavedOnTask', normSel(selAfterThink).provider === provider, selAfterThink, { provider, model: MOD.thinkModel });
    const triggerThink = await waitUntil(async () => { const t = await readTrigger(page); return t.found && /MIRA Stub Think|mira-stub-think/i.test(t.aria + ' ' + t.text + ' ' + t.modelId) ? t : null; }, 10000, 'native trigger reflects Think');
    ev.data.native.triggerThink = triggerThink;
    const effortBeforeHigh = await waitUntil(async () => { const r = await readTaskRunner(page); return r && r.effort ? r : null; }, 10000, 'effort control for Think in TaskRunner');
    ev.check('taskView.effortControlAppearsForThink', effortBeforeHigh.effort.options.some((o) => o.value === 'high') && effortBeforeHigh.effort.options.some((o) => o.value === 'low'), effortBeforeHigh.effort.options, ['low', 'medium', 'high']);
    ev.check('switch2.step2StillInFlightBeforeEffortClick', endOf(r2Entry.requestId) === null, endOf(r2Entry.requestId), null);
    const switchHigh = await chooseNativeEffort(page, 'high');
    ev.data.timing.highClickedAt = switchHigh.clickedAt;
    ev.data.native.switchHigh = { root: switchHigh.rootPoint, radio: switchHigh.radioPoint };
    const selAfterHigh = await waitUntil(async () => {
      const s = await serverSnapshot(auth, projectId);
      const t = (s.project.threads || []).find((x) => x.id === TA);
      return t && normSel(t.modelSelection) && normSel(t.modelSelection).effort === 'high' ? t.modelSelection : null;
    }, 15000, 'effort pick written back to the task as High');
    ev.check('writeback.thinkHighSavedOnTask', JSON.stringify(normSel(selAfterHigh)) === JSON.stringify({ provider, model: MOD.thinkModel, effort: 'high' }), selAfterHigh, savedSelection);
    const triggerHigh = await waitUntil(async () => { const t = await readTrigger(page); return t.found && /high/i.test(t.aria + ' ' + t.text) ? t : null; }, 10000, 'native trigger reflects High effort');
    ev.data.native.triggerHigh = triggerHigh;
    ev.phase('switched-to-think-high-while-step2-inflight', { modelClickedAt: switchThink.clickedAt, effortClickedAt: switchHigh.clickedAt });

    const r3Entry = await waitUntil(async () => workerEntriesFor('w4-final')[0] || null, 90000, 'worker final-step request (w4-final) at stub');
    ev.data.requests.r3 = requestSummary(r3Entry);
    ev.check('switch2.nextStepUsesThinkHigh', r3Entry.model === MOD.thinkModel && r3Entry.reasoningEffort === 'high' && r3Entry.provider === MOD.providerId, requestSummary(r3Entry), { provider: MOD.providerId, model: MOD.thinkModel, reasoningEffort: 'high' });
    const r2End = await waitUntil(async () => endOf(r2Entry.requestId) || null, 30000, 'second streamed step completes after the switches');
    ev.check('switch2.step2WasNotInterrupted', r2End.decision === 'tool_call' && r2End.ruleId === 'w3-slow' && r2End.durationMs >= MOD.postWaitMs, { at: r2End.at, durationMs: r2End.durationMs, decision: r2End.decision, ruleId: r2End.ruleId }, { decision: 'tool_call', ruleId: 'w3-slow', minDurationMs: MOD.postWaitMs });
    ev.check('switch2.step2CompletedAfterEffortClick', atMs(r2End.at) + 1000 >= switchHigh.clickedAt, { endAt: r2End.at, clickedAt: new Date(switchHigh.clickedAt).toISOString() }, 'end at/after effort click');
    ev.check('switch2.finalStepStartedAfterStep2Finished', r3Entry.at && atMs(r3Entry.at) + 1000 >= atMs(r2End.at), { r3At: r3Entry.at, r2EndAt: r2End.at }, 'final step starts after step2 end');
    const r3End = await waitUntil(async () => endOf(r3Entry.requestId) || null, 30000, 'final step completes');
    ev.check('final.stepCompletedNormally', r3End.decision === 'final_text' && r3End.ruleId === 'w4-final', { at: r3End.at, decision: r3End.decision, ruleId: r3End.ruleId }, { decision: 'final_text', ruleId: 'w4-final' });
    ev.data.requests.ends = { r1: r1End, r2: r2End, r3: r3End };

    // ---------- 4. task settles; state shows what actually ran (model + effort) ----------
    const idle = await waitUntil(async () => {
      const s = await serverSnapshot(auth, projectId);
      const t = (s.project.threads || []).find((x) => x.id === TA);
      return t && t.status === 'idle' && t.experience && t.experience.execution && t.experience.execution.phase === 'idle' && t.experience.execution.active === false ? { s, t } : null;
    }, 120000, 'task idle after final step');
    snap = idle.s;
    thread = idle.t;
    project = snap.project;
    const memberNow = (project.members || []).find((m) => m.id === ev.data.workerId) || null;
    const events = readEvents(dshHome, projectId);
    const workerTurnEvents = events.filter((e) => String(e.key || '').startsWith('w:' + TA));
    ev.check('task.noWorkerTurnFailure', !workerTurnEvents.some((e) => e.type === 'turn.failed'), workerTurnEvents.filter((e) => e.type === 'turn.failed'), []);
    // Tasks expose the resolved running route as {provider,model,reasoningEffort} (HTTP taskModel);
    // members additionally expose the driver's source:'session'. Both must agree with the real run.
    const expectedRunning = { provider, model: MOD.thinkModel, reasoningEffort: 'high' };
    const expectedActual = { ...expectedRunning, source: 'session' };
    ev.data.actual = { threadModel: thread.model, memberModel: memberNow && memberNow.model, threadModelSelection: thread.modelSelection, memberModelSelection: memberNow && memberNow.modelSelection };
    ev.check('actual.taskModelIsResolvedRunningRoute', JSON.stringify(thread.model) === JSON.stringify(expectedRunning), thread.model, expectedRunning);
    ev.check('actual.memberModelIsResolvedRunningRoute', memberNow && JSON.stringify(memberNow.model) === JSON.stringify(expectedActual), memberNow && memberNow.model, expectedActual);
    ev.check('actual.threadModelSelectionKeepsThinkHigh', JSON.stringify(normSel(thread.modelSelection)) === JSON.stringify({ provider, model: MOD.thinkModel, effort: 'high' }) && thread.modelSelection.reasoningEffort === 'high', thread.modelSelection, savedSelection);
    const modelEvents = events.filter((e) => e.type === 'thread.model' && e.threadId === TA && e.via === 'model-menu');
    ev.data.events.threadModel = modelEvents.map((e) => ({ seq: e.seq, at: e.at, via: e.via, by: e.by, modelSelection: e.modelSelection }));
    ev.check('events.menuPicksWrittenBack', modelEvents.some((e) => JSON.stringify(normSel(e.modelSelection)) === JSON.stringify({ provider, model: MOD.altModel, effort: null })) && modelEvents.some((e) => JSON.stringify(normSel(e.modelSelection)) === JSON.stringify({ provider, model: MOD.thinkModel, effort: 'high' })), ev.data.events.threadModel, 'model-menu writes for alt and think+high');
    await ev.shot(page, '03-task-idle-native-session');

    // Task detail's plugin controls show the same running route as the native trigger.
    const actualRunner = await readTaskRunner(page);
    ev.data.ui.taskAfterRun = actualRunner;
    ev.check('taskView.modelValueIsThink', actualRunner.model && actualRunner.model.value === thinkValue, actualRunner.model && actualRunner.model.value, thinkValue);
    // The model select names the catalog model; effort is its own adjacent select, asserted below. " + "
    ev.check('taskView.modelTextShowsThink', actualRunner.model && actualRunner.model.label.includes(MOD.thinkName), actualRunner.model && actualRunner.model.label, MOD.thinkName);
    ev.check('taskView.effortValueIsHigh', actualRunner.effort && actualRunner.effort.value === 'high', actualRunner.effort && actualRunner.effort.value, 'high');
    ev.check('taskView.noPaneErrorsAfterRun', actualRunner.errors.length === 0, actualRunner.errors, []);
    const executorIdle = (await readTaskExecutor(page)).find((e) => e.title === '执行这个任务的模型') || null;
    ev.data.ui.taskExecutorAtIdle = executorIdle;
    ev.check('native.taskExecutorLabelShowsRunningModelAndEffort', Boolean(executorIdle) && executorIdle.rendered && executorIdle.onScreen && executorIdle.text === 'Mira Stub Think · high', executorIdle, 'Mira Stub Think · high');
    // The actual assignee Avatar is rendered by the native task header. Its tooltip is the
    // measured member.model route (the same provider/model/high observed in the stub requests).
    const expectedActualAvatarTitle = `${MOD.workerName}，${MOD.thinkModel} · 推理强度 high`;
    const avatarAtIdle = await awaitTaskHeaderAvatar(page, expectedActualAvatarTitle);
    ev.data.ui.taskHeaderAvatarsAtIdle = avatarAtIdle.avatars;
    ev.check('native.taskHeaderAvatarShowsRunningModelAndEffort', Boolean(avatarAtIdle.avatar) && avatarAtIdle.avatar.rendered && avatarAtIdle.avatar.onScreen && avatarAtIdle.avatar.title === expectedActualAvatarTitle, avatarAtIdle.avatar, expectedActualAvatarTitle);
    const triggerIdle = await readTrigger(page);
    ev.data.native.triggerIdle = triggerIdle;
    ev.check('native.triggerStableAtThinkHigh', triggerIdle.found && /high/i.test(triggerIdle.aria + ' ' + triggerIdle.text), triggerIdle, 'Think + High');
    await ev.shot(page, '04-task-actual-think-high');

    // ---------- 5. project settings selectors agree with the actual run ----------
    // The native task conversation has only its task-detail dock tab. Project settings live in the project conversation, so re-enter it through the real project list before opening settings.
    await enterProjectTasks(page, actions, MOD.projectName);
    await clickTab(page, '项目设置', actions);
    await waitPane(page, 'form.mp-project-settings', 20000, '项目设置 form for consistency check');
    await expandWorkersFold(page, modelAria);
    await waitUntil(async () => { const s = await readSettingsUi(page); const sel = selectByAria(s, modelAria); return sel && sel.options.some((o) => o.label.includes(MOD.thinkName)) ? sel : null; }, 20000, 'settings catalog loaded for consistency check');
    await sleep(400);
    settings = await readSettingsUi(page);
    ev.data.ui.settingsAfterRun = settings;
    memberModelSel = selectByAria(settings, modelAria);
    effortSel = selectByAria(settings, effortAria);
    ev.check('settings.modelSelectReflectsThink', memberModelSel && memberModelSel.value === thinkValue, memberModelSel && memberModelSel.value, thinkValue);
    ev.check('settings.effortSelectReflectsHigh', effortSel && effortSel.value === 'high', effortSel && effortSel.value, 'high');
    ev.check('settings.noPaneErrorsAfterRun', settings.errors.length === 0, settings.errors, []);
    await ev.shot(page, '05-settings-actual-think-high');

    // ---------- 6. TaskRunner edits: task override does not pollute member, both persist across refresh ----------
    await clickTab(page, '项目任务', actions);
    await waitPane(page, '.mp4-tgroups', 25000, 'task list after settings check');
    await openTaskDetail(page, TA);
    await waitUntil(async () => { const r = await readTaskRunner(page); return r && !r.missing && r.model && r.model.value === thinkValue ? r : null; }, 15000, 'TaskRunner ready with Think selected');
    await page.selectOption('select[aria-label="模型"]', altValue);
    await waitUntil(async () => {
      const s = await serverSnapshot(auth, projectId);
      const t = (s.project.threads || []).find((x) => x.id === TA);
      return t && JSON.stringify(normSel(t.modelSelection)) === JSON.stringify({ provider, model: MOD.altModel, effort: null }) ? t.modelSelection : null;
    }, 15000, 'TaskRunner model change to Alt saved');
    const afterAltPick = await readTaskRunner(page);
    ev.check('taskEdit.altSavedWithoutEffort', Boolean(afterAltPick.model) && afterAltPick.model.value === altValue && afterAltPick.effort === null, { model: afterAltPick.model && afterAltPick.model.value, effort: afterAltPick.effort }, { model: altValue, effort: null });
    await page.selectOption('select[aria-label="模型"]', thinkValue);
    await waitUntil(async () => {
      const s = await serverSnapshot(auth, projectId);
      const t = (s.project.threads || []).find((x) => x.id === TA);
      return t && normSel(t.modelSelection).model === MOD.thinkModel ? t.modelSelection : null;
    }, 15000, 'TaskRunner model change to Think saved');
    await waitUntil(async () => { const r = await readTaskRunner(page); return r && r.effort ? r : null; }, 10000, 'TaskRunner effort control after selecting Think');
    await page.selectOption('select[aria-label="推理强度"]', 'medium');
    const selMedium = await waitUntil(async () => {
      const s = await serverSnapshot(auth, projectId);
      const t = (s.project.threads || []).find((x) => x.id === TA);
      return t && JSON.stringify(normSel(t.modelSelection)) === JSON.stringify({ provider, model: MOD.thinkModel, effort: 'medium' }) ? t.modelSelection : null;
    }, 15000, 'TaskRunner effort change to Medium saved');
    ev.check('taskEdit.mediumSavedOnTaskWithEffort', selMedium.reasoningEffort === 'medium' && selMedium.model === MOD.thinkModel && selMedium.provider === provider, selMedium, { provider, model: MOD.thinkModel, reasoningEffort: 'medium' });
    const afterMedium = await serverSnapshot(auth, projectId);
    const memberAfterTaskEdit = (afterMedium.project.members || []).find((m) => m.id === ev.data.workerId) || null;
    ev.check('taskEdit.memberSelectionUnchangedHigh', memberAfterTaskEdit && JSON.stringify(normSel(memberAfterTaskEdit.modelSelection)) === JSON.stringify({ provider, model: MOD.thinkModel, effort: 'high' }), memberAfterTaskEdit && memberAfterTaskEdit.modelSelection, savedSelection);
    const mediumRunner = await readTaskRunner(page);
    ev.data.ui.taskAfterEdit = mediumRunner;
    ev.check('taskView.mediumShownAfterEdit', mediumRunner.model && mediumRunner.model.value === thinkValue && mediumRunner.model.label.includes(MOD.thinkName) && mediumRunner.effort && mediumRunner.effort.value === 'medium', { model: mediumRunner.model, effort: mediumRunner.effort }, { model: thinkValue, modelText: MOD.thinkName, effort: 'medium' });
    ev.check('taskEdit.noPaneErrors', mediumRunner.errors.length === 0, mediumRunner.errors, []);
    await ev.shot(page, '06-task-edit-think-medium');

    await page.reload({ timeoutMs: 45000 });
    await sleep(700);
    await enterProjectTasks(page, actions, MOD.projectName);
    await waitPane(page, '.mp4-tgroups', 25000, 'task list after browser refresh');
    const afterReload = await serverSnapshot(auth, projectId);
    const threadReloaded = (afterReload.project.threads || []).find((x) => x.id === TA) || null;
    const memberReloaded = (afterReload.project.members || []).find((m) => m.id === ev.data.workerId) || null;
    ev.check('reload.threadSelectionPersisted', Boolean(threadReloaded) && JSON.stringify(normSel(threadReloaded.modelSelection)) === JSON.stringify({ provider, model: MOD.thinkModel, effort: 'medium' }) && threadReloaded.modelSelection.reasoningEffort === 'medium', threadReloaded && threadReloaded.modelSelection, { provider, model: MOD.thinkModel, reasoningEffort: 'medium' });
    ev.check('reload.memberSelectionPersisted', Boolean(memberReloaded) && JSON.stringify(normSel(memberReloaded.modelSelection)) === JSON.stringify({ provider, model: MOD.thinkModel, effort: 'high' }) && memberReloaded.modelSelection.reasoningEffort === 'high', memberReloaded && memberReloaded.modelSelection, savedSelection);
    ev.check('reload.memberActualRouteStillLastRequest', Boolean(memberReloaded) && memberReloaded.model && memberReloaded.model.model === MOD.thinkModel && memberReloaded.model.reasoningEffort === 'high' && memberReloaded.model.source === 'session', memberReloaded && memberReloaded.model, expectedActual);
    await openTaskDetail(page, TA);
    await waitUntil(async () => { const r = await readTaskRunner(page); return r && !r.missing && r.model && r.model.value === thinkValue && r.effort && r.effort.value === 'medium' ? r : null; }, 20000, 'TaskRunner restored Think/Medium after refresh');
    const runnerReloaded = await readTaskRunner(page);
    ev.data.ui.taskAfterReload = runnerReloaded;
    ev.check('reload.taskViewRestoresThinkMedium', runnerReloaded.model.value === thinkValue && runnerReloaded.model.label.includes(MOD.thinkName) && runnerReloaded.effort && runnerReloaded.effort.value === 'medium', { model: runnerReloaded.model, effort: runnerReloaded.effort }, { modelValue: thinkValue, modelText: MOD.thinkName, effortValue: 'medium' });
    const expectedActualAvatarAfterReload = `${MOD.workerName}，${MOD.thinkModel} · 推理强度 high`;
    const avatarReloaded = await awaitTaskHeaderAvatar(page, expectedActualAvatarAfterReload);
    ev.data.ui.taskHeaderAvatarsAfterReload = avatarReloaded.avatars;
    // The task now asks for Think/medium next, but the member avatar still reports what last ran: Think/high.
    ev.check('reload.taskHeaderAvatarKeepsMeasuredMemberRouteNotTaskOverride', Boolean(avatarReloaded.avatar) && avatarReloaded.avatar.rendered && avatarReloaded.avatar.onScreen && avatarReloaded.avatar.title === expectedActualAvatarAfterReload, avatarReloaded.avatar, expectedActualAvatarAfterReload);
    const executorReloaded = (await readTaskExecutor(page)).find((e) => e.title === '执行这个任务的模型') || null;
    ev.data.ui.taskExecutorAfterReload = executorReloaded;
    ev.check('reload.taskExecutorLabelShowsSavedModelAndEffort', Boolean(executorReloaded) && executorReloaded.rendered && executorReloaded.onScreen && executorReloaded.text === 'Mira Stub Think · medium', executorReloaded, 'Mira Stub Think · medium');
    await ev.shot(page, '07-task-after-reload-think-medium');

    // Reloading restored the native task conversation; return to the project conversation again before reading its settings.
    await enterProjectTasks(page, actions, MOD.projectName);
    await clickTab(page, '项目设置', actions);
    await waitPane(page, 'form.mp-project-settings', 20000, '项目设置 form after browser refresh');
    await expandWorkersFold(page, modelAria);
    await waitUntil(async () => { const s = await readSettingsUi(page); const sel = selectByAria(s, modelAria); return sel && sel.options.some((o) => o.label.includes(MOD.thinkName)) ? sel : null; }, 20000, 'settings catalog loaded after browser refresh');
    await sleep(400);
    const settingsReloaded = await readSettingsUi(page);
    ev.data.ui.settingsAfterReload = settingsReloaded;
    memberModelSel = selectByAria(settingsReloaded, modelAria);
    effortSel = selectByAria(settingsReloaded, effortAria);
    ev.check('reload.settingsModelIsThink', memberModelSel && memberModelSel.value === thinkValue, memberModelSel && memberModelSel.value, thinkValue);
    ev.check('reload.settingsEffortIsHigh', effortSel && effortSel.value === 'high', effortSel && effortSel.value, 'high');
    ev.check('reload.settingsNoPaneErrors', settingsReloaded.errors.length === 0, settingsReloaded.errors, []);
    await ev.shot(page, '08-settings-after-reload');

    // ---------- 7. catalog still served from real DSH API at the end ----------
    const catalogEndResp = await fetchCatalog(auth);
    ev.check('catalog.endHttpStatus', catalogEndResp.status === 200, catalogEndResp.status, 200);
    const endCatalog = catalogEndResp.body || {};
    ev.check('catalog.endDefaultUnchanged', endCatalog.default && endCatalog.default.model === MOD.defaultModel && (!endCatalog.failures || endCatalog.failures.length === 0), { default: endCatalog.default, failures: endCatalog.failures }, { default: { model: MOD.defaultModel }, failures: [] });
    const endModels = catalogModels(endCatalog);
    ev.check('catalog.endStillListsThreeModels', [MOD.defaultModel, MOD.altModel, MOD.thinkModel].every((id) => endModels.some((x) => x.model.id === id && x.provider === provider)), endModels.map((x) => ({ provider: x.provider, id: x.model.id, name: x.model.name })), [MOD.defaultModel, MOD.altModel, MOD.thinkModel]);
    await ev.shot(page, '09-settings-end-state');
    ev.phase('completed');
    ev.data.status = 'passed';
    ev.data.finishedAt = new Date().toISOString();
    ev.save();
    return {
      evidence: 'model-selection.json',
      checksPassed: ev.data.checksPassed,
      checksTotal: ev.data.checksTotal,
      screenshots: ev.data.screenshots,
      requests: ev.data.requests,
      timing: ev.data.timing,
      actual: ev.data.actual,
      projectId,
      taskId: TA,
    };
  } catch (error) {
    ev.data.status = 'failed';
    ev.data.failure = String(error && error.stack ? error.stack : error);
    ev.data.finishedAt = new Date().toISOString();
    try { ev.save(); } catch { /* evidence write is best effort on failure */ }
    throw error;
  }
}
