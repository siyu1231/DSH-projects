// Ticket #10 Mira personal assistant in the real, isolated Web UI: native hub conversation
// (streaming, hub tool call/result, memory write/use, persisted settings, refresh + Web restart)
// and role isolation of hub vs project tools observed in deterministic stub requests.
import fs from 'node:fs';
import path from 'node:path';
import {
  chatState, waitUntil, waitQuiescent, revealCompletedTurn, readStubLog, summarizeStubCall, sessionStoreInfo,
} from './chat-scenario.mjs';
import { settleShell, clickTab } from './owner-scenario.mjs';
import {
  STUB_MEMORY_TOOL_NAME, STUB_MEMORY_TEXT, STUB_MEMORY_QUOTE, STUB_MEMORY_TRIGGER,
  STUB_MEMORY_USE_TRIGGER, STUB_MEMORY_RESTART_TRIGGER, STUB_MEMORY_TOOL_ARGS, STUB_MEMORY_CALL_ID,
  STUB_MEMORY_SAVED_REPLY, STUB_MEMORY_USED_REPLY, STUB_LOOK_NAME,
} from '../container/stub-model.mjs';

const STRATEGY_TEXT = '验收策略：先查记忆再回答，不要编造。';
const TOOL = STUB_MEMORY_TOOL_NAME;
const HUB_TOOL_NAMES = ['hub_search', 'hub_source', 'hub_feishu_chat', 'hub_chat_read', 'hub_reply', 'hub_inbox_read', 'today_read', 'project_read', 'hub_read', 'recap_write', 'hub_memory_write', 'hub_card_propose', 'hub_card_withdraw', 'hub_about_remember', 'hub_task_message', 'hub_decision_answer', 'hub_task_open', 'hub_project_create', 'hub_project_delete', 'hub_project_restore', 'hub_task_archive', 'hub_task_accept', 'hub_models', 'hub_set_model', 'hub_model_strategy', 'hub_attention_mode', 'hub_no_reply', 'hub_feishu_live', 'hub_mac_files', 'hub_computer_setup', 'hub_computers'];
const PROJECT_TOOL_NAMES = ['inbox_read', 'post_message', 'schedule_wake', 'cancel_wake', 'no_reply', 'react', 'list_threads', 'read_thread', 'open_thread', 'message_thread', 'read_project_chat', 'update_card', 'request_decision', 'withdraw_decision', 'message_coordinator', 'memory_read', 'memory_note', 'memory_write', 'card_propose', 'card_withdraw', 'project_files_list', 'project_files_read', 'project_files_write', 'artifact_publish'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const roundTrip = (value) => JSON.parse(JSON.stringify(value));
const callPage = (page, fn, ...args) => page.evaluate('(' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')');

async function apiGet(options, route) {
  const url = options.origin + route;
  const response = await fetch(url, { headers: { accept: 'application/json', cookie: options.cookie }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('API ' + route.split('?')[0] + ' returned HTTP ' + response.status);
  return response.json();
}

function pickPersonal(snapshot) {
  return (snapshot.messages || []).map((m) => ({
    id: m.id ?? null, seq: m.seq ?? null, at: m.at ?? null,
    kind: m.author?.kind ?? null, author: m.author?.id ?? null, text: m.text ?? '',
    native: m.native === true, replyTo: m.replyTo ?? null,
  }));
}

function readHubEvents(dshHome) {
  const file = path.join(dshHome, 'mira-projects', '_hub', 'hub', 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

function hubSummary(events) {
  const count = (pred) => events.filter(pred).length;
  const remember = (e) => e.type === 'tool.called' && e.tool === TOOL;
  return {
    total: events.length,
    messagePosted: count((e) => e.type === 'message.posted'),
    aboutAdded: count((e) => e.type === 'about.added'),
    aboutForgotten: count((e) => e.type === 'about.forgotten' || e.type === 'about.forgot' || e.type === 'about.deleted'),
    toolCalledRemember: count(remember),
    toolCalledRememberOk: count((e) => remember(e) && e.ok === true),
    assistantMessagesPosted: count((e) => e.type === 'message.posted' && e.author?.kind === 'assistant' && e.author?.id === 'mira'),
  };
}

class MiraEvidence {
  constructor(phase, options, schema) {
    this.prefix = options.prefix || 'mira';
    this.evidenceDir = options.evidenceDir;
    this.options = options;
    this.data = {
      schema, phase, startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      sessionId: options.shared?.mira?.sessionId || null, interactions: [], checks: [], screenshots: {}, failure: null,
    };
  }
  fileName() {
    if (this.prefix === 'role') return 'role-isolation.json';
    if (this.prefix === 'mira-restart') return 'mira-assistant-after-restart.json';
    return 'mira-assistant.json';
  }
  save() {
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

// ---------- DOM readers (serialized into the page; no closure variables) ----------

function inMoreUi() {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const panes = Array.from(document.querySelectorAll('.mp4-tabpane')).filter(vis);
  const pane = panes.find((p) => { const t = p.querySelector('h3.mp4-tab-title'); return t && norm(t.innerText) === '助理设置'; }) || null;
  if (!pane) return { title: null, titles: panes.map((p) => norm(p.querySelector('h3.mp4-tab-title')?.innerText || '')).slice(0, 10), rows: [] };
  const rows = Array.from(pane.querySelectorAll('.mp4-setrow')).map((el) => ({
    title: norm(el.querySelector('.mp4-setrow-title')?.innerText || ''),
    desc: norm(el.querySelector('.mp4-setrow-desc')?.innerText || ''),
    text: norm(el.innerText).slice(0, 300),
  }));
  return { title: '助理设置', rows };
}

function inMemoryUi() {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const panes = Array.from(document.querySelectorAll('.mp4-tabpane')).filter(vis);
  const pane = panes.find((p) => { const t = p.querySelector('h3.mp4-tab-title'); return t && norm(t.innerText) === '记忆'; }) || null;
  if (!pane) return { title: null, loaded: false, rows: [], groups: [] };
  const rows = Array.from(pane.querySelectorAll('.mp4-memrow')).filter((r) => r.querySelector('.mp4-mem-text')).map((r) => ({
    text: norm(r.querySelector('.mp4-mem-text')?.innerText || ''),
    meta: norm(r.querySelector('.mp4-memrow-meta')?.innerText || ''),
    rowText: norm(r.innerText).slice(0, 500),
  }));
  const groups = Array.from(pane.querySelectorAll('.mp4-setgroup')).map((g) => ({
    name: norm(g.querySelector('h4')?.innerText || ''),
    count: norm(g.querySelector('.mp4-setgroup-n')?.innerText || ''),
  }));
  return {
    title: '记忆',
    loaded: Boolean(pane.querySelector('.mp4-mem-add') || pane.querySelector('.mp4-setgroup')),
    input: Boolean(pane.querySelector('input.mp4-input')),
    rows, groups,
  };
}

function inAgentsUi() {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const panes = Array.from(document.querySelectorAll('.mp4-tabpane')).filter(vis);
  const pane = panes.find((p) => { const t = p.querySelector('h3.mp4-tab-title'); return t && norm(t.innerText) === '助理与模型'; }) || null;
  if (!pane) return { title: null, strategies: [], agentRows: [] };
  const strategies = Array.from(pane.querySelectorAll('.mp4-strategy')).map((el) => {
    const textarea = el.querySelector('textarea.mp4-strategy-input');
    return {
      key: norm(el.querySelector('.mp4-strategy-k')?.innerText || ''),
      text: norm(el.querySelector('.mp4-says')?.innerText || ''),
      button: norm(el.querySelector('.mp4-link-btn')?.innerText || ''),
      editing: Boolean(textarea),
      input: textarea ? textarea.value : null,
    };
  });
  const agentRows = Array.from(pane.querySelectorAll('.mp4-setrow[data-agent]')).map((el) => ({ agent: el.getAttribute('data-agent'), text: norm(el.innerText).slice(0, 300) }));
  return { title: '助理与模型', strategies, agentRows };
}

function inStudioUi() {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const veil = document.querySelector('.mp4-studio-veil');
  if (!veil || !vis(veil)) return { open: false, reason: 'no visible veil' };
  const dialog = veil.querySelector('.mp4-studio[role="dialog"]') || veil.querySelector('.mp4-studio');
  if (!dialog || !vis(dialog)) return { open: false, reason: 'no visible dialog' };
  const input = dialog.querySelector('input.mp4-studio-name');
  const buttons = Array.from(dialog.querySelectorAll('button')).filter(vis).map((b) => ({ label: norm(b.getAttribute('aria-label') || b.innerText), disabled: Boolean(b.disabled) || b.getAttribute('aria-disabled') === 'true' }));
  return { open: true, nameValue: input ? input.value : null, aria: input ? input.getAttribute('aria-label') : null, buttons };
}

function inToolDom(sessionId) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const content = Array.from(document.querySelectorAll('[data-conversation-content][data-conversation-session]')).filter(vis).find((el) => el.getAttribute('data-conversation-session') === sessionId) || null;
  if (!content) return { found: false, rows: [] };
  const rows = Array.from(content.querySelectorAll('[data-chat-node-key]')).map((el) => ({
    key: el.getAttribute('data-chat-node-key'), kind: el.getAttribute('data-chat-flow-kind'), turn: el.getAttribute('data-chat-turn'),
    text: norm(el.innerText).slice(0, 1200), html: el.outerHTML.slice(0, 3500),
    buttons: Array.from(el.querySelectorAll('button')).filter(vis).map((b) => ({ label: norm(b.getAttribute('aria-label') || b.innerText), expanded: b.getAttribute('aria-expanded') })),
  })).filter((r) => r.kind === 'tool-call' || /data-tool|data-chat-call-id/.test(r.html));
  return { found: true, rows };
}

function inRunnerUi() {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const buttons = Array.from(document.querySelectorAll('button')).filter(vis).map((b) => ({ label: norm(b.getAttribute('aria-label') || b.innerText), disabled: Boolean(b.disabled) || b.getAttribute('aria-disabled') === 'true' })).filter((b) => b.label.includes('接手') || b.label.includes('交还') || b.label.includes('继续'));
  return { hash: location.hash, buttons, bodyText: norm(document.body.innerText).slice(0, 500) };
}

// ---------- UI navigation helpers ----------

async function openMira(page, ev, options, expectedSid) {
  await settleShell(page, ev.data.interactions);
  if (expectedSid) {
    const s0 = await chatState(page, expectedSid, TOOL);
    if (s0.sessionId === expectedSid && s0.composer.found) {
      ev.data.interactions.push('ui:mira-conversation-already-visible');
      return expectedSid;
    }
  }
  await page.click('[data-mira-entry]');
  ev.data.interactions.push('ui:click:mira-entry');
  await sleep(900);
  await settleShell(page, ev.data.interactions);
  const personal = await waitUntil(async () => {
    const p = await apiGet(options, '/api/mira-projects/personal');
    return p && p.enabled !== false && typeof p.sessionId === 'string' && p.sessionId ? p : null;
  }, 30000, 'personal Mira hub session binding');
  const sid = personal.sessionId;
  await waitUntil(async () => {
    const s = await chatState(page, sid, TOOL);
    return s.sessionId === sid && s.composer.found ? s : null;
  }, 45000, 'Mira conversation ' + sid + ' rendered with composer');
  return sid;
}

async function openMiraMore(page, ev) {
  await clickTab(page, '助理设置', ev.data.interactions);
  return waitUntil(async () => {
    const u = await callPage(page, inMoreUi);
    return u.title === '助理设置' && u.rows.length > 0 ? u : null;
  }, 15000, 'Mira settings tab visible');
}

async function openMemoryTab(page, ev) {
  await openMiraMore(page, ev);
  await page.clickNamed('关于你和工作的记录', { selector: '.mp4-setrow', contains: true, timeoutMs: 10000 });
  ev.data.interactions.push('ui:click:mira-memory-row');
  return waitUntil(async () => {
    const u = await callPage(page, inMemoryUi);
    return u.title === '记忆' && u.loaded ? u : null;
  }, 15000, 'Mira memory tab visible');
}

async function openAgentsTab(page, ev) {
  await openMiraMore(page, ev);
  await page.clickNamed('每个助理什么时候醒', { selector: '.mp4-setrow', contains: true, timeoutMs: 10000 });
  ev.data.interactions.push('ui:click:mira-agents-row');
  return waitUntil(async () => {
    const u = await callPage(page, inAgentsUi);
    return u.title === '助理与模型' && u.strategies.length > 0 ? u : null;
  }, 15000, 'Mira agents/models tab visible');
}

// ---------- One real native Mira turn ----------

async function sendMiraTurn(page, ev, options, ctx) {
  const { sid, message, finalReply, mode } = ctx;
  const composerSelector = '[data-composer-input]';
  const countOf = (haystack, needle) => haystack.split(needle).length - 1;
  ev.data.turns = ev.data.turns || {};
  const turnData = { mode, message, finalReply, startedAt: new Date().toISOString() };
  ev.data.turns[mode] = turnData;

  await waitUntil(async () => { const s = await chatState(page, sid, TOOL); return s.sessionId === sid && s.composer.found ? s : null; }, 20000, 'Mira composer ready');
  const personalBefore = pickPersonal(await apiGet(options, '/api/mira-projects/personal'));
  if (typeof ctx.personalCountBefore === 'number') ev.check('beforeTurn.' + mode + '.personalCount', personalBefore.length === ctx.personalCountBefore, personalBefore.length, ctx.personalCountBefore);
  await page.click(composerSelector);
  ev.data.interactions.push('ui:click:composer:' + mode);
  await page.type(composerSelector, message);
  ev.data.interactions.push('ui:type:' + message);
  await sleep(250);
  let state = await chatState(page, sid, TOOL);
  ev.check('composer.' + mode + '.draftTyped', state.composer.text.replace(/\s+/g, ' ').trim().includes(message), state.composer.text.slice(0, 300), message);
  const baseFinalCount = countOf(state.rawText, finalReply);
  const baseToolRows = state.nodes.filter((n) => n.kind === 'tool-call').length;
  const stubOffset = readStubLog(options.stubLogPath).length;
  const eventsBefore = hubSummary(readHubEvents(options.dshHome));
  const storeBefore = sessionStoreInfo(options.dshHome, sid);
  turnData.before = {
    personalCount: personalBefore.length, baseFinalCount, baseToolRows, stubOffset,
    hubEvents: eventsBefore, store: { dirs: storeBefore.dirs, dirCount: storeBefore.dirCount, targetDir: storeBefore.targetDir, targetBytes: storeBefore.targetBytes },
  };
  ev.check('store.beforeTurn.' + mode + '.hubSessionDirPresent', Boolean(storeBefore.targetDir), { targetDir: storeBefore.targetDir, dirs: storeBefore.dirCount }, 'DSH session dir for ' + sid);

  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  ev.data.interactions.push('ui:key:Enter:' + mode);

  let submitted = false;
  const submitDeadline = Date.now() + 5000;
  while (Date.now() < submitDeadline) {
    const s = await chatState(page, sid, TOOL);
    if (!s.composer.text.includes(message) || s.nodes.some((n) => n.text.includes(message))) { submitted = true; break; }
    await sleep(100);
  }
  if (!submitted) {
    const s = await chatState(page, sid, TOOL);
    const sendButton = s.buttons.find((b) => b.label === '发送消息' && !b.disabled);
    if (sendButton) {
      await page.click('button[aria-label="发送消息"]');
      ev.data.interactions.push('ui:click:send-button:' + mode);
      const d = Date.now() + 5000;
      while (Date.now() < d) { const t = await chatState(page, sid, TOOL); if (!t.composer.text.includes(message) || t.nodes.some((n) => n.text.includes(message))) { submitted = true; break; } await sleep(100); }
    }
  }
  ev.check('composer.' + mode + '.submitted', submitted, (await chatState(page, sid, TOOL)).composer, 'draft sent (cleared or user node appears)');

  const started = Date.now();
  const deadline = started + 150000;
  const timeline = [];
  let lastKey = '';
  let streamingShot = false;
  let finalState = null;
  let settled = false;
  let stableSince = 0;
  let prevSignature = null;
  while (Date.now() < deadline) {
    const s = await chatState(page, sid, TOOL);
    const key = JSON.stringify([s.streamingMarkers, s.nodes.map((n) => [n.kind, n.streaming, n.text.slice(-200)]), s.rawText.slice(-700), s.composer.text.length]);
    if (key !== lastKey) {
      lastKey = key;
      const sample = { atMs: Date.now() - started, streamingMarkers: s.streamingMarkers, anyNodeStreaming: s.nodes.some((n) => n.streaming), textTail: s.rawText.slice(-600), nodeKinds: s.nodes.map((n) => [n.kind, n.streaming]), composerChars: s.composer.text.length };
      timeline.push(sample);
      const partial = s.rawText.includes(finalReply.slice(0, finalReply.length - 2)) && !s.rawText.includes(finalReply);
      if (!streamingShot && (s.streamingMarkers > 0 || sample.anyNodeStreaming || partial)) {
        streamingShot = true;
        turnData.streamingSample = sample;
        await ev.shot(page, ctx.streamShot);
      }
    }
    const userShown = s.nodes.some((n) => n.text.includes(message)) || s.rawText.includes(message);
    const finalShown = countOf(s.rawText, finalReply) > baseFinalCount;
    const signature = JSON.stringify([s.rawText, s.nodes.map((n) => [n.kind, n.text]), s.cards.map((c) => [c.tool, c.state, c.text]), s.composer.text]);
    const now = Date.now();
    if (signature !== prevSignature) { prevSignature = signature; stableSince = now; }
    if (userShown && finalShown && s.composer.text.length === 0 && now - stableSince >= 1800) { finalState = s; settled = true; break; }
    await sleep(70);
  }
  turnData.timeline = timeline;
  if (!settled) {
    const last = await chatState(page, sid, TOOL);
    ev.data.failureDiagnostics = { mode, last, timeline };
    throw new Error('Mira ' + mode + ' turn did not settle within ' + (Date.now() - started) + ' ms; composer=' + JSON.stringify(last.composer) + ' rawTail=' + JSON.stringify(last.rawText.slice(-400)));
  }
  finalState = await revealCompletedTurn(page, ev, sid, TOOL, 'live:' + mode);
  finalState = await waitQuiescent(page, sid, TOOL);
  turnData.settledUi = {
    sessionId: finalState.sessionId, nodes: finalState.nodes.map((n) => ({ key: n.key, kind: n.kind, turn: n.turn, streaming: n.streaming, text: n.kind === 'tool-call' ? n.text.slice(0, 1000) : undefined })).map((n) => roundTrip(n)),
    rawTextTail: finalState.rawText.slice(-1400), cards: finalState.cards,
  };
  if (mode === 'save') turnData.toolDom = await callPage(page, inToolDom, sid);
  await ev.shot(page, ctx.finalShot);

  ev.check('ui.' + mode + '.userMessageVisible', finalState.rawText.includes(message), finalState.rawText.slice(-900), message);
  ev.check('ui.' + mode + '.finalReplyVisible', finalState.rawText.includes(finalReply), finalState.rawText.slice(-900), finalReply);
  const toolRows = finalState.nodes.filter((n) => n.kind === 'tool-call').length;
  if (mode === 'save') ev.check('ui.save.toolCallRowPresentForHubTool', toolRows > baseToolRows, { baseToolRows, toolRows, nodeKinds: finalState.nodes.map((n) => n.kind) }, '> ' + baseToolRows);
  else ev.check('ui.' + mode + '.noNewToolCallRow', toolRows === baseToolRows, { baseToolRows, toolRows, nodeKinds: finalState.nodes.map((n) => n.kind) }, baseToolRows);

  const partialPrefix = finalReply.slice(0, finalReply.length - 2);
  const partialSeen = timeline.some((t) => t.textTail.includes(partialPrefix) && !t.textTail.includes(finalReply));
  const streamingMarkerSeen = timeline.some((t) => t.streamingMarkers > 0 || t.anyNodeStreaming);
  turnData.streaming = { partialSeen, streamingMarkerSeen, samples: timeline.length, partialPrefix };
  ev.check('ui.' + mode + '.streamedIncrementally', partialSeen || streamingMarkerSeen, { partialSeen, streamingMarkerSeen, samples: timeline.length }, 'partial reply text or live data-streaming marker observed before final reply');

  const mirrored = await waitUntil(async () => {
    const snap = await apiGet(options, '/api/mira-projects/personal');
    const msgs = pickPersonal(snap);
    const last = msgs.at(-1);
    if (last && last.kind === 'assistant' && last.text === finalReply && msgs.length === personalBefore.length + 2) return { snap, msgs };
    return null;
  }, 30000, 'Mira ' + mode + ' turn mirrored into persisted personal conversation');
  const msgsAfter = mirrored.msgs;
  ev.check('api.' + mode + '.addedHumanAndAssistant', msgsAfter.length === personalBefore.length + 2, msgsAfter.length, personalBefore.length + 2);
  ev.check('api.' + mode + '.historyBeforeUnchanged', JSON.stringify(msgsAfter.slice(0, personalBefore.length)) === JSON.stringify(personalBefore), { beforeCount: personalBefore.length, oldLast: msgsAfter.slice(0, personalBefore.length).at(-1) ?? null }, { beforeCount: personalBefore.length, oldLast: personalBefore.at(-1) ?? null });
  ev.check('api.' + mode + '.personalSessionSame', mirrored.snap.sessionId === sid, mirrored.snap.sessionId ?? null, sid);
  const human = msgsAfter[personalBefore.length];
  const assistant = msgsAfter[personalBefore.length + 1];
  ev.check('api.' + mode + '.humanMessagePersisted', Boolean(human && human.kind === 'human' && human.author === 'owner' && human.text === message && human.native === true && typeof human.id === 'string' && human.id.length > 0), human ?? null, { kind: 'human', author: 'owner', text: message, native: true, id: 'non-empty' });
  ev.check('api.' + mode + '.assistantMessagePersisted', Boolean(assistant && assistant.kind === 'assistant' && assistant.author === 'mira' && assistant.text === finalReply && assistant.native === true), assistant ?? null, { kind: 'assistant', author: 'mira', text: finalReply, native: true });
  ev.check('api.' + mode + '.messageOrder', Boolean(human && assistant && human.seq < assistant.seq && msgsAfter.every((m, i) => i === 0 || msgsAfter[i - 1].seq < m.seq)), { humanSeq: human?.seq ?? null, assistantSeq: assistant?.seq ?? null }, 'strictly increasing seq, human before assistant');
  ev.check('api.' + mode + '.allMessagesNative', msgsAfter.length > 0 && msgsAfter.every((m) => m.native === true), msgsAfter.map((m) => m.native), 'all true');
  turnData.messages = msgsAfter;

  // Stub traffic: role prompt, offered hub tool, scripted call/result or memory/look-dependent final reply.
  const newEntries = readStubLog(options.stubLogPath).slice(stubOffset);
  const calls = newEntries.filter((e) => e.event === 'chat.completions');
  const summaries = calls.map(summarizeStubCall);
  turnData.stubTraffic = { offset: stubOffset, requests: calls.length, calls: summaries };
  const isMira = (e) => e.prompt?.personalAssistant === true && Array.isArray(e.tools) && e.tools.includes(TOOL);
  const offered = calls.filter(isMira);
  ev.check('stub.' + mode + '.personalAssistantRequest', offered.length > 0, summaries.map((x) => ({ decision: x.decision, offeredToolCount: x.offeredToolCount, tools: calls[summaries.indexOf(x)]?.tools })), { promptPersonalAssistant: true, offers: TOOL });
  if (mode === 'save') {
    const callIndex = calls.findIndex((e) => e.decision === 'mira_tool_call' && isMira(e) && e.toolCall?.name === TOOL && e.toolCall?.arguments === STUB_MEMORY_TOOL_ARGS);
    ev.check('stub.save.scriptedHubToolCallRequested', callIndex >= 0, summaries, { decision: 'mira_tool_call', tool: { name: TOOL, arguments: STUB_MEMORY_TOOL_ARGS } });
    const call = callIndex >= 0 ? calls[callIndex] : null;
    ev.check('stub.save.offersHubAboutRemember', Boolean(call && call.tools.includes(TOOL)), call ? call.tools : null, TOOL + ' among offered tools');
    ev.check('stub.save.miraRolePromptSent', Boolean(call && call.prompt?.personalAssistant === true), call ? call.prompt : null, { personalAssistant: true });
    let finalIndex = -1;
    let result = null;
    if (callIndex >= 0) {
      for (let i = callIndex + 1; i < calls.length; i++) {
        const e = calls[i];
        const r = (e.toolResults || []).find((x) => x.toolCallId === STUB_MEMORY_CALL_ID);
        // DSH 0.3 may append a user-role live-context snapshot after the tool result, so lastRole is not necessarily 'tool'.
        if (e.decision === 'mira_final' && !e.toolCall && r) { finalIndex = i; result = r; break; }
      }
    }
    ev.check('stub.save.toolResultReturnedToModel', finalIndex > callIndex, summaries, { decision: 'mira_final', toolCallId: STUB_MEMORY_CALL_ID, toolResultInRequest: true });
    let parsed = null;
    try { parsed = result ? JSON.parse(result.content) : null; } catch { parsed = null; }
    ev.check('stub.save.hubToolReturnedStructuredResult', Boolean(result && parsed && parsed.ok === true && typeof parsed.itemId === 'string' && parsed.itemId.startsWith('ab_')), result ?? null, { ok: true, itemId: 'ab_...' });
    turnData.toolResult = { toolCallId: result ? result.toolCallId : null, parsed, content: result ? result.content : null };
  } else {
    const trigger = mode === 'use' ? STUB_MEMORY_USE_TRIGGER : STUB_MEMORY_RESTART_TRIGGER;
    const finalIndex = calls.findIndex((e) => isMira(e) && e.decision === 'mira_final' && e.prompt?.trigger === trigger && !e.toolCall);
    ev.check('stub.' + mode + '.finalReplyDrivenByMemory', finalIndex >= 0, summaries.map((s, i) => ({ decision: s.decision, trigger: calls[i].prompt?.trigger ?? null, aboutMemorySeen: calls[i].prompt?.aboutMemorySeen ?? null, lookNameSeen: calls[i].prompt?.lookNameSeen ?? null, lastRole: s.lastRole })), { decision: 'mira_final', trigger });
    const finalCall = finalIndex >= 0 ? calls[finalIndex] : null;
    ev.check('stub.' + mode + '.aboutMemoryMaterializedInPrompt', Boolean(finalCall && finalCall.prompt?.aboutMemorySeen === true), finalCall ? finalCall.prompt : null, { aboutMemorySeen: true });
    ev.check('stub.' + mode + '.aboutMemoryInUserRoleSnapshot', Boolean(finalCall && finalCall.prompt?.memoryInUserMessage === true), finalCall ? finalCall.prompt : null, { memoryInUserMessage: true });
    ev.check('stub.' + mode + '.offersHubAboutRemember', Boolean(finalCall && finalCall.tools.includes(TOOL)), finalCall ? finalCall.tools : null, TOOL);
    if (mode === 'restart') ev.check('stub.restart.savedLookNameMaterializedInPrompt', Boolean(finalCall && finalCall.prompt?.lookNameSeen === true), finalCall ? finalCall.prompt : null, { lookNameSeen: true });
    ev.check('stub.' + mode + '.noScriptedToolCall', calls.filter(isMira).every((e) => !e.toolCall), summaries.map((s) => ({ decision: s.decision, toolCall: s.toolCall })), 'no tool call for this turn');
  }

  // Hub event log + DSH session files on disk.
  const eventsAfter = hubSummary(readHubEvents(options.dshHome));
  const storeAfter = sessionStoreInfo(options.dshHome, sid);
  turnData.after = {
    hubEvents: eventsAfter,
    store: { dirs: storeAfter.dirs, dirCount: storeAfter.dirCount, targetDir: storeAfter.targetDir, targetBytes: storeAfter.targetBytes },
  };
  ev.check('store.' + mode + '.noNewSessionDir', JSON.stringify(storeAfter.dirs) === JSON.stringify(storeBefore.dirs), storeAfter.dirs, storeBefore.dirs);
  ev.check('store.' + mode + '.hubSessionFileGrew', storeAfter.targetBytes > storeBefore.targetBytes, storeAfter.targetBytes, '> ' + storeBefore.targetBytes);
  ev.check('store.' + mode + '.hubMessagesMirroredAsEvents', eventsAfter.messagePosted === eventsBefore.messagePosted + 2, { before: eventsBefore.messagePosted, after: eventsAfter.messagePosted }, 'exactly +2 (human + assistant)');
  const assistantEvent = readHubEvents(options.dshHome).filter((e) => e.type === 'message.posted' && e.author?.kind === 'assistant' && e.author?.id === 'mira').at(-1) ?? null;
  ev.check('store.' + mode + '.assistantReplyPostedInHubEvents', Boolean(assistantEvent && assistantEvent.text === finalReply), assistantEvent ? { author: assistantEvent.author, text: assistantEvent.text } : null, { author: { kind: 'assistant', id: 'mira' }, text: finalReply });
  ev.check('store.' + mode + '.assistantEventCountGrewOnce', eventsAfter.assistantMessagesPosted === eventsBefore.assistantMessagesPosted + 1, { before: eventsBefore.assistantMessagesPosted, after: eventsAfter.assistantMessagesPosted }, '=== +1');
  if (mode === 'save') {
    ev.check('store.save.hubRememberToolCalledOk', eventsAfter.toolCalledRememberOk === eventsBefore.toolCalledRememberOk + 1 && eventsAfter.toolCalledRemember === eventsBefore.toolCalledRemember + 1, { before: eventsBefore, after: eventsAfter }, 'tool.called ' + TOOL + ' ok +1');
    ev.check('store.save.aboutAddedEventPersisted', eventsAfter.aboutAdded === eventsBefore.aboutAdded + 1, { before: eventsBefore.aboutAdded, after: eventsAfter.aboutAdded }, '+1');
  } else {
    ev.check('store.' + mode + '.noExtraHubToolOrMemoryEvent', eventsAfter.toolCalledRemember === eventsBefore.toolCalledRemember && eventsAfter.aboutAdded === eventsBefore.aboutAdded, { before: eventsBefore, after: eventsAfter }, 'no new tool call / about.added');
  }

  turnData.finishedAt = new Date().toISOString();
  return { finalState, snap: mirrored.snap, msgs: msgsAfter, human, assistant, hubEvents: eventsAfter, store: storeAfter, calls, summaries, timeline, toolResult: turnData.toolResult ?? null };
}

// ---------- Phase 1: before Web restart ----------

export async function runMiraBeforeRestart(page, options) {
  const ev = new MiraEvidence('before-restart', options, 'mira.verify.mira-assistant/v1');
  const shared = options.shared;
  let result = null;
  try {
    ev.data.interactions.push('scenario:mira-before-restart');
    const sid = await openMira(page, ev, options);
    ev.data.sessionId = sid;
    shared.mira = { ...(shared.mira || {}), sessionId: sid };
    await sleep(500);
    const initialSnap = await apiGet(options, '/api/mira-projects/personal');
    const personal0 = pickPersonal(initialSnap);
    ev.check('api.personalSnapshotBoundToHubSession', Boolean(initialSnap.enabled !== false && initialSnap.sessionId === sid), { enabled: initialSnap.enabled ?? null, sessionId: initialSnap.sessionId ?? null }, { sessionId: sid });
    ev.data.initial = { messages: personal0, look: initialSnap.look ?? null, personalEnabled: initialSnap.enabled ?? null };
    const chat0 = await waitQuiescent(page, sid, TOOL, 700, 8000);
    ev.data.initial.chat = { sessionId: chat0.sessionId, nodes: chat0.nodes.map((n) => ({ key: n.key, kind: n.kind, text: n.kind === 'tool-call' ? '' : n.text.slice(0, 500) })), rawTextTail: chat0.rawText.slice(-800), composerFound: chat0.composer.found };
    ev.check('ui.assistantConversationOpenedInNativeSurface', chat0.sessionId === sid && chat0.composer.found, { sessionId: chat0.sessionId, composerFound: chat0.composer.found }, { sessionId: sid, composerFound: true });
    await ev.shot(page, '01-mira-opened');

    const more0 = await openMiraMore(page, ev);
    const wantedRows = ['名字、性格与快捷键', '记忆', '助理与模型'];
    ev.check('ui.miraHomeShowsVisibleSettingsRows', wantedRows.every((t) => more0.rows.some((r) => r.title.includes(t) || r.text.includes(t))), more0.rows, wantedRows);
    ev.data.initial.more = more0;
    await ev.shot(page, '02-mira-settings');

    const memory0 = await openMemoryTab(page, ev);
    ev.check('ui.memoryTabLoadedForOwner', memory0.title === '记忆' && memory0.loaded, memory0, { title: '记忆', loaded: true });
    ev.check('ui.noSavedMemoryBeforeFirstTurn', !memory0.rows.some((r) => r.text.includes(STUB_MEMORY_TEXT)), memory0.rows, 'no ' + STUB_MEMORY_TEXT);
    ev.data.initial.memory = memory0;
    await ev.shot(page, '03-memory-before');

    const models0 = await apiGet(options, '/api/mira-projects/models');
    ev.check('api.personalStrategyInitiallyEmpty', Boolean(models0.strategies && models0.strategies[''] === ''), models0.strategies ?? null, { '': '' });

    // Turn 1: owner asks Mira to remember; deterministic model triggers hub_about_remember and consumes its result.
    const turnSave = await sendMiraTurn(page, ev, options, {
      sid, message: STUB_MEMORY_TRIGGER, finalReply: STUB_MEMORY_SAVED_REPLY, mode: 'save',
      streamShot: '04-memory-save-streaming', finalShot: '05-memory-save-final',
    });
    const today1 = await apiGet(options, '/api/mira-projects/today');
    const aboutItems = Array.isArray(today1.about) ? today1.about : [];
    const matches = aboutItems.filter((a) => a.text === STUB_MEMORY_TEXT && (a.forgottenAt ?? null) === null);
    ev.check('api.todayListsExactlyOneNewAboutMemory', matches.length === 1, aboutItems.map((a) => ({ id: a.id, text: a.text, source: a.source, forgottenAt: a.forgottenAt ?? null })), 'one live ' + STUB_MEMORY_TEXT);
    const item = matches[0] || null;
    ev.check('api.aboutMemoryLinkedToOwnerQuoteAndMessage', Boolean(item && item.source?.kind === 'said' && item.source?.quote === STUB_MEMORY_QUOTE && item.source?.messageId === turnSave.human?.id && typeof item.source?.ref === 'string'), item ? item.source : null, { kind: 'said', quote: STUB_MEMORY_QUOTE, messageId: turnSave.human?.id });
    ev.check('api.aboutMemoryIdMatchesHubToolResult', Boolean(item && turnSave.toolResult?.parsed?.itemId === item.id), { todayItemId: item ? item.id : null, toolResult: turnSave.toolResult?.parsed ?? null }, { itemId: item ? item.id : null });
    ev.data.memory = { item: item ?? null, toolResult: turnSave.toolResult ?? null };
    shared.mira.aboutItemId = item ? item.id : null;

    const hubRawAfterSave = readHubEvents(options.dshHome);
    const addedTo = hubRawAfterSave.filter((e) => e.type === 'about.added' && e.text === STUB_MEMORY_TEXT).at(-1) || null;
    ev.check('store.save.aboutAddedEventCarriesOwnerSource', Boolean(addedTo && addedTo.itemId === item?.id && addedTo.source?.kind === 'said' && addedTo.source?.quote === STUB_MEMORY_QUOTE && addedTo.source?.messageId === turnSave.human?.id && addedTo.by?.kind === 'assistant' && addedTo.by?.id === 'mira'), addedTo, { itemId: item?.id, source: { kind: 'said', quote: STUB_MEMORY_QUOTE, messageId: turnSave.human?.id }, by: { kind: 'assistant', id: 'mira' } });

    const mem1 = await waitUntil(async () => {
      const u = await callPage(page, inMemoryUi);
      return u.title === '记忆' && u.rows.some((r) => r.text.includes(STUB_MEMORY_TEXT)) ? u : null;
    }, 15000, 'memory tab to show ' + STUB_MEMORY_TEXT);
    const memRow = mem1.rows.find((r) => r.text.includes(STUB_MEMORY_TEXT)) || null;
    ev.check('ui.memoryTabShowsSavedMemory', Boolean(memRow && memRow.text === STUB_MEMORY_TEXT), memRow, { text: STUB_MEMORY_TEXT });
    ev.check('ui.memoryRowShowsOwnerQuote', Boolean(memRow && memRow.meta.includes(STUB_MEMORY_QUOTE)), memRow ? memRow.meta : null, 'quote ' + STUB_MEMORY_QUOTE);
    ev.data.memory.ui = mem1;
    shared.mira.memoryUi = mem1;
    await ev.shot(page, '06-memory-saved');

    // Turn 2: follow-up only gets the memory-dependent answer when the durable about-user snapshot is really sent.
    const turnUse = await sendMiraTurn(page, ev, options, {
      sid, message: STUB_MEMORY_USE_TRIGGER, finalReply: STUB_MEMORY_USED_REPLY, mode: 'use',
      personalCountBefore: turnSave.msgs.length,
      streamShot: '07-memory-use-streaming', finalShot: '08-memory-use-final',
    });
    ev.check('memory.followUpUsesRememberedAllergy', turnUse.assistant.text === STUB_MEMORY_USED_REPLY && turnUse.assistant.text.includes('不要选带花生的菜'), turnUse.assistant.text, STUB_MEMORY_USED_REPLY);
    ev.data.memory.usedReply = STUB_MEMORY_USED_REPLY;

    // Settings 1: personal model strategy is editable in the visible agents/models tab and persisted via API.
    const agentsUi0 = await openAgentsTab(page, ev);
    const strat0 = agentsUi0.strategies[0] || null;
    ev.check('ui.agentsAndModelsTabShowsPersonalStrategyEmpty', Boolean(strat0 && strat0.button === '自己写' && strat0.text === ''), strat0, { button: '自己写', text: '' });
    await page.clickNamed('自己写', { selector: '.mp4-strategy button.mp4-link-btn', timeoutMs: 10000 });
    ev.data.interactions.push('ui:click:strategy-edit');
    await waitUntil(async () => { const u = await callPage(page, inAgentsUi); return u.strategies[0]?.editing ? u : null; }, 8000, 'strategy textarea open');
    await page.fill('.mp4-strategy-input', STRATEGY_TEXT);
    ev.data.interactions.push('ui:fill:model-strategy');
    const editUi = await callPage(page, inAgentsUi);
    ev.check('ui.strategyEditorAcceptedInput', editUi.strategies[0]?.input === STRATEGY_TEXT, editUi.strategies[0]?.input ?? null, STRATEGY_TEXT);
    await page.clickNamed('保存', { selector: '.mp4-strategy-acts button', timeoutMs: 10000 });
    ev.data.interactions.push('ui:click:strategy-save');
    const savedUi = await waitUntil(async () => {
      const u = await callPage(page, inAgentsUi);
      const api = await apiGet(options, '/api/mira-projects/models');
      return u.strategies[0] && !u.strategies[0].editing && u.strategies[0].text.includes(STRATEGY_TEXT) && api.strategies && api.strategies[''] === STRATEGY_TEXT ? { u, api } : null;
    }, 15000, 'model strategy saved in UI and API');
    ev.check('settings.modelStrategySavedAndVisibleInUi', savedUi.u.strategies[0].text.includes(STRATEGY_TEXT), savedUi.u.strategies[0], STRATEGY_TEXT);
    ev.check('settings.modelStrategyPersistedInApi', savedUi.api.strategies[''] === STRATEGY_TEXT, savedUi.api.strategies[''] ?? null, STRATEGY_TEXT);
    ev.data.settings = { strategy: STRATEGY_TEXT, strategyUi: savedUi.u.strategies[0] };
    shared.mira.strategy = STRATEGY_TEXT;
    await ev.shot(page, '09-settings-strategy');

    // Settings 2: assistant look/name via LookStudio; the new name reaches the next hub model request.
    await openMiraMore(page, ev);
    await page.clickNamed('名字、性格与快捷键', { selector: '.mp4-setrow', contains: true, timeoutMs: 10000 });
    ev.data.interactions.push('ui:click:assistant-look-row');
    const studioOpen = await waitUntil(async () => { const u = await callPage(page, inStudioUi); return u.open && u.nameValue !== null ? u : null; }, 10000, 'assistant look studio modal');
    ev.data.studio = { before: studioOpen };
    await page.fill('input.mp4-studio-name', STUB_LOOK_NAME);
    ev.data.interactions.push('ui:fill:assistant-name:' + STUB_LOOK_NAME);
    const typedStudio = await callPage(page, inStudioUi);
    ev.check('ui.studioAcceptedNewAssistantName', typedStudio.open && typedStudio.nameValue === STUB_LOOK_NAME, typedStudio.nameValue, STUB_LOOK_NAME);
    if ((typedStudio.buttons || []).some((b) => b.label === '下一步' && !b.disabled)) {
      await page.clickNamed('下一步', { selector: '.mp4-studio-foot button', timeoutMs: 8000 });
      ev.data.interactions.push('ui:click:studio-next');
      await sleep(400);
    }
    const beforeSaveStudio = await callPage(page, inStudioUi);
    ev.check('ui.studioFinishEnabledForNamedAssistant', beforeSaveStudio.open && (beforeSaveStudio.buttons || []).some((b) => b.label === '完成' && !b.disabled), beforeSaveStudio, '完成 enabled');
    await page.clickNamed('完成', { selector: '.mp4-studio-foot button', timeoutMs: 8000 });
    ev.data.interactions.push('ui:click:studio-finish');
    const lookSaved = await waitUntil(async () => {
      const u = await callPage(page, inStudioUi);
      if (u.open) return null;
      const p = await apiGet(options, '/api/mira-projects/personal');
      return p.look?.name === STUB_LOOK_NAME ? p : null;
    }, 15000, 'assistant name saved and studio closed');
    ev.check('settings.assistantNamePersisted', lookSaved.look?.name === STUB_LOOK_NAME, lookSaved.look ?? null, { name: STUB_LOOK_NAME });
    const moreAfterLook = await openMiraMore(page, ev);
    const lookRow = moreAfterLook.rows.find((r) => r.title.includes('名字、性格与快捷键')) || null;
    ev.check('ui.settingsRowShowsNewAssistantName', Boolean(lookRow && lookRow.desc.includes(STUB_LOOK_NAME)), lookRow, 'desc includes ' + STUB_LOOK_NAME);
    ev.data.studio.after = { look: lookSaved.look, row: lookRow };
    shared.mira.lookName = STUB_LOOK_NAME;
    await ev.shot(page, '10-settings-look');

    // In-place refresh: same native DSH session, history, memory and both settings remain.
    await page.reload({ timeoutMs: 60000 });
    ev.data.interactions.push('ui:reload');
    const sidReload = await openMira(page, ev, options, sid);
    ev.check('reload.samePersonalSession', sidReload === sid, sidReload, sid);
    await waitUntil(async () => {
      const s = await chatState(page, sid, TOOL);
      return s.sessionId === sid && s.rawText.includes(STUB_MEMORY_SAVED_REPLY) && s.rawText.includes(STUB_MEMORY_USED_REPLY) && s.rawText.includes(STUB_MEMORY_TRIGGER) && s.rawText.includes(STUB_MEMORY_USE_TRIGGER) ? s : null;
    }, 20000, 'Mira history rendered after reload');
    const chatReload = await waitQuiescent(page, sid, TOOL);
    ev.data.reload = {
      conversation: { sessionId: chatReload.sessionId, nodes: chatReload.nodes.map((n) => ({ key: n.key, kind: n.kind, text: n.kind === 'tool-call' ? '' : n.text.slice(0, 800) })), rawText: chatReload.rawText, composerFound: chatReload.composer.found },
    };
    ev.check('reload.conversationShowsAllTurns', chatReload.rawText.includes(STUB_MEMORY_TRIGGER) && chatReload.rawText.includes(STUB_MEMORY_SAVED_REPLY) && chatReload.rawText.includes(STUB_MEMORY_USE_TRIGGER) && chatReload.rawText.includes(STUB_MEMORY_USED_REPLY), chatReload.rawText.slice(-1500), 'all four turn messages');
    await ev.shot(page, '11-reload-conversation');
    const snapReload = await apiGet(options, '/api/mira-projects/personal');
    const msgsReload = pickPersonal(snapReload);
    ev.check('reload.personalHistoryUnchanged', JSON.stringify(msgsReload) === JSON.stringify(turnUse.msgs), { count: msgsReload.length, last: msgsReload.at(-1) ?? null }, { count: turnUse.msgs.length, last: turnUse.msgs.at(-1) ?? null });
    ev.check('reload.personalSessionBindingUnchanged', snapReload.sessionId === sid, snapReload.sessionId ?? null, sid);
    const moreReload = await openMiraMore(page, ev);
    const lookRowReload = moreReload.rows.find((r) => r.title.includes('名字、性格与快捷键')) || null;
    ev.check('reload.assistantNameVisibleInSettings', Boolean(lookRowReload && lookRowReload.desc.includes(STUB_LOOK_NAME)), lookRowReload, 'desc includes ' + STUB_LOOK_NAME);
    await ev.shot(page, '12-reload-settings-look');
    const agentsReload = await openAgentsTab(page, ev);
    ev.check('reload.modelStrategyVisibleInUi', Boolean(agentsReload.strategies[0] && agentsReload.strategies[0].text.includes(STRATEGY_TEXT)), agentsReload.strategies[0] ?? null, 'text includes ' + STRATEGY_TEXT);
    const modelsReload = await apiGet(options, '/api/mira-projects/models');
    ev.check('reload.modelStrategyPersistedInApi', Boolean(modelsReload.strategies && modelsReload.strategies[''] === STRATEGY_TEXT), modelsReload.strategies ? modelsReload.strategies[''] : null, STRATEGY_TEXT);
    await ev.shot(page, '13-reload-settings-strategy');
    await openMemoryTab(page, ev);
    const memUiReload = await waitUntil(async () => { const u = await callPage(page, inMemoryUi); return u.rows.some((r) => r.text.includes(STUB_MEMORY_TEXT)) ? u : null; }, 15000, 'memory row after reload');
    const memRowReload = memUiReload.rows.find((r) => r.text.includes(STUB_MEMORY_TEXT)) || null;
    ev.check('reload.memoryVisibleInUiWithQuote', Boolean(memRowReload && memRowReload.meta.includes(STUB_MEMORY_QUOTE)), memRowReload, { text: STUB_MEMORY_TEXT, quote: STUB_MEMORY_QUOTE });
    const todayReload = await apiGet(options, '/api/mira-projects/today');
    const itemReload = (todayReload.about || []).find((a) => a.id === item?.id && a.text === STUB_MEMORY_TEXT && (a.forgottenAt ?? null) === null) || null;
    ev.check('reload.memoryPersistedInTodayApi', Boolean(itemReload && itemReload.source?.quote === STUB_MEMORY_QUOTE), itemReload ?? null, { id: item?.id, text: STUB_MEMORY_TEXT, source: { quote: STUB_MEMORY_QUOTE } });
    await ev.shot(page, '14-reload-memory');
    ev.data.reload.memoryUi = memUiReload;
    ev.data.reload.today = todayReload;
    ev.data.reload.models = modelsReload;
    shared.mira.expectedMessages = pickPersonal(await apiGet(options, '/api/mira-projects/personal'));
    shared.mira.aboutItemId = item ? item.id : shared.mira.aboutItemId;
    shared.mira.sessionStoreDirs = sessionStoreInfo(options.dshHome, sid).dirs;
    result = { sessionId: sid, checksPassed: ev.data.checks.filter((c) => c.ok).length, checksTotal: ev.data.checks.length, evidence: ev.fileName(), screenshots: ev.data.screenshots, memoryId: shared.mira.aboutItemId, strategy: STRATEGY_TEXT, lookName: STUB_LOOK_NAME };
  } catch (error) {
    ev.data.status = 'failed';
    ev.data.finishedAt = new Date().toISOString();
    ev.data.failure = { message: String(error && error.stack ? error.stack : error), lastChecks: ev.data.checks.slice(-8) };
    ev.save();
    throw error;
  }
  ev.data.status = 'passed';
  ev.data.finishedAt = new Date().toISOString();
  ev.save();
  return result;
}

// ---------- Phase 2: after full DSH Web (PID1) restart ----------

export async function runMiraAfterRestart(page, options) {
  const ev = new MiraEvidence('after-restart', options, 'mira.verify.mira-assistant/v1');
  const shared = options.shared;
  let result = null;
  try {
    const mira = shared.mira || null;
    const miraBaseline = roundTrip((mira && mira.expectedMessages) || []);
    ev.check('shared.beforeRestartEvidenceAvailable', Boolean(mira && mira.sessionId && Array.isArray(mira.expectedMessages) && mira.expectedMessages.length >= 4 && mira.strategy && mira.lookName && mira.aboutItemId), mira ? { sessionId: mira.sessionId, messageCount: mira.expectedMessages ? mira.expectedMessages.length : null, strategy: mira.strategy ?? null, lookName: mira.lookName ?? null, aboutItemId: mira.aboutItemId ?? null } : null, 'persisted Mira session/memory/settings from before-restart');
    const sidExpected = mira.sessionId;
    // Ticket #11 runs between Mira's two phases and legitimately continues the same hub conversation from the owner's composer
    // (foreground turns sent while background jobs run, fail, cancel and retry). Its recorded pre-restart hub history replaces
    // Mira's snapshot only when her snapshot is an exact ordered prefix of it; otherwise the original snapshot stands and the checks fail.
    const laterHistory = shared.background && Array.isArray(shared.background.personalMessages) ? roundTrip(shared.background.personalMessages) : null;
    const laterKeepsMiraBaseline = Boolean(laterHistory && laterHistory.length >= miraBaseline.length && JSON.stringify(laterHistory.slice(0, miraBaseline.length)) === JSON.stringify(miraBaseline));
    const expectedBeforeRestart = laterKeepsMiraBaseline ? laterHistory : miraBaseline;
    if (laterHistory) ev.check('restart.laterForegroundTurnsKeepMiraHistoryAsPrefix', laterKeepsMiraBaseline, { baseline: miraBaseline.length, later: laterHistory.length, prefixIds: laterHistory.slice(0, miraBaseline.length).map((m) => m.id) }, { baseline: miraBaseline.length, prefixExact: true });
    ev.data.interactions.push('scenario:mira-after-restart');
    const sid = await openMira(page, ev, options, sidExpected);
    ev.data.sessionId = sid;
    ev.check('restart.samePersonalSessionId', sid === sidExpected, sid, sidExpected);
    const personal = await apiGet(options, '/api/mira-projects/personal');
    const msgs = pickPersonal(personal);
    ev.check('restart.personalSessionBindingUnchanged', personal.sessionId === sid, personal.sessionId ?? null, sid);
    ev.check('api.historyMatchesBeforeRestart', JSON.stringify(msgs) === JSON.stringify(expectedBeforeRestart), { count: msgs.length, messages: msgs }, { count: expectedBeforeRestart.length, messages: expectedBeforeRestart });
    ev.check('api.lookPersistedAcrossRestart', personal.look?.name === mira.lookName, personal.look ?? null, { name: mira.lookName });
    ev.data.startup = { sessionId: sid, messages: msgs, look: personal.look ?? null };
    await waitUntil(async () => {
      const s = await chatState(page, sid, TOOL);
      return s.sessionId === sid && s.rawText.includes(STUB_MEMORY_TRIGGER) && s.rawText.includes(STUB_MEMORY_SAVED_REPLY) && s.rawText.includes(STUB_MEMORY_USE_TRIGGER) && s.rawText.includes(STUB_MEMORY_USED_REPLY) ? s : null;
    }, 25000, 'Mira history rendered after full Web restart');
    const sQuiet = await waitQuiescent(page, sid, TOOL);
    ev.data.startup.ui = { sessionId: sQuiet.sessionId, nodes: sQuiet.nodes.map((n) => ({ key: n.key, kind: n.kind, text: n.kind === 'tool-call' ? '' : n.text.slice(0, 800) })), rawText: sQuiet.rawText, composerFound: sQuiet.composer.found };
    ev.check('restart.uiStillShowsBothTurns', sQuiet.rawText.includes(STUB_MEMORY_TRIGGER) && sQuiet.rawText.includes(STUB_MEMORY_SAVED_REPLY) && sQuiet.rawText.includes(STUB_MEMORY_USE_TRIGGER) && sQuiet.rawText.includes(STUB_MEMORY_USED_REPLY), sQuiet.rawText.slice(-1500), 'all previous turn messages');
    await ev.shot(page, '01-history');

    const models = await apiGet(options, '/api/mira-projects/models');
    ev.check('restart.modelStrategyPersistedInApi', Boolean(models.strategies && models.strategies[''] === mira.strategy), models.strategies ? models.strategies[''] : null, mira.strategy);
    const today = await apiGet(options, '/api/mira-projects/today');
    const liveAbout = (today.about || []).filter((a) => a.text === STUB_MEMORY_TEXT && (a.forgottenAt ?? null) === null);
    ev.check('restart.memoryStillInTodayApi', liveAbout.length === 1 && liveAbout[0].id === mira.aboutItemId && liveAbout[0].source?.quote === STUB_MEMORY_QUOTE, liveAbout, { id: mira.aboutItemId, text: STUB_MEMORY_TEXT, quote: STUB_MEMORY_QUOTE });

    const more = await openMiraMore(page, ev);
    const lookRow = more.rows.find((r) => r.title.includes('名字、性格与快捷键')) || null;
    ev.check('ui.afterRestart.assistantNameVisibleInSettings', Boolean(lookRow && lookRow.desc.includes(mira.lookName)), lookRow, 'desc includes ' + mira.lookName);
    await ev.shot(page, '02-settings-look');
    const agents = await openAgentsTab(page, ev);
    ev.check('ui.afterRestart.modelStrategyVisible', Boolean(agents.strategies[0] && agents.strategies[0].text.includes(mira.strategy)), agents.strategies[0] ?? null, 'text includes ' + mira.strategy);
    await ev.shot(page, '03-settings-strategy');
    await openMemoryTab(page, ev);
    const memUi = await waitUntil(async () => { const u = await callPage(page, inMemoryUi); return u.rows.some((r) => r.text.includes(STUB_MEMORY_TEXT)) ? u : null; }, 15000, 'memory tab after restart');
    const memRow = memUi.rows.find((r) => r.text.includes(STUB_MEMORY_TEXT)) || null;
    ev.check('ui.afterRestart.memoryVisibleWithQuote', Boolean(memRow && memRow.meta.includes(STUB_MEMORY_QUOTE)), memRow ?? null, { text: STUB_MEMORY_TEXT, quote: STUB_MEMORY_QUOTE });
    ev.data.afterRestartUi = { more, agents, memory: memUi, today, models };
    await ev.shot(page, '04-memory');

    // Continue the SAME hub conversation after restart: reply depends on persisted memory AND renamed look context.
    const expectedRestartReply = 'MIRA_MEMORY_RESTART_OK：对花生过敏，我是' + mira.lookName + '。';
    const turn = await sendMiraTurn(page, ev, options, {
      sid, message: STUB_MEMORY_RESTART_TRIGGER, finalReply: expectedRestartReply, mode: 'restart',
      personalCountBefore: expectedBeforeRestart.length,
      streamShot: '05-restart-streaming', finalShot: '06-restart-final',
    });
    ev.check('restart.replyUsesRememberedPreferenceAndRenamedLook', turn.assistant.text === expectedRestartReply && turn.msgs.at(-1).text === expectedRestartReply, turn.assistant.text, expectedRestartReply);
    ev.data.restartTurn = { messages: turn.msgs, hubEvents: turn.hubEvents, store: turn.store };
    const finalSnap = await apiGet(options, '/api/mira-projects/personal');
    const finalMsgs = pickPersonal(finalSnap);
    ev.check('restart.continuationAppendedToSameHistory', finalMsgs.length === expectedBeforeRestart.length + 2 && JSON.stringify(finalMsgs.slice(0, expectedBeforeRestart.length)) === JSON.stringify(expectedBeforeRestart), { count: finalMsgs.length, last: finalMsgs.at(-1) ?? null }, { count: expectedBeforeRestart.length + 2, prefixCount: expectedBeforeRestart.length });
    ev.data.final = { sessionId: finalSnap.sessionId, messages: finalMsgs };
    shared.mira.expectedMessages = finalMsgs;
    shared.mira.restartReply = expectedRestartReply;
    result = { sessionId: sid, checksPassed: ev.data.checks.filter((c) => c.ok).length, checksTotal: ev.data.checks.length, evidence: ev.fileName(), screenshots: ev.data.screenshots, restartReply: expectedRestartReply, finalMessageCount: finalMsgs.length };
  } catch (error) {
    ev.data.status = 'failed';
    ev.data.finishedAt = new Date().toISOString();
    ev.data.failure = { message: String(error && error.stack ? error.stack : error), lastChecks: ev.data.checks.slice(-8) };
    ev.save();
    throw error;
  }
  ev.data.status = 'passed';
  ev.data.finishedAt = new Date().toISOString();
  ev.save();
  return result;
}

// ---------- Phase 3: hub/project tool visibility across coordinator, member and Mira ----------

function findTaskInProject(project, taskId) {
  const seen = new Set();
  let found = null;
  const skip = ['events', 'chat', 'messages', 'memory', 'about', 'notes', 'coordinator'];
  const visit = (node, depth) => {
    if (found || depth > 7 || !node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (!Array.isArray(node) && node.id === taskId && (node.state !== undefined || node.title !== undefined)) { found = node; return; }
    if (Array.isArray(node)) { for (const item of node) visit(item, depth + 1); return; }
    for (const key of Object.keys(node)) {
      if (skip.includes(key)) continue;
      const v = node[key];
      if (v && typeof v === 'object') visit(v, depth + 1);
    }
  };
  visit(project, 0);
  return found;
}

function normalizeTask(node) {
  if (!node) return null;
  return { id: node.id ?? null, title: node.title ?? null, state: node.state ?? null, heldAt: node.held?.at ?? node.heldAt ?? null, held: node.held ?? null };
}

function summarizeRoleCall(e) {
  const tools = Array.isArray(e.tools) ? e.tools : [];
  return {
    at: e.at ?? null, decision: e.decision ?? null, lastRole: e.lastRole ?? null, stream: e.stream === true,
    personalAssistant: e.prompt?.personalAssistant === true, projectCollab: e.prompt?.projectCollab === true, executorRole: e.prompt?.executorRole === true,
    tools, hubNamed: tools.filter((n) => HUB_TOOL_NAMES.includes(n) || String(n).startsWith('hub_')), toolCall: e.toolCall ? { name: e.toolCall.name } : null,
  };
}

export async function runRoleIsolation(page, options) {
  const ev = new MiraEvidence('role-isolation', options, 'mira.verify.role-isolation/v1');
  const shared = options.shared;
  let result = null;
  try {
    const projectId = shared.projectId;
    const taskId = shared.taskId;
    ev.data.projectId = projectId ?? null;
    ev.data.taskId = taskId ?? null;
    ev.check('shared.projectAndTaskAvailable', Boolean(projectId && taskId), { projectId: projectId ?? null, taskId: taskId ?? null }, 'shared owner project and task ids');
    ev.data.interactions.push('scenario:role-isolation');
    const stubBefore = readStubLog(options.stubLogPath).length;
    await settleShell(page, ev.data.interactions);
    const stateUrl = '/api/mira-projects/state?project=' + encodeURIComponent(projectId);
    const snapshotBefore = await apiGet(options, stateUrl);
    const taskBefore = normalizeTask(findTaskInProject(snapshotBefore.project || snapshotBefore, taskId));
    ev.data.task = { before: taskBefore };
    ev.check('api.taskFoundInProjectState', Boolean(taskBefore), taskBefore, { id: taskId });
    const hash = '#mira-projects/' + encodeURIComponent(projectId) + '/threads/' + encodeURIComponent(taskId);
    await page.evaluate('location.hash = ' + JSON.stringify(hash));
    ev.data.interactions.push('ui:navigate:' + hash);
    const runner = await waitUntil(async () => {
      const u = await callPage(page, inRunnerUi);
      return u.buttons.some((b) => b.label === '我来接手' && !b.disabled) ? u : null;
    }, 20000, 'task thread view with 接手 button');
    ev.data.runner = { beforeHold: runner };
    await ev.shot(page, '01-thread-before-hold');
    await page.clickNamed('我来接手', { selector: 'button', timeoutMs: 10000 });
    ev.data.interactions.push('ui:click:holdTask');
    const held = await waitUntil(async () => {
      const u = await callPage(page, inRunnerUi);
      return u.buttons.some((b) => b.label.startsWith('交还给') && !b.disabled) ? u : null;
    }, 15000, 'thread held by owner (交还给 button)');
    ev.data.runner.held = held;
    const snapshotHeld = await apiGet(options, stateUrl);
    const taskHeld = normalizeTask(findTaskInProject(snapshotHeld.project || snapshotHeld, taskId));
    ev.data.task.held = taskHeld;
    ev.check('api.holdMarksTaskHeldByOwner', Boolean(taskHeld && taskHeld.heldAt !== null), taskHeld, { heldAt: 'non-null' });
    await ev.shot(page, '02-thread-held');
    await page.clickNamed('交还给', { selector: 'button', contains: true, timeoutMs: 10000 });
    ev.data.interactions.push('ui:click:releaseTask');
    const released = await waitUntil(async () => {
      const u = await callPage(page, inRunnerUi);
      return u.buttons.some((b) => b.label === '我来接手' && !b.disabled) ? u : null;
    }, 15000, 'thread released back to executor');
    ev.data.runner.released = released;
    const taskReleased = await waitUntil(async () => {
      const snap = await apiGet(options, stateUrl);
      const task = normalizeTask(findTaskInProject(snap.project || snap, taskId));
      return task && task.heldAt === null ? task : null;
    }, 15000, 'task release clears heldAt in project state');
    ev.data.task.released = taskReleased;
    ev.check('api.releaseClearsHold', taskReleased.heldAt === null, taskReleased, { heldAt: null });
    const newMemberCall = await waitUntil(() => {
      const slice = readStubLog(options.stubLogPath).slice(stubBefore);
      return slice.find((e) => e.event === 'chat.completions' && e.prompt?.executorRole === true && Array.isArray(e.tools) && e.tools.length > 0) || null;
    }, 120000, 'released task executor model request');
    ev.data.newMemberCall = summarizeRoleCall(newMemberCall);
    await sleep(800);

    const allCalls = readStubLog(options.stubLogPath).filter((e) => e.event === 'chat.completions' && Array.isArray(e.tools) && e.tools.length > 0);
    // Memory assistants share projectCollab with the coordinator; only the project 助理 role counts as coordinator here.
    const isProjectAssistant = (e) => e.prompt?.projectCollab === true && e.prompt?.executorRole !== true && e.prompt?.personalAssistant !== true;
    const isCoordinator = (e) => isProjectAssistant(e) && String(e.prompt?.roleSnippet || '').includes('的项目助理');
    const isProjectMemory = (e) => isProjectAssistant(e) && !isCoordinator(e);
    const isMember = (e) => e.prompt?.executorRole === true && e.prompt?.personalAssistant !== true;
    const isMira = (e) => e.prompt?.personalAssistant === true;
    const coordinatorCalls = allCalls.filter(isCoordinator);
    const projectMemoryCalls = allCalls.filter(isProjectMemory);
    const memberCalls = allCalls.filter(isMember);
    const miraCalls = allCalls.filter(isMira);
    ev.data.roleTraffic = { totalToolOfferingCalls: allCalls.length, coordinator: coordinatorCalls.map(summarizeRoleCall), projectMemory: projectMemoryCalls.map(summarizeRoleCall), member: memberCalls.map(summarizeRoleCall), mira: miraCalls.map(summarizeRoleCall) };
    const uniq = (list) => Array.from(new Set(list));
    ev.check('roles.coordinatorModelRequestObserved', coordinatorCalls.length > 0, coordinatorCalls.length, '> 0');
    ev.check('roles.memberExecutorRequestObserved', memberCalls.length > 0, memberCalls.length, '> 0');
    ev.check('roles.miraRequestObserved', miraCalls.length > 0, miraCalls.length, '> 0');
    const projectMemoryHub = uniq(projectMemoryCalls.flatMap((e) => e.tools.filter((n) => HUB_TOOL_NAMES.includes(n) || String(n).startsWith('hub_'))));
    ev.check('roles.projectMemoryAssistantsSeeNoHubTools', projectMemoryHub.length === 0, { leaking: projectMemoryHub, calls: projectMemoryCalls.length }, 'no hub_* / hub-personal tools among project memory assistants');

    const coordinatorHub = uniq(coordinatorCalls.flatMap((e) => e.tools.filter((n) => HUB_TOOL_NAMES.includes(n) || String(n).startsWith('hub_'))));
    ev.check('roles.coordinatorSeesNoHubTools', coordinatorHub.length === 0, { leaking: coordinatorHub, tools: uniq(coordinatorCalls.flatMap((e) => e.tools)) }, 'no hub_* / hub-personal tools among coordinator tools');
    const memberHub = uniq(memberCalls.flatMap((e) => e.tools.filter((n) => HUB_TOOL_NAMES.includes(n) || String(n).startsWith('hub_'))));
    ev.check('roles.memberSeesNoHubTools', memberHub.length === 0, { leaking: memberHub, tools: uniq(memberCalls.flatMap((e) => e.tools)) }, 'no hub_* / hub-personal tools among member tools');
    ev.check('roles.coordinatorKeepsProjectTools', coordinatorCalls.some((e) => e.tools.includes('list_threads') && e.tools.includes('post_message')), { tools: uniq(coordinatorCalls.flatMap((e) => e.tools)) }, 'list_threads and post_message offered');
    ev.check('roles.memberKeepsProjectTools', memberCalls.some((e) => e.tools.includes('post_message')), { tools: uniq(memberCalls.flatMap((e) => e.tools)) }, 'post_message offered');
    ev.check('roles.miraOffersHubAboutRemember', miraCalls.length > 0 && miraCalls.every((e) => e.tools.includes(TOOL)), { tools: uniq(miraCalls.flatMap((e) => e.tools)) }, 'every Mira request includes ' + TOOL);
    const miraProjectLeaks = uniq(miraCalls.flatMap((e) => e.tools.filter((n) => PROJECT_TOOL_NAMES.includes(n))));
    ev.check('roles.miraSeesNoProjectTools', miraProjectLeaks.length === 0, { leaking: miraProjectLeaks, tools: uniq(miraCalls.flatMap((e) => e.tools)) }, 'no project role tools among Mira tools');
    // DSH 0.3 Web offers web_fetch + schedule tools natively; web_search is not registered in this offline build (it stays on the plugin allowlist when present).
    const MIRA_NATIVE_PERSONAL_TOOLS = ['web_fetch', 'schedule_list', 'schedule_view'];
    ev.check('roles.miraKeepsNativePersonalTools', miraCalls.length > 0 && miraCalls.every((e) => MIRA_NATIVE_PERSONAL_TOOLS.every((n) => e.tools.includes(n))), { tools: uniq(miraCalls.flatMap((e) => e.tools)), required: MIRA_NATIVE_PERSONAL_TOOLS }, 'web_fetch, schedule_list and schedule_view offered on every Mira request');

    result = { checksPassed: ev.data.checks.filter((c) => c.ok).length, checksTotal: ev.data.checks.length, evidence: ev.fileName(), screenshots: ev.data.screenshots, roles: { coordinatorCalls: coordinatorCalls.length, memberCalls: memberCalls.length, miraCalls: miraCalls.length } };
  } catch (error) {
    ev.data.status = 'failed';
    ev.data.finishedAt = new Date().toISOString();
    ev.data.failure = { message: String(error && error.stack ? error.stack : error), lastChecks: ev.data.checks.slice(-8) };
    ev.save();
    throw error;
  }
  ev.data.status = 'passed';
  ev.data.finishedAt = new Date().toISOString();
  ev.save();
  return result;
}
