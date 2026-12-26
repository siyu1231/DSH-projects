// Shared real-Web UI helpers for the verification scenarios. Ticket-specific specs are passed in by callers;
// checks, waits and evidence wording stay with the scenarios that own them.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { settleShell, gotoProjectsIndex, clickTab } from './owner-scenario.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

export function writeScript(scriptPath, script) {
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  const tmp = scriptPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(script, null, 2) + '\n');
  fs.renameSync(tmp, scriptPath);
}

export async function openProjectByName(page, name) {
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

export async function createProjectUi(page, ev, auth, actions, spec) {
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
  const before = await waitUntil(async () => {
    const snap = await serverSnapshot(auth, null);
    return ((snap.projects || []).find((p) => p.name === spec.projectName) || {}).id || null;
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
    const hit = (snap.projects || []).find((p) => p.name === spec.projectName);
    return hit ? hit.id : null;
  }, 20000, 'created project in state API');
  ev.data.projectId = id;
  ev.data.interactions.push('ui:create-project:' + spec.projectName);
  return id;
}

export async function addWorkerUi(page, actions, name, persona, spec) {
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
