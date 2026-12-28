// Ticket #5 project conversation in the real, isolated Web UI: real typing/Enter,
// native streaming + tool cards, persisted project chat, refresh and Web restart continuity.
import fs from 'node:fs';
import path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { OWNER, settleShell, gotoProjectsIndex, openProjectRow } from './owner-scenario.mjs';

export const CHAT = {
  messageBefore: '请协调者查看项目线程并回复。',
  messageAfterRestart: '重启后继续：再看看项目线程。',
  finalReply: 'MIRA_CHAT_TOOL_OK',
  toolName: 'list_threads',
  toolArgs: '{"state":"all"}',
  toolResultNeedle: '实现登录页',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const roundTrip = (value) => JSON.parse(JSON.stringify(value));
const callPage = (page, fn, ...args) => page.evaluate('(' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')');

function inChatState(sessionId, toolName) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const streaming = (el) => el.hasAttribute('data-streaming') && el.getAttribute('data-streaming') !== 'false';
  const contents = Array.from(document.querySelectorAll('[data-conversation-content][data-conversation-session]')).filter(vis);
  const content = contents.find((el) => el.getAttribute('data-conversation-session') === sessionId) || null;
  const scope = content || document;
  const nodes = content ? Array.from(content.querySelectorAll('[data-chat-node-key]')).map((el) => ({ key: el.getAttribute('data-chat-node-key'), kind: el.getAttribute('data-chat-flow-kind'), turn: el.getAttribute('data-chat-turn'), text: norm(el.innerText).slice(0, 1500), streaming: streaming(el) || Array.from(el.querySelectorAll('[data-streaming]')).some(streaming) })) : [];
  const cards = Array.from(scope.querySelectorAll('[data-tool]')).filter(vis).map((el) => ({ tool: el.getAttribute('data-tool'), state: el.getAttribute('data-state'), text: norm(el.innerText).slice(0, 4000), callId: el.closest('[data-chat-call-id]')?.getAttribute('data-chat-call-id') || el.getAttribute('data-chat-call-id') || null }));
  const composerRegions = Array.from(document.querySelectorAll('[data-conversation-region="composer"]')).filter(vis);
  const composerEl = composerRegions.map((el) => Array.from(el.querySelectorAll('[data-composer-input], [contenteditable="true"]')).filter(vis)[0] || null).find(Boolean) || null;
  const composer = composerEl ? { found: true, text: String(composerEl.innerText || '').replace(/\u200b/g, '').trim(), rect: (() => { const r = composerEl.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }; })() } : { found: false, text: '', rect: null };
  const buttons = Array.from(document.querySelectorAll('button')).filter(vis).map((el) => ({ label: norm(el.getAttribute('aria-label') || el.innerText), disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true' })).filter((b) => b.label).slice(0, 100);
  return { href: location.href.replace(/token=[^&#]+/, 'token=<redacted>'), conversationRoots: Array.from(document.querySelectorAll('[data-conversation-content]')).map((el) => ({ session: el.getAttribute('data-conversation-session'), region: el.getAttribute('data-conversation-region'), visible: vis(el) })), composerShape: composerRegions.map((el) => ({ visible: vis(el), editables: Array.from(el.querySelectorAll('[contenteditable]')).map((e) => ({ value: e.getAttribute('contenteditable'), visible: vis(e), aria: e.getAttribute('aria-label') })), buttons: Array.from(el.querySelectorAll('button')).map((b) => ({ label: norm(b.getAttribute('aria-label') || b.innerText), disabled: Boolean(b.disabled) || b.getAttribute('aria-disabled') === 'true' })) })), draggable: document.querySelectorAll('[draggable="true"]').length, contents: contents.map((el) => el.getAttribute('data-conversation-session')), sessionId: content ? content.getAttribute('data-conversation-session') : null, foldButtons: content ? Array.from(content.querySelectorAll('button[data-turn-process]')).filter(vis).map((el) => ({ turn: el.getAttribute('data-turn-process'), expanded: el.getAttribute('aria-expanded'), open: el.hasAttribute('data-open'), text: norm(el.innerText) })) : [], nodes, rawText: content ? content.innerText : '', streamingMarkers: content ? Array.from(content.querySelectorAll('[data-streaming]')).filter(streaming).length : 0, cards, composer, buttons, hasToolCard: cards.some((c) => c.tool === toolName) };
}

export async function chatState(page, sessionId, toolName) { return roundTrip(await callPage(page, inChatState, sessionId, toolName)); }

export async function waitUntil(check, timeoutMs, description, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await check(); if (last) return last; } catch (error) { last = String(error && error.message ? error.message : error); }
    await sleep(intervalMs);
  }
  throw new Error('timed out after ' + timeoutMs + ' ms waiting for ' + description + ' (last: ' + JSON.stringify(last) + ')');
}

async function serverSnapshot(options, projectId) {
  const url = options.origin + '/api/mira-projects/state' + (projectId ? '?project=' + encodeURIComponent(projectId) : '');
  const response = await fetch(url, { headers: { accept: 'application/json', cookie: options.cookie }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('state API ' + url.split('?')[0] + ' returned HTTP ' + response.status);
  return response.json();
}

function pickChat(snapshot) {
  return (snapshot.project?.chat || []).map((m) => ({ seq: m.seq, at: m.at ?? null, trust: m.trust ?? null, kind: m.author?.kind ?? null, author: m.author?.id ?? null, text: m.text ?? '', native: m.native === true, threadId: m.threadId ?? null }));
}

function uiDigest(state) {
  // DSH 0.3 renders a persisted tool-call flow row empty and mounts the plugin's tool view beside it, while the
  // live row wraps the view: compare flow order/kinds here and let rawText + cards carry the visible content.
  return { sessionId: state.sessionId, nodes: state.nodes.map((n) => ({ kind: n.kind, text: n.kind === 'tool-call' ? '' : n.text })), rawText: state.rawText.replace(/\s+/g, ' ').trim(), cards: state.cards.map((c) => ({ tool: c.tool, state: c.state, text: c.text })) };
}

// After the turn's visible end state arrives, DSH still fills the folded turn's summary/usage rows for a moment.
// Wait until the whole visible conversation stops changing before snapshotting it for the reload comparison.
export async function waitQuiescent(page, sid, toolName, quietMs = 1800, timeoutMs = 30000) {
  const started = Date.now();
  let prev = null;
  let since = Date.now();
  while (Date.now() - started < timeoutMs) {
    const s = await chatState(page, sid, toolName);
    const sig = JSON.stringify([s.rawText, s.nodes.map((n) => [n.kind, n.text]), s.cards.map((c) => [c.tool, c.state, c.text]), s.streamingMarkers]);
    if (sig !== prev) { prev = sig; since = Date.now(); }
    else if (Date.now() - since >= quietMs) return s;
    await sleep(120);
  }
  return chatState(page, sid, toolName);
}

// DSH 0.3 folds a completed turn's work twice: the turn itself collapses behind `button[data-turn-process]`
// ("已完成，用时 N秒"), and its tool steps sit in a collapsed process group `button[data-process-activity]`
// ("已调用工具"). A user clicks both folds to see tool cards again; do the same with real CDP mouse input.
export async function clickLastFold(page, sid, selector) {
  const point = await page.evaluate(`(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const content = Array.from(document.querySelectorAll('[data-conversation-content][data-conversation-session]')).filter(vis).find((el) => el.getAttribute('data-conversation-session') === ${JSON.stringify(sid)});
    if (!content) return { error: 'conversation content not found' };
    const matches = Array.from(content.querySelectorAll(${JSON.stringify(selector)})).filter(vis);
    const button = matches.at(-1);
    if (!button) return { error: 'no visible fold for ' + ${JSON.stringify(selector)} };
    button.scrollIntoView({ block: 'center', inline: 'center' });
    const r = button.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, turn: button.getAttribute('data-turn-process'), kind: button.hasAttribute('data-turn-process') ? 'turn' : 'steps', label: String(button.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80), hitIsButton: Boolean(hit && (hit === button || button.contains(hit))) };
  })()`);
  if (!point || point.error) throw new Error('click ' + selector + ': ' + JSON.stringify(point));
  if (!point.hitIsButton) throw new Error('click ' + selector + ': button is obscured ' + JSON.stringify(point));
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
  return point;
}

// Real CDP mouse click on the LAST visible element matching selector (e.g. the tool card of the newest turn, not an older history turn).
export async function clickLastVisible(page, selector) {
  const point = await page.evaluate(`(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const matches = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).filter(vis);
    const target = matches.at(-1);
    if (!target) return { error: 'no visible element for ' + ${JSON.stringify(selector)} };
    target.scrollIntoView({ block: 'center', inline: 'center' });
    const r = target.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, tag: target.tagName, label: String(target.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80), hitIsTarget: Boolean(hit && (hit === target || target.contains(hit) || hit.contains(target))) };
  })()`);
  if (!point || point.error) throw new Error('click ' + selector + ': ' + JSON.stringify(point));
  if (!point.hitIsTarget) throw new Error('click ' + selector + ': element is obscured ' + JSON.stringify(point));
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
  return point;
}

// Reopen EVERY fold (each completed turn's `data-turn-process` fold and its `data-process-activity` step group) so the
// conversation is in the same all-expanded state before and after a reload, with the real plugin tool card visible in every turn.
export async function revealCompletedTurn(page, ev, sid, toolName, phase) {
  const cardTextShown = (s) => s.cards.some((c) => c.tool === toolName && c.state === 'ok' && c.text.trim().length > 0);
  const attempts = [];
  let state = await chatState(page, sid, toolName);
  for (let attempt = 0; attempt < 16; attempt++) {
    let point = null; let lastError = null;
    for (const selector of ['button[data-turn-process][aria-expanded="false"]', 'button[data-process-activity][aria-expanded="false"]']) {
      try { point = await clickLastFold(page, sid, selector); break; } catch (error) { lastError = error; }
    }
    if (!point) { if (attempt === 0) attempts.push({ phase, attempt, noFold: String(lastError && lastError.message ? lastError.message : lastError) }); break; }
    ev.data.interactions.push('ui:click:' + point.kind + '-fold:' + phase + ':' + point.label);
    attempts.push({ phase, attempt, kind: point.kind, turn: point.turn, label: point.label, beforeTail: state.rawText.slice(-200) });
    await sleep(500);
    state = await waitQuiescent(page, sid, toolName, 350, 6000);
  }
  attempts.push({ phase, final: { cardShown: cardTextShown(state), foldButtons: state.foldButtons, cards: state.cards.map((c) => ({ tool: c.tool, state: c.state, text: c.text.slice(0, 120) })) } });
  ev.data.foldExpansions = (ev.data.foldExpansions || []).concat(attempts);
  return state;
}

export function readStubLog(logPath) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

export function summarizeStubCall(entry) {
  const content = (value) => (typeof value === 'string' ? value : JSON.stringify(value ?? ''));
  return {
    at: entry.at ?? null, decision: entry.decision ?? null, lastRole: entry.lastRole ?? null, stream: entry.stream === true,
    offeredToolCount: Array.isArray(entry.tools) ? entry.tools.length : 0, offersPluginTool: Array.isArray(entry.tools) && entry.tools.includes(CHAT.toolName),
    toolCall: entry.toolCall ? { name: entry.toolCall.name, arguments: entry.toolCall.arguments } : null,
    toolResults: (Array.isArray(entry.toolResults) ? entry.toolResults : []).map((r) => ({ toolCallId: r.toolCallId ?? null, content: content(r.content).slice(0, 800) })),
    prompt: entry.prompt ? { projectCollab: entry.prompt.projectCollab === true, roleSnippet: entry.prompt.roleSnippet ? String(entry.prompt.roleSnippet).slice(0, 240) : null } : null,
    textChunks: Array.isArray(entry.textChunks) ? entry.textChunks : null, chunkDelayMs: entry.chunkDelayMs ?? null,
  };
}

function collectSessionDirs(root) {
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
  walk(root, 0);
  return out;
}

// Ticket #10 registers Mira's hub as a real DSH workspace. DSH Web's fresh browser then leaves one never-used draft session
// (metadata events only: session, permission/preset, sandbox/mode, approval/policy) in that workspace. Allow exactly those
// empty hub drafts in the #5 restart directory check; any project-role session, or any hub session with a title/message/turn, still fails.
// DSH appends its own 'session/end-seed' lifecycle marker to such a draft when DSH Web restarts (0.3.0-rc.5: session 2df16438 in run
// 20261225T172655-5dcdebfe had only session + permission/preset + sandbox/mode + approval/policy before the restart and end-seed after);
// that marker is metadata too, so it stays inside the same narrow rule. Still no title, message, turn, step, tool or request event allowed.
const EMPTY_DRAFT_EVENT_TYPES = new Set(['session', 'permission/preset', 'sandbox/mode', 'approval/policy', 'session/end-seed']);
export function dshNativeEmptyHubDrafts(dshHome) {
  const out = [];
  for (const d of collectSessionDirs(path.join(dshHome, 'sessions'))) {
    const data = d.files.filter((n) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(n) || n === 'session.jsonl');
    if (data.length !== 1) continue;
    let raw;
    try { const bytes = fs.readFileSync(path.join(d.dir, data[0])); raw = (data[0].endsWith('.zstd') ? zstdDecompressSync(bytes) : bytes).toString('utf8'); } catch { continue; }
    const events = raw.split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    const header = events.find((e) => e.type === 'session');
    if (!header || typeof header.cwd !== 'string' || !header.cwd.includes('/mira-projects/_hub/_folders/hub/')) continue;
    if (events.length > 0 && events.every((e) => EMPTY_DRAFT_EVENT_TYPES.has(e.type))) out.push(d.name);
  }
  return out.sort();
}

export function sessionStoreInfo(dshHome, sessionId) {
  const root = path.join(dshHome, 'sessions');
  const dirs = collectSessionDirs(root);
  const names = dirs.map((d) => d.name).sort();
  const target = dirs.find((d) => d.name === sessionId) || null;
  const targetFiles = target ? target.files.map((name) => { let size = 0; try { size = fs.statSync(path.join(target.dir, name)).size; } catch { /* gone */ } return { name, size }; }).sort((a, b) => a.name.localeCompare(b.name)) : [];
  const isData = (name) => /^session\.v\d+\.jsonl/.test(name) || name === 'session.jsonl';
  const targetBytes = targetFiles.filter((f) => isData(f.name)).reduce((sum, f) => sum + f.size, 0);
  return { root: 'sessions', dirs: names, dirCount: names.length, targetDir: target ? path.basename(target.dir) : null, targetFiles, targetBytes };
}

function readEvents(dshHome, projectId) {
  const file = path.join(dshHome, 'mira-projects', projectId, 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

function eventSummary(events) {
  const count = (pred) => events.filter(pred).length;
  return {
    total: events.length,
    coordinatorSessionBound: count((e) => e.type === 'session.bound' && e.key === 'coordinator'),
    anySessionBound: count((e) => e.type === 'session.bound'),
    toolCalledListThreads: count((e) => e.type === 'tool.called' && e.tool === CHAT.toolName),
    toolCalledListThreadsOk: count((e) => e.type === 'tool.called' && e.tool === CHAT.toolName && e.ok === true),
    toolCalledAny: count((e) => e.type === 'tool.called'),
    messagePosted: count((e) => e.type === 'message.posted'),
    turnEnded: count((e) => e.type === 'turn.ended'),
    turnFailed: count((e) => e.type === 'turn.failed'),
  };
}

class ChatEvidence {
  constructor(phase, options) {
    this.prefix = options.prefix || 'chat';
    this.evidenceDir = options.evidenceDir;
    this.options = options;
    this.data = {
      schema: 'mira.verify.project-chat/v1', phase, startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      projectId: options.shared.projectId || null, sessionId: options.shared.chatSessionId || null,
      interactions: [], checks: [], screenshots: {}, probes: {}, failure: null,
    };
  }
  fileName() { return this.prefix === 'chat' ? 'project-chat.json' : 'project-chat-after-restart.json'; }
  save() {
    this.data.sessionId = this.options.shared.chatSessionId || this.data.sessionId || null;
    this.data.checksPassed = this.data.checks.filter((c) => c.ok).length;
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
}

async function openProjectChat(page, ev, sid, ready) {
  await settleShell(page, ev.data.interactions);
  await gotoProjectsIndex(page, ev.data.interactions);
  await openProjectRow(page, OWNER.projectNameEdited, ev.data.interactions);
  return waitUntil(async () => { const s = await chatState(page, sid, CHAT.toolName); return s.sessionId === sid && s.composer.found && ready(s) ? s : null; }, 30000, 'project coordinator session ' + sid + ' to render in the conversation pane');
}

// One real chat turn: click + type + Enter in the native composer, observe streaming text and
// the plugin tool card, expand the card, then assert API / stub / DSH / project-store evidence.
async function sendTurn(page, ev, options, ctx) {
  const { message, sid } = ctx;
  const projectId = ctx.projectId || options.shared.projectId;
  const toolName = CHAT.toolName;
  const finalReply = CHAT.finalReply;
  const composerSelector = '[data-composer-input]';

  await waitUntil(async () => { const s = await chatState(page, sid, toolName); return s.sessionId === sid && s.composer.found ? s : null; }, 20000, 'composer ready');
  await page.click(composerSelector);
  ev.data.interactions.push('ui:click:composer');
  await page.type(composerSelector, message);
  ev.data.interactions.push('ui:type:' + message);
  await sleep(250);
  let state = await chatState(page, sid, toolName);
  ev.check('composer.draftTyped', state.composer.text.replace(/\s+/g, ' ').trim().includes(message), state.composer.text, message);
  const countOf = (haystack, needle) => haystack.split(needle).length - 1;
  const baseFinalCount = countOf(state.rawText, finalReply);
  const baseOkCards = state.cards.filter((c) => c.tool === toolName && c.state === 'ok').length;
  ev.data.turnBaseline = { baseFinalCount, baseOkCards };

  const stubOffset = readStubLog(options.stubLogPath).length;
  const eventsBefore = eventSummary(readEvents(options.dshHome, projectId));
  const storeBefore = sessionStoreInfo(options.dshHome, sid);
  const chatBefore = pickChat(await serverSnapshot(options, projectId));
  ev.check('api.chatCountBeforeSend', chatBefore.length === ctx.chatBeforeCount, chatBefore.length, ctx.chatBeforeCount);

  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  ev.data.interactions.push('ui:key:Enter');

  let submitted = false;
  const submitDeadline = Date.now() + 5000;
  while (Date.now() < submitDeadline) {
    const s = await chatState(page, sid, toolName);
    if (!s.composer.text.includes(message) || s.nodes.some((n) => n.text.includes(message))) { submitted = true; break; }
    await sleep(100);
  }
  if (!submitted) {
    const s = await chatState(page, sid, toolName);
    const sendButton = s.buttons.find((b) => b.label === '发送消息' && !b.disabled);
    if (sendButton) {
      await page.click('button[aria-label="发送消息"]');
      ev.data.interactions.push('ui:click:send-button');
      const d = Date.now() + 5000;
      while (Date.now() < d) { const t = await chatState(page, sid, toolName); if (!t.composer.text.includes(message) || t.nodes.some((n) => n.text.includes(message))) { submitted = true; break; } await sleep(100); }
    }
  }
  ev.check('composer.submitted', submitted, (await chatState(page, sid, toolName)).composer, 'draft sent (cleared or user node appears)');

  // Observe the native conversation while it streams and runs the tool.
  const started = Date.now();
  const deadline = started + 150000;
  const timeline = [];
  let lastKey = '';
  let streamingShot = false;
  let toolShot = false;
  let finalState = null;
  let settled = false;
  let stableSince = 0;
  let prevSignature = null;
  while (Date.now() < deadline) {
    const s = await chatState(page, sid, toolName);
    const card = s.cards.filter((c) => c.tool === toolName).at(-1) || null;
    const key = JSON.stringify([s.streamingMarkers, s.nodes.map((n) => [n.kind, n.streaming, n.text.slice(-200)]), s.rawText.slice(-700), s.cards.map((c) => [c.tool, c.state, c.text.slice(-300)]), s.composer.text.length]);
    if (key !== lastKey) {
      lastKey = key;
      const sample = { atMs: Date.now() - started, streamingMarkers: s.streamingMarkers, anyNodeStreaming: s.nodes.some((n) => n.streaming), textTail: s.rawText.slice(-600), tools: s.cards.map((c) => ({ tool: c.tool, state: c.state })), composerChars: s.composer.text.length };
      timeline.push(sample);
      const partial = s.rawText.includes(finalReply.slice(0, finalReply.length - 2)) && !s.rawText.includes(finalReply);
      if (!streamingShot && (s.streamingMarkers > 0 || sample.anyNodeStreaming || partial)) {
        streamingShot = true;
        ev.data.streamingSample = sample;
        await ev.shot(page, '02-streaming');
      }
      // Only the NEW turn's card (beyond the baseline cards already in history) is evidence for this turn's tool call.
      const okCardsSeen = s.cards.filter((c) => c.tool === toolName && c.state === 'ok').length;
      if (!toolShot && okCardsSeen > baseOkCards && card && card.state === 'ok') { toolShot = true; await ev.shot(page, '03-tool'); }
    }
    const userShown = s.nodes.some((n) => n.text.includes(message)) || s.rawText.includes(message);
    const finalShown = countOf(s.rawText, finalReply) > baseFinalCount;
    const signature = JSON.stringify([s.rawText, s.nodes.map((n) => [n.kind, n.text]), s.cards.map((c) => [c.tool, c.state, c.text]), s.composer.text]);
    const now = Date.now();
    if (signature !== prevSignature) { prevSignature = signature; stableSince = now; }
    // The final reply only streams after DSH executed the scripted tool; a finished turn may fold the new tool card out of the DOM,
    // so the settle signal is: our user message + a NEW final reply + empty composer + a stable conversation for 1.8s.
    if (userShown && finalShown && s.composer.text.length === 0 && now - stableSince >= 1800) { finalState = s; settled = true; break; }
    await sleep(70);
  }
  ev.data.timeline = timeline;
  if (!settled) {
    const last = await chatState(page, sid, toolName);
    ev.data.failureDiagnostics = { last, timeline };
    throw new Error('project chat turn did not settle within ' + (Date.now() - started) + ' ms; composer=' + JSON.stringify(last.composer) + ' cards=' + JSON.stringify(last.cards.map((c) => [c.tool, c.state, c.text.slice(0, 160)])) + ' rawTail=' + JSON.stringify(last.rawText.slice(-400)));
  }
  // A completed turn folds its work away; reopen the fold like a user so the tool card is visible again.
  finalState = await revealCompletedTurn(page, ev, sid, toolName, 'live');
  finalState = await waitQuiescent(page, sid, toolName);
  ev.data.settledUi = uiDigest(finalState);
  await ev.shot(page, '05-final');

  const cardSettled = finalState.cards.filter((c) => c.tool === toolName).at(-1) || null;
  ev.check('ui.toolCardForPluginTool', Boolean(cardSettled), finalState.cards.map((c) => ({ tool: c.tool, state: c.state, text: c.text.slice(0, 160) })), { tool: toolName, state: 'ok' });
  ev.check('ui.userMessageVisible', finalState.rawText.includes(message), finalState.rawText.slice(-800), message);
  ev.check('ui.finalReplyVisible', finalState.rawText.includes(finalReply), finalState.rawText.slice(-800), finalReply);

  // Expand the plugin's tool card with a real click: the output must be the plugin's real render of project threads.
  const resultShown = (st, card) => Boolean(card && card.text.includes(CHAT.toolResultNeedle)) || st.rawText.includes(CHAT.toolResultNeedle);
  let expandedState = finalState;
  let expandedCard = cardSettled || null;
  ev.data.expandAttempts = [];
  for (const [interaction, selector] of [['toggle', '[data-tool="' + toolName + '"] button'], ['row', '[data-tool="' + toolName + '"]']]) {
    if (resultShown(expandedState, expandedCard)) break;
    try {
      ev.data.expandClick = await clickLastVisible(page, selector);
      ev.data.interactions.push('ui:click:' + interaction + ':' + toolName);
      await sleep(600);
      expandedState = await chatState(page, sid, toolName);
      expandedCard = expandedState.cards.filter((c) => c.tool === toolName).at(-1) || null;
      ev.data.expandAttempts.push({ interaction, selector, cardText: expandedCard ? expandedCard.text.slice(0, 1500) : null, rawTail: expandedState.rawText.slice(-1500) });
    } catch (error) { ev.data.expandAttempts.push({ interaction, selector, error: String(error && error.message ? error.message : error) }); }
  }
  ev.data.toolCard = { collapsed: roundTrip(cardSettled), expanded: roundTrip(expandedCard || null) };
  await ev.shot(page, '04-tool-expanded');
  ev.check('ui.toolCardShowsPluginResult', resultShown(expandedState, expandedCard), { card: expandedCard ? expandedCard.text.slice(0, 1500) : null, rawTail: expandedState.rawText.slice(-1500), attempts: ev.data.expandAttempts }, CHAT.toolResultNeedle);
  const names = Array.from(new Set(expandedState.cards.map((c) => c.tool)));
  ev.data.toolCardsSeen = names;

  // API: the assistant text and the user message are persisted as project messages, in order.
  const mirrored = await waitUntil(async () => {
    const b = await serverSnapshot(options, projectId);
    const chat = pickChat(b);
    const last = chat.at(-1);
    const status = b.project?.coordinator?.status ?? null;
    if (last && last.kind === 'assistant' && last.text === finalReply && chat.length > chatBefore.length && status !== 'running') return { snapshot: b, chat };
    return null;
  }, 30000, 'assistant reply mirrored into project chat and coordinator idle');
  const chatAfter = mirrored.chat;
  ev.check('api.chatAddedHumanAndAssistant', chatAfter.length === chatBefore.length + 2, chatAfter.length, chatBefore.length + 2);
  ev.check('api.historyBeforeUnchanged', JSON.stringify(chatAfter.slice(0, chatBefore.length)) === JSON.stringify(chatBefore), chatAfter.slice(0, chatBefore.length), chatBefore);
  const human = chatAfter[chatBefore.length];
  const assistant = chatAfter[chatBefore.length + 1];
  ev.check('api.humanMessagePersisted', Boolean(human && human.kind === 'human' && human.text === message && human.threadId === null && human.trust === 'principal' && human.native === true), human ?? null, { kind: 'human', text: message, threadId: null, trust: 'principal', native: true });
  ev.check('api.assistantMessagePersisted', Boolean(assistant && assistant.kind === 'assistant' && assistant.author === 'coordinator' && assistant.text === finalReply && assistant.threadId === null && assistant.trust === 'relay' && assistant.native === true), assistant ?? null, { kind: 'assistant', author: 'coordinator', text: finalReply, threadId: null, trust: 'relay', native: true });
  ev.check('api.messageOrder', Boolean(human && assistant && human.seq < assistant.seq && chatAfter.every((m, i) => i === 0 || chatAfter[i - 1].seq < m.seq)), { humanSeq: human?.seq ?? null, assistantSeq: assistant?.seq ?? null }, 'strictly increasing seq, human before assistant');
  ev.check('api.coordinatorSessionSame', mirrored.snapshot.project?.coordinator?.sessionId === sid, mirrored.snapshot.project?.coordinator?.sessionId ?? null, sid);

  // Stub traffic: offered plugin tools + role prompt, scripted tool call, tool result returned to the model.
  const newEntries = readStubLog(options.stubLogPath).slice(stubOffset);
  const calls = newEntries.filter((e) => e.event === 'chat.completions');
  const callIndex = calls.findIndex((e) => e.decision === 'tool_call' && Array.isArray(e.tools) && e.tools.includes(toolName) && e.toolCall?.name === toolName && e.toolCall?.arguments === CHAT.toolArgs);
  const finalIndex = calls.findIndex((e, i) => callIndex >= 0 && i > callIndex && e.decision === 'final_text' && e.lastRole === 'tool' && (e.toolResults || []).some((r) => String(r.content ?? '').includes(CHAT.toolResultNeedle)));
  const stubSummaries = calls.map(summarizeStubCall);
  ev.data.stubTraffic = { offset: stubOffset, requests: calls.length, calls: stubSummaries };
  ev.check('stub.scriptedToolCallRequested', callIndex >= 0, stubSummaries, { decision: 'tool_call', tool: { name: toolName, arguments: CHAT.toolArgs } });
  ev.check('stub.offeredPluginTool', callIndex >= 0 && calls[callIndex].tools.includes(toolName), callIndex >= 0 ? calls[callIndex].tools : null, toolName + ' among offered tools');
  ev.check('stub.coordinatorRolePromptSent', callIndex >= 0 && calls[callIndex].prompt?.projectCollab === true && String(calls[callIndex].prompt?.roleSnippet ?? '').includes('# 项目协作'), callIndex >= 0 ? calls[callIndex].prompt : null, '# 项目协作 ...');
  ev.check('stub.toolResultReturnedToModel', finalIndex > callIndex, stubSummaries, { decision: 'final_text', toolResultContains: CHAT.toolResultNeedle });
  const finalCall = finalIndex >= 0 ? calls[finalIndex] : null;
  ev.check('stub.toolResultFromPluginTool', Boolean(finalCall && (finalCall.toolResults || []).some((r) => String(r.content ?? '').includes(CHAT.toolResultNeedle))), finalCall ? finalCall.toolResults : null, 'tool result content contains ' + CHAT.toolResultNeedle);

  // Project store and real DSH session files on disk.
  const eventsAfter = eventSummary(readEvents(options.dshHome, projectId));
  const storeAfter = sessionStoreInfo(options.dshHome, sid);
  ev.data.store = { before: { events: eventsBefore, sessionStore: storeBefore }, after: { events: eventsAfter, sessionStore: storeAfter } };
  ev.check('store.noNewCoordinatorSessionBound', eventsAfter.coordinatorSessionBound === eventsBefore.coordinatorSessionBound, eventsAfter.coordinatorSessionBound, eventsBefore.coordinatorSessionBound);
  ev.check('store.noNewSessionBound', eventsAfter.anySessionBound === eventsBefore.anySessionBound, eventsAfter.anySessionBound, eventsBefore.anySessionBound);
  ev.check('store.noUnrelatedSessionCreated', JSON.stringify(storeAfter.dirs) === JSON.stringify(storeBefore.dirs), storeAfter.dirs, storeBefore.dirs);
  ev.check('store.coordinatorSessionFileGrew', storeAfter.targetBytes > storeBefore.targetBytes, storeAfter.targetBytes, '> ' + storeBefore.targetBytes);
  ev.check('store.toolCalledEventPersisted', eventsAfter.toolCalledListThreads > eventsBefore.toolCalledListThreads && eventsAfter.toolCalledListThreadsOk > eventsBefore.toolCalledListThreadsOk, { before: eventsBefore, after: eventsAfter }, 'tool.called list_threads ok increases');
  ev.check('store.chatMessagesMirroredAsProjectEvents', eventsAfter.messagePosted >= eventsBefore.messagePosted + 2, { before: eventsBefore.messagePosted, after: eventsAfter.messagePosted }, '>= +2');
  ev.check('store.noFailedTurns', eventsAfter.turnFailed === eventsBefore.turnFailed, eventsAfter.turnFailed, eventsBefore.turnFailed);

  // Streaming proof: an intermediate partial reply / live streaming marker was observed in the DOM.
  const partialPrefix = finalReply.slice(0, finalReply.length - 2);
  const partialSeen = timeline.some((t) => t.textTail.includes(partialPrefix) && !t.textTail.includes(finalReply));
  const streamingMarkerSeen = timeline.some((t) => t.streamingMarkers > 0 || t.anyNodeStreaming);
  ev.data.streaming = { partialSeen, streamingMarkerSeen, samples: timeline.length, partialPrefix, finalReply };
  ev.check('ui.streamedIncrementally', partialSeen || streamingMarkerSeen, { partialSeen, streamingMarkerSeen, samples: timeline.length }, 'partial reply text or live data-streaming marker observed before final reply');

  return { finalState, settledDigest: ev.data.settledUi, chatBefore, chatAfter, eventsAfter, storeAfter };
}

export async function runChatBeforeRestart(page, options) {
  const ev = new ChatEvidence('before-restart', options);
  const shared = options.shared;
  let result = null;
  try {
    const initial = await serverSnapshot(options, shared.projectId);
    ev.check('project.exists', Boolean(initial.project && initial.project.id === shared.projectId), initial.project?.id ?? null, shared.projectId);
    await settleShell(page, ev.data.interactions);
    await gotoProjectsIndex(page, ev.data.interactions);
    await openProjectRow(page, OWNER.projectNameEdited, ev.data.interactions);
    const first = await waitUntil(async () => { const s = await chatState(page, null, CHAT.toolName); return s.composer.found ? s : null; }, 30000, 'project conversation composer to appear');
    ev.data.probes.opened = { contents: first.contents, sessionId: first.sessionId, nodeCount: first.nodes.length, cards: first.cards.length, composerFound: first.composer.found, buttons: first.buttons };
    const snap = await waitUntil(async () => { const b = await serverSnapshot(options, shared.projectId); const id = b.project?.coordinator?.sessionId || (b.projects || []).find((p) => p.id === shared.projectId)?.chatSessionId; return id ? b : null; }, 20000, 'coordinator session binding in state API');
    const sid = snap.project?.coordinator?.sessionId || (snap.projects || []).find((p) => p.id === shared.projectId)?.chatSessionId;
    ev.check('api.coordinatorSessionBinding', typeof sid === 'string' && sid.length > 0, sid, 'non-empty session id');
    shared.chatSessionId = sid; ev.data.sessionId = sid;
    const opened = await waitUntil(async () => { const s = await chatState(page, sid, CHAT.toolName); return s.sessionId === sid && s.composer.found ? s : null; }, 30000, 'coordinator session ' + sid + ' rendered in the conversation pane');
    ev.check('ui.sessionIsCoordinator', opened.sessionId === sid, opened.sessionId, sid);
    await ev.shot(page, '01-opened');
    const chatBefore = pickChat(snap);
    const eventsBefore = eventSummary(readEvents(options.dshHome, shared.projectId));
    const storeBefore = sessionStoreInfo(options.dshHome, sid);
    ev.data.before = { chatCount: chatBefore.length, events: eventsBefore, sessionStore: storeBefore };
    ev.check('store.coordinatorSessionExistsBeforeChat', storeBefore.targetFiles.some((f) => f.name.startsWith('session.') && f.size > 0), storeBefore.targetFiles, 'non-empty session file');

    const turn = await sendTurn(page, ev, options, { message: CHAT.messageBefore, sid, chatBeforeCount: chatBefore.length });

    // Refresh the page in the same Web process; the conversation must render identically.
    await page.reload({ timeoutMs: 90000 });
    await openProjectChat(page, ev, sid, (s) => s.rawText.includes(CHAT.messageBefore) && s.rawText.includes(CHAT.finalReply));
    await revealCompletedTurn(page, ev, sid, CHAT.toolName, 'refresh');
    const refreshedState = await waitQuiescent(page, sid, CHAT.toolName);
    const refreshedDigest = uiDigest(refreshedState);
    ev.check('refresh.sessionSame', refreshedState.sessionId === sid, refreshedState.sessionId, sid);
    ev.check('refresh.conversationNodesEqual', JSON.stringify(refreshedDigest.nodes) === JSON.stringify(turn.settledDigest.nodes), refreshedDigest.nodes, turn.settledDigest.nodes);
    ev.check('refresh.rawTextEqual', refreshedDigest.rawText === turn.settledDigest.rawText, refreshedDigest.rawText, turn.settledDigest.rawText);
    ev.check('refresh.toolCardsEqual', JSON.stringify(refreshedDigest.cards) === JSON.stringify(turn.settledDigest.cards), refreshedDigest.cards, turn.settledDigest.cards);
    const snapAfterRefresh = await serverSnapshot(options, shared.projectId);
    const chatAfterRefresh = pickChat(snapAfterRefresh);
    ev.check('refresh.apiChatUnchanged', JSON.stringify(chatAfterRefresh) === JSON.stringify(turn.chatAfter), chatAfterRefresh, turn.chatAfter);
    await ev.shot(page, '06-after-refresh');
    const eventsAfterRefresh = eventSummary(readEvents(options.dshHome, shared.projectId));
    const storeAfterRefresh = sessionStoreInfo(options.dshHome, sid);
    ev.check('refresh.noNewCoordinatorSession', eventsAfterRefresh.coordinatorSessionBound === turn.eventsAfter.coordinatorSessionBound, eventsAfterRefresh.coordinatorSessionBound, turn.eventsAfter.coordinatorSessionBound);
    ev.check('refresh.sameSessionFiles', JSON.stringify(storeAfterRefresh.dirs) === JSON.stringify(turn.storeAfter.dirs), storeAfterRefresh.dirs, turn.storeAfter.dirs);
    ev.data.ui = { settled: turn.settledDigest, refreshed: refreshedDigest };
    ev.data.api = { chatBefore, chatAfter: turn.chatAfter, afterRefresh: chatAfterRefresh };
    ev.data.afterRefresh = { events: eventsAfterRefresh, sessionStore: storeAfterRefresh, coordinatorStatus: snapAfterRefresh.project?.coordinator?.status ?? null };
    ev.data.status = 'passed';
    result = { projectId: shared.projectId, sessionId: sid, checksPassed: ev.data.checks.filter((c) => c.ok).length, checksTotal: ev.data.checks.length, evidence: ev.fileName(), screenshots: Object.values(ev.data.screenshots), streaming: ev.data.streaming, stubTraffic: ev.data.stubTraffic, chatAfter: turn.chatAfter, sessionStore: storeAfterRefresh, events: eventsAfterRefresh };
  } catch (error) {
    ev.data.status = 'failed';
    ev.data.failure = { message: String(error && error.message ? error.message : error), stack: error && error.stack ? String(error.stack).split('\n').slice(0, 8) : null };
    try { ev.data.failureProbe = await chatState(page, null, CHAT.toolName); await ev.shot(page, 'failure'); } catch (probeError) { ev.data.failureProbeError = String(probeError && probeError.message ? probeError.message : probeError); }
    throw error;
  } finally { ev.data.finishedAt = new Date().toISOString(); ev.save(); }
  return result;
}

export async function runChatAfterRestart(page, options) {
  const ev = new ChatEvidence('after-restart', options);
  const shared = options.shared;
  const projectId = shared.projectId;
  let result = null;
  try {
    const prev = JSON.parse(fs.readFileSync(path.join(options.evidenceDir, 'project-chat.json'), 'utf8'));
    ev.check('beforeRestart.evidencePassed', prev.status === 'passed', prev.status, 'passed');
    const sid = shared.chatSessionId || prev.sessionId;
    shared.chatSessionId = sid; ev.data.sessionId = sid;
    const prevSessionStore = prev.afterRefresh?.sessionStore || prev.store?.after?.sessionStore || null;
    // Ticket #10 runs after project-chat and before the Web restart: Mira's real hub conversation legitimately adds its own native
    // session directory. Keep #5's exact 'no new/unrelated sessions across restart' check by including only that known hub session in the baseline,
    // plus metadata-only hub drafts DSH Web creates when a fresh browser opens (never a titled, messaged or turned session).
    const hubMiraDirs = Array.isArray(shared.mira?.sessionStoreDirs) ? shared.mira.sessionStoreDirs : [];
    // Ticket #15 runs after project-chat and before the Web restart: the real native schedule delivery wakes the
    // project courier, a durable project session. Include only that known session directory in the restart baseline.
    const automationDirs = Array.isArray(shared.automation?.sessionStoreDirs) ? shared.automation.sessionStoreDirs : [];
    const expectedSessionDirsAfterMira = Array.from(new Set([...(prevSessionStore?.dirs || []), ...hubMiraDirs, ...automationDirs])).sort();
    const expectedSessionDirsNow = () => Array.from(new Set([...expectedSessionDirsAfterMira, ...dshNativeEmptyHubDrafts(options.dshHome)])).sort();
    const prevEvents = prev.afterRefresh?.events || prev.store?.after?.events || null;
    const prevChat = prev.api?.chatAfter || null;
    ev.check('beforeRestart.evidenceComplete', Boolean(sid && prevChat && prevSessionStore && prevEvents), { sid: Boolean(sid), chat: Boolean(prevChat), sessionStore: Boolean(prevSessionStore), events: Boolean(prevEvents) }, 'complete prior evidence');

    // Same process-restart state: same coordinator session, same history, same session files.
    const bootSnap = await waitUntil(async () => { try { const b = await serverSnapshot(options, projectId); return b.project?.coordinator?.sessionId ? b : null; } catch { return null; } }, 30000, 'state API after web restart');
    ev.check('restart.apiCoordinatorSessionResumed', bootSnap.project?.coordinator?.sessionId === sid, bootSnap.project?.coordinator?.sessionId ?? null, sid);
    const chatOnBoot = pickChat(bootSnap);
    // DSH Web restart re-runs the plugin's existing unread 'recover' wake on the SAME coordinator session; its relayed reply
    // may already be appended before we type. Prior history must be an intact ordered prefix; any appended boot message must be
    // a coordinator relay reply in that same chat (never a worker/thread message or another session's output).
    ev.check('restart.apiHistoryIntact', JSON.stringify(chatOnBoot.slice(0, prevChat.length)) === JSON.stringify(prevChat), chatOnBoot.slice(0, prevChat.length), prevChat);
    const bootAppended = chatOnBoot.slice(prevChat.length);
    const lastPrevSeq = prevChat.at(-1)?.seq ?? 0;
    ev.check('restart.bootMessagesAreCoordinatorRepliesOnly', bootAppended.every((m, i) => m.kind === 'assistant' && m.author === 'coordinator' && m.native === true && m.threadId === null && m.seq > lastPrevSeq && (i === 0 || m.seq > bootAppended[i - 1].seq)), bootAppended, 'only ordered coordinator relay replies appended (if any)');
    const eventsOnBoot = eventSummary(readEvents(options.dshHome, projectId));
    const storeOnBoot = sessionStoreInfo(options.dshHome, sid);
    ev.check('restart.noNewCoordinatorSession', eventsOnBoot.coordinatorSessionBound === prevEvents.coordinatorSessionBound, eventsOnBoot.coordinatorSessionBound, prevEvents.coordinatorSessionBound);
    const expectedOnBoot = expectedSessionDirsNow();
    ev.check('restart.sameSessionFiles', JSON.stringify(storeOnBoot.dirs) === JSON.stringify(expectedOnBoot), storeOnBoot.dirs, expectedOnBoot);
    ev.check('restart.sessionFilePresent', storeOnBoot.targetBytes > 0 && storeOnBoot.targetBytes >= prevSessionStore.targetBytes, { onBoot: storeOnBoot.targetBytes, beforeRestart: prevSessionStore.targetBytes }, '>= before restart bytes');
    ev.data.afterRestartBoot = { events: eventsOnBoot, sessionStore: storeOnBoot, coordinatorStatus: bootSnap.project?.coordinator?.status ?? null, chatCount: chatOnBoot.length, recoverReplies: bootAppended, emptyHubDraftsAllowed: expectedOnBoot.filter((n) => !expectedSessionDirsAfterMira.includes(n)) };

    // Fresh browser: open the project from the real sidebar; prior history must already be there.
    let historyState = await openProjectChat(page, ev, sid, (s) => s.rawText.includes(CHAT.messageBefore) && s.rawText.includes(CHAT.finalReply));
    historyState = await revealCompletedTurn(page, ev, sid, CHAT.toolName, 'restart-history');
    ev.check('restart.uiOpensSameSession', historyState.sessionId === sid, historyState.sessionId, sid);
    ev.check('restart.uiHistoryHasUserMessage', historyState.rawText.includes(CHAT.messageBefore), historyState.rawText.slice(-800), CHAT.messageBefore);
    ev.check('restart.uiHistoryHasAssistantReply', historyState.rawText.includes(CHAT.finalReply), historyState.rawText.slice(-800), CHAT.finalReply);
    ev.check('restart.uiHistoryHasToolCard', historyState.cards.some((c) => c.tool === CHAT.toolName && c.state === 'ok' && c.text.includes('看了任务列表')), historyState.cards.map((c) => ({ tool: c.tool, state: c.state, text: c.text.slice(0, 200) })), { tool: CHAT.toolName, state: 'ok', text: '看了任务列表' });
    ev.data.probes.history = { sessionId: historyState.sessionId, nodeCount: historyState.nodes.length, rawText: historyState.rawText.slice(-1200), cards: historyState.cards.map((c) => ({ tool: c.tool, state: c.state, text: c.text.slice(0, 200) })) };
    await ev.shot(page, '01-history');

    const turn = await sendTurn(page, ev, options, { message: CHAT.messageAfterRestart, sid, chatBeforeCount: chatOnBoot.length, projectId });
    const appendedAfterSend = turn.chatAfter.slice(chatOnBoot.length);
    ev.check('restart.apiNewHumanFollowUp', appendedAfterSend[0]?.kind === 'human' && appendedAfterSend[0]?.author === 'owner' && appendedAfterSend[0]?.trust === 'principal' && appendedAfterSend[0]?.text === CHAT.messageAfterRestart && appendedAfterSend[0]?.native === true && appendedAfterSend[0]?.threadId === null, appendedAfterSend[0] ?? null, { kind: 'human', author: 'owner', trust: 'principal', text: CHAT.messageAfterRestart, native: true, threadId: null });
    ev.check('restart.apiSecondAssistantReply', appendedAfterSend[1]?.kind === 'assistant' && appendedAfterSend[1]?.author === 'coordinator' && appendedAfterSend[1]?.trust === 'relay' && appendedAfterSend[1]?.text === CHAT.finalReply && appendedAfterSend[1]?.native === true && appendedAfterSend[1]?.threadId === null, appendedAfterSend[1] ?? null, { kind: 'assistant', author: 'coordinator', trust: 'relay', text: CHAT.finalReply, native: true, threadId: null });
    ev.check('restart.apiNoOtherMessagesAdded', appendedAfterSend.length === 2, appendedAfterSend.length, 2);
    ev.check('restart.apiPriorHistoryUnchanged', JSON.stringify(turn.chatAfter.slice(0, prevChat.length)) === JSON.stringify(prevChat), turn.chatAfter.slice(0, prevChat.length), prevChat);
    ev.check('restart.apiBootHistoryUnchanged', JSON.stringify(turn.chatAfter.slice(0, chatOnBoot.length)) === JSON.stringify(chatOnBoot), turn.chatAfter.slice(0, chatOnBoot.length), chatOnBoot);
    ev.check('restart.coordinatorSessionBoundUnchanged', turn.eventsAfter.coordinatorSessionBound === prevEvents.coordinatorSessionBound, turn.eventsAfter.coordinatorSessionBound, prevEvents.coordinatorSessionBound);
    ev.check('restart.sessionStoreGrewAfterFollowUp', turn.storeAfter.targetBytes > prevSessionStore.targetBytes, turn.storeAfter.targetBytes, '> ' + prevSessionStore.targetBytes);

    // Reload once more after the post-restart turn: both turns render the same from persisted data.
    await page.reload({ timeoutMs: 90000 });
    await openProjectChat(page, ev, sid, (s) => s.rawText.includes(CHAT.messageAfterRestart) && s.rawText.includes(CHAT.finalReply));
    await revealCompletedTurn(page, ev, sid, CHAT.toolName, 'restart-refresh');
    const refreshedState = await waitQuiescent(page, sid, CHAT.toolName);
    const refreshedDigest = uiDigest(refreshedState);
    ev.check('restart.refreshSessionSame', refreshedState.sessionId === sid, refreshedState.sessionId, sid);
    ev.check('restart.refreshConversationNodesEqual', JSON.stringify(refreshedDigest.nodes) === JSON.stringify(turn.settledDigest.nodes), refreshedDigest.nodes, turn.settledDigest.nodes);
    ev.check('restart.refreshRawTextEqual', refreshedDigest.rawText === turn.settledDigest.rawText, refreshedDigest.rawText, turn.settledDigest.rawText);
    ev.check('restart.refreshToolCardsEqual', JSON.stringify(refreshedDigest.cards) === JSON.stringify(turn.settledDigest.cards), refreshedDigest.cards, turn.settledDigest.cards);
    const snapAfterRefresh = await serverSnapshot(options, projectId);
    const chatAfterRefresh = pickChat(snapAfterRefresh);
    ev.check('restart.refreshApiChatUnchanged', JSON.stringify(chatAfterRefresh) === JSON.stringify(turn.chatAfter), chatAfterRefresh, turn.chatAfter);
    await ev.shot(page, '04-after-refresh');
    const eventsFinal = eventSummary(readEvents(options.dshHome, projectId));
    const storeFinal = sessionStoreInfo(options.dshHome, sid);
    ev.check('restart.finalNoNewCoordinatorSession', eventsFinal.coordinatorSessionBound === prevEvents.coordinatorSessionBound, eventsFinal.coordinatorSessionBound, prevEvents.coordinatorSessionBound);
    const expectedFinal = expectedSessionDirsNow();
    ev.check('restart.finalSameSessionFiles', JSON.stringify(storeFinal.dirs) === JSON.stringify(expectedFinal), storeFinal.dirs, expectedFinal);
    ev.data.ui = { settled: turn.settledDigest, refreshed: refreshedDigest };
    ev.data.api = { before: prevChat, after: turn.chatAfter, afterRefresh: chatAfterRefresh };
    ev.data.final = { events: eventsFinal, sessionStore: storeFinal, coordinatorStatus: snapAfterRefresh.project?.coordinator?.status ?? null };
    ev.data.status = 'passed';
    result = { projectId, sessionId: sid, checksPassed: ev.data.checks.filter((c) => c.ok).length, checksTotal: ev.data.checks.length, evidence: ev.fileName(), screenshots: Object.values(ev.data.screenshots), streaming: ev.data.streaming, stubTraffic: ev.data.stubTraffic, chatAfter: turn.chatAfter, sessionStore: storeFinal, events: eventsFinal };
  } catch (error) {
    ev.data.status = 'failed';
    ev.data.failure = { message: String(error && error.message ? error.message : error), stack: error && error.stack ? String(error.stack).split('\n').slice(0, 8) : null };
    try { ev.data.failureProbe = await chatState(page, null, CHAT.toolName); await ev.shot(page, 'failure'); } catch (probeError) { ev.data.failureProbeError = String(probeError && probeError.message ? probeError.message : probeError); }
    throw error;
  } finally { ev.data.finishedAt = new Date().toISOString(); ev.save(); }
  return result;
}
