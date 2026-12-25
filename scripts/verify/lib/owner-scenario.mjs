// Ticket #4 owner flow in the real, isolated Web UI. Everything here happens through
// CDP mouse/keyboard input on visible controls plus the same-origin state API for assertions.
import fs from 'node:fs';
import path from 'node:path';
import { dismissPreviewNotice } from './preview-notice.mjs';

export const OWNER = {
  projectName: '官网改版验收',
  projectInstructions: '初始项目说明',
  projectNameEdited: '官网改版验收（已编辑）',
  projectInstructionsEdited: '项目说明已更新：验收真实 UI 闭环',
  workers: [
    { name: '评审员', persona: '负责审查登录页的交互与可访问性' },
    { name: '测试员', persona: '负责验证校验规则的边界情况' },
  ],
  taskCreated: { title: '实现登录页', brief: '搭建登录表单并接入校验', priority: 'P1', state: 'working', stateLabel: '进行中', assigneeName: '评审员' },
  taskEdited: { title: '实现登录页与校验（已编辑）', brief: '补充手机号校验与错误提示', priority: 'P0', state: 'review_ready', stateLabel: '待验收', assigneeName: '测试员' },
  taskBeforeRestart: { title: '实现登录页与校验（已编辑）', brief: '补充手机号校验与错误提示', priority: 'P0', state: 'blocked', stateLabel: '等你处理', assigneeName: '评审员' },
  taskFinal: { title: '实现登录页与校验（重启后继续编辑）', brief: '重启后补充：记住登录状态并补回归用例', priority: 'P1', state: 'review_ready', stateLabel: '待验收', assigneeName: '测试员' },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const callPage = (page, fn, ...args) => page.evaluate('(function () { ' + inVisiblePane.toString() + ' return (' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + '); })()');
const roundTrip = (value) => JSON.parse(JSON.stringify(value));

function inReadIndex() {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const rows = Array.from(document.querySelectorAll('.mp4-index .mp4-prow')).map((b) => {
    const q = (s) => { const e = b.querySelector(s); return e ? norm(e.textContent) : ''; };
    return { name: q('.mp4-prow-name'), desc: q('.mp4-prow-desc'), meta: q('.mp4-prow-meta'), title: b.getAttribute('title') || '' };
  });
  const root = document.querySelector('.mp4-index');
  return { hash: location.hash.split('?')[0], rows, text: root ? norm(root.innerText).slice(0, 2000) : '' };
}

function inVisiblePane() {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const panes = Array.from(document.querySelectorAll('.mp4-tabpane'));
  const pane = panes.find(visible) || null;
  return { pane, norm };
}

function inReadList() {
  const { pane, norm } = inVisiblePane();
  if (!pane) return { tabpane: false, groups: [], emptyTitle: '', text: '' };
  const groups = Array.from(pane.querySelectorAll('.mp4-groups .mp4-tgroup, .mp4-tgroups .mp4-tgroup')).map((g) => {
    const head = g.querySelector('.mp4-tgroup-head');
    return {
      label: head ? norm(head.textContent) : '',
      expanded: head ? head.getAttribute('aria-expanded') === 'true' : false,
      rows: Array.from(g.querySelectorAll('.mp4-trow')).map((t) => ({
        id: t.getAttribute('data-task-id'), state: t.getAttribute('data-state'), priority: t.getAttribute('data-priority'), assignee: t.getAttribute('data-assignee'),
        title: norm((t.querySelector('.mp4-row-title') || {}).textContent),
        prioShown: norm((t.querySelector('.mp4-row-prio') || {}).textContent),
        assigneeShown: norm((t.querySelector('.mp4-row-assignee') || {}).textContent),
        text: norm(t.innerText).slice(0, 500),
      })),
    };
  });
  const empty = pane.querySelector('.mp4-empty-title');
  return { tabpane: true, groups, emptyTitle: empty ? norm(empty.textContent) : '', text: norm(pane.innerText).slice(0, 2500) };
}

function inReadBoard() {
  const { pane, norm } = inVisiblePane();
  if (!pane) return { tabpane: false, present: false, empty: '', columns: [], text: '' };
  const empty = pane.querySelector('.mp4-board-empty');
  const columns = Array.from(pane.querySelectorAll('.mp4-board-cols .mp4-bcol')).map((col) => {
    const h3 = col.querySelector('h3');
    const emptyLane = col.querySelector(':scope > .mp4-bcol-empty');
    return {
      key: col.getAttribute('data-column'),
      heading: h3 ? norm(h3.textContent) : '',
      emptyText: emptyLane ? norm(emptyLane.textContent) : '',
      cards: Array.from(col.querySelectorAll('.mp4-bcard')).map((card) => {
        const q = (s) => { const e = card.querySelector(s); return e ? norm(e.textContent) : ''; };
        const stateSel = card.querySelector('select[aria-label^="看板改状态"]');
        const assigneeSel = card.querySelector('select[aria-label^="看板改负责人"]');
        return {
          id: card.getAttribute('data-task-id'), state: card.getAttribute('data-state'), priority: card.getAttribute('data-priority'), assignee: card.getAttribute('data-assignee'),
          title: q('.mp4-bcard-title'), desc: q('.mp4-bcard-desc'), prioShown: q('.mp4-bcard-prio'), stateShown: q('.mp4-bcard-state'), assigneeShown: q('.mp4-bcard-assignee'),
          stateSelect: stateSel ? stateSel.value : null,
          assigneeSelect: assigneeSel ? assigneeSel.value : null,
          assigneeOptions: assigneeSel ? Array.from(assigneeSel.options).map((o) => ({ value: o.value, label: norm(o.textContent) })) : [],
        };
      }),
    };
  });
  return { tabpane: true, present: Boolean(pane.querySelector('.mp4-board-cols')), empty: empty ? norm(empty.textContent) : '', columns, text: norm(pane.innerText).slice(0, 2500) };
}

function inReadSettings() {
  const { pane, norm } = inVisiblePane();
  const form = pane ? pane.querySelector('form.mp-project-settings') : null;
  if (!form) return { present: false, name: '', instructions: '', members: [], workersSummary: '', workersOpen: false, errors: [] };
  const val = (label) => { const e = form.querySelector('[aria-label="' + label + '"]'); return e ? e.value : null; };
  const members = Array.from(form.querySelectorAll('fieldset.mp-member-settings')).map((fs) => {
    const input = fs.querySelector('input');
    const ta = fs.querySelector('textarea');
    return { id: fs.getAttribute('data-member-id'), legend: norm((fs.querySelector('legend') || {}).textContent), name: input ? input.value : '', persona: ta ? ta.value : '', inWorkersFold: Boolean(fs.closest('details.mp-workers-fold')) };
  });
  const details = form.querySelector('details.mp-workers-fold');
  return {
    present: true, name: val('项目名') || '', instructions: val('项目说明') || '', members,
    workersSummary: details && details.querySelector('summary') ? norm(details.querySelector('summary').textContent) : '',
    workersOpen: Boolean(details && details.open),
    errors: Array.from(form.querySelectorAll('.mp-error')).map((e) => norm(e.textContent)),
  };
}

function inReadTaskDraft() {
  const { pane, norm } = inVisiblePane();
  const form = pane ? pane.querySelector('form.mp4-task-edit') : null;
  if (!form) return { present: false };
  const field = (label) => form.querySelector('[aria-label="' + label + '"]');
  const labelOf = (label) => { const e = field(label); return e && e.selectedOptions && e.selectedOptions[0] ? norm(e.selectedOptions[0].textContent) : null; };
  return {
    present: true,
    title: field('任务标题') ? field('任务标题').value : null,
    brief: field('任务描述') ? field('任务描述').value : null,
    state: field('任务状态') ? field('任务状态').value : null,
    stateLabel: labelOf('任务状态'),
    priority: field('任务优先级') ? field('任务优先级').value : null,
    assignee: field('任务负责人') ? field('任务负责人').value : null,
    assigneeLabel: labelOf('任务负责人'),
    errors: Array.from(form.querySelectorAll('.mp-error')).map((e) => norm(e.textContent)),
  };
}

function inPaneQuery(selector) {
  const { pane } = inVisiblePane();
  return Boolean(pane && pane.querySelector(selector));
}

function inPaneMissing(selector) {
  const { pane } = inVisiblePane();
  return Boolean(pane) && !pane.querySelector(selector);
}

function inPaneText(selector) {
  const { pane, norm } = inVisiblePane();
  const el = pane ? pane.querySelector(selector) : null;
  return el ? norm(el.textContent) : '';
}

function inPaneInnerText() {
  const { pane, norm } = inVisiblePane();
  return pane ? norm(pane.innerText) : '';
}

function inProbe() {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const panes = Array.from(document.querySelectorAll('.mp4-tabpane'));
  const pane = panes.find(visible) || null;
  const buttons = Array.from(document.querySelectorAll('button,[role="tab"],[role="button"],[role="menuitem"],summary')).filter(visible);
  return {
    href: location.href.split('?')[0],
    hash: location.hash.split('?')[0],
    title: document.title,
    panePresent: Boolean(pane),
    panes: panes.length,
    paneText: pane ? norm(pane.innerText).slice(0, 2500) : '',
    labels: Array.from(new Set(buttons.map((el) => norm(el.innerText) || norm(el.getAttribute('aria-label'))).filter(Boolean))).slice(0, 160),
    bodyText: norm(document.body ? document.body.innerText : '').slice(0, 5000),
  };
}

export async function probe(page) { return roundTrip(await callPage(page, inProbe)); }
export async function readIndex(page) { return roundTrip(await callPage(page, inReadIndex)); }
export async function readList(page) { return roundTrip(await callPage(page, inReadList)); }
export async function readBoard(page) { return roundTrip(await callPage(page, inReadBoard)); }
export async function readSettings(page) { return roundTrip(await callPage(page, inReadSettings)); }
export async function readTaskDraft(page) { return roundTrip(await callPage(page, inReadTaskDraft)); }

async function waitUntil(check, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await check(); if (last) return last; } catch (error) { last = String(error && error.message ? error.message : error); }
    await sleep(150);
  }
  throw new Error('timed out after ' + timeoutMs + ' ms waiting for ' + description + ' (last: ' + JSON.stringify(last) + ')');
}

async function waitPane(page, selector, timeoutMs, description) {
  return waitUntil(async () => { const ok = await callPage(page, inPaneQuery, selector); return ok ? selector : null; }, timeoutMs, description);
}

async function waitPaneMissing(page, selector, timeoutMs, description) {
  return waitUntil(async () => { const ok = await callPage(page, inPaneMissing, selector); return ok ? 'missing' : null; }, timeoutMs, description);
}

async function hasVisibleNamed(page, label) {
  return callPage(page, (wanted) => {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    return Array.from(document.querySelectorAll('button,[role="tab"],[role="button"],[role="menuitem"],a,summary')).some((el) => {
      const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      if (!(r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none')) return false;
      return (norm(el.innerText) || norm(el.getAttribute('aria-label'))) === wanted || norm(el.getAttribute('aria-label')) === wanted;
    });
  }, label);
}

async function visibleLabels(page) {
  return callPage(page, () => {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    return Array.from(document.querySelectorAll('button,[role="tab"],[role="button"],[role="menuitem"],a,summary')).filter((el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; }).map((el) => norm(el.innerText) || norm(el.getAttribute('aria-label'))).filter(Boolean).slice(0, 200);
  });
}

export async function settleShell(page, actions) {
  await page.waitFor("(() => { const root = document.getElementById('root'); return Boolean(root && root.children.length > 0 && (document.querySelector('[data-mira-entry]') || document.querySelector('.mp-workspaces, .mp-workspace-rail') || Array.from(document.querySelectorAll('button')).some((b) => (b.innerText || '').trim() === '继续'))); })()", { timeoutMs: 60000, intervalMs: 250, description: 'Web shell to finish loading' });
  // The DSH preview notice mounts asynchronously after the shell; poll briefly for it (or for the plugin's
  // own first-run setup) instead of checking once and leaving the modal to block later real clicks. A click
  // only acknowledges the notice once DSH confirms the settings write, so wait for the modal to disappear.
  const noticeDeadline = Date.now() + 8000;
  while (Date.now() < noticeDeadline) {
    if (await hasVisibleNamed(page, '继续')) { await dismissPreviewNotice(page, { actions, action: 'ui:click:继续' }); break; }
    if (await hasVisibleNamed(page, '跳过') || await page.evaluate("Boolean(document.querySelector('.mp4-studio-veil'))")) break;
    await sleep(200);
  }
  await page.waitFor("Boolean(document.querySelector('[data-mira-entry]') && (document.querySelector('.mp-workspaces') || document.querySelector('.mp-workspace-rail')))", { timeoutMs: 45000, intervalMs: 250, description: 'plugin entry and workspace rail after first-run notice' });
  const skipDeadline = Date.now() + 12000;
  while (Date.now() < skipDeadline) {
    if (await hasVisibleNamed(page, '跳过')) { await page.clickText('跳过', { timeoutMs: 5000 }); if (actions) actions.push('ui:click:跳过'); await sleep(700); break; }
    await sleep(300);
  }
  await page.waitFor("!document.querySelector('.mp4-studio-veil')", { timeoutMs: 15000, intervalMs: 200, description: 'first-run setup veil to close' });
  await sleep(900);
}

export async function gotoProjectsIndex(page, actions) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const already = await page.evaluate("location.hash === '#mira-projects' && Boolean(document.querySelector('.mp4-index'))");
    if (already) return;
    try {
      await page.clickText('项目', { timeoutMs: 8000 });
      if (actions) actions.push('ui:click:项目');
      await page.waitFor("location.hash === '#mira-projects' && Boolean(document.querySelector('.mp4-index'))", { timeoutMs: 10000, intervalMs: 200, description: 'projects index route' });
      return;
    } catch (error) {
      if (attempt === 3) throw new Error('could not reach projects index: ' + (error && error.message ? error.message : error));
      await sleep(900);
    }
  }
}

export async function openProjectRow(page, name, actions) {
  const idx = await readIndex(page);
  const matches = idx.rows.filter((r) => r.name === name);
  if (matches.length !== 1) throw new Error('expected exactly one project row named ' + name + ', got ' + JSON.stringify(idx.rows));
  await page.click('.mp4-index .mp4-prow');
  if (actions) actions.push('ui:click:project-row:' + name);
  await page.waitFor("Boolean(document.querySelector('.mp4-tabpane') || document.querySelector('.mp4-frame'))", { timeoutMs: 30000, intervalMs: 200, description: 'project conversation to open after clicking the project row' });
  await sleep(500);
}

async function tabState(page, label) {
  return callPage(page, (wanted) => {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const chips = Array.from(document.querySelectorAll('[data-dockkit-tab]')).filter(vis);
    const chip = chips.find((el) => norm(el.innerText) === wanted || norm(el.getAttribute('aria-label')) === wanted);
    return {
      guide: Array.from(document.querySelectorAll('[data-sidebar-right-guide]')).some(vis),
      chips: chips.map((el) => norm(el.innerText) + (el.getAttribute('aria-selected') === 'true' ? '*' : '')),
      chipFound: Boolean(chip),
      selected: Boolean(chip && chip.getAttribute('aria-selected') === 'true'),
      pane: Boolean(Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis)),
      add: Array.from(document.querySelectorAll('button')).some((el) => vis(el) && norm(el.getAttribute('aria-label') || el.innerText) === '新标签页'),
    };
  }, label);
}

export async function clickTab(page, label, actions) {
  // The right sidebar is a native dock. It may seed the guide (开始) tab around the same time the
  // plugin reveals 项目任务, so never assume one click focused the tab: look at the dock state,
  // pick the tab from the guide (or press + first), and only finish once the chip is selected.
  const deadline = Date.now() + 30000;
  let state = null;
  let lastAction = '';
  while (Date.now() < deadline) {
    state = await tabState(page, label);
    if (state.guide) {
      await page.clickNamed(label, { selector: '[data-sidebar-right-guide-entry]', contains: true, timeoutMs: 5000 });
      if (actions) actions.push('ui:click-guide-entry:' + label);
      lastAction = 'guide';
      await sleep(600);
      continue;
    } else if (state.selected && state.pane) {
      if (actions && lastAction !== 'noop') { actions.push('ui:click-tab:' + label); lastAction = 'noop'; }
      await sleep(350);
      return;
    } else if (state.chipFound) {
      await page.clickNamed(label, { selector: '[data-dockkit-tab]', timeoutMs: 5000 });
      if (actions) actions.push('ui:click-tab:' + label);
      lastAction = 'chip';
      await sleep(500);
      continue;
    } else if (state.add) {
      await page.clickNamed('新标签页', { selector: 'button', timeoutMs: 5000 });
      if (actions) actions.push('ui:click:新标签页');
      lastAction = 'add';
      await sleep(450);
      continue;
    }
    await sleep(200);
  }
  throw new Error('tab did not become active: ' + label + ' (last dock state: ' + JSON.stringify(state) + ', visible labels: ' + JSON.stringify(await visibleLabels(page)) + ')');
}

class Evidence {
  constructor(phase, options, actions) {
    this.prefix = options.prefix || 'owner';
    this.evidenceDir = options.evidenceDir;
    this.options = options;
    this.shared = options.shared;
    this.actions = actions;
    this.data = {
      schema: 'mira.verify.owner-flow/v1', phase, startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      interactions: [], checks: [], probes: {}, screenshots: {}, server: {}, failure: null,
      projectId: this.shared.projectId || null, taskId: this.shared.taskId || null, workerIds: { ...(this.shared.workerIds || {}) },
    };
  }
  get passed() { return this.data.checks.filter((c) => c.ok).length; }
  fileName() { return this.prefix === 'owner' ? 'owner-flow.json' : 'owner-flow-after-restart.json'; }
  save() {
    this.data.interactions = this.actions.slice();
    this.data.projectId = this.shared.projectId || null;
    this.data.taskId = this.shared.taskId || null;
    this.data.workerIds = { ...(this.shared.workerIds || {}) };
    this.data.checksPassed = this.passed;
    this.data.checksTotal = this.data.checks.length;
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(this.evidenceDir, this.fileName()), JSON.stringify(this.data, null, 2) + '\n');
  }
  check(name, condition, actual, expected) {
    const ok = Boolean(condition);
    this.data.checks.push({ name, ok, actual: actual === undefined ? null : roundTrip(actual), expected: expected === undefined ? null : roundTrip(expected) });
    if (!ok) throw new Error('assertion failed: ' + name + ' (actual ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected) + ')');
  }
  async shot(page, name) {
    const rel = this.prefix + '-' + name + '.png';
    await page.screenshot(path.join(this.evidenceDir, rel));
    this.data.screenshots[name] = rel;
    return rel;
  }
  async checkpoint(page, name) {
    this.data.probes[name] = await probe(page);
    await this.shot(page, name);
    this.save();
  }
}

async function serverSnapshot(options, projectId) {
  const url = options.origin + '/api/mira-projects/state' + (projectId ? '?project=' + encodeURIComponent(projectId) : '');
  const response = await fetch(url, { headers: { accept: 'application/json', cookie: options.cookie }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('state API ' + url.split('?')[0] + ' returned HTTP ' + response.status);
  return response.json();
}

function trimmedView(body, projectId, taskId) {
  const summary = (body.projects || []).find((p) => p.id === projectId);
  const project = body.project && body.project.id === projectId ? body.project : null;
  const thread = project ? (project.threads || []).find((t) => t.id === taskId) : null;
  const pickThread = (t) => t ? { id: t.id, title: t.title, brief: t.brief || '', priority: t.priority || null, state: t.state || null, assignee: t.assignee || null, assigneeName: t.assigneeName || null, resolved: Boolean(t.resolved) } : null;
  return { rev: body.rev, summary: summary ? { id: summary.id, name: summary.name, desc: summary.desc || '' } : null, project: project ? { id: project.id, name: project.name, instructions: project.instructions || '', configRevision: project.configRevision, workers: (project.members || []).filter((m) => m.kind === 'assistant').map((m) => ({ id: m.id, name: m.name, role: m.role, persona: m.persona || '', active: m.active !== false })) } : null, task: pickThread(thread), threadsCount: project ? (project.threads || []).length : null };
}

async function fetchView(options, ev) {
  const projectId = options.shared.projectId;
  const taskId = options.shared.taskId;
  let body = await serverSnapshot(options, projectId);
  if (!body.project || body.project.id !== projectId) throw new Error('state API did not return project ' + projectId + ' (keys: ' + Object.keys(body || {}).join(',') + ')');
  const view = trimmedView(body, projectId, taskId);
  return roundTrip(view);
}

function checkProjectView(ev, label, view) {
  const project = view.project;
  ev.check(label + '.project.exists', Boolean(project), Boolean(project), true);
  ev.check(label + '.project.name', project.name === OWNER.projectNameEdited, project.name, OWNER.projectNameEdited);
  ev.check(label + '.project.instructions', project.instructions === OWNER.projectInstructionsEdited, project.instructions, OWNER.projectInstructionsEdited);
  for (const worker of OWNER.workers) {
    const found = project.workers.filter((m) => m.name === worker.name);
    ev.check(label + '.worker.' + worker.name, found.length === 1 && found[0].role === 'worker' && found[0].persona === worker.persona && found[0].active === true, found, { name: worker.name, role: 'worker', persona: worker.persona, active: true });
    if (ev.shared.workerIds[worker.name]) ev.check(label + '.worker.' + worker.name + '.stableId', found[0].id === ev.shared.workerIds[worker.name], found[0].id, ev.shared.workerIds[worker.name]);
    ev.shared.workerIds[worker.name] = found[0].id;
  }
  ev.check(label + '.summary.name', Boolean(view.summary) && view.summary.name === OWNER.projectNameEdited, view.summary && view.summary.name, OWNER.projectNameEdited);
}

function checkServerTask(ev, label, view, expected) {
  const task = view.task;
  const W = ev.shared.workerIds;
  ev.check(label + '.task.exists', Boolean(task), Boolean(task), true);
  ev.check(label + '.task.title', task.title === expected.title, task.title, expected.title);
  ev.check(label + '.task.brief', task.brief === expected.brief, task.brief, expected.brief);
  ev.check(label + '.task.priority', task.priority === expected.priority, task.priority, expected.priority);
  ev.check(label + '.task.state', task.state === expected.state, task.state, expected.state);
  ev.check(label + '.task.assigneeId', task.assignee === W[expected.assigneeName], task.assignee, W[expected.assigneeName]);
  ev.check(label + '.task.assigneeName', task.assigneeName === expected.assigneeName, task.assigneeName, expected.assigneeName);
  ev.check(label + '.task.resolved', task.resolved === false, task.resolved, false);
  ev.check(label + '.task.id', task.id === ev.shared.taskId, task.id, ev.shared.taskId);
  ev.check(label + '.threadsCount', view.threadsCount === 1, view.threadsCount, 1);
}

function findRow(list, ev, label) {
  const rows = list.groups.flatMap((g) => g.rows);
  ev.check(label + '.rowCount', rows.length === 1, rows.length, 1);
	return ev.shared.taskId ? rows.find((r) => r.id === ev.shared.taskId) : rows[0];
}

function checkGroups(ev, label, list, expectedGroup) {
  const labels = list.groups.map((g) => g.label);
  ev.check(label + '.groups', labels.length === 1 && labels[0] === expectedGroup + ' · 1', labels, [expectedGroup + ' · 1']);
  ev.check(label + '.groupExpanded', list.groups[0].expanded === true, list.groups[0].expanded, true);
}

function checkListRow(ev, label, row, expected) {
  const W = ev.shared.workerIds;
  ev.check(label + '.present', Boolean(row), Boolean(row), true);
  ev.check(label + '.title', row.title === expected.title, row.title, expected.title);
  ev.check(label + '.state', row.state === expected.state, row.state, expected.state);
  ev.check(label + '.priority', row.priority === expected.priority, row.priority, expected.priority);
  ev.check(label + '.prioShown', row.prioShown === expected.priority, row.prioShown, expected.priority);
  ev.check(label + '.assigneeId', row.assignee === W[expected.assigneeName], row.assignee, W[expected.assigneeName]);
  ev.check(label + '.assigneeShown', row.assigneeShown === expected.assigneeName, row.assigneeShown, expected.assigneeName);
}

const LANES = [['working', '进行中'], ['blocked', '等你处理'], ['review_ready', '待验收'], ['done', '已完成'], ['failed', '失败']];
function checkBoard(ev, label, board, expected) {
  const W = ev.shared.workerIds;
  ev.check(label + '.present', board.present === true, board.present, true);
  ev.check(label + '.emptyNotice', board.empty === '', board.empty, '');
  const keys = board.columns.map((c) => c.key);
  ev.check(label + '.columnKeys', JSON.stringify(keys) === JSON.stringify(LANES.map((l) => l[0])), keys, LANES.map((l) => l[0]));
  for (const [key, name] of LANES) {
    const col = board.columns.find((c) => c.key === key);
    const wantCount = key === expected.state ? 1 : 0;
    ev.check(label + '.lane.' + key + '.heading', col.heading === name + ' · ' + wantCount, col.heading, name + ' · ' + wantCount);
    ev.check(label + '.lane.' + key + '.cards', col.cards.length === wantCount, col.cards.length, wantCount);
    if (wantCount === 0) ev.check(label + '.lane.' + key + '.emptyText', col.emptyText === '暂无任务', col.emptyText, '暂无任务');
  }
  const col = board.columns.find((c) => c.key === expected.state);
  const card = col.cards[0];
  ev.check(label + '.card.id', card.id === ev.shared.taskId, card.id, ev.shared.taskId);
  ev.check(label + '.card.title', card.title === expected.title, card.title, expected.title);
  ev.check(label + '.card.desc', card.desc === expected.brief, card.desc, expected.brief);
  ev.check(label + '.card.prioShown', card.prioShown === expected.priority, card.prioShown, expected.priority);
  ev.check(label + '.card.stateShown', card.stateShown === expected.stateLabel, card.stateShown, expected.stateLabel);
  ev.check(label + '.card.assigneeShown', card.assigneeShown === expected.assigneeName, card.assigneeShown, expected.assigneeName);
  ev.check(label + '.card.assigneeId', card.assignee === W[expected.assigneeName], card.assignee, W[expected.assigneeName]);
  ev.check(label + '.card.stateSelect', card.stateSelect === expected.state, card.stateSelect, expected.state);
  ev.check(label + '.card.assigneeSelect', card.assigneeSelect === W[expected.assigneeName], card.assigneeSelect, W[expected.assigneeName]);
}

function checkDraft(ev, label, draft, expected) {
  ev.check(label + '.present', draft.present === true, draft.present, true);
  ev.check(label + '.title', draft.title === expected.title, draft.title, expected.title);
  ev.check(label + '.brief', draft.brief === expected.brief, draft.brief, expected.brief);
  ev.check(label + '.state', draft.state === expected.state, draft.state, expected.state);
  ev.check(label + '.stateLabel', draft.stateLabel === expected.stateLabel, draft.stateLabel, expected.stateLabel);
  ev.check(label + '.priority', draft.priority === expected.priority, draft.priority, expected.priority);
  ev.check(label + '.assigneeId', draft.assignee === ev.shared.workerIds[expected.assigneeName], draft.assignee, ev.shared.workerIds[expected.assigneeName]);
  ev.check(label + '.assigneeLabel', draft.assigneeLabel === expected.assigneeName, draft.assigneeLabel, expected.assigneeName);
}

async function clickButtonInPane(page, label, actions, tag) {
  await waitUntil(() => hasVisibleNamed(page, label), 15000, 'visible button ' + label);
  await page.clickNamed(label, { selector: 'button', timeoutMs: 8000 });
  if (actions) actions.push('ui:click:' + (tag || label));
  await sleep(300);
}

async function hasEnabledNewTaskButton(page) {
  return Boolean(await callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis);
    return Boolean(pane && Array.from(pane.querySelectorAll('button')).some((b) => vis(b) && !b.disabled && String(b.innerText || '').trim() === '新建任务'));
  }));
}

// Opening the task form is local UI state on a freshly shown pane. A real CDP click can land on the
// button as the dock/pane rerenders, leaving the old button's click unapplied. Retry a fresh visible
// click only while the button is still there; filling and creating the task remain strictly required.
export async function retryOpenNewTaskForm({ hasButton, clickButton, waitForm, waitLingeringForm, onAttempt = () => {} }) {
  let attempts = 0;
  let opened = false;
  for (let n = 1; n <= 3; n += 1) {
    if (!(await hasButton())) break;
    await clickButton();
    attempts = n;
    onAttempt(n);
    try {
      await waitForm();
      opened = true;
      break;
    } catch (error) {
      if (n === 3) throw error;
    }
  }
  if (!opened) await waitLingeringForm();
  return attempts;
}

async function readErrors(page, scopeSelector) {
  return callPage(page, (scope) => {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const root = scope ? Array.from(document.querySelectorAll(scope)).find((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) : document;
    return root ? Array.from(root.querySelectorAll('.mp-error')).map((e) => norm(e.textContent)).filter(Boolean) : [];
  }, scopeSelector);
}

async function runInPage(page, options, ev, fn) {
  try { return await fn(); }
  catch (error) {
    ev.data.status = 'failed';
    ev.data.failure = String(error && error.stack ? error.stack : error).slice(0, 3000);
    try { ev.data.probes.failure = await probe(page); ev.data.browserErrors = { errors: (page.errors || []).slice(-20), console: (page.consoleMessages || []).filter((m) => /error|assert/i.test(String(m.type || m.level || ''))).slice(-20) }; } catch (_e) {}
    try { await ev.shot(page, 'failure'); } catch (_e) {}
    try { ev.save(); } catch (_e) {}
    throw error;
  }
}

export async function runOwnerBeforeRestart(page, options) {
  const actions = [];
  const ev = new Evidence('before-restart', options, actions);
  const shared = options.shared;
  const dataDir = (name) => path.join(options.evidenceDir, name);
  const writeJson = (name, value) => fs.writeFileSync(dataDir(name), JSON.stringify(value, null, 2) + '\n');
  return runInPage(page, options, ev, async () => {
    const C = (name, condition, actual, expected) => ev.check(name, condition, actual, expected);
    await settleShell(page, actions);
    await gotoProjectsIndex(page, actions);
    await sleep(700);
    const indexEmpty = await readIndex(page);
    C('index.initial.empty', indexEmpty.rows.length === 0, indexEmpty.rows.map((r) => r.name), []);
    await ev.checkpoint(page, '01-index-empty');

    // Create the project through the visible form.
    await page.fill('.mp4-index form.mp-create input[placeholder]', OWNER.projectName); actions.push('ui:type:project-name');
    await page.fill('.mp4-index form.mp-create textarea', OWNER.projectInstructions); actions.push('ui:type:project-instructions');
    await page.clickText('创建项目', { timeoutMs: 8000 }); actions.push('ui:click:创建项目');
    await waitUntil(async () => {
      const state = await callPage(page, () => { const err = document.querySelector('.mp-error'); const pane = document.querySelector('.mp4-tabpane'); return { error: err ? String(err.textContent || '').trim() : '', pane: Boolean(pane) }; });
      if (state.error) throw new Error('createProject UI error: ' + state.error);
      return state.pane ? 'pane' : null;
    }, 40000, 'project conversation pane after 创建项目');
    shared.projectId = await waitUntil(async () => {
      const body = await serverSnapshot(options);
      const found = (body.projects || []).find((p) => p.name === OWNER.projectName);
      return found ? found.id : null;
    }, 20000, 'created project in state API');
    actions.push('server:created-project:' + shared.projectId);
    await clickTab(page, '项目任务', actions);
    await waitPane(page, '.mp4-tgroups', 30000, '项目任务 list after creating project');
    let list = await readList(page);
    C('created.list.emptyTitle', list.emptyTitle === '还没有任务', list.emptyTitle, '还没有任务');
    C('created.list.groups', list.groups.length === 0, list.groups.map((g) => g.label), []);
    let view = await fetchView(options, ev);
    C('created.project.id', view.project.id === shared.projectId, view.project.id, shared.projectId);
    C('created.project.name', view.project.name === OWNER.projectName, view.project.name, OWNER.projectName);
    C('created.project.instructions', view.project.instructions === OWNER.projectInstructions, view.project.instructions, OWNER.projectInstructions);
    ev.data.server.afterCreate = view;
    await ev.checkpoint(page, '02-project-created');

    // Edit the project's existing fields and add two execution workers through 项目设置.
    await clickTab(page, '项目设置', actions);
    await waitPane(page, 'form.mp-project-settings', 20000, '项目设置 form');
    await waitUntil(async () => { const s = await readSettings(page); return s.name === OWNER.projectName && s.instructions === OWNER.projectInstructions ? s : null; }, 15000, '项目设置 prefilled with current project');
    const settingsBefore = await readSettings(page);
    ev.data.settingsBefore = settingsBefore;
    C('settings.before.name', settingsBefore.name === OWNER.projectName, settingsBefore.name, OWNER.projectName);
    C('settings.before.instructions', settingsBefore.instructions === OWNER.projectInstructions, settingsBefore.instructions, OWNER.projectInstructions);
    await page.fill('.mp4-tabpane form.mp-project-settings [aria-label="项目名"]', OWNER.projectNameEdited); actions.push('ui:type:project-name-edited');
    await page.fill('.mp4-tabpane form.mp-project-settings [aria-label="项目说明"]', OWNER.projectInstructionsEdited); actions.push('ui:type:project-instructions-edited');
    const foldOpen = await page.evaluate("(() => { const d = document.querySelector('.mp4-tabpane form.mp-project-settings details.mp-workers-fold'); return Boolean(d && d.open); })()");
    if (!foldOpen) { await page.clickNamed('做事说明', { selector: '.mp4-tabpane form.mp-project-settings details.mp-workers-fold > summary', contains: true, timeoutMs: 8000 }); actions.push('ui:click:expand-workers'); await sleep(300); }
    for (let i = 0; i < OWNER.workers.length; i += 1) {
      await page.clickText('+ 添加做事说明', { timeoutMs: 8000 }); actions.push('ui:click:+ 添加做事说明#' + (i + 1));
      await sleep(450);
    }
    for (let i = 0; i < OWNER.workers.length; i += 1) {
      // Count from the end: newly added fieldsets are the last ones inside the 做事说明 fold.
      const base = '.mp4-tabpane form.mp-project-settings details.mp-workers-fold > fieldset.mp-member-settings[data-member-id="new"]:nth-last-of-type(' + (OWNER.workers.length - i) + ')';
      const worker = OWNER.workers[i];
      await page.fill(base + ' input', worker.name); actions.push('ui:type:worker-name:' + worker.name);
      await page.fill(base + ' textarea', worker.persona); actions.push('ui:type:worker-persona:' + worker.name);
    }
    const settingsDraft = await readSettings(page);
    ev.data.settingsDraft = settingsDraft;
    for (const worker of OWNER.workers) {
      const found = settingsDraft.members.filter((m) => m.name === worker.name);
      C('settings.draft.worker.' + worker.name, found.length === 1 && found[0].persona === worker.persona && found[0].id === 'new', found, { name: worker.name, persona: worker.persona, id: 'new' });
    }
    await ev.checkpoint(page, '03-settings-filled');
    await page.clickText('保存项目设置', { timeoutMs: 8000 }); actions.push('ui:click:保存项目设置');
    await waitUntil(async () => {
      const state = await callPage(page, () => { const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find((p) => p.getBoundingClientRect().width > 0); const err = pane ? pane.querySelector('form.mp-project-settings .mp-error') : null; return { form: Boolean(pane && pane.querySelector('form.mp-project-settings')), error: err ? String(err.textContent || '').trim() : '' }; });
      if (state.error) throw new Error('configureProject UI error: ' + state.error);
      return state.form ? null : 'saved';
    }, 25000, '项目设置 form to close after saving');
    // Saving binds the project assistant to a fresh Session; its right sidebar can seed the guide
    // (开始) asynchronously. Wait for either outcome, then select 项目任务 through the real dock UI.
    await waitUntil(async () => { const s = await tabState(page, '项目任务'); return s.guide || s.pane ? s : null; }, 25000, 'right sidebar of the rebound project session');
    await clickTab(page, '项目任务', actions);
    await waitPane(page, '.mp4-tgroups', 20000, '项目任务 tab restored after saving project settings');
    view = await fetchView(options, ev);
    checkProjectView(ev, 'settings.saved', view);
    ev.data.server.afterSettings = view;
    await ev.checkpoint(page, '04-settings-saved');
    const W = shared.workerIds;

    // Create a task assigned to 评审员 from the visible 新建任务 form.
    await retryOpenNewTaskForm({
      hasButton: () => hasEnabledNewTaskButton(page),
      clickButton: () => page.clickText('新建任务', { timeoutMs: 8000 }),
      waitForm: () => waitPane(page, 'form[aria-label="新建任务"]', 3500, '新建任务 form'),
      waitLingeringForm: () => waitPane(page, 'form[aria-label="新建任务"]', 15000, '新建任务 form'),
      onAttempt: (n) => {
        ev.data.taskCreateOpenAttempts = n;
        ev.data.taskCreateOpenRetries = n - 1;
        actions.push(n === 1 ? 'ui:click:新建任务' : 'ui:retry:open-new-task:' + n);
      },
    });
    await page.fill('.mp4-tabpane form[aria-label="新建任务"] [aria-label="新任务标题"]', OWNER.taskCreated.title); actions.push('ui:type:new-task-title');
    await page.fill('.mp4-tabpane form[aria-label="新建任务"] [aria-label="新任务说明"]', OWNER.taskCreated.brief); actions.push('ui:type:new-task-brief');
    await page.selectOption('.mp4-tabpane form[aria-label="新建任务"] [aria-label="新任务优先级"]', OWNER.taskCreated.priority); actions.push('ui:select:new-task-priority=' + OWNER.taskCreated.priority);
    await page.selectOption('.mp4-tabpane form[aria-label="新建任务"] [aria-label="新任务负责人"]', OWNER.taskCreated.assigneeName); actions.push('ui:select:new-task-assignee=' + OWNER.taskCreated.assigneeName);
    await page.clickText('创建任务', { timeoutMs: 8000 }); actions.push('ui:click:创建任务');
    await waitUntil(async () => {
      const state = await callPage(page, () => { const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find((p) => p.getBoundingClientRect().width > 0); const err = pane ? pane.querySelector('form[aria-label="新建任务"] .mp-error, .mp4-task-create .mp-error') : null; return { row: Boolean(pane && pane.querySelector('.mp4-trow')), error: err ? String(err.textContent || '').trim() : '' }; });
      if (state.error) throw new Error('openThread UI error: ' + state.error);
      return state.row ? 'row' : null;
    }, 25000, 'new task row to appear');
    await waitPaneMissing(page, 'form[aria-label="新建任务"]', 10000, '新建任务 form to close');
    list = await readList(page);
    const createdRow = findRow(list, ev, 'created.list');
    shared.taskId = createdRow ? createdRow.id : null;
    C('created.taskId', Boolean(shared.taskId), shared.taskId, 'non-empty thread id');
		// A brand-new task is stored as working but has no running execution yet, so the list groups it as idle.
		checkGroups(ev, 'created.list', list, '空闲');
    checkListRow(ev, 'created.list', createdRow, OWNER.taskCreated);
    C('created.list.assigneeIsNamedWorker', createdRow.assignee === W['评审员'], createdRow.assignee, W['评审员']);
    view = await fetchView(options, ev);
    checkProjectView(ev, 'created.server', view);
    checkServerTask(ev, 'created.server', view, OWNER.taskCreated);
    ev.data.server.afterTaskCreate = view;
    await ev.checkpoint(page, '05-task-created');

    // Open the task row and edit title, description, state, priority and assignee in 编辑任务.
    await page.click('.mp4-tabpane .mp4-trow[data-task-id="' + shared.taskId + '"] button.mp4-row'); actions.push('ui:click:task-row:' + shared.taskId);
    await waitPane(page, '.mp4-task-manage', 20000, 'task summary (任务详情) inside 项目任务 tab');
    const summaryText = await callPage(page, inPaneText, '.mp4-task-manage');
    C('peek.summaryOpen', summaryText.includes('编辑任务'), summaryText.slice(0, 200), 'contains 编辑任务');
    const beforeEditText = await callPage(page, inPaneInnerText);
    C('peek.createdBriefShown', beforeEditText.includes(OWNER.taskCreated.brief), beforeEditText.slice(0, 400), 'contains ' + OWNER.taskCreated.brief);
    await clickButtonInPane(page, '编辑任务', actions);
    await waitPane(page, 'form.mp4-task-edit', 12000, '编辑任务 form');
    await sleep(400);
    const draftInitial = await readTaskDraft(page);
    ev.data.draftCreated = draftInitial;
    // The freshly created task shows its brief inside the summary; the form draft must hold it as well.
    checkDraft(ev, 'edit.prefillCreated', draftInitial, OWNER.taskCreated);
    await page.fill('.mp4-tabpane form.mp4-task-edit [aria-label="任务标题"]', OWNER.taskEdited.title); actions.push('ui:type:task-title-edited');
    await page.fill('.mp4-tabpane form.mp4-task-edit [aria-label="任务描述"]', OWNER.taskEdited.brief); actions.push('ui:type:task-brief-edited');
    await page.selectOption('.mp4-tabpane form.mp4-task-edit [aria-label="任务状态"]', OWNER.taskEdited.state); actions.push('ui:select:task-state=' + OWNER.taskEdited.state);
    await page.selectOption('.mp4-tabpane form.mp4-task-edit [aria-label="任务优先级"]', OWNER.taskEdited.priority); actions.push('ui:select:task-priority=' + OWNER.taskEdited.priority);
    await page.selectOption('.mp4-tabpane form.mp4-task-edit [aria-label="任务负责人"]', OWNER.taskEdited.assigneeName); actions.push('ui:select:task-assignee=' + OWNER.taskEdited.assigneeName);
    await ev.checkpoint(page, '06-task-edit-filled');
    await clickButtonInPane(page, '保存任务', actions);
    await waitPaneMissing(page, 'form.mp4-task-edit', 20000, '编辑任务 form to close after 保存任务');
    // Native 项目任务 shows a task as an inline peek; go back to the list to see the same data there.
    await clickButtonInPane(page, '‹ 全部任务', actions, 'back-to-list-after-edit');
    await waitPane(page, '.mp4-tgroups', 15000, '项目任务 list after closing task summary');
    await waitUntil(async () => { const r = await readList(page); const row = r.groups.flatMap((g) => g.rows).find((x) => x.id === shared.taskId); return row && row.state === OWNER.taskEdited.state && row.title === OWNER.taskEdited.title ? row : null; }, 15000, 'list row updated after 保存任务');
    list = await readList(page);
    checkGroups(ev, 'edited.list', list, '待验收');
    checkListRow(ev, 'edited.list', findRow(list, ev, 'edited.list'), OWNER.taskEdited);
    view = await fetchView(options, ev);
    checkProjectView(ev, 'edited.server', view);
    checkServerTask(ev, 'edited.server', view, OWNER.taskEdited);
    ev.data.server.afterTaskEdit = view;
    await ev.checkpoint(page, '07-list-after-edit');

    // 看板: the same task in the same state, then move it with the board's inline controls.
    await clickTab(page, '看板', actions);
    await waitPane(page, '.mp4-board-cols', 20000, '看板 board columns');
    await sleep(500);
    let board = await readBoard(page);
    checkBoard(ev, 'edited.board', board, OWNER.taskEdited);
    await ev.checkpoint(page, '08-board-before-move');
    await page.selectOption('.mp4-tabpane .mp4-bcard[data-task-id="' + shared.taskId + '"] select[aria-label^="看板改状态"]', OWNER.taskBeforeRestart.state); actions.push('ui:select:board-state=' + OWNER.taskBeforeRestart.state);
    await waitUntil(async () => callPage(page, (taskId, state) => { const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find((p) => p.getBoundingClientRect().width > 0); const card = pane ? pane.querySelector('.mp4-bcard[data-task-id="' + taskId + '"]') : null; const sel = card ? card.querySelector('select[aria-label^="看板改负责人"]') : null; return Boolean(card && card.getAttribute('data-state') === state && sel && !sel.disabled); }, shared.taskId, OWNER.taskBeforeRestart.state), 20000, 'board card to move to 等你处理 and enable the assignee select');
    await page.selectOption('.mp4-tabpane .mp4-bcard[data-task-id="' + shared.taskId + '"] select[aria-label^="看板改负责人"]', W['评审员']); actions.push('ui:select:board-assignee=' + OWNER.taskBeforeRestart.assigneeName);
    await waitUntil(async () => callPage(page, (taskId, state, assignee) => { const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find((p) => p.getBoundingClientRect().width > 0); const card = pane ? pane.querySelector('.mp4-bcard[data-task-id="' + taskId + '"]') : null; const sel = card ? card.querySelector('select[aria-label^="看板改负责人"]') : null; return Boolean(card && card.getAttribute('data-state') === state && card.getAttribute('data-assignee') === assignee && sel && !sel.disabled); }, shared.taskId, OWNER.taskBeforeRestart.state, W['评审员']), 20000, 'board card assignee to update to 评审员');
    await sleep(600);
    board = await readBoard(page);
    checkBoard(ev, 'moved.board', board, OWNER.taskBeforeRestart);
    await ev.checkpoint(page, '09-board-after-moves');

    // The list now shows the board's move (same project.threads snapshot).
    await clickTab(page, '项目任务', actions);
    await waitPane(page, '.mp4-tgroups', 20000, '项目任务 list after board move');
    await waitPaneMissing(page, '.mp4-board-cols', 10000, 'board to unmount in 项目任务 tab');
    list = await readList(page);
    checkGroups(ev, 'synced.list', list, '等你处理');
    checkListRow(ev, 'synced.list', findRow(list, ev, 'synced.list'), OWNER.taskBeforeRestart);
    view = await fetchView(options, ev);
    checkProjectView(ev, 'synced.server', view);
    checkServerTask(ev, 'synced.server', view, OWNER.taskBeforeRestart);
    ev.data.server.beforeRestart = view;
    await ev.checkpoint(page, '10-list-synced');

    // Refresh the page: same browser profile, real reload.
    await page.reload({ timeoutMs: 60000 }); actions.push('page:reload');
    await sleep(600);
    await settleShell(page, actions);
    await gotoProjectsIndex(page, actions);
    await sleep(800);
    const indexReload = await readIndex(page);
    ev.data.indexAfterReload = indexReload;
    C('reload.index.hash', indexReload.hash === '#mira-projects', indexReload.hash, '#mira-projects');
    const rowReload = indexReload.rows.find((r) => r.name === OWNER.projectNameEdited);
    C('reload.index.row', Boolean(rowReload), indexReload.rows, { name: OWNER.projectNameEdited });
    C('reload.index.latestTask', rowReload.desc.includes(OWNER.taskBeforeRestart.title), rowReload.desc, OWNER.taskBeforeRestart.title);
    C('reload.index.waiting', rowReload.meta.includes('1 待处理'), rowReload.meta, '1 待处理');
    await ev.checkpoint(page, '11-reload-index');
    await openProjectRow(page, OWNER.projectNameEdited, actions);
    await clickTab(page, '项目任务', actions);
    await waitPane(page, '.mp4-tgroups', 30000, '项目任务 list after reload');
    list = await readList(page);
    checkGroups(ev, 'reload.list', list, '等你处理');
    checkListRow(ev, 'reload.list', findRow(list, ev, 'reload.list'), OWNER.taskBeforeRestart);
    await ev.checkpoint(page, '12-reload-list');

    await page.click('.mp4-tabpane .mp4-trow[data-task-id="' + shared.taskId + '"] button.mp4-row'); actions.push('ui:click:task-row-after-reload');
    await waitPane(page, '.mp4-task-manage', 20000, 'task summary after reload');
    await clickButtonInPane(page, '编辑任务', actions, '编辑任务-after-reload');
    await waitPane(page, 'form.mp4-task-edit', 12000, '编辑任务 form after reload');
    await sleep(400);
    const draftReload = await readTaskDraft(page);
    ev.data.reloadDraft = draftReload;
    checkDraft(ev, 'reload.editForm', draftReload, OWNER.taskBeforeRestart);
    await ev.checkpoint(page, '13-reload-edit-form');
    await clickButtonInPane(page, '取消编辑', actions, '取消编辑-after-reload');
    await waitPaneMissing(page, 'form.mp4-task-edit', 10000, '编辑任务 form to close after 取消编辑');
    await clickButtonInPane(page, '‹ 全部任务', actions, 'back-to-list-after-reload');
    await waitPane(page, '.mp4-tgroups', 15000, '项目任务 list after reloaded task summary');

    await clickTab(page, '看板', actions);
    await waitPane(page, '.mp4-board-cols', 20000, '看板 after reload');
    await sleep(500);
    board = await readBoard(page);
    checkBoard(ev, 'reload.board', board, OWNER.taskBeforeRestart);
    await ev.checkpoint(page, '14-reload-board');

    await clickTab(page, '项目设置', actions);
    await waitPane(page, 'form.mp-project-settings', 20000, '项目设置 after reload');
    await waitUntil(async () => { const s = await readSettings(page); return s.name === OWNER.projectNameEdited ? s : null; }, 15000, '项目设置 showing reloaded project name');
    const settingsReload = await readSettings(page);
    ev.data.reloadSettings = settingsReload;
    C('reload.settings.name', settingsReload.name === OWNER.projectNameEdited, settingsReload.name, OWNER.projectNameEdited);
    C('reload.settings.instructions', settingsReload.instructions === OWNER.projectInstructionsEdited, settingsReload.instructions, OWNER.projectInstructionsEdited);
    for (const worker of OWNER.workers) {
      const found = settingsReload.members.filter((m) => m.name === worker.name);
      C('reload.settings.worker.' + worker.name, found.length === 1 && found[0].persona === worker.persona && found[0].id === W[worker.name], found, { name: worker.name, persona: worker.persona, id: W[worker.name] });
    }
    await ev.checkpoint(page, '15-reload-settings');
    await clickTab(page, '项目任务', actions);
    await waitPane(page, '.mp4-tgroups', 20000, '项目任务 after reloaded settings');
    view = await fetchView(options, ev);
    checkProjectView(ev, 'reload.server', view);
    checkServerTask(ev, 'reload.server', view, OWNER.taskBeforeRestart);
    ev.data.server.afterReload = view;
    writeJson('state-before-restart.json', view);
    ev.data.status = 'passed';
    ev.data.finishedAt = new Date().toISOString();
    ev.save();
    return { phase: 'before-restart', projectId: shared.projectId, taskId: shared.taskId, workerIds: { ...W }, checksPassed: ev.passed, screenshots: ev.data.screenshots, evidence: ev.fileName(), view };
  });
}

export async function runOwnerAfterRestart(page, options) {
  const actions = [];
  const ev = new Evidence('after-restart', options, actions);
  const shared = options.shared;
  const dataDir = (name) => path.join(options.evidenceDir, name);
  const writeJson = (name, value) => fs.writeFileSync(dataDir(name), JSON.stringify(value, null, 2) + '\n');
  return runInPage(page, options, ev, async () => {
    const C = (name, condition, actual, expected) => ev.check(name, condition, actual, expected);
    const W = shared.workerIds;
    await settleShell(page, actions);
    await gotoProjectsIndex(page, actions);
    await sleep(800);
    const index = await readIndex(page);
    ev.data.indexAfterRestart = index;
    C('restart.index.hash', index.hash === '#mira-projects', index.hash, '#mira-projects');
    const row = index.rows.find((r) => r.name === OWNER.projectNameEdited);
    C('restart.index.row', Boolean(row), index.rows, { name: OWNER.projectNameEdited });
    C('restart.index.latestTask', row.desc.includes(OWNER.taskBeforeRestart.title), row.desc, OWNER.taskBeforeRestart.title);
    C('restart.index.waiting', row.meta.includes('1 待处理'), row.meta, '1 待处理');
    await ev.checkpoint(page, '01-index-after-restart');
    await openProjectRow(page, OWNER.projectNameEdited, actions);
    await clickTab(page, '项目任务', actions);
    await waitPane(page, '.mp4-tgroups', 30000, '项目任务 list after process restart');
    await sleep(500);
    let list = await readList(page);
    checkGroups(ev, 'restart.list', list, '等你处理');
    checkListRow(ev, 'restart.list', findRow(list, ev, 'restart.list'), OWNER.taskBeforeRestart);
    let view = await fetchView(options, ev);
    checkProjectView(ev, 'restart.server', view);
    checkServerTask(ev, 'restart.server', view, OWNER.taskBeforeRestart);
    if (options.previousView) {
      C('restart.server.summarySameAsBefore', JSON.stringify(view.summary) === JSON.stringify(options.previousView.summary), view.summary, options.previousView.summary);
      C('restart.server.projectSameAsBefore', JSON.stringify(view.project) === JSON.stringify(options.previousView.project), view.project, options.previousView.project);
      C('restart.server.taskSameAsBefore', JSON.stringify(view.task) === JSON.stringify(options.previousView.task), view.task, options.previousView.task);
    }
    ev.data.server.atRestart = view;
    writeJson('state-after-restart.json', view);
    await ev.checkpoint(page, '02-list-after-restart');

    // Data is editable after the full Web-process restart.
    await page.click('.mp4-tabpane .mp4-trow[data-task-id="' + shared.taskId + '"] button.mp4-row'); actions.push('ui:click:task-row-after-restart');
    await waitPane(page, '.mp4-task-manage', 20000, 'task summary after process restart');
    await clickButtonInPane(page, '编辑任务', actions, '编辑任务-after-restart');
    await waitPane(page, 'form.mp4-task-edit', 12000, '编辑任务 form after process restart');
    await sleep(400);
    const draftPrefill = await readTaskDraft(page);
    ev.data.restartDraft = draftPrefill;
    checkDraft(ev, 'restart.editForm', draftPrefill, OWNER.taskBeforeRestart);
    await ev.checkpoint(page, '03-edit-form-after-restart');
    await page.fill('.mp4-tabpane form.mp4-task-edit [aria-label="任务标题"]', OWNER.taskFinal.title); actions.push('ui:type:task-title-final');
    await page.fill('.mp4-tabpane form.mp4-task-edit [aria-label="任务描述"]', OWNER.taskFinal.brief); actions.push('ui:type:task-brief-final');
    await page.selectOption('.mp4-tabpane form.mp4-task-edit [aria-label="任务状态"]', OWNER.taskFinal.state); actions.push('ui:select:task-state=' + OWNER.taskFinal.state);
    await page.selectOption('.mp4-tabpane form.mp4-task-edit [aria-label="任务优先级"]', OWNER.taskFinal.priority); actions.push('ui:select:task-priority=' + OWNER.taskFinal.priority);
    await page.selectOption('.mp4-tabpane form.mp4-task-edit [aria-label="任务负责人"]', OWNER.taskFinal.assigneeName); actions.push('ui:select:task-assignee=' + OWNER.taskFinal.assigneeName);
    await ev.checkpoint(page, '04-edit-filled-after-restart');
    await clickButtonInPane(page, '保存任务', actions, '保存任务-after-restart');
    await waitPaneMissing(page, 'form.mp4-task-edit', 20000, '编辑任务 form to close after 保存任务 (after restart)');
    await clickButtonInPane(page, '‹ 全部任务', actions, 'back-to-list-after-restart');
    await waitPane(page, '.mp4-tgroups', 15000, '项目任务 list after closing task summary (after restart)');
    await waitUntil(async () => { const r = await readList(page); const found = r.groups.flatMap((g) => g.rows).find((x) => x.id === shared.taskId); return found && found.state === OWNER.taskFinal.state && found.title === OWNER.taskFinal.title ? found : null; }, 15000, 'list row updated after editing in restarted process');
    list = await readList(page);
    checkGroups(ev, 'restart.finalList', list, '待验收');
    checkListRow(ev, 'restart.finalList', findRow(list, ev, 'restart.finalList'), OWNER.taskFinal);
    await ev.checkpoint(page, '05-list-after-continue-edit');

    await clickTab(page, '看板', actions);
    await waitPane(page, '.mp4-board-cols', 20000, '看板 after continuing edit');
    await sleep(500);
    const board = await readBoard(page);
    checkBoard(ev, 'restart.board', board, OWNER.taskFinal);
    await ev.checkpoint(page, '06-board-final');

    await clickTab(page, '项目任务', actions);
    await waitPane(page, '.mp4-tgroups', 20000, '项目任务 final cross-check');
    await waitPaneMissing(page, '.mp4-board-cols', 10000, 'board to unmount in 项目任务 tab');
    list = await readList(page);
    checkGroups(ev, 'restart.crossCheckList', list, '待验收');
    checkListRow(ev, 'restart.crossCheckList', findRow(list, ev, 'restart.crossCheckList'), OWNER.taskFinal);
    view = await fetchView(options, ev);
    checkProjectView(ev, 'restart.finalServer', view);
    checkServerTask(ev, 'restart.finalServer', view, OWNER.taskFinal);
    ev.data.server.final = view;
    writeJson('state-final.json', view);
    await ev.checkpoint(page, '07-list-final');
    ev.data.status = 'passed';
    ev.data.finishedAt = new Date().toISOString();
    ev.save();
    return { phase: 'after-restart', projectId: shared.projectId, taskId: shared.taskId, workerIds: { ...W }, checksPassed: ev.passed, screenshots: ev.data.screenshots, evidence: ev.fileName(), view };
  });
}
