// Ticket #14 — external executors: Claude Code and Codex are configured through the existing project member
// setting (由谁执行) and run as real child processes of the isolated DSH Web, backed only by the local CLI stub
// under /verify/bin. A task handed to them carries the project instructions, the member role, the task brief and
// the wake-up request; the stub reads the task inbox through the plugin MCP bridge. Sign-in failures, failed exits, a
// successful write-back, a message queued while the runner is working, session resume, and a full supervised
// Web restart are all proven through the real UI and the state API.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { settleShell, gotoProjectsIndex, clickTab } from './owner-scenario.mjs';

export const EXT = {
  projectName: '外部执行验收项目',
  instructions: 'MIRA_T14_INS 票据 #14 外部执行验收：Claude Code 与 Codex 作为执行者交接、登录提示、失败重试、运行中排队、结果写回与重启持久化',
  containerRepo: '/verify/t14-repo',
  claude: { name: '克劳德', persona: 'MIRA_T14_PERSONA_CLAUDE 负责整理交付说明并核对关键结论', provider: 'claude', label: 'Claude Code' },
  codex: { name: '科德克斯', persona: 'MIRA_T14_PERSONA_CODEX 负责补充执行结论并写回任务', provider: 'codex', label: 'Codex' },
  taskA: { title: '外部执行者交付验收', brief: 'MIRA_T14_BRIEF 把交付说明整理好，并核对关键结论。' },
  taskB: { title: 'Codex 执行结果写回', brief: 'MIRA_T14_CODEX_BRIEF 用 Codex 补充执行结论并写回任务。' },
  texts: {
    claudeSignedOut: '这台机器上的 Claude Code 没登录或登录已过期。在这台机器上重新登录 Claude Code 后再试，或者在任务里把执行方式换回 DSH。',
    codexSignedOut: '这台机器上的 Codex 没登录或登录已过期。在这台机器上运行 codex login 重新登录后再试，或者在任务里把执行方式换回 DSH。',
    claudeFail: 'claude 执行失败（exit 3）：stub cli failed: simulated backend error',
    claudeReply1: '外部执行完成：交付说明已整理。',
    claudeHold: '复核这一轮结束：等待追加要求。',
    claudeReply2: '追加要求已处理：复核结论也写上了。',
    claudeAfterRestart: '重启后接着做：复核结论保持不变。',
    codexFinal1: 'Codex 第一轮完成：任务背景已读。',
    codexFinal2: 'Codex 第二轮完成：结果已写回任务。',
    m1: '请重试这次执行',
    m2: '登录好了，请继续',
    m3: '再帮我核对一下',
    m4: '顺便把复核结论也写上',
    m6: '重启后接着做',
    x1: '登录好了，请继续',
    x2: '请重试执行',
  },
};

const TX = EXT.texts;
const DISPATCH_A = 'MIRA_T14_DISPATCH_A';
const DISPATCH_B = 'MIRA_T14_DISPATCH_B';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readStubLog(logPath) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

async function callPage(page, fn, ...args) {
  return page.evaluate('(' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')');
}

// #7 harness hardening: the right dock may still hold an old, clipped, or covered pane while a click opens the next task.
// This is the single observer for external-runner panes. It never falls back to the first DOM node: only one actually
// visible, hit-testable pane counts, and a task pane must also prove its identity with the runner's exclusive composer.
// Standalone on purpose: callPage serializes this function into Chrome; the fake-DOM tests call it with doc/win.
export function inspectExternalPanes(options = {}, doc = document, win = window) {
  const wanted = options.expectedLabel || null;
  const wantedPlaceholder = wanted ? '给 ' + wanted + ' 留言' : null;
  const round = (value) => Math.round(value * 10) / 10;
  const describeNode = (node) => node ? { tag: node.tagName || null, className: String(node.className || '').slice(0, 120) } : null;
  const panes = Array.from(doc.querySelectorAll('.mp4-tabpane'));
  const details = panes.map((pane, index) => {
    const rect = pane.getBoundingClientRect();
    const reasons = [];
    if (!(rect.width > 0 && rect.height > 0)) reasons.push('empty bounds');
    if (typeof pane.checkVisibility === 'function' && !pane.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, checkVisibilityAuto: true })) reasons.push('checkVisibility false');
    const style = win.getComputedStyle(pane);
    if (style.display === 'none' || style.visibility !== 'visible' || style.contentVisibility === 'hidden' || Number(style.opacity) === 0) reasons.push('hidden by style');
    if (typeof pane.closest === 'function' && pane.closest('[hidden], [aria-hidden="true"], [inert]')) reasons.push('hidden or inert ancestor');
    const left = Math.max(0, rect.left); const top = Math.max(0, rect.top);
    const right = Math.min(win.innerWidth, rect.right); const bottom = Math.min(win.innerHeight, rect.bottom);
    let hit = null;
    if (!(right - left >= 1 && bottom - top >= 1)) reasons.push('outside viewport');
    else {
      hit = doc.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      if (!hit || !(hit === pane || pane.contains(hit))) reasons.push('covered at viewport-visible centre');
    }
    const placeholders = Array.from(pane.querySelectorAll('.mp-composer textarea')).map((area) => String(area.getAttribute('placeholder') || ''));
    return {
      index, active: reasons.length === 0, reasons,
      rect: [rect.left, rect.top, rect.width, rect.height].map(round),
      identityMatch: wanted ? placeholders.includes(wantedPlaceholder) : true,
      placeholders, hit: describeNode(hit),
    };
  });
  const active = details.filter((entry) => entry.active);
  const ambiguous = active.length > 1;
  const match = active.length === 1 && active[0].identityMatch;
  const only = match ? panes[active[0].index] : null;
  const result = {
    expectedLabel: wanted, expectedPlaceholder: wantedPlaceholder, total: panes.length, activeCount: active.length,
    ambiguous, identityMatch: active.length === 1 ? active[0].identityMatch : false, paneActive: Boolean(only), details,
  };
  if (ambiguous) result.error = 'ambiguous active task panes: ' + JSON.stringify(active);
  else if (active.length === 1 && wanted && !active[0].identityMatch) result.error = 'active pane does not belong to the requested task runner ' + wanted + ': ' + JSON.stringify(active[0]);
  else if (active.length !== 1) result.error = 'no single active task pane: ' + JSON.stringify(details);
  if (!only) return result;

  if (options.locateTaskId) {
    const rows = Array.from(only.querySelectorAll('.mp4-trow')).filter((row) => row.getAttribute('data-task-id') === options.locateTaskId);
    const button = rows.length === 1 ? rows[0].querySelector('button.mp4-row') : null;
    if (rows.length !== 1 || !button) { result.locator = { found: false, reason: rows.length === 0 ? 'task row not in the single active pane' : 'task row is not unique or has no open button', taskId: options.locateTaskId }; return result; }
    button.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = button.getBoundingClientRect();
    const x = rect.left + rect.width / 2; const y = rect.top + rect.height / 2;
    const hit = doc.elementFromPoint(x, y);
    const hitOk = Boolean(hit && (hit === button || button.contains(hit)));
    result.locator = { found: true, taskId: options.locateTaskId, x, y, hitOk, buttonRect: [rect.left, rect.top, rect.width, rect.height], hit: describeNode(hit) };
    if (hitOk && options.probeToken) {
      const previous = win.__miraVerifyTaskClick;
      if (previous && typeof previous.remove === 'function') previous.remove();
      const probe = { token: options.probeToken, taskId: options.locateTaskId, records: [], remove: null };
      const handler = (event) => {
        const target = event.target;
        const current = button.getBoundingClientRect();
        probe.records.push({
          isTrusted: event.isTrusted === true, type: event.type, clientX: event.clientX, clientY: event.clientY,
          eventHit: Boolean(target && (target === button || button.contains(target))), target: describeNode(target),
          withinRect: event.clientX >= current.left && event.clientX <= current.right && event.clientY >= current.top && event.clientY <= current.bottom,
          targetRect: [current.left, current.top, current.width, current.height],
        });
      };
      doc.addEventListener('click', handler, true);
      probe.remove = () => doc.removeEventListener('click', handler, true);
      win.__miraVerifyTaskClick = probe;
    }
  }

  if (options.selector) result.hasSelector = Boolean(only.querySelector(options.selector));
  if (options.expandTimeline) {
    const more = only.querySelector('button.mp4-tline-more');
    if (more) more.click();
    result.clickedMore = Boolean(more);
    return result;
  }
  const read = (element) => String(element && element.innerText || '').replace(/\s+/g, ' ').trim();
  const lines = Array.from(only.querySelectorAll('ol.mp4-tline li')).map(read).filter(Boolean);
  const setline = only.querySelector('.mp4-setline-plain');
  const more = only.querySelector('button.mp4-tline-more');
  const areas = Array.from(only.querySelectorAll('.mp-composer textarea'));
  const placeholders = areas.map((area) => String(area.getAttribute('placeholder') || ''));
  const ta = wanted ? areas.find((area) => String(area.getAttribute('placeholder') || '') === wantedPlaceholder) || null : null;
  const send = ta && ta.closest ? ta.closest('.mp-composer') : null;
  const btn = send ? send.querySelector('button.mp-send') : null;
  result.read = {
    lines, text: String(only.innerText || '').slice(0, 8000), statusLine: setline ? read(setline) : null, more: more ? read(more) : null,
    composerPlaceholders: placeholders, hasTaskManage: Boolean(only.querySelector('.mp4-task-manage')), hasTaskGroups: Boolean(only.querySelector('.mp4-tgroups')),
    composer: { found: Boolean(ta), placeholders, value: ta ? String(ta.value || '') : null, button: Boolean(btn), disabled: btn ? Boolean(btn.disabled || btn.getAttribute('aria-disabled') === 'true') : null },
  };
  return result;
}

// An activation event is evidence only if Chrome marked it trusted, it really targeted the located button (or a child),
// and the button still covered those viewport coordinates when the event was delivered. A layout shift is not a hit.
export function clickLandedOnExpectedTarget(report, expectedRect) {
  if (!report || report.isTrusted !== true || report.type !== 'click' || report.eventHit !== true || report.withinRect !== true) return false;
  if (!Array.isArray(expectedRect) || !Array.isArray(report.targetRect) || report.targetRect.length !== 4) return false;
  return report.targetRect[2] > 0 && report.targetRect[3] > 0 && report.clientX >= report.targetRect[0] && report.clientX <= report.targetRect[0] + report.targetRect[2] && report.clientY >= report.targetRect[1] && report.clientY <= report.targetRect[1] + report.targetRect[3];
}

async function inspectPanes(page, options) {
  return callPage(page, inspectExternalPanes, options);
}

let lastReadDetailDiagnostic = null;

async function waitUntil(check, timeoutMs, description, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  lastReadDetailDiagnostic = null;
  while (Date.now() < deadline) {
    try { last = await check(); if (last) return last; } catch (error) { last = String(error && error.message ? error.message : error); }
    await sleep(intervalMs);
  }
  const dom = lastReadDetailDiagnostic ? '; last task pane DOM/read/errors: ' + JSON.stringify(lastReadDetailDiagnostic) : '';
  throw new Error('timed out after ' + timeoutMs + ' ms waiting for ' + description + ' (last: ' + JSON.stringify(last) + dom + ')');
}

async function serverSnapshot(auth, projectId) {
  const url = auth.origin + '/api/mira-projects/state' + (projectId ? '?project=' + encodeURIComponent(projectId) : '');
  const response = await fetch(url, { headers: { accept: 'application/json', cookie: auth.cookie }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('state API ' + url.split('?')[0] + ' returned HTTP ' + response.status);
  return response.json();
}

async function waitPane(page, selector, timeoutMs, description) {
  return waitUntil(async () => {
    const snap = await inspectPanes(page, { selector });
    if (snap.ambiguous) throw new Error(snap.error);
    if (snap.hasSelector) return selector;
    throw new Error(snap.error + '; wanted selector ' + selector + '; page DOM diagnostic ' + JSON.stringify({ activeCount: snap.activeCount, details: snap.details }));
  }, timeoutMs, description);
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
  await page.fill('.mp4-index form.mp-create input[placeholder]', EXT.projectName);
  await page.fill('.mp4-index form.mp-create textarea', EXT.instructions);
  await page.fill('.mp4-index form.mp-create input[placeholder*="~/Projects"]', EXT.containerRepo);
  const iso = await callPage(page, () => {
    const label = Array.from(document.querySelectorAll('label')).find((l) => String(l.innerText || '').includes('每个任务用自己的工作副本'));
    if (!label) return { found: false };
    const input = label.querySelector('input[type="checkbox"]');
    return { found: true, checked: Boolean(input && input.checked) };
  });
  ev.check('project.isolatedOptionFound', iso.found, iso, { found: true });
  if (!iso.checked) { await page.clickNamed('每个任务用自己的工作副本', { selector: 'label', contains: true, timeoutMs: 8000 }); await sleep(300); }
  const existed = await waitUntil(async () => {
    const snap = await serverSnapshot(auth, null);
    return ((snap.projects || []).find((p) => p.name === EXT.projectName) || {}).id || null;
  }, 5000, 'project row in state API before creation').catch(() => null);
  ev.check('project.didNotExistBeforeCreate', existed === null, existed, null);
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
    const hit = (snap.projects || []).find((p) => p.name === EXT.projectName);
    return hit ? hit.id : null;
  }, 20000, 'created project in state API');
  ev.data.projectId = id;
  ev.data.interactions.push('ui:create-project:' + EXT.projectName);
  return id;
}

async function addWorkerUi(page, ev, actions, worker) {
  await clickTab(page, '项目设置', actions);
  await waitPane(page, 'form.mp-project-settings', 20000, '项目设置 form');
  await waitUntil(async () => { const v = await callPage(page, () => { const el = document.querySelector('.mp4-tabpane form.mp-project-settings input[aria-label="项目名"]'); return el ? String(el.value || '') : null; }); return v === EXT.projectName ? true : null; }, 10000, 'settings form keyed to project');
  const open = await callPage(page, () => { const d = document.querySelector('.mp4-tabpane form.mp-project-settings details.mp-workers-fold'); return Boolean(d && d.hasAttribute('open')); });
  if (!open) { await page.clickNamed('做事说明', { selector: '.mp4-tabpane form.mp-project-settings details.mp-workers-fold > summary', contains: true, timeoutMs: 8000 }); await sleep(350); }
  const openDetails = await callPage(page, () => { const details = document.querySelector('.mp4-tabpane form.mp-project-settings details.mp-workers-fold'); return Boolean(details && details.hasAttribute('open')); });
  ev.check('worker.' + worker.provider + '.detailsOpenBeforeAdding', openDetails, openDetails, true);
  await page.clickText('+ 添加做事说明', { timeoutMs: 8000 });
  await sleep(500);
  const base = '.mp4-tabpane form.mp-project-settings details.mp-workers-fold > fieldset.mp-member-settings[data-member-id="new"]:nth-last-of-type(1)';
  await page.fill(base + ' input', worker.name);
  await page.fill(base + ' textarea', worker.persona);
  // The existing member setting 「由谁执行」: only offered as available when the CLI is found on PATH.
  const runnerSel = base + ' select[aria-label="' + worker.name + '由谁执行"]';
  const optionInfo = await callPage(page, (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    return { value: el.value, options: Array.from(el.options).map((o) => ({ value: o.value, text: String(o.textContent || '').trim(), disabled: o.disabled })) };
  }, runnerSel);
  ev.check('worker.' + worker.provider + '.runnerOptionAvailable', Boolean(optionInfo) && optionInfo.options.some((o) => o.value === worker.provider && !o.disabled && o.text === worker.label), optionInfo, { value: worker.provider, text: worker.label, disabled: false });
  await page.selectOption(runnerSel, worker.provider);
  actions.push('ui:add-worker:' + worker.name + ':' + worker.provider);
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
  }, 20000, 'project settings saved and closed (' + worker.name + ')');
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
  actions.push('ui:create-task:' + title + ':' + workerName);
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
  }, 20000, 'task created in UI: ' + title);
}

let clickProbeSequence = 0;
async function openTaskDetail(page, taskId, expectedLabel) {
  if (!expectedLabel) throw new Error('openTaskDetail needs the expected runner label: ' + taskId);
  openedTaskExpectedLabel = expectedLabel;
  const deadline = Date.now() + 20000;
  let clicks = 0;
  let last = 'no click attempted';
  const readProbe = async (token) => callPage(page, (wanted) => {
    const probe = window.__miraVerifyTaskClick;
    if (!probe || probe.token !== wanted) return { records: [] };
    if (typeof probe.remove === 'function') probe.remove();
    delete window.__miraVerifyTaskClick;
    return { records: probe.records.slice() };
  }, token);
  while (Date.now() < deadline) {
    const token = 'external-task-click-' + (++clickProbeSequence);
    const before = await inspectPanes(page, { locateTaskId: taskId, probeToken: token });
    const locator = before.locator;
    if (!before.paneActive || !locator || !locator.found || !locator.hitOk) {
      last = 'locator not ready: ' + JSON.stringify({ error: before.error || null, locator: locator || null, activeCount: before.activeCount, ambiguous: before.ambiguous, details: before.details });
      if (clicks >= 8) break;
      await sleep(150);
      continue;
    }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: locator.x, y: locator.y });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: locator.x, y: locator.y, button: 'left', buttons: 1, clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: locator.x, y: locator.y, button: 'left', buttons: 0, clickCount: 1 });
    clicks += 1;
    await sleep(60);
    const report = (await readProbe(token)).records[0] || null;
    if (!clickLandedOnExpectedTarget(report, locator.buttonRect)) {
      last = 'click was not delivered to the located button: ' + JSON.stringify({ locator, report });
      if (clicks >= 8) break;
      await sleep(120);
      continue;
    }
    const activeUntil = Math.min(deadline, Date.now() + 1500);
    let current = null;
    while (Date.now() < activeUntil) {
      current = await inspectPanes(page, { expectedLabel });
      if (current.activeCount === 1 && current.paneActive && current.read && current.read.hasTaskManage) break;
      await sleep(100);
    }
    if (!current || current.activeCount !== 1 || !current.paneActive || !current.read || !current.read.hasTaskManage) {
      last = 'verified click did not activate the unique task detail for ' + expectedLabel + ': ' + JSON.stringify({ error: current && current.error, activeCount: current && current.activeCount, details: current && current.details });
      if (clicks >= 8) break;
      await sleep(120);
      continue;
    }
    await sleep(700);
    const confirmed = await inspectPanes(page, { expectedLabel });
    if (confirmed.activeCount === 1 && confirmed.paneActive && confirmed.read && confirmed.read.hasTaskManage) return confirmed.read;
    last = 'task detail did not stay active/unique after opening: ' + JSON.stringify({ error: confirmed.error, activeCount: confirmed.activeCount, details: confirmed.details });
    if (clicks >= 8) break;
  }
  throw new Error('could not activate task detail ' + taskId + ' for ' + expectedLabel + ' after ' + clicks + ' real click attempt(s): ' + last);
}

function prepareRepo(runDir) {
  const repo = path.join(runDir, 't14-repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# T14 external runner repository\n\nIsolated git repository for ticket #14.\n');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Mira Verify', GIT_AUTHOR_EMAIL: 'mira@local.invalid', GIT_COMMITTER_NAME: 'Mira Verify', GIT_COMMITTER_EMAIL: 'mira@local.invalid' };
  const git = (args) => { const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' }); if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout)); return r.stdout; };
  if (!fs.existsSync(path.join(repo, '.git'))) git(['init', '-q']);
  git(['add', '-A']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'ticket #14 initial repository']);
  return repo;
}

class Evidence {
  constructor(options) {
    this.evidenceDir = options.evidenceDir;
    this.prefix = options.prefix || 'external';
    this.data = {
      schema: 'mira.verify.external-runners/v1', startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      interactions: [], checks: [], phases: [], screenshots: {}, failure: null, projectId: null, tasks: {}, records: [], probe: {},
    };
  }
  save() {
    this.data.checksPassed = this.data.checks.filter((c) => c.ok).length;
    this.data.checksTotal = this.data.checks.length;
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(this.evidenceDir, 'external-runners.json'), JSON.stringify(this.data, null, 2) + '\n');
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
    const rel = this.prefix + '-' + name + '.png';
    await page.screenshot(path.join(this.evidenceDir, rel));
    this.data.screenshots[name] = rel;
    return rel;
  }
}

let openedTaskExpectedLabel = null;

function detailDiagnostic(snapshot, expectedLabel, page) {
  const read = snapshot.read || null;
  return {
    expectedLabel, total: snapshot.total, activeCount: snapshot.activeCount, ambiguous: snapshot.ambiguous,
    identityMatch: snapshot.identityMatch, paneActive: snapshot.paneActive, error: snapshot.error || null, details: snapshot.details,
    read: read ? { ...read, text: read.text.slice(-2500) } : null,
    pageErrors: (page.errors || []).slice(-5),
  };
}

// Expand the timeline and read only the one active pane owned by the opened runner. A stale pane, or any ambiguity,
// yields no rows at all; the real DOM snapshot is kept for the waitUntil timeout instead of reporting last:null.
async function readDetail(page) {
  const expectedLabel = openedTaskExpectedLabel;
  if (!expectedLabel) throw new Error('readDetail needs an opened task runner');
  for (let i = 0; i < 10; i += 1) {
    const snapshot = await inspectPanes(page, { expectedLabel, expandTimeline: true });
    lastReadDetailDiagnostic = detailDiagnostic(snapshot, expectedLabel, page);
    if (!snapshot.clickedMore) break;
    await sleep(300);
  }
  await sleep(200);
  const snapshot = await inspectPanes(page, { expectedLabel });
  lastReadDetailDiagnostic = detailDiagnostic(snapshot, expectedLabel, page);
  return snapshot.paneActive && snapshot.read ? snapshot.read : { lines: [], text: '', statusLine: null, more: null, composerPlaceholders: [], composer: { found: false } };
}

async function composerState(page, label) {
  const snapshot = await inspectPanes(page, { expectedLabel: label });
  if (!snapshot.paneActive || !snapshot.read) throw new Error('task composer for ' + label + ' is not uniquely active: ' + JSON.stringify({ error: snapshot.error || null, activeCount: snapshot.activeCount, details: snapshot.details }));
  return snapshot.read.composer;
}

// An owner-made task is a record until someone hands it to its executor. The real project chat does that:
// the coordinator's scripted message_thread relay wakes the external member with reason=relay (not addressed),
// so the first round is a brief hand-off and its final output is projected as 执行输出, not a reply.
function writeScript(scriptPath, script) {
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  const tmp = scriptPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(script, null, 2) + '\n');
  fs.renameSync(tmp, scriptPath);
}

async function coordinatorComposerText(page) {
  return callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const el = Array.from(document.querySelectorAll('[data-composer-input]')).find(vis);
    return el ? String(el.innerText || el.value || '') : null;
  });
}

async function sendCoordinatorMessage(page, ev, stubLogPath, text) {
  const before = readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions').length;
  await waitUntil(async () => { const t = await coordinatorComposerText(page); return t !== null ? true : null; }, 20000, 'coordinator composer present');
  await page.click('[data-composer-input]');
  await page.type('[data-composer-input]', text);
  ev.data.interactions.push('ui:project-chat:' + text);
  await sleep(300);
  const typed = await coordinatorComposerText(page);
  ev.check('coordinator.draftTyped.' + text, String(typed || '').includes(text), typed, text);
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  const submitted = await waitUntil(async () => {
    const t = await coordinatorComposerText(page);
    if (t !== null && !String(t).includes(text)) return true;
    const entries = readStubLog(stubLogPath).filter((e) => e.event === 'chat.completions');
    return entries.length > before && entries.slice(before).some((e) => String(e.prompt && e.prompt.lastUserSnippet || '').includes(text)) ? true : null;
  }, 5000, 'coordinator composer submit').catch(() => false);
  if (!submitted) {
    try { await page.click('button[aria-label="发送消息"]'); ev.data.interactions.push('ui:click:send-button'); } catch { /* no button */ }
    await waitUntil(async () => { const t = await coordinatorComposerText(page); return t !== null && !String(t).includes(text) ? true : null; }, 8000, 'coordinator composer cleared after send button');
  }
  ev.check('coordinator.submitted.' + text, true, true, true);
}

async function sendTaskMessage(page, ev, label, text) {
  const ph = '给 ' + label + ' 留言';
  await waitUntil(async () => { const c = await composerState(page, label); return c.found ? c : null; }, 20000, 'task composer for ' + label);
  const sel = '.mp4-tabpane .mp-composer textarea[placeholder="' + ph + '"]';
  await page.fill(sel, text);
  await sleep(200);
  const filled = await composerState(page, label);
  ev.check('composer.draftTyped.' + label + '.' + text, filled.value === text, filled, text);
  await waitUntil(async () => { const c = await composerState(page, label); return c.found && c.button && !c.disabled ? c : null; }, 8000, 'send button enabled for ' + label);
  await page.click('.mp4-tabpane .mp-composer button.mp-send');
  ev.data.interactions.push('ui:task-message:' + label + ':' + text);
  await waitUntil(async () => { const c = await composerState(page, label); return c.found && c.value === '' ? c : null; }, 10000, 'task composer cleared after sending ' + text);
  await sleep(300);
}

export async function runExternalRunners(page, options) {
  const ev = new Evidence(options);
  const actions = ev.data.interactions;
  const auth = { origin: options.origin, cookie: options.cookie };
  const controlDir = options.controlPath;
  const controlFile = path.join(controlDir, 'external-stub.json');
  const stateFile = path.join(controlDir, 'external-stub-state.json');
  const releaseFile = path.join(controlDir, 'external-release.json');
  const stubLogPath = options.externalStubLogPath;
  const scriptPath = options.scriptPath;
  const modelStubLogPath = options.stubLogPath;
  const script = { rules: [] };
  const addRelay = (tag, token, threadId) => {
    const coord = { role: 'coordinator', systemIncludes: EXT.projectName };
    script.rules.push(
      { id: 't14-relay-' + tag, match: { ...coord, lastUserIncludes: token, calledToolsExclude: ['message_thread'] }, action: { type: 'tool_call', tool: 'message_thread', arguments: { thread_id: threadId, text: token + ' 请开始这个任务。' }, chunkDelayMs: 40 } },
      { id: 't14-relay-' + tag + '-final', match: { ...coord, lastUserIncludes: token, calledTools: ['message_thread'], lastRole: 'tool' }, action: { type: 'final_text', text: '已交给执行者。', chunkDelayMs: 0 } },
    );
    writeScript(scriptPath, script);
  };

  const pending = { claude: [], codex: [] };
  const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } };
  const readRecords = () => readStubLog(stubLogPath);
  const callsOf = (provider) => readRecords().filter((r) => r.provider === provider && r.invocation !== undefined && r.mode !== undefined);
  const countOf = (provider) => callsOf(provider).length;

  // Programme one provider's upcoming stub turns. Turns already consumed keep a harmless placeholder so the
  // stub's per-provider invocation counter always lands on the intended entry.
  const arm = (provider, entries) => {
    pending[provider] = entries;
    const state = readState();
    const control = {};
    for (const p of ['claude', 'codex']) control[p] = Array(Number(state[p]) || 0).fill('unused').concat(pending[p]);
    fs.mkdirSync(controlDir, { recursive: true });
    const tmp = controlFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(control, null, 2) + '\n');
    fs.renameSync(tmp, controlFile);
    ev.phase('stub-armed-' + provider, { consumed: Number(state[provider]) || 0, upcoming: entries });
  };

  const waitInvocation = (provider, n, pred, timeoutMs, description) => waitUntil(() => {
    const r = callsOf(provider).find((x) => x.invocation === n);
    return r && (!pred || pred(r)) ? r : null;
  }, timeoutMs || 30000, description || (provider + ' stub invocation #' + n));

  const cardOf = async (threadId) => {
    const snap = await serverSnapshot(auth, ev.data.projectId);
    return { snap, card: (snap.project.threads || []).find((t) => t.id === threadId) || null };
  };

  const waitCard = (threadId, pred, timeoutMs, description) => waitUntil(async () => {
    const s = await cardOf(threadId);
    return s.card && pred(s.card, s.snap) ? s : null;
  }, timeoutMs, description);

  const rowText = (card, kind, text) => (card.timeline || []).some((r) => r.kind === kind && String(r.text || '') === text);
  // A card keeps every failed turn, so the same prefix can appear more than once; checks about the latest turn read the last row.
  const eventRow = (card, includes) => (card.timeline || []).filter((r) => r.kind === 'event' && String(r.text || '').includes(includes)).at(-1) || null;
  const assistantRow = (card, text) => (card.timeline || []).find((r) => r.kind === 'message' && r.author && r.author.kind === 'assistant' && String(r.text || '') === text) || null;
  const humanRow = (card, text) => (card.timeline || []).find((r) => r.kind === 'message' && r.author && r.author.kind === 'human' && String(r.text || '') === text) || null;
  const idleAfter = (card) => card.status !== 'running' && card.lastTurn && card.lastTurn.failed === false;

  const expectedCwd = (snap, card) => (card.workspace && card.workspace.cwd) || snap.project.cwd;
  const checkEnv = (prefix, r) => {
    const env = r.env || {};
    const ok = env.HOME === '/verify/home' && env.TMPDIR === '/verify/tmp' && String(env.PATH || '').split(':')[0] === '/verify/bin' && r.script === '/verify/harness/container/external-cli-stub.mjs';
    ev.check(prefix + '.stubRanIsolatedInsideContainer', ok, { HOME: env.HOME, TMPDIR: env.TMPDIR, PATHhead: String(env.PATH || '').split(':').slice(0, 2), USER: env.USER, execPath: r.execPath, script: r.script }, { HOME: '/verify/home', TMPDIR: '/verify/tmp', PATHhead: '/verify/bin', script: '/verify/harness/container/external-cli-stub.mjs' });
  };
  // External runners reuse the existing folderFor: a task without its own prepared workspace starts in the project's
  // work folder. Unlike a DSH worker, ownerOpenThread does not prepare an isolated worktree for them (ticket #14 only
  // requires the brief and working directory to reach the CLI); assert the stub really ran in that project folder.
  const checkCwd = (prefix, r, snap, card) => {
    const want = expectedCwd(snap, card);
    const ws = card.workspace || {};
    const ok = Boolean(want && want === snap.project.cwd && r.cwd === want && want !== '/verify' && want.startsWith('/verify/'));
    ev.check(prefix + '.handoffCwdIsProjectFolder', ok, { cwd: r.cwd, projectCwd: snap.project.cwd, workspace: ws }, { cwd: want, sameAsProjectFolder: true });
  };
  const recordSummary = (r) => ({ provider: r.provider, invocation: r.invocation, mode: r.mode, at: r.at, exit: r.exit ?? null, stderr: r.stderr ?? null, cwd: r.cwd, resume: r.resume, resumeId: r.resumeId ?? null, sessionId: r.sessionId ?? null, hold: r.hold === true, argvs: r.argv, taskHandoff: (String(r.prompt || '').match(/当前任务：[^\n]*\n任务说明：[^\n]*/) || [null])[0], prompt: String(r.prompt || '').slice(0, 4000), inbox: String(r.inbox || '').slice(0, 4000), env: r.env });

  let claudeTask = null;
  let codexTask = null;

  try {
    // ---------- 0. isolated repo + real UI: project instructions, two members with external runners ----------
    prepareRepo(options.runDir);
    ev.phase('setup');
    const projectId = await createProjectUi(page, ev, auth, actions);
    ev.check('stub.notInvokedByPathProbeOrProjectSetup', countOf('claude') === 0 && countOf('codex') === 0, { claude: countOf('claude'), codex: countOf('codex') }, { claude: 0, codex: 0 });
    const snap0 = await serverSnapshot(auth, projectId);
    ev.check('runtimes.detectedBothLocalClis', Boolean(snap0.runtimes) && snap0.runtimes.claude === true && snap0.runtimes.codex === true, { claude: snap0.runtimes && snap0.runtimes.claude, codex: snap0.runtimes && snap0.runtimes.codex }, { claude: true, codex: true });
    await addWorkerUi(page, ev, actions, EXT.claude);
    await addWorkerUi(page, ev, actions, EXT.codex);
    const snapMembers = await serverSnapshot(auth, projectId);
    const memberByName = (snap, name) => (snap.project.members || []).find((m) => m.name === name && m.role === 'worker' && m.kind === 'assistant') || null;
    const wc = memberByName(snapMembers, EXT.claude.name);
    const wx = memberByName(snapMembers, EXT.codex.name);
    ev.check('members.claudeWorkerSavedWithRunner', Boolean(wc) && wc.runtimeSelection && wc.runtimeSelection.provider === 'claude' && wc.runtimeSelection.deviceId === 'local', wc ? { id: wc.id, name: wc.name, role: wc.role, runtimeSelection: wc.runtimeSelection, persona: wc.persona } : null, { provider: 'claude', deviceId: 'local' });
    ev.check('members.codexWorkerSavedWithRunner', Boolean(wx) && wx.runtimeSelection && wx.runtimeSelection.provider === 'codex' && wx.runtimeSelection.deviceId === 'local', wx ? { id: wx.id, name: wx.name, role: wx.role, runtimeSelection: wx.runtimeSelection, persona: wx.persona } : null, { provider: 'codex', deviceId: 'local' });
    ev.data.members = { claude: { id: wc.id, name: wc.name, persona: wc.persona, runtimeSelection: wc.runtimeSelection }, codex: { id: wx.id, name: wx.name, persona: wx.persona, runtimeSelection: wx.runtimeSelection } };
    await ev.shot(page, '00-setup');
    ev.phase('members-configured');

    // ---------- 1. Claude Code: a fresh task handed over while the CLI is not signed in ----------
    arm('claude', ['signed_out']);
    await createTaskUi(page, actions, EXT.taskA.title, EXT.taskA.brief, EXT.claude.name);
    const ca = await waitUntil(async () => { const s = await cardOf(null).catch(() => null); const snap = await serverSnapshot(auth, projectId); return (snap.project.threads || []).find((t) => t.title === EXT.taskA.title) || null; }, 15000, 'task A in state API');
    const TA = ca.id;
    claudeTask = TA;
    ev.data.tasks.claude = TA;
    ev.check('claude.taskAssignedToClaudeMember', ca.assignee === wc.id && ca.runner === 'claude', { id: ca.id, assignee: ca.assignee, runner: ca.runner, title: ca.title }, { assignee: wc.id, runner: 'claude' });
    ev.check('claude.taskBriefRecorded', String(ca.brief || '').includes('MIRA_T14_BRIEF'), ca.brief, EXT.taskA.brief);

    addRelay('claude', DISPATCH_A, TA);
    await sendCoordinatorMessage(page, ev, modelStubLogPath, DISPATCH_A);
    const r1 = await waitInvocation('claude', 1, null, 45000, 'claude stub invocation #1 (signed out)');
    ev.check('claude.signedOutStubCall', r1.mode === 'signed_out' && r1.exit === 1 && String(r1.stderr || '').includes('Not logged in'), { mode: r1.mode, exit: r1.exit, stderr: r1.stderr }, { mode: 'signed_out', exit: 1, stderr: 'Not logged in...' });
    ev.check('claude.firstCallIsFreshAndNamesRunnerArgs', r1.resume === false && r1.resumeId === null && r1.argv.includes('-p') && r1.argv.includes('--output-format') && r1.argv.includes('stream-json') && r1.argv.includes('--mcp-config'), { resume: r1.resume, resumeId: r1.resumeId, argv: r1.argv }, { resume: false, resumeId: null, argvIncludes: ['-p', '--output-format', 'stream-json', '--mcp-config'] });
    checkEnv('claude.firstCall', r1);
    ev.check('claude.handoffPromptCarriesInstructions', String(r1.prompt || '').includes('MIRA_T14_INS'), String(r1.prompt || '').slice(0, 400), 'project instructions MIRA_T14_INS');
    ev.check('claude.handoffPromptCarriesMemberRole', String(r1.prompt || '').includes(EXT.claude.name) && String(r1.prompt || '').includes('MIRA_T14_PERSONA_CLAUDE'), String(r1.prompt || '').slice(0, 600), 'member name + persona');
    ev.check('claude.handoffPromptCarriesThreadAndBridge', String(r1.prompt || '').includes(TA) && String(r1.prompt || '').includes('Claude Code') && String(r1.prompt || '').includes('mira-project') && String(r1.prompt || '').includes('<mira-wake'), String(r1.prompt || '').slice(-500), 'thread id, runner name, mira-project MCP, mira-wake');
    ev.check('claude.handoffPromptCarriesTaskBrief', String(r1.prompt || '').includes('当前任务：「' + EXT.taskA.title + '」') && String(r1.prompt || '').includes('任务说明：' + EXT.taskA.brief), recordSummary(r1).taskHandoff, { title: EXT.taskA.title, brief: EXT.taskA.brief });
    ev.check('claude.signedOutReadNoInbox', r1.inbox === undefined, r1.inbox ?? null, null);

    const s1 = await waitCard(TA, (card) => card.lastTurn && card.lastTurn.failed === true && typeof card.lastTurn.error === 'string', 30000, 'claude signed-out turn.failed recorded');
    ev.check('claude.signedOutErrorMessage', s1.card.lastTurn.error === TX.claudeSignedOut, s1.card.lastTurn.error, TX.claudeSignedOut);
    const ev1 = eventRow(s1.card, 'Claude Code 这一轮没跑起来：');
    ev.check('claude.signedOutTimelineEvent', Boolean(ev1) && ev1.text.includes('这台机器上的 Claude Code 没登录或登录已过期') && ev1.text.includes('换回 DSH') && !ev1.text.includes('可以在「执行」里换回'), ev1 && ev1.text, 'Claude Code 这一轮没跑起来：<sign-in error>');
    ev.check('claude.signedOutNoAssistantMessage', !(s1.card.timeline || []).some((r) => r.kind === 'message' && r.author && r.author.kind === 'assistant'), (s1.card.timeline || []).filter((r) => r.kind === 'message').map((r) => ({ author: r.author && r.author.kind, text: String(r.text || '').slice(0, 60) })), []);
    checkCwd('claude.firstCall', r1, s1.snap, s1.card);
    await openTaskDetail(page, TA, EXT.claude.label);
    const ui1 = await waitUntil(async () => { const d = await readDetail(page); return d.text.includes('唤醒失败：') ? d : null; }, 15000, 'signed-out notice in task UI');
    ev.check('claude.signedOutNoticeVisibleInTaskUi', ui1.text.includes('唤醒失败：这台机器上的 Claude Code 没登录或登录已过期') && ui1.text.includes('换回 DSH'), (ui1.text.match(/唤醒失败：[^\n]*/) || [null])[0], '唤醒失败：这台机器上的 Claude Code 没登录或登录已过期…');
    ev.check('claude.signedOutEventRowVisibleInTaskUi', ui1.lines.some((l) => l.includes('Claude Code 这一轮没跑起来：这台机器上的 Claude Code 没登录或登录已过期') && l.includes('换回 DSH')), ui1.lines, 'error event row from turn.failed');
    await ev.shot(page, 'claude-signed-out');
    ev.phase('claude-signed-out', { taskId: TA, error: s1.card.lastTurn.error });

    // ---------- 2. a failed CLI exit is recorded as-is and retryable through a later user message ----------
    arm('claude', ['fail']);
    await sendTaskMessage(page, ev, EXT.claude.label, TX.m1);
    const r2 = await waitInvocation('claude', 2, null, 30000, 'claude stub invocation #2 (fails)');
    ev.check('claude.failedStubCall', r2.mode === 'fail' && r2.exit === 3 && String(r2.stderr || '').includes('stub cli failed: simulated backend error'), { mode: r2.mode, exit: r2.exit, stderr: r2.stderr }, { mode: 'fail', exit: 3 });
    ev.check('claude.failedCallStartedFreshSession', r2.sessionId === 'stub-claude-session-1' && r2.resume === false, { sessionId: r2.sessionId, resume: r2.resume, resumeId: r2.resumeId }, { sessionId: 'stub-claude-session-1', resume: false });
    checkEnv('claude.failedCall', r2);
    ev.check('claude.failedPromptStillCarriesHandoff', String(r2.prompt || '').includes('MIRA_T14_INS') && String(r2.prompt || '').includes('MIRA_T14_PERSONA_CLAUDE') && String(r2.prompt || '').includes('Claude Code') && String(r2.prompt || '').includes('任务说明：' + EXT.taskA.brief), recordSummary(r2).taskHandoff, 'instructions + persona + runner + task brief');
    const s2 = await waitCard(TA, (card) => card.lastTurn && card.lastTurn.failed === true && card.lastTurn.error === TX.claudeFail, 30000, 'claude failed turn recorded');
    const ev2 = eventRow(s2.card, 'Claude Code 这一轮没跑起来：');
    ev.check('claude.failedTimelineEvent', Boolean(ev2) && ev2.text.includes('claude 执行失败（exit 3）：stub cli failed: simulated backend error') && ev2.text.includes('可以在「执行」里换回 DeepSeek Harness'), ev2 && ev2.text, 'failed exit event with raw error');
    ev.check('claude.failedTurnBoundExternalSession', s2.card.runtime && s2.card.runtime.externalSessionId === 'stub-claude-session-1', s2.card.runtime, { provider: 'claude', externalSessionId: 'stub-claude-session-1' });
    checkCwd('claude.failedCall', r2, s2.snap, s2.card);
    await sleep(1500);
    ev.check('claude.failedTurnDoesNotAutoRetry', countOf('claude') === 2, callsOf('claude').map((r) => ({ invocation: r.invocation, mode: r.mode })), [{ invocation: 1, mode: 'signed_out' }, { invocation: 2, mode: 'fail' }]);
    const ui2 = await waitUntil(async () => { const d = await readDetail(page); return d.text.includes('唤醒失败：' + TX.claudeFail) || (d.text.includes('唤醒失败：claude 执行失败（exit 3）')) ? d : null; }, 15000, 'failed-exit notice in task UI');
    ev.check('claude.failedNoticeVisibleInTaskUi', ui2.text.includes('唤醒失败：claude 执行失败（exit 3）：stub cli failed: simulated backend error'), (ui2.text.match(/唤醒失败：[^\n]*/) || [null])[0], '唤醒失败：claude 执行失败（exit 3）：stub cli failed: simulated backend error');
    ev.check('claude.failedEventRowVisibleInTaskUi', ui2.lines.some((l) => l.includes('Claude Code 这一轮没跑起来：claude 执行失败（exit 3）：stub cli failed: simulated backend error') && l.includes('可以在「执行」里换回 DeepSeek Harness')), ui2.lines, 'failure event row');
    ev.check('claude.retryMessageVisibleAsMine', ui2.lines.some((l) => l.includes('你：' + TX.m1)), ui2.lines, '你：' + TX.m1);
    await ev.shot(page, 'claude-failed');
    ev.phase('claude-failed', { taskId: TA });

    // ---------- 3. retry succeeds: resumes the started session, acks the inbox, writes the reply back to the task ----------
    arm('claude', [{ mode: 'ok', final: TX.claudeReply1 }]);
    await sendTaskMessage(page, ev, EXT.claude.label, TX.m2);
    const r3 = await waitInvocation('claude', 3, null, 40000, 'claude stub invocation #3 (retry succeeds)');
    ev.check('claude.retrySucceeded', r3.mode === 'ok' && r3.exit === undefined, { mode: r3.mode, exit: r3.exit, stderr: r3.stderr ?? null }, { mode: 'ok', exit: null });
    ev.check('claude.retryResumesStartedSession', r3.resume === true && r3.resumeId === 'stub-claude-session-1' && r3.argv.includes('--resume'), { resume: r3.resume, resumeId: r3.resumeId, argv: r3.argv }, { resume: true, resumeId: 'stub-claude-session-1' });
    ev.check('claude.retryPromptCarriesHandoff', String(r3.prompt || '').includes('MIRA_T14_INS') && String(r3.prompt || '').includes('MIRA_T14_PERSONA_CLAUDE') && String(r3.prompt || '').includes(TA) && String(r3.prompt || '').includes(EXT.claude.label) && String(r3.prompt || '').includes('任务说明：' + EXT.taskA.brief), recordSummary(r3).taskHandoff, 'instructions + persona + thread + runner + task brief');
    const in3 = String(r3.inbox || '');
    ev.check('claude.inboxReadGotRelayAndUserMessages', in3.includes(DISPATCH_A + ' 请开始这个任务。') && in3.includes(TX.m1) && in3.includes(TX.m2), in3.slice(0, 1500), DISPATCH_A + ' 请开始这个任务。 + ' + TX.m1 + ' + ' + TX.m2);
    const s3 = await waitUntil(async () => { const s = await cardOf(TA); const msg = s.card && assistantRow(s.card, TX.claudeReply1); return s.card && msg && idleAfter(s.card) ? { ...s, msg } : null; }, 30000, 'claude reply written back to the task');
    ev.check('claude.replyWrittenAsMemberAssistantMessage', s3.msg.author.id === wc.id && s3.msg.author.name === EXT.claude.name, { author: s3.msg.author, text: s3.msg.text }, { id: wc.id, name: EXT.claude.name, text: TX.claudeReply1 });
    ev.check('claude.resultEventDedupedAgainstReply', !(s3.card.timeline || []).some((r) => r.kind === 'event' && String(r.text || '') === '执行输出：' + TX.claudeReply1), (s3.card.timeline || []).filter((r) => r.kind === 'event').map((r) => r.text), 'no duplicate 执行输出 row for the mirrored reply');
    ev.check('claude.toolEventProjected', (s3.card.timeline || []).some((r) => r.kind === 'event' && String(r.text || '').startsWith('外部执行：')), (s3.card.timeline || []).filter((r) => r.kind === 'event').map((r) => r.text), '外部执行：Bash');
    checkCwd('claude.retryCall', r3, s3.snap, s3.card);
    const ui3 = await waitUntil(async () => { const d = await readDetail(page); return d.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeReply1)) ? d : null; }, 20000, 'claude reply rendered in task timeline');
    ev.check('claude.uiReplyRow', ui3.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeReply1)), ui3.lines, EXT.claude.name + '：' + TX.claudeReply1);
    ev.check('claude.uiUserMessageRow', ui3.lines.some((l) => l.includes('你：' + TX.m2)), ui3.lines, '你：' + TX.m2);
    ev.check('claude.uiToolStepsRow', ui3.lines.some((l) => l.includes('执行了 1 步')), ui3.lines, '执行了 1 步');
    ev.check('claude.uiNoFailureNoticeAfterSuccess', !ui3.text.includes('唤醒失败：'), (ui3.text.match(/唤醒失败：[^\n]*/) || [null])[0], null);
    ev.check('claude.uiStatusIdleAfterReply', Boolean(ui3.statusLine) && ui3.statusLine.includes('自动执行'), ui3.statusLine, '自动执行');
    await ev.shot(page, 'claude-replied');
    ev.phase('claude-replied', { taskId: TA, externalSessionId: s3.card.runtime && s3.card.runtime.externalSessionId });

    // ---------- 4. a running Claude turn holds its process; a message sent meanwhile is queued and delivered as the next resumed round ----------
    arm('claude', [{ mode: 'hold', release: 'release-1', final: TX.claudeHold }, { mode: 'ok', final: TX.claudeReply2 }]);
    await sendTaskMessage(page, ev, EXT.claude.label, TX.m3);
    const r4 = await waitInvocation('claude', 4, (r) => r.mode === 'hold', 40000, 'claude stub invocation #4 (running, held)');
    ev.check('claude.runningCallHoldsProcess', r4.mode === 'hold' && r4.hold === true && r4.resume === true && r4.resumeId === 'stub-claude-session-1', { mode: r4.mode, hold: r4.hold, resume: r4.resume, resumeId: r4.resumeId }, { mode: 'hold', hold: true, resume: true, resumeId: 'stub-claude-session-1' });
    ev.check('claude.runningCallInbox', String(r4.inbox || '').includes(TX.m3) && !String(r4.inbox || '').includes(TX.m4), String(r4.inbox || '').slice(0, 1200), 'inbox has ' + TX.m3 + ' and not yet ' + TX.m4);
    await waitUntil(() => readRecords().some((r) => r.provider === 'claude' && r.invocation === 4 && r.phase === 'released') ? false : true, 100, 'held turn has not been released');
    const s4 = await waitCard(TA, (card) => card.status === 'running' && Boolean(humanRow(card, TX.m3)), 20000, 'claude running with user message in flight');
    ev.check('claude.apiRunningWhileHeld', s4.card.status === 'running' && s4.card.runner === 'claude', { status: s4.card.status, runner: s4.card.runner }, { status: 'running', runner: 'claude' });
    const ui4 = await waitUntil(async () => { const d = await readDetail(page); return d.text.includes('正在执行') && d.lines.some((l) => l.includes('你：' + TX.m3)) ? d : null; }, 20000, 'task UI shows Claude Code running');
    ev.check('claude.uiRunningStatus', ui4.text.includes('正在执行'), ui4.statusLine, '正在执行');
    ev.check('claude.uiRunningShowsUserMessage', ui4.lines.some((l) => l.includes('你：' + TX.m3)), ui4.lines, '你：' + TX.m3);
    await ev.shot(page, 'claude-running');
    ev.phase('claude-running', { taskId: TA });

    // Second message while the process is still held: must be accepted by the task, queued, and NOT fed into the running process.
    await sendTaskMessage(page, ev, EXT.claude.label, TX.m4);
    const s4b = await waitCard(TA, (card) => Boolean(humanRow(card, TX.m4)), 20000, 'second user message accepted by the task while running');
    ev.check('claude.queuedMessageStoredOnTask', Boolean(humanRow(s4b.card, TX.m4)) && s4b.card.status === 'running', { status: s4b.card.status, humanTail: (s4b.card.timeline || []).filter((r) => r.kind === 'message' && r.author && r.author.kind === 'human').map((r) => String(r.text || '').slice(0, 80)) }, 'message stored, task still running');
    await sleep(1300);
    const rec4 = readRecords();
    ev.check('claude.queuedMessageNotDeliveredToRunningProcess', countOf('claude') === 4 && !rec4.some((r) => r.provider === 'claude' && r.phase === 'released') && !rec4.some((r) => r.provider === 'claude' && r.invocation === 5), { claudeCalls: countOf('claude'), released: rec4.filter((r) => r.provider === 'claude' && r.phase === 'released').length }, { claudeCalls: 4, released: 0 });
    const stillRunning = await cardOf(TA);
    ev.check('claude.apiStillRunningAfterQueuedMessage', stillRunning.card.status === 'running', stillRunning.card.status, 'running');
    const ui4b = await waitUntil(async () => { const d = await readDetail(page); return d.lines.some((l) => l.includes('你：' + TX.m4)) ? d : null; }, 15000, 'queued message visible in task timeline');
    ev.check('claude.uiQueuedMessageVisible', ui4b.lines.some((l) => l.includes('你：' + TX.m4)) && ui4b.text.includes('正在执行'), ui4b.lines.slice(-6), '你：' + TX.m4 + ' shown while running');
    await ev.shot(page, 'claude-queued');
    ev.phase('claude-queued', { taskId: TA });

    // Release the held turn: it finishes with the first reply, then the driver starts the next resumed round carrying the queued message.
    fs.mkdirSync(controlDir, { recursive: true });
    fs.writeFileSync(releaseFile, 'release-1\n');
    const released = await waitUntil(() => readRecords().find((r) => r.provider === 'claude' && r.invocation === 4 && r.phase === 'released') || null, 20000, 'claude held turn released');
    ev.check('claude.holdReleasedAfterUserAction', released.release === 'release-1', released, { release: 'release-1' });
    const r5 = await waitInvocation('claude', 5, null, 40000, 'claude stub invocation #5 (queued message, resumed)');
    ev.check('claude.queuedMessageDeliveredInNextResumedRound', r5.mode === 'ok' && r5.resume === true && r5.resumeId === 'stub-claude-session-1' && String(r5.inbox || '').includes(TX.m4) && !String(r5.inbox || '').includes(TX.m3) && Date.parse(r5.at) >= Date.parse(released.at), { mode: r5.mode, resume: r5.resume, resumeId: r5.resumeId, at: r5.at, releasedAt: released.at, inbox: String(r5.inbox || '').slice(0, 800) }, 'next round resumes session and reads only the queued message');
    const s5 = await waitUntil(async () => { const s = await cardOf(TA); const c = s.card; if (!c) return null; const m1 = assistantRow(c, TX.claudeHold); const m2 = assistantRow(c, TX.claudeReply2); return m1 && m2 && idleAfter(c) ? { ...s, m1, m2 } : null; }, 40000, 'both Claude turns written back and task idle');
    ev.check('claude.holdReplyWrittenBack', s5.m1.author.id === wc.id && s5.m1.author.name === EXT.claude.name, { author: s5.m1.author, text: s5.m1.text }, { id: wc.id, name: EXT.claude.name });
    ev.check('claude.queuedReplyWrittenBack', s5.m2.author.id === wc.id && s5.m2.author.name === EXT.claude.name, { author: s5.m2.author, text: s5.m2.text }, { id: wc.id, name: EXT.claude.name });
    ev.check('claude.resultEventsDedupedAgainstBothReplies', !(s5.card.timeline || []).some((r) => r.kind === 'event' && (String(r.text || '') === '执行输出：' + TX.claudeHold || String(r.text || '') === '执行输出：' + TX.claudeReply2)), (s5.card.timeline || []).filter((r) => r.kind === 'event').map((r) => r.text), 'no duplicated 执行输出 rows');
    ev.check('claude.noAutoRetryAfterQueuedRounds', countOf('claude') === 5, callsOf('claude').map((r) => r.invocation), [1, 2, 3, 4, 5]);
    const ui5 = await waitUntil(async () => { const d = await readDetail(page); return d.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeReply2)) ? d : null; }, 20000, 'second reply visible in task timeline');
    ev.check('claude.uiShowsHoldReply', ui5.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeHold)), ui5.lines, EXT.claude.name + '：' + TX.claudeHold);
    ev.check('claude.uiShowsQueuedReply', ui5.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeReply2)), ui5.lines, EXT.claude.name + '：' + TX.claudeReply2);
    ev.check('claude.uiShowsQueuedUserMessage', ui5.lines.some((l) => l.includes('你：' + TX.m4)), ui5.lines, '你：' + TX.m4);
    const toolSteps = ui5.lines.filter((l) => l.includes('执行了 1 步')).length;
    ev.check('claude.uiShowsFoldedToolStepsForEachRound', toolSteps >= 3, { toolSteps, lines: ui5.lines }, '>= 3 rows of 执行了 1 步');
    ev.check('claude.uiNoFailureNotice', !ui5.text.includes('唤醒失败：'), (ui5.text.match(/唤醒失败：[^\n]*/) || [null])[0], null);
    await ev.shot(page, 'claude-queued-done');
    ev.phase('claude-queued-done', { taskId: TA, toolSteps });

    // ---------- 5. full supervised Web restart: history persists, nothing is re-woken, the same external session continues ----------
    const beforeRestart = { claude: countOf('claude'), codex: countOf('codex') };
    const restart1 = await options.restart('after-claude');
    auth.cookie = restart1.cookie;
    await page.goto(restart1.launchUrl, { timeoutMs: 60000 });
    await sleep(500);
    await enterProjectTasks(page, actions, EXT.projectName);
    await openTaskDetail(page, TA, EXT.claude.label);
    const uiR1 = await waitUntil(async () => { const d = await readDetail(page); return d.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeReply2)) ? d : null; }, 20000, 'claude history visible after restart');
    ev.check('restart1.claudeHistoryPersisted', uiR1.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeReply2)) && uiR1.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeHold)) && uiR1.lines.some((l) => l.includes('你：' + TX.m4)), uiR1.lines, 'both replies + queued message after restart');
    ev.check('restart1.claudeNoFailureNotice', !uiR1.text.includes('唤醒失败：'), (uiR1.text.match(/唤醒失败：[^\n]*/) || [null])[0], null);
    await sleep(3000);
    ev.check('restart1.noAgentReawakened', countOf('claude') === beforeRestart.claude && countOf('codex') === beforeRestart.codex, { before: beforeRestart, after: { claude: countOf('claude'), codex: countOf('codex') } }, beforeRestart);
    await ev.shot(page, 'restart-claude-visible');
    ev.phase('restart1-visible', { taskId: TA, counts: { claude: countOf('claude'), codex: countOf('codex') } });

    arm('claude', [{ mode: 'ok', final: TX.claudeAfterRestart }]);
    await sendTaskMessage(page, ev, EXT.claude.label, TX.m6);
    const r6 = await waitInvocation('claude', 6, null, 40000, 'claude stub invocation #6 (after restart)');
    ev.check('claude.afterRestartResumesSameSession', r6.mode === 'ok' && r6.resume === true && r6.resumeId === 'stub-claude-session-1' && r6.argv.includes('--resume'), { mode: r6.mode, resume: r6.resume, resumeId: r6.resumeId, argv: r6.argv }, { mode: 'ok', resume: true, resumeId: 'stub-claude-session-1' });
    ev.check('claude.afterRestartInbox', String(r6.inbox || '').includes(TX.m6) && !String(r6.inbox || '').includes(TX.m4), String(r6.inbox || '').slice(0, 1200), 'inbox has ' + TX.m6 + ' only (earlier messages acked)');
    ev.check('claude.everyHandoffPromptCarriedTaskBrief', callsOf('claude').length === 6 && callsOf('claude').every((r) => String(r.prompt || '').includes('任务说明：' + EXT.taskA.brief)), callsOf('claude').map((r) => ({ invocation: r.invocation, taskHandoff: recordSummary(r).taskHandoff })), 'all 6 handoff prompts include 任务说明：' + EXT.taskA.brief);
    const s6 = await waitUntil(async () => { const s = await cardOf(TA); const msg = s.card && assistantRow(s.card, TX.claudeAfterRestart); return s.card && msg && idleAfter(s.card) ? { ...s, msg } : null; }, 40000, 'claude reply after restart written back');
    ev.check('claude.afterRestartReplyWrittenBack', s6.msg.author.id === wc.id && s6.msg.author.name === EXT.claude.name, { author: s6.msg.author, text: s6.msg.text }, { id: wc.id, name: EXT.claude.name });
    const ui6 = await waitUntil(async () => { const d = await readDetail(page); return d.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeAfterRestart)) ? d : null; }, 20000, 'post-restart reply visible in task timeline');
    ev.check('claude.uiShowsAfterRestartReply', ui6.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeAfterRestart)), ui6.lines, EXT.claude.name + '：' + TX.claudeAfterRestart);
    ev.check('claude.uiKeepsEarlierRepliesAndToolSteps', ui6.lines.some((l) => l.includes('你：' + TX.m6)) && ui6.lines.filter((l) => l.includes('执行了 1 步')).length >= 4 && !ui6.text.includes('唤醒失败：'), { toolSteps: ui6.lines.filter((l) => l.includes('执行了 1 步')).length, statusLine: ui6.statusLine }, '>= 4 tool-step rows, no failure notice');
    await ev.shot(page, 'claude-after-restart');
    ev.data.claude = { taskId: TA, workerId: wc.id, cwd: r1.cwd, calls: callsOf('claude').map(recordSummary) };
    ev.phase('claude-after-restart', { taskId: TA });

    // ---------- 6. Codex: a task handed to the Codex member runs its first round and its final output is visible ----------
    await enterProjectTasks(page, actions, EXT.projectName);
    arm('codex', [{ mode: 'ok', final: TX.codexFinal1 }]);
    await createTaskUi(page, actions, EXT.taskB.title, EXT.taskB.brief, EXT.codex.name);
    const cb = await waitUntil(async () => { const snap = await serverSnapshot(auth, projectId); return (snap.project.threads || []).find((t) => t.title === EXT.taskB.title) || null; }, 15000, 'task B in state API');
    const TB = cb.id;
    codexTask = TB;
    ev.data.tasks.codex = TB;
    ev.check('codex.taskAssignedToCodexMember', cb.assignee === wx.id && cb.runner === 'codex', { id: cb.id, assignee: cb.assignee, runner: cb.runner, title: cb.title }, { assignee: wx.id, runner: 'codex' });

    addRelay('codex', DISPATCH_B, TB);
    await sendCoordinatorMessage(page, ev, modelStubLogPath, DISPATCH_B);
    const x1 = await waitInvocation('codex', 1, null, 45000, 'codex stub invocation #1 (first round)');
    ev.check('codex.firstCallFresh', x1.mode === 'ok' && x1.resume === false && x1.resumeId === null && x1.argv.includes('exec') && x1.argv.includes('--json'), { mode: x1.mode, resume: x1.resume, resumeId: x1.resumeId, argv: x1.argv }, { mode: 'ok', resume: false, resumeId: null, argvIncludes: ['exec', '--json'] });
    checkEnv('codex.firstCall', x1);
    ev.check('codex.handoffPromptCarriesInstructions', String(x1.prompt || '').includes('MIRA_T14_INS'), String(x1.prompt || '').slice(0, 400), 'project instructions MIRA_T14_INS');
    ev.check('codex.handoffPromptCarriesMemberRole', String(x1.prompt || '').includes(EXT.codex.name) && String(x1.prompt || '').includes('MIRA_T14_PERSONA_CODEX'), String(x1.prompt || '').slice(0, 600), 'member name + persona');
    ev.check('codex.handoffPromptCarriesThreadAndBridge', String(x1.prompt || '').includes(TB) && String(x1.prompt || '').includes('Codex') && String(x1.prompt || '').includes('mira-project') && String(x1.prompt || '').includes('<mira-wake'), String(x1.prompt || '').slice(-500), 'thread id, runner name, mira-project MCP, mira-wake');
    ev.check('codex.handoffPromptCarriesTaskBrief', String(x1.prompt || '').includes('当前任务：「' + EXT.taskB.title + '」') && String(x1.prompt || '').includes('任务说明：' + EXT.taskB.brief), recordSummary(x1).taskHandoff, { title: EXT.taskB.title, brief: EXT.taskB.brief });
    ev.check('codex.inboxReadGotRelay', String(x1.inbox || '').includes(DISPATCH_B + ' 请开始这个任务。'), String(x1.inbox || '').slice(0, 1500), DISPATCH_B + ' 请开始这个任务。');
    const sx1 = await waitUntil(async () => { const s = await cardOf(TB); const c = s.card; return c && idleAfter(c) && c.runtime && c.runtime.externalSessionId === 'stub-codex-thread-1' ? s : null; }, 40000, 'codex first round ended with thread bound');
    ev.check('codex.firstRoundOutputProjectedWithoutReply', Boolean(eventRow(sx1.card, '执行输出：' + TX.codexFinal1)) && !(sx1.card.timeline || []).some((r) => r.kind === 'message' && r.author && r.author.kind === 'assistant'), { events: (sx1.card.timeline || []).filter((r) => r.kind === 'event').map((r) => r.text), assistant: (sx1.card.timeline || []).filter((r) => r.kind === 'message' && r.author && r.author.kind === 'assistant').length }, '执行输出：' + TX.codexFinal1 + ' and no assistant reply');
    ev.check('codex.firstRoundRecordsExternalSession', sx1.card.runtime.externalSessionId === 'stub-codex-thread-1' && Boolean(sx1.card.runtime.takeoverCommand) && sx1.card.runtime.provider === 'codex', sx1.card.runtime, { provider: 'codex', externalSessionId: 'stub-codex-thread-1', takeoverCommand: 'present' });
    checkCwd('codex.firstCall', x1, sx1.snap, sx1.card);
    await openTaskDetail(page, TB, EXT.codex.label);
    const uix1 = await waitUntil(async () => { const d = await readDetail(page); return d.lines.some((l) => l.includes('执行输出：' + TX.codexFinal1)) ? d : null; }, 20000, 'codex output rendered in task timeline');
    ev.check('codex.uiShowsFinalOutput', uix1.lines.some((l) => l.includes('执行输出：' + TX.codexFinal1)), uix1.lines, '执行输出：' + TX.codexFinal1);
    ev.check('codex.uiShowsFoldedToolStep', uix1.lines.some((l) => l.includes('执行了 1 步')), uix1.lines, '执行了 1 步');
    ev.check('codex.uiDoesNotClaimAssistantReply', !uix1.lines.some((l) => l.includes(EXT.codex.name + '：' + TX.codexFinal1)), uix1.lines, 'no member reply row in the first opened round');
    ev.check('codex.uiOutsideTaskPanel', uix1.text.includes('这个任务由 Codex 执行，没有 DSH 对话') && uix1.text.includes('在终端接着做'), (uix1.text.match(/这个任务由[^\n]*/) || [null])[0], 'external task panel with takeover command');
    ev.check('codex.uiComposerTargetsCodex', uix1.composerPlaceholders.includes('给 Codex 留言'), uix1.composerPlaceholders, ['给 Codex 留言']);
    await ev.shot(page, 'codex-first-output');
    ev.phase('codex-first-round', { taskId: TB });

    // ---------- 7. Codex signed out: the resume attempt fails silently, the fresh retry reports the sign-in prompt ----------
    arm('codex', ['signed_out', 'signed_out']);
    await sendTaskMessage(page, ev, EXT.codex.label, TX.x1);
    const x2 = await waitInvocation('codex', 2, null, 30000, 'codex stub invocation #2 (resume, signed out)');
    ev.check('codex.resumeAttemptWasSignedOut', x2.mode === 'signed_out' && x2.exit === 1 && x2.resume === true && x2.resumeId === 'stub-codex-thread-1', { mode: x2.mode, exit: x2.exit, resume: x2.resume, resumeId: x2.resumeId, stderr: x2.stderr }, { mode: 'signed_out', exit: 1, resume: true, resumeId: 'stub-codex-thread-1' });
    const x3 = await waitInvocation('codex', 3, null, 40000, 'codex stub invocation #3 (fresh retry, signed out)');
    ev.check('codex.freshRetryWasSignedOut', x3.mode === 'signed_out' && x3.exit === 1 && x3.resume === false && x3.resumeId === null, { mode: x3.mode, exit: x3.exit, resume: x3.resume, resumeId: x3.resumeId, stderr: x3.stderr }, { mode: 'signed_out', exit: 1, resume: false, resumeId: null });
    ev.check('codex.signedOutRunReadNoInbox', x2.inbox === undefined && x3.inbox === undefined, { x2: x2.inbox ?? null, x3: x3.inbox ?? null }, { x2: null, x3: null });
    const sx3 = await waitCard(TB, (card) => card.lastTurn && card.lastTurn.failed === true && card.lastTurn.error === TX.codexSignedOut, 30000, 'codex signed-out turn.failed recorded');
    const evx3 = eventRow(sx3.card, 'Codex 这一轮没跑起来：');
    ev.check('codex.signedOutTimelineEvent', Boolean(evx3) && evx3.text.includes('这台机器上的 Codex 没登录或登录已过期') && evx3.text.includes('codex login 重新登录后再试') && evx3.text.includes('换回 DSH'), evx3 && evx3.text, 'Codex 这一轮没跑起来：<sign-in error>');
    await sleep(1500);
    ev.check('codex.signedOutDoesNotLoop', countOf('codex') === 3, callsOf('codex').map((r) => ({ invocation: r.invocation, mode: r.mode, resume: r.resume })), [1, 2, 3].map((n) => ({ invocation: n })));
    checkCwd('codex.signedOutRetry', x3, sx3.snap, sx3.card);
    const uix3 = await waitUntil(async () => { const d = await readDetail(page); return d.text.includes('唤醒失败：这台机器上的 Codex 没登录或登录已过期') ? d : null; }, 20000, 'codex signed-out notice in task UI');
    ev.check('codex.signedOutNoticeVisibleInTaskUi', uix3.text.includes('唤醒失败：' + TX.codexSignedOut), (uix3.text.match(/唤醒失败：[^\n]*/) || [null])[0], '唤醒失败：' + TX.codexSignedOut);
    ev.check('codex.signedOutEventRowVisibleInTaskUi', uix3.lines.some((l) => l.includes('Codex 这一轮没跑起来：这台机器上的 Codex 没登录或登录已过期') && l.includes('codex login 重新登录后再试') && l.includes('换回 DSH')), uix3.lines, 'Codex sign-in failure event row');
    ev.check('codex.uiUserMessageVisible', uix3.lines.some((l) => l.includes('你：' + TX.x1)), uix3.lines, '你：' + TX.x1);
    ev.check('codex.uiKeepsFirstRoundOutput', uix3.lines.some((l) => l.includes('执行输出：' + TX.codexFinal1)), uix3.lines, 'first round output still visible');
    await ev.shot(page, 'codex-signed-out');
    ev.phase('codex-signed-out', { taskId: TB, error: sx3.card.lastTurn.error });

    // ---------- 8. Codex retry succeeds: resumes the thread, writes the reply into the task and shows it in the UI ----------
    arm('codex', [{ mode: 'ok', final: TX.codexFinal2 }]);
    await sendTaskMessage(page, ev, EXT.codex.label, TX.x2);
    const x4 = await waitInvocation('codex', 4, null, 40000, 'codex stub invocation #4 (retry succeeds)');
    ev.check('codex.retrySucceeded', x4.mode === 'ok' && x4.exit === undefined, { mode: x4.mode, exit: x4.exit, stderr: x4.stderr ?? null }, { mode: 'ok', exit: null });
    ev.check('codex.retryResumesSameThread', x4.resume === true && x4.resumeId === 'stub-codex-thread-1' && x4.argv.includes('resume'), { resume: x4.resume, resumeId: x4.resumeId, argv: x4.argv }, { resume: true, resumeId: 'stub-codex-thread-1' });
    ev.check('codex.retryPromptCarriesHandoff', String(x4.prompt || '').includes('MIRA_T14_INS') && String(x4.prompt || '').includes('MIRA_T14_PERSONA_CODEX') && String(x4.prompt || '').includes(TB) && String(x4.prompt || '').includes('Codex') && String(x4.prompt || '').includes('任务说明：' + EXT.taskB.brief), recordSummary(x4).taskHandoff, 'instructions + persona + thread + runner + task brief');
    ev.check('codex.everyHandoffPromptCarriedTaskBrief', callsOf('codex').length === 4 && callsOf('codex').every((r) => String(r.prompt || '').includes('任务说明：' + EXT.taskB.brief)), callsOf('codex').map((r) => ({ invocation: r.invocation, taskHandoff: recordSummary(r).taskHandoff })), 'all 4 handoff prompts include 任务说明：' + EXT.taskB.brief);
    ev.check('codex.retryInboxHasUnackedUserMessages', String(x4.inbox || '').includes(TX.x1) && String(x4.inbox || '').includes(TX.x2), String(x4.inbox || '').slice(0, 1500), 'inbox has ' + TX.x1 + ' + ' + TX.x2);
    const sx4 = await waitUntil(async () => { const s = await cardOf(TB); const msg = s.card && assistantRow(s.card, TX.codexFinal2); return s.card && msg && idleAfter(s.card) ? { ...s, msg } : null; }, 40000, 'codex reply written back to the task');
    ev.check('codex.replyWrittenAsMemberAssistantMessage', sx4.msg.author.id === wx.id && sx4.msg.author.name === EXT.codex.name, { author: sx4.msg.author, text: sx4.msg.text }, { id: wx.id, name: EXT.codex.name, text: TX.codexFinal2 });
    ev.check('codex.resultEventDedupedAgainstReply', !(sx4.card.timeline || []).some((r) => r.kind === 'event' && String(r.text || '') === '执行输出：' + TX.codexFinal2), (sx4.card.timeline || []).filter((r) => r.kind === 'event').map((r) => r.text), 'no duplicate 执行输出 row for the mirrored reply');
    checkCwd('codex.retryCall', x4, sx4.snap, sx4.card);
    const uix4 = await waitUntil(async () => { const d = await readDetail(page); return d.lines.some((l) => l.includes(EXT.codex.name + '：' + TX.codexFinal2)) ? d : null; }, 20000, 'codex reply rendered in task timeline');
    ev.check('codex.uiReplyRow', uix4.lines.some((l) => l.includes(EXT.codex.name + '：' + TX.codexFinal2)), uix4.lines, EXT.codex.name + '：' + TX.codexFinal2);
    ev.check('codex.uiUserMessageRow', uix4.lines.some((l) => l.includes('你：' + TX.x2)), uix4.lines, '你：' + TX.x2);
    ev.check('codex.uiKeepsFirstRoundOutput', uix4.lines.some((l) => l.includes('执行输出：' + TX.codexFinal1)), uix4.lines, '执行输出：' + TX.codexFinal1);
    ev.check('codex.uiDedupesSecondResultRow', !uix4.lines.some((l) => l.includes('执行输出：' + TX.codexFinal2)), uix4.lines, 'no duplicate output row for ' + TX.codexFinal2);
    ev.check('codex.uiNoFailureNoticeAfterSuccess', !uix4.text.includes('唤醒失败：'), (uix4.text.match(/唤醒失败：[^\n]*/) || [null])[0], null);
    ev.check('codex.uiShowsFoldedToolSteps', uix4.lines.filter((l) => l.includes('执行了 1 步')).length >= 2, uix4.lines, '>= 2 rows of 执行了 1 步');
    await ev.shot(page, 'codex-replied');
    ev.phase('codex-replied', { taskId: TB, externalSessionId: sx4.card.runtime && sx4.card.runtime.externalSessionId });

    // ---------- 9. second full restart: both tasks keep their results, nothing is re-woken ----------
    const beforeFinal = { claude: countOf('claude'), codex: countOf('codex') };
    ev.check('final.countsBeforeRestart', beforeFinal.claude === 6 && beforeFinal.codex === 4, beforeFinal, { claude: 6, codex: 4 });
    const restart2 = await options.restart('final');
    auth.cookie = restart2.cookie;
    await page.goto(restart2.launchUrl, { timeoutMs: 60000 });
    await sleep(500);
    await enterProjectTasks(page, actions, EXT.projectName);
    await sleep(3500);
    ev.check('restart2.noAgentReawakened', countOf('claude') === beforeFinal.claude && countOf('codex') === beforeFinal.codex, { before: beforeFinal, after: { claude: countOf('claude'), codex: countOf('codex') } }, beforeFinal);
    await openTaskDetail(page, TB, EXT.codex.label);
    const uiF1 = await waitUntil(async () => { const d = await readDetail(page); return d.lines.some((l) => l.includes(EXT.codex.name + '：' + TX.codexFinal2)) ? d : null; }, 20000, 'codex history visible after final restart');
    ev.check('restart2.codexReplyPersisted', uiF1.lines.some((l) => l.includes(EXT.codex.name + '：' + TX.codexFinal2)) && uiF1.lines.some((l) => l.includes('执行输出：' + TX.codexFinal1)) && uiF1.lines.some((l) => l.includes('你：' + TX.x2)), uiF1.lines, 'reply + first output + user message after restart');
    ev.check('restart2.codexNoFailureNotice', !uiF1.text.includes('唤醒失败：'), (uiF1.text.match(/唤醒失败：[^\n]*/) || [null])[0], null);
    ev.check('restart2.codexStillExternalTask', uiF1.text.includes('这个任务由 Codex 执行，没有 DSH 对话') && uiF1.text.includes('在终端接着做'), (uiF1.text.match(/这个任务由[^\n]*/) || [null])[0], 'external Codex task panel');
    await ev.shot(page, 'restart-codex-visible');
    await enterProjectTasks(page, actions, EXT.projectName);
    await openTaskDetail(page, TA, EXT.claude.label);
    const uiF2 = await waitUntil(async () => { const d = await readDetail(page); return d.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeAfterRestart)) ? d : null; }, 20000, 'claude history visible after final restart');
    ev.check('restart2.claudeReplyPersisted', uiF2.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeAfterRestart)) && uiF2.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeReply2)) && uiF2.lines.some((l) => l.includes(EXT.claude.name + '：' + TX.claudeReply1)), uiF2.lines, 'all Claude replies after restart');
    ev.check('restart2.claudeNoFailureNotice', !uiF2.text.includes('唤醒失败：'), (uiF2.text.match(/唤醒失败：[^\n]*/) || [null])[0], null);
    await ev.shot(page, 'restart-claude-final');

    const finalSnap = await serverSnapshot(auth, projectId);
    const finalA = (finalSnap.project.threads || []).find((t) => t.id === TA);
    const finalB = (finalSnap.project.threads || []).find((t) => t.id === TB);
    ev.check('final.statePersistedForBothTasks', Boolean(finalA) && Boolean(finalB) && finalA.lastTurn && finalA.lastTurn.failed === false && finalB.lastTurn && finalB.lastTurn.failed === false && finalA.runtime && finalA.runtime.externalSessionId === 'stub-claude-session-1' && finalB.runtime && finalB.runtime.externalSessionId === 'stub-codex-thread-1', { claude: finalA && { runner: finalA.runner, status: finalA.status, runtime: finalA.runtime, lastTurn: finalA.lastTurn }, codex: finalB && { runner: finalB.runner, status: finalB.status, runtime: finalB.runtime, lastTurn: finalB.lastTurn } }, 'both tasks idle, not failed, bound to their external sessions');
    ev.check('final.countsAfterRestart', countOf('claude') === 6 && countOf('codex') === 4, { claude: countOf('claude'), codex: countOf('codex') }, { claude: 6, codex: 4 });

    ev.data.codex = { taskId: TB, workerId: wx.id, cwd: x1.cwd, calls: callsOf('codex').map(recordSummary) };
    ev.data.records = readRecords().map(recordSummary);
    ev.data.summary = {
      counts: { claude: countOf('claude'), codex: countOf('codex') },
      claude: callsOf('claude').map((r) => ({ invocation: r.invocation, mode: r.mode, resume: r.resume, resumeId: r.resumeId ?? null, exit: r.exit ?? null, cwd: r.cwd })),
      codex: callsOf('codex').map((r) => ({ invocation: r.invocation, mode: r.mode, resume: r.resume, resumeId: r.resumeId ?? null, exit: r.exit ?? null, cwd: r.cwd })),
      tasks: ev.data.tasks,
      startedAt: ev.data.startedAt,
    };
    ev.data.status = 'passed';
    ev.data.finishedAt = new Date().toISOString();
    ev.save();
    return { evidence: 'evidence/external-runners.json', checksPassed: ev.data.checksPassed, checksTotal: ev.data.checksTotal, projectId, tasks: ev.data.tasks, counts: ev.data.summary.counts, screenshots: ev.data.screenshots };
  } catch (error) {
    ev.data.status = 'failed';
    ev.data.failure = String(error && error.stack ? error.stack : error).slice(0, 4000);
    try {
      ev.data.records = readRecords().map(recordSummary);
      ev.data.probe = {
        pageErrors: (page.errors || []).slice(-10),
        counts: { claude: countOf('claude'), codex: countOf('codex') },
      };
    } catch { /* probe is best effort */ }
    try { ev.save(); } catch { /* ignore */ }
    throw error;
  }
}
