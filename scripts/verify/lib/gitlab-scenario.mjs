// Ticket #13: real DSH Web task UI against an isolated local mock GitLab.
// No real GitLab, account or external network is involved: the mock lives in the same
// container at 127.0.0.1:4020 and writes its state, request log and bare repositories
// only under the per-run /verify directory.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { settleShell, gotoProjectsIndex, clickTab } from './owner-scenario.mjs';

export const GITLAB_MOCK_TOKEN = 'gitlab-local-mock-not-a-secret';
const GITLAB_BASE = 'http://127.0.0.1:4020';
const PROJECT_NAME = 'T13 GitLab 本地集成';
const TASK_TITLE = '票据13：验证 GitLab 双向同步';
const TASK_BRIEF = '使用本地 mock GitLab 验证关联 Issue、评论、状态同步与错误恢复。';
const ISSUE_TITLE = '票据13：本地 mock GitLab 集成';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callPage(page, fn, ...args) {
  return page.evaluate('(' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')');
}

async function waitUntil(check, timeoutMs, description, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await check(); if (last) return last; } catch (error) { last = String(error && error.message ? error.message : error); }
    await sleep(intervalMs);
  }
  throw new Error('timed out after ' + timeoutMs + ' ms waiting for ' + description + ' (last: ' + JSON.stringify(last) + ')');
}

function readJsonLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

class GitlabEvidence {
  constructor(evidenceDir, prefix) {
    this.evidenceDir = evidenceDir;
    this.prefix = prefix;
    this.data = {
      ticket: 13, evidence: 'gitlab-integration.json', startedAt: new Date().toISOString(),
      checks: [], phases: [], screenshots: [], actions: [], commands: [], mockRequests: 0,
      checksPassed: 0, checksTotal: 0, failed: [],
    };
    fs.mkdirSync(evidenceDir, { recursive: true });
  }
  save() {
    const checks = this.data.checks;
    this.data.checksTotal = checks.length;
    this.data.checksPassed = checks.filter((c) => c.ok).length;
    this.data.failed = checks.filter((c) => !c.ok).map((c) => c.name);
    if (!this.data.finishedAt) this.data.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(this.evidenceDir, this.data.evidence), JSON.stringify(this.data, null, 2) + '\n');
  }
  phase(name, detail) { this.data.phases.push({ name, at: new Date().toISOString(), detail }); this.save(); }
  check(name, ok, actual, expected) {
    this.data.checks.push({ name, ok: Boolean(ok), actual, expected, at: new Date().toISOString() });
    this.save();
    if (!ok) throw new Error('CHECK FAILED ' + name + ': actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
    return actual;
  }
  command(entry) { this.data.commands.push({ at: new Date().toISOString(), ...entry }); this.save(); }
  async screenshot(page, name) {
    const rel = this.prefix + '-' + name + '.png';
    const file = path.join(this.evidenceDir, rel);
    const image = await page.screenshot(file);
    const bytes = fs.existsSync(file) ? fs.statSync(file).size : (image && image.path && fs.existsSync(image.path) ? fs.statSync(image.path).size : 0);
    this.data.screenshots.push({ name, file: rel, bytes });
    this.save();
    return rel;
  }
}

function readControl(controlPath) {
  return JSON.parse(fs.readFileSync(controlPath, 'utf8'));
}

function writeControl(controlPath, control) {
  const tmp = controlPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(control, null, 2) + '\n');
  fs.renameSync(tmp, controlPath);
}

function git(repo, args) {
  const result = spawnSync('git', args, {
    cwd: repo, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Mira Verify', GIT_AUTHOR_EMAIL: 'mira@local.invalid', GIT_COMMITTER_NAME: 'Mira Verify', GIT_COMMITTER_EMAIL: 'mira@local.invalid' },
  });
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (result.stderr || result.stdout || result.error));
  return String(result.stdout || '').trim();
}

function prepareHostRepo(repo) {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Mira Verify']);
  git(repo, ['config', 'user.email', 'mira@local.invalid']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Ticket 13 local integration\n\nLocal mock GitLab verification repository.\n');
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', '初始提交：本地 mock GitLab 验证项目']);
  git(repo, ['remote', 'add', 'origin', '/verify/mock-gitlab/repos/sample.git']);
  return { head: git(repo, ['rev-parse', 'HEAD']), origin: git(repo, ['remote', 'get-url', 'origin']) };
}

function writeStubScript(scriptPath, threadId) {
  const coord = { role: 'coordinator', systemIncludes: PROJECT_NAME };
  const wake = { ...coord, lastUserIncludes: '<mira-wake' };
  const noteMarker = 'GitLab 新评论摘要：WEB13_EXTERNAL_NOTE_13';
  const issueMarker = 'GitLab 状态摘要：Issue #5 已关闭';
  const mrMarker = 'GitLab 状态摘要：MR !1 已关闭';
  const rules = [
    { id: 'gitlab-coord-read', match: { ...wake, calledToolsExclude: ['inbox_read'] }, action: { type: 'tool_call', tool: 'inbox_read', arguments: {}, chunkDelayMs: 40 } },
    { id: 'gitlab-coord-note-summary', match: { ...wake, calledTools: ['inbox_read'], calledToolsExclude: ['no_reply', 'post_message'], toolResultIncludes: ['WEB13_EXTERNAL_NOTE_13', 'gitlab_note'] }, action: { type: 'final_text', text: noteMarker, chunkDelayMs: 20 } },
    { id: 'gitlab-coord-issue-summary', match: { ...wake, calledTools: ['inbox_read'], calledToolsExclude: ['no_reply', 'post_message'], toolResultIncludes: ['gitlab_issue', '状态变为 closed'] }, action: { type: 'final_text', text: issueMarker, chunkDelayMs: 20 } },
    { id: 'gitlab-coord-mr-summary', match: { ...wake, calledTools: ['inbox_read'], calledToolsExclude: ['no_reply', 'post_message'], toolResultIncludes: ['gitlab_mr_change', '状态变为 closed'] }, action: { type: 'final_text', text: mrMarker, chunkDelayMs: 20 } },
    { id: 'gitlab-coord-noop', match: { ...wake, calledTools: ['inbox_read'], calledToolsExclude: ['no_reply'] }, action: { type: 'tool_call', tool: 'no_reply', arguments: { reason: 'digest read' }, chunkDelayMs: 20 } },
    { id: 'gitlab-coord-done', match: { ...coord, calledTools: ['no_reply'] }, action: { type: 'final_text', text: '已读', chunkDelayMs: 0 } },
    { id: 'gitlab-worker-ack', match: { role: 'worker', threadId }, action: { type: 'final_text', text: 'WEB13_WORKER_ACK', chunkDelayMs: 0 } },
  ];
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  const tmp = scriptPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ ticket: 13, generatedAt: new Date().toISOString(), rules }, null, 2) + '\n');
  fs.renameSync(tmp, scriptPath);
  return { noteMarker, issueMarker, mrMarker };
}

async function waitForRule(stubLogPath, ruleId, timeoutMs, description) {
  try {
    return await waitUntil(async () => readJsonLines(stubLogPath).find((entry) => entry.event === 'chat.completions.end' && entry.ruleId === ruleId) || null, timeoutMs, description);
  } catch (error) {
    const recent = readJsonLines(stubLogPath).slice(-10).map((entry) => [entry.event, entry.ruleId, entry.roleKind, entry.decision && entry.decision.type, entry.toolCall && entry.toolCall.name].filter(Boolean).join(':')).join(' | ');
    throw new Error(error.message + ' [stub tail: ' + recent + ']');
  }
}

async function uiState(page) {
  return callPage(page, () => {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const q = (sel) => document.querySelector(sel);
    const text = (sel) => { const el = q(sel); return el ? norm(el.innerText || el.textContent) : ''; };
    const attr = (sel, name) => { const el = q(sel); return el ? el.getAttribute(name) : null; };
    const disabled = (sel) => { const el = q(sel); return el ? Boolean(el.disabled) : null; };
    const details = q('.mp-details');
    return {
      remote: attr('[data-gitlab-remote]', 'data-gitlab-remote'), remoteText: text('[data-gitlab-remote]'),
      issueIid: attr('[data-gitlab-issue]', 'data-gitlab-issue'), issueState: attr('[data-gitlab-issue]', 'data-gitlab-issue-state'), issueText: text('[data-gitlab-issue]'),
      issueInput: q('[data-gitlab-issue-input]') ? q('[data-gitlab-issue-input]').value : null,
      issueLinkDisabled: disabled('[data-gitlab-issue-link]'),
      syncError: text('[data-gitlab-sync-error]'), syncButton: text('[data-gitlab-sync]'), syncDisabled: disabled('[data-gitlab-sync]'),
      commentInput: q('[data-gitlab-comment-input]') ? q('[data-gitlab-comment-input]').value : null,
      commentSendDisabled: disabled('[data-gitlab-comment-send]'),
      detailsExpanded: details ? Boolean(details.querySelector('.mp-details-head[aria-expanded="true"]')) : null,
      bodyText: norm(document.body.innerText).slice(0, 9000),
    };
  });
}

function snapThread(snap, projectId, threadId) {
  const project = snap.project && snap.project.id === projectId ? snap.project : null;
  return project ? project.threads.find((t) => t.id === threadId) || null : null;
}

function chatHas(snap, projectId, marker) {
  const project = snap.project && snap.project.id === projectId ? snap.project : null;
  return Boolean(project && project.chat.some((m) => String(m && m.text || '').includes(marker)));
}

export async function runGitlabScenario(page, options) {
  const { evidenceDir, origin, cookie, runDir, scriptPath, stubLogPath, prefix = 'gitlab' } = options;
  const ev = new GitlabEvidence(evidenceDir, prefix);
  const actions = [];
  const mockRoot = path.join(runDir, 'mock-gitlab');
  const controlPath = path.join(mockRoot, 'control.json');
  const requestLog = path.join(mockRoot, 'requests.jsonl');
  const bare = path.join(mockRoot, 'repos', 'sample.git');
  const hostRepo = path.join(runDir, 't13-repo');
  const summary = { note: 'GitLab 新评论摘要：WEB13_EXTERNAL_NOTE_13', issue: 'GitLab 状态摘要：Issue #5 已关闭', mr: 'GitLab 状态摘要：MR !1 已关闭' };

  const api = async (pathname, init = {}) => {
    const response = await fetch(origin + pathname, { ...init, headers: { accept: 'application/json', cookie, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers || {}) }, signal: AbortSignal.timeout(30000) });
    const raw = await response.text();
    let parsed = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
    if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + pathname + ': ' + (parsed && parsed.error || raw.slice(0, 300)));
    return parsed;
  };
  const action = (body) => api('/api/mira-projects/action', { method: 'POST', body: JSON.stringify(body) });
  const getState = (projectId) => api('/api/mira-projects/state' + (projectId ? '?project=' + encodeURIComponent(projectId) : ''));
  const threadNow = async (projectId, threadId) => snapThread(await getState(projectId), projectId, threadId);
  const clickSync = async () => {
    await waitUntil(async () => { const ui = await uiState(page); return ui.syncDisabled === false; }, 30000, 'GitLab sync button to become enabled');
    await page.click('[data-gitlab-sync]');
    actions.push('ui:click:同步 GitLab');
  };
  // The index holds projects from earlier lane steps too, so click this ticket's row by its exact visible name.
  const openOurProject = async () => {
    const point = await callPage(page, (wanted) => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const rows = Array.from(document.querySelectorAll('.mp4-index .mp4-prow')).filter(vis);
      const row = rows.find((r) => { const n = r.querySelector('.mp4-prow-name'); return (n ? String(n.innerText || '').trim() : String(r.innerText || '').trim()) === wanted; });
      if (!row) return null;
      row.scrollIntoView({ block: 'center' });
      const r = row.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, PROJECT_NAME);
    if (!point) throw new Error('project row not found: ' + PROJECT_NAME);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
    actions.push('ui:click:project-row:' + PROJECT_NAME);
    await page.waitFor("Boolean(document.querySelector('.mp4-tabpane') || document.querySelector('.mp4-frame'))", { timeoutMs: 30000, intervalMs: 200, description: 'our project opens after clicking its row' });
    await sleep(700);
  };
  const reopenTask = async (taskId) => {
    await page.reload({ timeoutMs: 45000 });
    await sleep(350);
    await settleShell(page, actions);
    await gotoProjectsIndex(page, actions);
    await openOurProject();
    await clickTab(page, '项目任务', actions);
    const selector = '.mp4-trow[data-task-id="' + taskId + '"] button.mp4-row';
    await waitUntil(async () => callPage(page, (target) => Boolean(document.querySelector(target)), selector), 30000, 'our task row in 项目任务');
    await page.click(selector);
    actions.push('ui:click:task-row');
    await clickTab(page, '任务详情', actions);
    await page.waitFor("Boolean(document.querySelector('.mp-details'))", { timeoutMs: 45000, intervalMs: 250, description: 'task details in the task dock' });
    let ui = await uiState(page);
    if (!ui.detailsExpanded) { await page.click('.mp-details-head'); await sleep(250); ui = await uiState(page); }
    return ui;
  };

  try {
    ev.check('mock bare repository is available under the per-run /verify directory', fs.existsSync(path.join(bare, 'HEAD')), bare, 'existing bare repo HEAD');
    ev.check('host repository path stays inside this run directory', path.resolve(hostRepo).startsWith(path.resolve(runDir) + path.sep), path.resolve(hostRepo), 'under ' + path.resolve(runDir));
    const initialControl = { project: 'group/sample', offline: false, externalNotes: [] };
    writeControl(controlPath, initialControl);
    let control = initialControl;
    const repo = prepareHostRepo(hostRepo);
    ev.command({ tool: 'host git', purpose: 'prepare a real committed worktree source repository', head: repo.head, origin: repo.origin });
    ev.check('host fixture repository has an initial commit and the container-local bare remote', /^[0-9a-f]{40}$/.test(repo.head) && repo.origin === '/verify/mock-gitlab/repos/sample.git', { head: repo.head, origin: repo.origin }, '40-hex commit and /verify/mock-gitlab/repos/sample.git');
    ev.phase('fixture', 'local mock GitLab and host repo ready');

    await settleShell(page, actions);
    await gotoProjectsIndex(page, actions);
    await sleep(600);
    await page.click('.mp4-index-head button');
    await page.waitFor("Boolean(document.querySelector('.mp4-index form.mp-create input[placeholder]'))", { timeoutMs: 15000, intervalMs: 200, description: 'new project form in the real Web UI' });
    await page.fill('.mp4-index form.mp-create input[placeholder]', PROJECT_NAME);
    await page.fill('.mp4-index form.mp-create textarea', '验证票据 13 的本地 mock GitLab 集成');
    await page.fill('.mp4-index form.mp-create input[placeholder*="~/Projects"]', '/verify/t13-repo');
    await page.clickNamed('交付时在 GitLab 提合并请求，验收后合并', { selector: 'label.mp-create-check', contains: true, timeoutMs: 8000 });
    actions.push('ui:click:enable GitLab delivery');
    await page.waitFor("document.querySelectorAll('.mp-gitlab-setup input').length === 4", { timeoutMs: 10000, intervalMs: 160, description: 'four GitLab configuration inputs' });
    const glValues = [GITLAB_BASE, 'group/sample', 'main', 'GITLAB_TOKEN'];
    for (let i = 0; i < glValues.length; i += 1) {
      await page.evaluate('(() => { const el = document.querySelectorAll(".mp-gitlab-setup input")[' + i + ']; el.focus(); el.select(); return true; })()');
      await page.send('Input.insertText', { text: glValues[i] });
    }
    const formFields = await callPage(page, () => ({ gitlab: Array.from(document.querySelectorAll('.mp-gitlab-setup input')).map((el) => el.value), others: Array.from(document.querySelectorAll('.mp-create-check input')).map((el) => ({ checked: el.checked, disabled: el.disabled })) }));
    ev.check('project form accepts the existing GitLab configuration fields', JSON.stringify(formFields.gitlab) === JSON.stringify(glValues), formFields.gitlab, glValues);
    await ev.screenshot(page, 'config-fields');
    await page.clickText('创建项目', { timeoutMs: 8000 });
    actions.push('ui:click:创建项目');
    const created = await waitUntil(async () => {
      const snap = await getState();
      return (snap.projects || []).find((p) => p.name === PROJECT_NAME) || null;
    }, 60000, 'project created through the Web form');
    const projectId = created.id;
    const configured = await waitUntil(async () => {
      const snap = await getState(projectId);
      const p = snap.project && snap.project.id === projectId ? snap.project : null;
      return p && p.gitlab && p.gitlab.url === GITLAB_BASE ? p : null;
    }, 30000, 'stored GitLab configuration projected in project state');
    ev.check('GitLab settings persist from the real project creation entry', configured.gitlab.url === GITLAB_BASE && configured.gitlab.project === 'group/sample' && configured.gitlab.targetBranch === 'main' && configured.gitlab.tokenEnv === 'GITLAB_TOKEN', configured.gitlab, { url: GITLAB_BASE, project: 'group/sample', targetBranch: 'main', tokenEnv: 'GITLAB_TOKEN' });
    ev.phase('config', { projectId });

    const stub = writeStubScript(scriptPath, '__pending__');
    const opened = await action({ op: 'openThread', projectId, title: TASK_TITLE, brief: TASK_BRIEF });
    const threadId = opened.threadId;
    ev.check('owner task created through the product API', typeof threadId === 'string' && /^t_[0-9a-f]+$/.test(threadId), threadId, 't_<hex>');
    writeStubScript(scriptPath, threadId);
    const posted = await action({ op: 'post', projectId, threadId, text: '请完成这份本地集成示例并交付，便于验证 GitLab 状态同步。', typed: '请完成这份本地集成示例并交付，便于验证 GitLab 状态同步。' });
    ev.check('task post wakes the real worker session', Boolean(posted && posted.messageId), posted, '{ messageId }');
    const ready = await waitUntil(async () => {
      const t = await threadNow(projectId, threadId);
      return t && t.workspace && t.workspace.status === 'ready' ? t : null;
    }, 180000, 'real worker worktree ready');
    await waitForRule(stubLogPath, 'gitlab-worker-ack', 120000, 'worker stub completion of the initial task turn');
    ev.check('worker produced a bound DSH session and ready isolated worktree', Boolean(ready.sessionId) && ready.workspace.status === 'ready', { sessionId: ready.sessionId, workspace: ready.workspace && ready.workspace.status, state: ready.state }, 'bound session + ready workspace');
    await action({ op: 'updateThread', projectId, threadId, state: 'review_ready' });
    const published = await waitUntil(async () => {
      const t = await threadNow(projectId, threadId);
      if (t && t.gitlab && t.gitlab.status === 'publish_error') throw new Error('GitLab publish failed: ' + t.gitlab.error);
      return t && t.gitlab && t.gitlab.status === 'ready' && t.gitlab.remote ? t : null;
    }, 90000, 'MR published from the real task worktree to local mock GitLab');
    ev.check('task records the published MR read back from mock GitLab', published.gitlab.status === 'ready' && published.gitlab.remote.iid === 1 && published.gitlab.remote.state === 'opened' && Boolean(published.gitlab.url) && published.gitlab.url.startsWith(GITLAB_BASE + '/'), { status: published.gitlab.status, iid: published.gitlab.remote.iid, state: published.gitlab.remote.state, url: published.gitlab.url, sha: published.gitlab.sha }, { status: 'ready', iid: 1, state: 'opened', url: GITLAB_BASE + '/...' });
    await sleep(400);
    let requests = readJsonLines(requestLog);
    const mrPost = requests.find((r) => r.method === 'POST' && /\/merge_requests$/.test(r.path));
    ev.check('mock GitLab observed the authenticated MR creation request', Boolean(mrPost) && mrPost.status === 201, mrPost || null, 'POST /merge_requests -> 201');
    ev.check('no mock GitLab request was rejected as unauthorized', requests.every((r) => r.status !== 401), { requests: requests.length, unauthenticated: requests.filter((r) => r.status === 401).length }, { unauthenticated: 0 });
    ev.phase('publish', { iid: 1, sha: published.gitlab.sha });

    let ui = await reopenTask(threadId);
    await waitUntil(async () => { ui = await uiState(page); return ui.remote === 'opened'; }, 30000, 'MR status rendered on the refreshed task page');
    ev.check('refreshed task page shows the MR read-back state and commit', ui.remote === 'opened' && ui.remoteText.includes('GitLab 上 MR：打开') && ui.remoteText.includes(String(published.gitlab.sha).slice(0, 8)), ui.remoteText, 'GitLab 上 MR：打开 … ' + String(published.gitlab.sha).slice(0, 8));
    ev.check('unlinked task offers the real Issue association control', ui.issueIid === null && ui.issueInput === '' && ui.issueLinkDisabled === true, { issueIid: ui.issueIid, issueInput: ui.issueInput, linkDisabled: ui.issueLinkDisabled }, { issueIid: null, issueInput: '', linkDisabled: true });
    await ev.screenshot(page, 'mr-ready');

    await page.fill('[data-gitlab-issue-input]', '5');
    await waitUntil(async () => { ui = await uiState(page); return ui.issueLinkDisabled === false; }, 10000, 'Issue link button enabled after typing #5');
    await page.click('[data-gitlab-issue-link]');
    actions.push('ui:click:关联 Issue');
    const linked = await waitUntil(async () => { const t = await threadNow(projectId, threadId); return t && t.gitlab && t.gitlab.issue && t.gitlab.issue.iid === 5 ? t : null; }, 30000, 'Issue #5 linked and read back into the task');
    ev.check('linked Issue state and labels are stored on the task', linked.gitlab.issue.state === 'opened' && linked.gitlab.issue.title === ISSUE_TITLE && linked.gitlab.issue.labels.includes('integration'), { iid: linked.gitlab.issue.iid, state: linked.gitlab.issue.state, title: linked.gitlab.issue.title, labels: linked.gitlab.issue.labels }, { iid: 5, state: 'opened', title: ISSUE_TITLE, labels: ['integration'] });
    requests = readJsonLines(requestLog);
    ev.check('mock GitLab observed Issue #5 and its notes read for the baseline cursor', requests.some((r) => r.method === 'GET' && /\/issues\/5$/.test(r.path) && r.status === 200) && requests.some((r) => r.method === 'GET' && /\/issues\/5\/notes$/.test(r.path) && r.status === 200), requests.filter((r) => /\/issues\/5/.test(r.path)).map((r) => ({ method: r.method, path: r.path, status: r.status })), 'GET /issues/5 and /issues/5/notes -> 200');
    await waitUntil(async () => { ui = await uiState(page); return ui.issueIid === '5'; }, 20000, 'linked Issue displayed in task UI');
    ev.check('task UI shows Issue number, opened state, title and labels', ui.issueState === 'opened' && ui.issueText.includes('Issue #5') && ui.issueText.includes(ISSUE_TITLE) && ui.issueText.includes('打开') && ui.issueText.includes('integration'), ui.issueText, 'Issue #5 … 打开 … integration');
    await ev.screenshot(page, 'issue-linked');

    const ownComment = 'WEB13_TASK_COMMENT_13';
    await page.fill('[data-gitlab-comment-input]', ownComment);
    await waitUntil(async () => { ui = await uiState(page); return ui.commentSendDisabled === false; }, 10000, 'GitLab comment button enabled after typing');
    await page.click('[data-gitlab-comment-send]');
    actions.push('ui:click:发表 GitLab 评论');
    const commented = await waitUntil(async () => { const t = await threadNow(projectId, threadId); return t && t.gitlab && t.gitlab.notes && t.gitlab.notes['issue:5'] >= 3 && t.timeline.some((e) => e.text && e.text.includes(ownComment)) ? t : null; }, 30000, 'own GitLab comment posted and recorded on the task');
    requests = readJsonLines(requestLog);
    const notePost = requests.find((r) => r.method === 'POST' && /\/issues\/5\/notes$/.test(r.path));
    ev.check('task comment action reached mock GitLab as an authenticated Issue note', Boolean(notePost) && notePost.status === 201 && notePost.body === ownComment, notePost || null, { method: 'POST', path: /\/issues\/5\/notes$/, status: 201, body: ownComment });
    ev.check('posted comment is recorded in the task timeline', commented.timeline.some((e) => String(e.text || '').includes('你评论了 GitLab Issue #5：' + ownComment)), commented.timeline.map((e) => e.text).filter((t) => t && t.includes(ownComment)), 'timeline includes 你评论了 GitLab Issue #5：' + ownComment);
    await waitUntil(async () => { ui = await uiState(page); return ui.commentInput === '' && ui.bodyText.includes('你评论了 GitLab Issue #5：' + ownComment); }, 20000, 'posted comment visible in refreshed task UI with cleared editor');
    ev.check('comment editor clears after a successful task-side post', ui.commentInput === '', { commentInput: ui.commentInput }, '');
    await ev.screenshot(page, 'comment-posted');
    ev.phase('link-and-comment', { issueIid: 5, ownComment });

    control = { ...control, externalNotes: [{ id: 130, target: 'issue', iid: 5, body: 'WEB13_EXTERNAL_NOTE_13', author: { name: 'External Reviewer', username: 'external-reviewer' }, created_at: '2026-12-26T00:10:00Z' }] };
    writeControl(controlPath, control);
    await clickSync();
    const noted = await waitUntil(async () => { const t = await threadNow(projectId, threadId); return t && t.gitlab && t.gitlab.notes && t.gitlab.notes['issue:5'] >= 130 ? t : null; }, 30000, 'external Issue note ingested during sync');
    await waitForRule(stubLogPath, 'gitlab-coord-note-summary', 90000, 'coordinator digest of the external GitLab comment');
    const noteDigested = await waitUntil(async () => { const snap = await getState(projectId); return chatHas(snap, projectId, summary.note) ? snap : null; }, 30000, 'comment summary written to the project conversation');
    ev.check('external note is stored as task commentary and triggers a coordinator summary', noted.timeline.some((e) => String(e.text || '').includes('GitLab 评论（External Reviewer）：WEB13_EXTERNAL_NOTE_13')) && chatHas(noteDigested, projectId, summary.note), { timeline: noted.timeline.map((e) => e.text).filter((t) => t && t.includes('WEB13_EXTERNAL_NOTE')), summary: summary.note }, 'timeline note + coordinator summary in chat');
    const noteWake = readJsonLines(stubLogPath).find((e) => e.event === 'chat.completions' && e.ruleId === 'gitlab-coord-read' && e.prompt && e.prompt.wakeReason === 'gitlab');
    ev.check('coordinator woke directly from the GitLab inbound event, not from a user message or a task digest', Boolean(noteWake), noteWake ? { roleKind: noteWake.prompt.roleKind, wakeReason: noteWake.prompt.wakeReason } : null, { roleKind: 'coordinator', wakeReason: 'gitlab' });
    ev.check('own note was not fed back as an external comment', !noted.timeline.some((e) => e.type === 'gitlab.note.received' && e.note && e.note.id === 3), noted.timeline.filter((e) => e.type && e.type.startsWith('gitlab.note')).map((e) => ({ type: e.type, id: e.note && e.note.id })), 'only external note id 130 received');
    ev.phase('external-comment', { noteId: 130 });
    await ev.screenshot(page, 'external-note-synced');

    control = { ...control, issue: { state: 'closed', labels: ['integration', 'verified'], updated_at: '2026-12-26T00:11:00Z' } };
    writeControl(controlPath, control);
    await clickSync();
    const issueClosed = await waitUntil(async () => { const t = await threadNow(projectId, threadId); return t && t.gitlab && t.gitlab.issue && t.gitlab.issue.state === 'closed' ? t : null; }, 30000, 'Issue closed state synced back to the task');
    await waitForRule(stubLogPath, 'gitlab-coord-issue-summary', 90000, 'coordinator digest of the GitLab Issue state change');
    await waitUntil(async () => chatHas(await getState(projectId), projectId, summary.issue), 30000, 'Issue status summary written to the project conversation');
    ev.check('Issue closure updates task read-back and UI without changing task acceptance', issueClosed.gitlab.issue.state === 'closed' && issueClosed.gitlab.issue.labels.includes('verified') && issueClosed.state === 'review_ready' && issueClosed.gitlab.remote.state === 'opened', { issue: issueClosed.gitlab.issue, taskState: issueClosed.state, mrState: issueClosed.gitlab.remote.state }, { issueState: 'closed', labelsIncludes: 'verified', taskState: 'review_ready', mrState: 'opened' });
    await waitUntil(async () => { ui = await uiState(page); return ui.issueState === 'closed' && ui.issueText.includes('已关闭'); }, 20000, 'refreshed live task UI shows the closed Issue state');
    ev.check('UI presents the changed Issue state and updated labels from the mock', ui.issueText.includes('Issue #5') && ui.issueText.includes('已关闭') && ui.issueText.includes('verified'), ui.issueText, 'Issue #5 … 已关闭 … verified');
    await ev.screenshot(page, 'issue-closed');
    ev.phase('issue-state-change', { issueState: 'closed' });

    control = { ...control, mrState: 'closed', mrUpdatedAt: '2026-12-26T00:12:00Z' };
    writeControl(controlPath, control);
    await clickSync();
    const mrClosed = await waitUntil(async () => { const t = await threadNow(projectId, threadId); return t && t.gitlab && t.gitlab.remote && t.gitlab.remote.state === 'closed' ? t : null; }, 30000, 'MR closed state synced back to the task');
    await waitForRule(stubLogPath, 'gitlab-coord-mr-summary', 90000, 'coordinator digest of the GitLab MR state change');
    await waitUntil(async () => chatHas(await getState(projectId), projectId, summary.mr), 30000, 'MR status summary written to the project conversation');
    ev.check('external MR closure only updates GitLab read-back; task stays ready for human acceptance', mrClosed.gitlab.remote.state === 'closed' && mrClosed.gitlab.status === 'ready' && mrClosed.state === 'review_ready' && mrClosed.resolved !== true, { remoteState: mrClosed.gitlab.remote.state, status: mrClosed.gitlab.status, taskState: mrClosed.state, resolved: mrClosed.resolved }, { remoteState: 'closed', status: 'ready', taskState: 'review_ready', resolved: false });
    await waitUntil(async () => { ui = await uiState(page); return ui.remote === 'closed' && ui.remoteText.includes('GitLab 上 MR：已关闭'); }, 20000, 'live task UI shows the changed MR state');
    ev.check('task timeline records both external GitLab state transitions', mrClosed.timeline.some((e) => String(e.text || '').includes('GitLab Issue #5 状态变为「已关闭」')) && mrClosed.timeline.some((e) => String(e.text || '').includes('GitLab MR !1 状态变为「已关闭」')), mrClosed.timeline.map((e) => e.text).filter((t) => t && t.includes('状态变为')), ['Issue closed', 'MR closed']);
    await ev.screenshot(page, 'mr-closed');
    ev.phase('mr-state-change', { mrState: 'closed' });

    const beforeOffline = mrClosed.gitlab.notes['issue:5'];
    control = { ...control, offline: true };
    writeControl(controlPath, control);
    await clickSync();
    const failed = await waitUntil(async () => { const t = await threadNow(projectId, threadId); return t && t.gitlab && t.gitlab.sync && t.gitlab.sync.error ? t : null; }, 30000, 'visible GitLab sync error recorded on the task');
    ev.check('unreachable local mock GitLab yields a clear Chinese sync error', typeof failed.gitlab.sync.error === 'string' && failed.gitlab.sync.error.includes('GitLab 不可达'), failed.gitlab.sync, 'GitLab 不可达（http://127.0.0.1:4020）：…');
    ev.check('failed sync leaves task and last GitLab read-back untouched (no intermediate state)', failed.gitlab.status === 'ready' && failed.gitlab.remote.state === 'closed' && failed.gitlab.issue.state === 'closed' && failed.state === 'review_ready', { gitlabStatus: failed.gitlab.status, remoteState: failed.gitlab.remote.state, issueState: failed.gitlab.issue.state, taskState: failed.state }, { gitlabStatus: 'ready', remoteState: 'closed', issueState: 'closed', taskState: 'review_ready' });
    await waitUntil(async () => { ui = await uiState(page); return ui.syncError.includes('GitLab 同步失败') && ui.syncError.includes('GitLab 不可达'); }, 20000, 'clear GitLab sync failure shown on the task page');
    ev.check('task UI shows the unreachable error and offers retry, not a stuck progress label', ui.syncError.includes('GitLab 同步失败') && ui.syncError.includes('GitLab 不可达') && ui.syncButton === '重试同步' && ui.syncDisabled === false, { error: ui.syncError, button: ui.syncButton, disabled: ui.syncDisabled }, { error: 'GitLab 同步失败：GitLab 不可达…', button: '重试同步', disabled: false });
    await sleep(250);
    requests = readJsonLines(requestLog);
    ev.check('mock GitLab observed the failed offline sync attempt', requests.some((r) => r.status === 'offline'), requests.filter((r) => r.status === 'offline').slice(-3).map((r) => ({ method: r.method, path: r.path, status: r.status })), 'request logged with status offline');
    await ev.screenshot(page, 'sync-error');
    ev.phase('sync-error', failed.gitlab.sync);

    control = { ...control, offline: false };
    writeControl(controlPath, control);
    await clickSync();
    const recovered = await waitUntil(async () => { const t = await threadNow(projectId, threadId); return t && t.gitlab && !(t.gitlab.sync && t.gitlab.sync.error) && t.timeline.some((e) => e.text === 'GitLab 同步已恢复') ? t : null; }, 30000, 'sync retry succeeds and clears the visible error');
    ev.check('after recovery, retry clears the error, keeps read-back and records recovery', recovered.gitlab.status === 'ready' && recovered.gitlab.remote.state === 'closed' && recovered.gitlab.issue.state === 'closed' && recovered.gitlab.notes['issue:5'] === beforeOffline && recovered.gitlab.sync === null, { gitlabStatus: recovered.gitlab.status, remoteState: recovered.gitlab.remote.state, issueState: recovered.gitlab.issue.state, notes: recovered.gitlab.notes['issue:5'], sync: recovered.gitlab.sync }, { gitlabStatus: 'ready', remoteState: 'closed', issueState: 'closed', notes: beforeOffline, sync: null });
    await waitUntil(async () => { ui = await uiState(page); return !ui.syncError && ui.syncButton === '同步 GitLab'; }, 20000, 'live task UI clears the error and restores the sync button');
    ev.check('task UI removes the error and restores normal sync after retry', ui.syncError === '' && ui.syncButton === '同步 GitLab', { error: ui.syncError, button: ui.syncButton }, { error: '', button: '同步 GitLab' });
    await ev.screenshot(page, 'recovered');
    ev.phase('recovered', { retry: 'succeeded' });

    const finalThread = await threadNow(projectId, threadId);
    const finalSnap = await getState(projectId);
    const chatText = finalSnap.project.chat.map((m) => String(m && m.text || '')).join('\n');
    ev.check('summary notifications persist in the project conversation', [summary.note, summary.issue, summary.mr].every((marker) => chatText.includes(marker)), [summary.note, summary.issue, summary.mr].map((marker) => ({ marker, persisted: chatText.includes(marker) })), 'all three coordinator summaries persisted');
    ev.check('task timeline retains link, comments and both status changes for reload', Array.isArray(finalThread.timeline) && finalThread.timeline.some((e) => String(e.text || '').includes('关联了 GitLab Issue #5')) && finalThread.timeline.some((e) => String(e.text || '').includes('GitLab 评论（External Reviewer）')) && finalThread.timeline.some((e) => String(e.text || '').includes('GitLab MR !1 状态变为「已关闭」')), finalThread.timeline.map((e) => e.text).filter((t) => t && (t.includes('Issue #5') || t.includes('GitLab 评论') || t.includes('GitLab MR'))).slice(-12), 'link, comments, statuses present');

    // Reload to the project conversation to observe persisted coordinator summaries in the Web UI, not only via the API.
    await page.reload({ timeoutMs: 45000 });
    await sleep(350);
    await settleShell(page, actions);
    await gotoProjectsIndex(page, actions);
    await openOurProject();
    await waitUntil(async () => callPage(page, (markers) => { const text = String(document.body.innerText || ''); return markers.every((m) => text.includes(m)); }, [summary.note, summary.issue, summary.mr]), 30000, 'persisted coordinator summaries visible after Web refresh');
    const finalUi = await uiState(page);
    ev.check('Web UI shows all coordinator GitLab summaries after refresh', [summary.note, summary.issue, summary.mr].every((marker) => finalUi.bodyText.includes(marker)), [summary.note, summary.issue, summary.mr].map((marker) => ({ marker, visible: finalUi.bodyText.includes(marker) })), 'three summaries visible in project conversation');
    await ev.screenshot(page, 'summaries-visible');

    const finalRequests = readJsonLines(requestLog);
    const actualCalls = finalRequests.map((r) => ({ method: r.method, path: r.path, status: r.status }));
    ev.data.mockRequests = finalRequests.length;
    ev.data.mockCalls = actualCalls;
    ev.check('mock GitLab observed task-side MR/Issue/notes calls and both directions of sync', actualCalls.some((r) => r.method === 'POST' && /\/merge_requests$/.test(r.path) && r.status === 201) && actualCalls.some((r) => r.method === 'POST' && /\/notes$/.test(r.path) && r.status === 201) && actualCalls.some((r) => r.method === 'GET' && /\/issues\/5$/.test(r.path) && r.status === 200) && actualCalls.some((r) => r.method === 'GET' && /\/merge_requests\/1$/.test(r.path) && r.status === 200), actualCalls.filter((r) => r.method === 'POST' || r.status === 'offline' || r.status === 200).slice(-24), 'authenticated MR creation, note POST, MR/Issue GETs, offline attempt');
    ev.check('all GitLab interactions stayed on the same-project local mock endpoints', finalRequests.every((r) => typeof r.path === 'string' && r.path.startsWith('/api/v4/projects/') && (r.path.includes(encodeURIComponent('group/sample')) || r.path.includes('group/sample'))), [...new Set(finalRequests.map((r) => r.path.split('/')[4]))], 'group%2Fsample');
    ev.data.product = { projectId, threadId, mrIid: published.gitlab.remote.iid, issueIid: 5, sha: published.gitlab.sha, csrfCookie: 'session cookie supplied by verify harness (not recorded)' };
    ev.phase('summaries-visible', { summaries: 3 });
    ev.save();
    return { evidence: 'gitlab-integration.json', checksPassed: ev.data.checksPassed, checksTotal: ev.data.checksTotal, screenshots: ev.data.screenshots.map((s) => s.file), projectId, taskId: threadId };
  } catch (error) {
    ev.data.failure = String(error && error.stack ? error.stack : error);
    try { ev.data.mockRequests = readJsonLines(requestLog).length; ev.data.mockCalls = readJsonLines(requestLog).slice(-30).map((r) => ({ method: r.method, path: r.path, status: r.status })); } catch {}
    ev.save();
    throw error;
  }
}
