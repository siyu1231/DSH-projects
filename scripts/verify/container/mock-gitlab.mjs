// Local deterministic GitLab stub for ticket #13. Runs inside the verification
// container on 127.0.0.1:4020 only. The host scenario drives it through
// /verify/mock-gitlab/control.json and observes requests.jsonl; it never talks
// to a real GitLab and stores everything under /verify.
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const MOCK_GITLAB_PORT = 4020;
const ORIGIN = `http://127.0.0.1:${MOCK_GITLAB_PORT}`;
const notFound = { status: 404, payload: { message: '404 Not Found' } };

export async function startMockGitlab({ port = MOCK_GITLAB_PORT, host = '127.0.0.1', token, root } = {}) {
  if (!token) throw new Error('GITLAB_TOKEN is required for the local mock GitLab');
  if (!root) throw new Error('mock GitLab root directory is required');
  const reposDir = path.join(root, 'repos');
  const bare = path.join(reposDir, 'sample.git');
  fs.mkdirSync(reposDir, { recursive: true });
  if (!fs.existsSync(path.join(bare, 'HEAD'))) execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' });
  const controlPath = path.join(root, 'control.json');
  const logPath = path.join(root, 'requests.jsonl');
  const notes = new Map();
  let nextNoteId = 3;
  let mr = null;
  const now = () => new Date().toISOString();
  const readControl = () => { try { return JSON.parse(fs.readFileSync(controlPath, 'utf8')) ?? {}; } catch { return {}; } };
  const log = (entry) => fs.appendFileSync(logPath, JSON.stringify({ at: now(), ...entry }) + '\n');
  const head = (branch) => { try { return execFileSync('git', ['--git-dir', bare, 'rev-parse', '--verify', `refs/heads/${branch}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; } };
  const baselineIssue = () => ({ iid: 5, title: '票据13：本地 mock GitLab 集成', state: 'opened', labels: ['integration'], web_url: `${ORIGIN}/group/sample/-/issues/5`, updated_at: '2026-12-26T00:00:00Z' });
  const issueFor = (control, iid) => iid === 5 ? { ...baselineIssue(), ...(control.issue ?? {}), iid } : null;
  const mrFor = (m, control) => m ? {
    id: 100 + m.iid, iid: m.iid, project_id: 13, title: m.title, description: m.description ?? '',
    state: control.mrState ?? m.state, sha: head(m.source_branch), source_branch: m.source_branch, target_branch: m.target_branch,
    web_url: `${ORIGIN}/group/sample/-/merge_requests/${m.iid}`, created_at: m.created_at, updated_at: control.mrUpdatedAt ?? m.updated_at, merged_at: m.merged_at ?? null,
  } : null;
  const keyOf = (target, iid) => `${target}:${iid}`;
  const notesFor = (target, iid, control) => {
    const base = target === 'issue' && iid === 5 ? [
      { id: 1, system: true, body: 'assigned to @verify-owner', author: { name: 'GitLab', username: 'gitlab' }, created_at: '2026-12-26T00:00:00Z' },
      { id: 2, body: '历史讨论：旧评论不应再次通知', author: { name: 'Reviewer', username: 'reviewer' }, created_at: '2026-12-26T00:00:01Z' },
    ] : [];
    const own = notes.get(keyOf(target, iid)) ?? [];
    const external = (Array.isArray(control.externalNotes) ? control.externalNotes : [])
      .filter((note) => note && note.target === target && Number(note.iid) === iid)
      .map((note) => ({ id: note.id, body: note.body, author: note.author ?? { name: 'External Reviewer', username: 'external-reviewer' }, created_at: note.created_at ?? note.createdAt ?? '2026-12-26T00:00:02Z', system: false }));
    return [...base, ...own, ...external].sort((a, b) => a.id - b.id).map((note) => ({ id: note.id, body: note.body, author: note.author, created_at: note.created_at, system: note.system === true }));
  };
  const route = (method, ep, search, body, control) => {
    if (method === 'GET' && ep === '/') return { status: 200, payload: { id: 13, name: 'sample', path_with_namespace: 'group/sample', default_branch: 'main', web_url: `${ORIGIN}/group/sample`, http_url_to_repo: bare, ssh_url_to_repo: bare } };
    if (ep === '/merge_requests' && method === 'GET') {
      const state = search.get('state');
      const list = mr ? [mrFor(mr, control)] : [];
      return { status: 200, payload: list.filter((item) => (!state || state === 'all' || item.state === state) && (!search.get('source_branch') || item.source_branch === search.get('source_branch')) && (!search.get('target_branch') || item.target_branch === search.get('target_branch'))) };
    }
    if (ep === '/merge_requests' && method === 'POST') {
      if (!body?.source_branch || !body?.target_branch) return { status: 400, payload: { message: 'source_branch and target_branch are required' } };
      const stamp = now();
      mr = { iid: mr ? mr.iid : 1, title: String(body.title ?? 'Merge request'), description: String(body.description ?? ''), source_branch: body.source_branch, target_branch: body.target_branch, state: 'opened', created_at: stamp, updated_at: stamp };
      return { status: 201, payload: mrFor(mr, control) };
    }
    let match = /^\/merge_requests\/(\d+)$/.exec(ep);
    if (match && mr && mr.iid === Number(match[1])) {
      if (method === 'GET') return { status: 200, payload: mrFor(mr, control) };
      if (method === 'PUT') {
        if (body?.state_event === 'close') mr.state = 'closed';
        if (body?.state_event === 'reopen') mr.state = 'opened';
        if (typeof body?.title === 'string') mr.title = body.title;
        if (typeof body?.description === 'string') mr.description = body.description;
        mr.updated_at = now();
        return { status: 200, payload: mrFor(mr, control) };
      }
    }
    match = /^\/merge_requests\/(\d+)\/merge$/.exec(ep);
    if (match && method === 'PUT' && mr && mr.iid === Number(match[1])) {
      if ((control.mrState ?? mr.state) !== 'opened') return { status: 405, payload: { message: '405 Method Not Allowed' } };
      mr.state = 'merged'; mr.merged_at = now(); mr.updated_at = mr.merged_at;
      return { status: 200, payload: mrFor(mr, control) };
    }
    match = /^\/merge_requests\/(\d+)\/notes$/.exec(ep);
    if (match) {
      const iid = Number(match[1]);
      if (!mr || mr.iid !== iid) return notFound;
      if (method === 'GET') return { status: 200, payload: notesFor('merge_request', iid, control) };
      if (method === 'POST') {
        const text = String(body?.body ?? '');
        if (!text.trim()) return { status: 400, payload: { message: 'body is missing' } };
        const note = { id: nextNoteId++, body: text, author: { name: 'Verify Owner', username: 'verify-owner' }, created_at: now(), system: false };
        notes.set(keyOf('merge_request', iid), [...(notes.get(keyOf('merge_request', iid)) ?? []), note]);
        return { status: 201, payload: note };
      }
    }
    match = /^\/issues\/(\d+)$/.exec(ep);
    if (match && method === 'GET') {
      const issue = issueFor(control, Number(match[1]));
      return issue ? { status: 200, payload: { id: 1000 + issue.iid, ...issue } } : notFound;
    }
    match = /^\/issues\/(\d+)\/notes$/.exec(ep);
    if (match) {
      const iid = Number(match[1]);
      if (!issueFor(control, iid)) return notFound;
      if (method === 'GET') return { status: 200, payload: notesFor('issue', iid, control) };
      if (method === 'POST') {
        const text = String(body?.body ?? '');
        if (!text.trim()) return { status: 400, payload: { message: 'body is missing' } };
        const note = { id: nextNoteId++, body: text, author: { name: 'Verify Owner', username: 'verify-owner' }, created_at: now(), system: false };
        notes.set(keyOf('issue', iid), [...(notes.get(keyOf('issue', iid)) ?? []), note]);
        return { status: 201, payload: note };
      }
    }
    return notFound;
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    if (raw) { try { body = JSON.parse(raw); } catch { body = null; } }
    const url = new URL(req.url, ORIGIN);
    const entry = { method: req.method, path: url.pathname, query: url.search };
    let response;
    try {
      const control = readControl();
      if (control.offline) { log({ ...entry, status: 'offline' }); req.socket.destroy(); return; }
      if (req.headers['private-token'] !== token) response = { status: 401, payload: { message: '401 Unauthorized' } };
      else if (!url.pathname.startsWith('/api/v4/projects/')) response = notFound;
      else {
        const rest = url.pathname.slice('/api/v4/projects/'.length);
        const slash = rest.indexOf('/');
        const project = decodeURIComponent(slash < 0 ? rest : rest.slice(0, slash));
        const ep = slash < 0 ? '/' : rest.slice(slash);
        response = project !== (control.project ?? 'group/sample') ? { status: 404, payload: { message: '404 Project Not Found' } } : route(req.method, ep, url.searchParams, body, control);
      }
    } catch (error) { response = { status: 500, payload: { message: String(error?.message ?? error) } }; }
    entry.status = response.status;
    if (req.method === 'POST' && /\/notes$/.test(url.pathname) && typeof body?.body === 'string') entry.body = body.body.slice(0, 300);
    log(entry);
    if (!res.writableEnded) { res.statusCode = response.status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(response.payload)); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const address = server.address();
  return { port: address.port, root, logPath, controlPath, close: () => new Promise((resolve) => { try { server.close(() => resolve()); server.closeAllConnections?.(); } catch { resolve(); } }) };
}
