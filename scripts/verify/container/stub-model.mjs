// Deterministic, local-only OpenAI-compatible model stub for the isolated Web
// verification lane. It never contacts the network and always answers with the
// same assistant message, so repeated runs produce the same model output.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { planWithScript, requestContext, toolResultsOf } from './stub-script.mjs';

export const STUB_PROVIDER_ID = 'mira-stub';
export const STUB_MODEL_ID = 'mira-stub-model';
// Ticket #7: two more catalog models — an alternate without reasoning metadata, and a thinker offering low/medium/high effort.
export const STUB_ALT_MODEL_ID = 'mira-stub-alt';
export const STUB_THINK_MODEL_ID = 'mira-stub-think';
export const STUB_REPLY = 'MIRA_STUB_OK';
// Ticket #5: when the coordinator session offers the plugin tool below, the stub
// scripts one real tool call and streams its final text back in several chunks.
export const STUB_TOOL_NAME = 'list_threads';
export const STUB_TOOL_ARGS = '{"state":"all"}';
export const STUB_TOOL_REPLY = 'MIRA_CHAT_TOOL_OK';
export const STUB_TOOL_REPLY_CHUNKS = ['MIRA_CHAT_', 'TOOL_', 'OK'];
// Ticket #10: the personal assistant (Mira) scripts one real hub tool call that
// remembers a preference, then answers from the memory on later turns only.
export const STUB_MEMORY_TOOL_NAME = 'hub_about_remember';
export const STUB_MEMORY_TEXT = '对花生过敏';
export const STUB_MEMORY_QUOTE = '我对花生过敏';
export const STUB_MEMORY_TRIGGER = '记一下：我对花生过敏。';
export const STUB_MEMORY_USE_TRIGGER = '晚饭吃什么好？';
export const STUB_MEMORY_RESTART_TRIGGER = '重启后继续：我有什么要忌口？';
export const STUB_MEMORY_TOOL_ARGS = JSON.stringify({ text: STUB_MEMORY_TEXT, quote: STUB_MEMORY_QUOTE, user_message_id: 'latest' });
export const STUB_MEMORY_CALL_ID = 'call_mira_stub_hub_about_remember';
export const STUB_MEMORY_SAVED_REPLY = 'MIRA_MEMORY_SAVED_OK';
export const STUB_MEMORY_SAVED_CHUNKS = ['MIRA_MEMORY_', 'SAVED_', 'OK'];
export const STUB_MEMORY_USED_REPLY = 'MIRA_MEMORY_USED_OK：对花生过敏，晚饭不要选带花生的菜。';
export const STUB_MEMORY_USED_CHUNKS = ['MIRA_MEMORY_', 'USED_OK：', '对花生过敏，', '晚饭不要选带花生的菜。'];
export const STUB_MEMORY_RESTART_REPLY = 'MIRA_MEMORY_RESTART_OK：对花生过敏。';
export const STUB_MEMORY_RESTART_CHUNKS = ['MIRA_MEMORY_', 'RESTART_OK：', '对花生过敏。'];
// Ticket #10 settings: the owner renames the assistant in LookStudio; the new name reaches the next model request
// through hubLiveContext (lookContext), and the restart reply only mentions it when that durable context was really sent.
export const STUB_LOOK_NAME = '小芒验收';
// Ticket #11: scripted answers for the background (side) model calls. Every background worker is recognised by a
// unique marker in its system prompt, never by "no tools" alone, so project chat and Mira keep their own branches.
export const STUB_AUTO_MEMORY_TRIGGER = '我早上写代码时喜欢听雨声';
export const STUB_AUTO_MEMORY_QUOTE = '我早上写代码时喜欢听雨声';
export const STUB_AUTO_MEMORY_NOTE = '写代码时喜欢听雨声';
export const STUB_FOLLOWUP_ASK = '对方在等你回复，先回一句近况。';
export const STUB_DREAM_LINE = '昨晚留下了一些念想，等天亮再说。';
export const STUB_NEXT_STEPS_TITLES = ['推进一下手头这件事', '把手头的小事理一理', '抽出十分钟收个尾', '给这周留一点空白'];
export const STUB_DIGEST_STORY = '这件事在这里等你拍板，其他都在推进。';
export const STUB_PROGRESS_NOW = '正在按计划推进';
export const STUB_PROGRESS_NEXT = '继续把剩下的事做完';
export const STUB_PROGRESS_WAITING = '看一下结果，确认后就能收尾';
export const STUB_OVERVIEW_TEXT = '几件事都在按计划推进，有需要你拍板的已经标出来。';
export const STUB_LOOK_DRAFT_NAME = '小芒夜灯';
export const STUB_LOOK_DRAFT = { name: STUB_LOOK_DRAFT_NAME, color: 'teal', shape: 'mochi', eyes: 'big', accessory: 'sprout', traits: ['温和', '细心'] };
export const STUB_SCENARIO_MODES = ['success', 'invalid-json', 'http-500', 'slow'];
// How long a 'slow' answer keeps the stream open before finishing, unless the caller cancels first.
export const STUB_SLOW_MS = 90_000;
// Ticket #12: scripted personal-assistant turns over synced connector material. The stub
// calls the real hub_search / hub_card_propose tools; it never invents search results.
export const STUB_CONNECTOR_TRIGGER = '帮我查一下验收资料，并递一张待办卡。';
export const STUB_CONNECTOR_ASK_TRIGGER = '现在验收资料里有什么？';
export const STUB_CONNECTOR_RESTART_TRIGGER = '重启后再查一次验收资料。';
export const STUB_CONNECTOR_SEARCH_QUERY = '验收';
export const STUB_CONNECTOR_CARD_TITLE = '周五前交季度预算评审材料';
export const STUB_CONNECTOR_CARD_BODY = '验收资料提醒：周五前提交季度预算评审材料，预算表在共享目录。';
export const STUB_CONNECTOR_SEARCH_CALL_ID = 'call_mira_stub_connector_search';
export const STUB_CONNECTOR_CARD_CALL_ID = 'call_mira_stub_connector_card';
export const STUB_CONNECTOR_SUMMARY_OK = 'MIRA_CONNECTOR_SUMMARY_OK';
export const STUB_CONNECTOR_ASK_OK = 'MIRA_CONNECTOR_ASK_OK';
export const STUB_CONNECTOR_RESTART_OK = 'MIRA_CONNECTOR_RESTART_OK';
// Ticket #16: mock device observations/screenshots. The stub never invents synced data:
// it answers from the real hub_search / hub_source results of the personal assistant.
export const STUB_T16_DIRECT_TRIGGER = '翻一下刚才设备同步来的观察和截图记录。';
export const STUB_T16_SEARCH_QUERY = 'MIRA_T16';
export const STUB_T16_SHOT_QUESTION = 'MIRA_T16_SHOT_QUESTION 这张截图里的报销单要在什么时候交？';
export const STUB_T16_REPLY_SENT = 'MIRA_T16_REPLY_SENT';
export const STUB_T16_SHOT_REPLY_OK = 'MIRA_T16_SHOT_REPLY_OK';
export const STUB_T16_DIRECT_REPLY_OK = 'MIRA_T16_DIRECT_REPLY_OK';
export const STUB_T16_CALL = {
  inbox: 'call_mira_stub_t16_inbox',
  search: 'call_mira_stub_t16_search',
  source: 'call_mira_stub_t16_source',
  reply: 'call_mira_stub_t16_reply',
  directSearch: 'call_mira_stub_t16_direct_search',
  directSource: 'call_mira_stub_t16_direct_source',
};
// hub_inbox_read caps one page at 60 unread items and reports the remainder in an exact trailing footer.
const T16_INBOX_PAGE_LIMIT = 60;
const T16_INBOX_MAX_PAGES = 20;
export const BACKGROUND_MARKERS = [
  ['autoMemory', '你在给一位用户的个人助理整理长期记忆'],
  ['autoMemoryTidy', '你在整理一位用户的个人助理的长期记忆'],
  ['followups', '你在帮用户看飞书里直接找他的消息'],
  ['dreamIntent', '你是用户的个人助理，正在回看他最近一天自己打的字'],
  ['dreamNight', '现在是用户睡着的时候'],
  ['dreamDiary', '你是用户的个人助理。下面是你昨晚想过之后留下的几件事'],
  ['dreamSkill', '你在改进一位执行者的「做事说明」'],
  ['nextSteps', '你是用户的个人助理。白天每隔一段时间，你把他的整个现场过一遍'],
  ['boardDigest', '你替他看一个项目，写「待你决定」看板上这个项目的一段话'],
  ['threadProgressTask', '你替他看项目里的一个任务，给任务看板写这个任务的进展'],
  ['threadProgressOverview', '你替他看一个项目的全部任务，写任务看板顶上的「项目进展速览」'],
  ['projectIcons', '你给一个工作项目挑一个图标和一个颜色'],
  ['assistantLook', '你帮用户设计他的个人助理的像素形象和性格'],
];
const STUB_CHUNK_DELAY_MS = 650;
const CREATED = 1700000000;
const COMPLETION_ID = 'chatcmpl-mira-stub';
const TOOL_CALL_ID = 'call_mira_stub_list_threads';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DETERMINISTIC_MODEL = {
  id: STUB_MODEL_ID,
  object: 'model',
  created: CREATED,
  owned_by: 'mira-verify',
};
const CATALOG_MODELS = [DETERMINISTIC_MODEL, { ...DETERMINISTIC_MODEL, id: STUB_ALT_MODEL_ID }, { ...DETERMINISTIC_MODEL, id: STUB_THINK_MODEL_ID }];

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function usageFor(text) {
  const promptTokens = Math.max(1, Math.ceil(text.length / 4));
  const completionTokens = Math.ceil(STUB_REPLY.length / 4);
  return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
}

// Ticket #5: the coordinator only gets the scripted tool call when the real user
// message typed into the project conversation is the last user turn. Coordinator
// wake notices and every other agent keep the original plain reply, so the
// ticket #4 owner flow is not disturbed by scripted tool traffic.
const STUB_CHAT_TRIGGERS = ['请协调者查看项目线程并回复。', '重启后继续：再看看项目线程。'];

// ---------------------------------------------------------------- ticket #11: background workers
// The plain text of one chat message: the adapter normally sends a string, but content parts are accepted too.
function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join('\n');
  if (typeof message?.text === 'string') return message.text;
  return '';
}

// Ticket #16 evidence: count image content parts (the native composer pastes the mock screenshot as an image).
function imagePartCount(messages) {
  let count = 0;
  for (const message of messages) {
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const type = typeof part?.type === 'string' ? part.type : '';
      if (type.startsWith('image') || part?.image_url) count += 1;
    }
  }
  return count;
}

// Tool results reach the model as strings; hub tools JSON.stringify their payload, and DSH may wrap them again.
function parseT16ToolResult(raw) {
  if (typeof raw !== 'string') return raw ?? null;
  const candidates = [raw];
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(raw.slice(start, end + 1));
  for (const candidate of candidates) { try { return JSON.parse(candidate); } catch {} }
  return null;
}

function t16SearchItems(raw) {
  const parsed = parseT16ToolResult(raw);
  return parsed && Array.isArray(parsed.items) ? parsed.items : [];
}

// The real hub renders a screenshot question as a personal_message item immediately followed by an XML-escaped
// system-reminder with the same message id (hub.renderHubItem -> protocol.escapeText). Recognize only that pairing:
// the screenshot tags and the unique mock OCR marker must both be inside that reminder, never just somewhere in the inbox.
export function t16ScreenshotInboxMessage(inboxText) {
  if (typeof inboxText !== 'string') return null;
  for (const item of inboxText.matchAll(/<item\b[^>]*\bkind="personal_message"[^>]*>[\s\S]*?<\/item>/g)) {
    const open = /^<item\b([^>]*)>/.exec(item[0]);
    const messageId = open ? /\bid="([^"]+)"/.exec(open[1])?.[1] : undefined;
    if (!messageId) continue;
    const reminder = /^\s*<system-reminder\b([^>]*)>([\s\S]*?)<\/system-reminder>/.exec(inboxText.slice(item.index + item[0].length));
    if (!reminder || /\bfor="([^"]+)"/.exec(reminder[1])?.[1] !== messageId) continue;
    const screenshotText = /&lt;screenshot-text&gt;([\s\S]*?)&lt;\/screenshot-text&gt;/.exec(reminder[2]);
    if (screenshotText && screenshotText[1].includes('MIRA_T16_SHOT_OCR')) return messageId;
  }
  return null;
}
// Only the exact final lines emitted by hub-tools.js authorize continuing the probe or ending it.
function t16InboxFooter(inboxText) {
  if (typeof inboxText !== 'string') return null;
  const last = inboxText.split('\n').at(-1);
  if (last === '未读已全部读完。' || last === '收件箱没有未读条目。') return { more: false, rest: 0 };
  const more = /^还有 ([1-9]\d*) 条未读，再调用一次。$/.exec(last);
  return more ? { more: true, rest: Number(more[1]) } : null;
}

// Prefer the screenshot record and synced observations over ordinary chat messages that happen to contain the marker.
function t16Headlines(items) {
  const rank = (item) => item?.kind === 'shot.matched' ? 3 : String(item?.kind ?? '').startsWith('observation.') ? 2 : 1;
  const chosen = [...items].map((item, index) => ({ item, index })).sort((a, b) => rank(b.item) - rank(a.item) || a.index - b.index).map((entry) => entry.item);
  return chosen.slice(0, 3).map((item) => `${item?.title ?? ''}：${String(item?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)}`);
}

// Which background worker (if any) is asking. Only the system prompt carries these markers.
export function backgroundWorkerOf(text) {
  for (const [key, marker] of BACKGROUND_MARKERS) if (text.includes(marker)) return key;
  return null;
}

const firstId = (input, kinds) => {
  const re = new RegExp('^\\[(' + kinds + ')\\]', 'm');
  const hit = re.exec(input);
  return hit ? hit[1] : null;
};
const allLines = (input, re) => input.split(/\r?\n/).map((line) => re.exec(line)).filter(Boolean);

// Deterministic, schema-correct answers for each worker, built from the real ids and values in its input.
export function backgroundReply(key, input) {
  switch (key) {
    case 'autoMemory': {
      const notes = [];
      for (const hit of allLines(input, /^\[m(\d+)\] (?:\d\d-\d\d \d\d:\d\d )?(.*)$/)) {
        if (!hit[2].includes(STUB_AUTO_MEMORY_TRIGGER)) continue;
        notes.push({ text: STUB_AUTO_MEMORY_NOTE, quote: STUB_AUTO_MEMORY_TRIGGER, message: 'm' + hit[1], kind: 'preference' });
        if (notes.length >= 3) break;
      }
      return { notes };
    }
    case 'autoMemoryTidy': return { merge: [], outdated: [] };
    case 'followups': {
      const asks = allLines(input, /^\[hub#(\d+)\]/).map((hit) => hit[1]);
      return asks.length ? { needsReply: true, ask: STUB_FOLLOWUP_ASK, refs: ['hub#' + asks[0]] } : { needsReply: false, ask: '', refs: [] };
    }
    case 'dreamIntent': return { interests: [], needs: [], signals: [] };
    case 'dreamNight': {
      const word = firstId(input, 'w\\d+');
      const picked = word ? [{ lane: 'care', title: '想起你昨天说的话', body: '你把最近的事说了一遍，我记在心里了。', why_today: '他最近一天说了不少话', refs: [word], scores: { relevant: 4, new: 4, actionable: 3, sourced: 5 } }] : [];
      return { picked, dropped: [], empty: [{ lane: 'do', reason: '没有可推进的事' }, { lane: 'read', reason: '没有新东西' }, { lane: 'care', reason: '没有想说的' }] };
    }
    // No digits and no material ids: the diary check only allows numbers that appear in its own input.
    case 'dreamDiary': return { line: STUB_DREAM_LINE, opening: '夜里翻看你白天说过的话，觉得踏实。', night: [{ time: '深夜', text: '把你说过的话又想了一遍。' }], closing: '天亮见。' };
    case 'dreamSkill': return { change: false, why: '反馈还不够集中，先不改。' };
    case 'nextSteps': {
      let ref = firstId(input, 'w\\d+|m\\d+|a\\d+');
      if (!ref) {
        const task = allLines(input, /^\[(t\d+)\] (.*)$/).find((hit) => !hit[2].includes('（已在看板上）'));
        ref = task ? task[1] : null;
      }
      if (!ref) return { suggestions: [], drop: [], skipped: [] };
      const title = STUB_NEXT_STEPS_TITLES.find((candidate) => !input.includes('｜' + candidate)) ?? STUB_NEXT_STEPS_TITLES[0];
      return { suggestions: [{ title, body: '从最小的一步开始，把卡住的地方理清。', ask: '要不要我帮你把这件事拆成几个很小的下一步，先从最容易的那个开始？', refs: [ref] }], drop: [], skipped: [] };
    }
    case 'boardDigest': {
      const rows = allLines(input, /^\[(t\d+)\]/).filter((hit) => hit[0].includes('｜等他')).map((hit) => ({ ref: hit[1], line: '等你决定后继续' }));
      return { story: STUB_DIGEST_STORY, rows };
    }
    case 'threadProgressTask': {
      const waits = input.includes('｜等他');
      const at = firstId(input, 'e\\d+');
      return { now: STUB_PROGRESS_NOW, waiting: waits ? STUB_PROGRESS_WAITING : '', next: STUB_PROGRESS_NEXT, milestones: at ? [{ ref: at, text: '已有新进展' }] : [] };
    }
    case 'threadProgressOverview': return { text: STUB_OVERVIEW_TEXT };
    case 'projectIcons': {
      const takenLine = /用了这些图标[^：\n]*：([^\n]*)/.exec(input)?.[1] ?? '';
      const taken = new Set(takenLine.split(/\s+/).filter(Boolean));
      const prefer = ['rocket', 'sprout', 'lightbulb', 'compass', 'target', 'trophy', 'palette', 'puzzle', 'layers', 'globe'];
      const icon = prefer.find((name) => !taken.has(name)) ?? prefer[0];
      const freeLine = /还没人用的颜色：([^\n]*)/.exec(input)?.[1] ?? '';
      const free = freeLine.split(/\s+/).filter((c) => ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'].includes(c));
      const color = ['green', 'teal', 'blue', 'purple', 'orange', 'yellow', 'pink', 'red', 'gray'].find((c) => free.includes(c)) ?? 'green';
      return { icon, color };
    }
    case 'assistantLook': return { ...STUB_LOOK_DRAFT };
    default: return null;
  }
}

function readStubScenario(controlPath) {
  if (!controlPath) return {};
  try {
    const value = JSON.parse(readFileSync(controlPath, 'utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}
const scenarioMatches = (control, worker) => {
  if (!control.mode || !STUB_SCENARIO_MODES.includes(control.mode)) return null;
  if (!control.worker) return control.mode;
  return worker === control.worker || worker.startsWith(control.worker) ? control.mode : null;
};

/**
 * Ticket #16 opt-in wake arming. The server owns the flag; planFor stays pure.
 * t16WakeArmed is set only after the real screenshot-routing side call was handled,
 * and is consumed by that pending personal wake (single pending screenshot flow).
 */
export function nextT16WakeState(armed, plan) {
  const before = armed === true;
  const prompt = plan?.prompt ?? {};
  if (prompt.t16 === 'shot-match') {
    return before
      ? { armed: true, changed: false, reason: 'shot-routing-refreshed' }
      : { armed: true, changed: true, reason: 'shot-routing-armed' };
  }
  if (!before) return { armed: false, changed: false, reason: 'unarmed' };
  if (prompt.t16WakeOutcome === 'no-screenshot-reminder') return { armed: false, changed: true, reason: 'wake-without-screenshot-marker' };
  if (prompt.t16 === 'wake-inbox-probe') return { armed: true, changed: false, reason: 'pending-inbox-probe' };
  if (prompt.t16 === 'shot-conversation') {
    return plan?.mode === 'mira_final'
      ? { armed: false, changed: true, reason: 'shot-reply-complete' }
      : { armed: true, changed: false, reason: 'confirmed-reminder-flow' };
  }
  if (plan?.mode === 'background_json') return { armed: true, changed: false, reason: 'background-preserved' };
  return { armed: true, changed: false, reason: 'pending-preserved' };
}

export function planFor(body, script, options = {}) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = Array.isArray(body.tools) ? body.tools.map((tool) => tool?.function?.name ?? tool?.name).filter((name) => typeof name === 'string') : [];
  const lastRole = messages.length > 0 ? messages[messages.length - 1]?.role ?? null : null;
  const textOf = (message) => {
    const content = message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join('\n');
    return JSON.stringify(content ?? '');
  };
  const toolResults = toolResultsOf(messages);
  // Evidence for ticket #5: the project role prompt is frozen into the coordinator
  // system context, so it must appear in the request that offers plugin tools.
  const joined = messages.map(textOf).join('\n') + '\n' + (typeof body.system === 'string' ? body.system : '');
  // Ticket #11: a background (side) model call is recognised by its own system prompt marker and answered with
  // deterministic JSON built from its input. Checked first so it never falls into the plain chat fallback.
  const backgroundKey = backgroundWorkerOf(joined);
  if (backgroundKey !== null) {
    const input = messages.filter((message) => message?.role === 'user').map(messageText).join('\n');
    const answer = backgroundReply(backgroundKey, input);
    const prompt = { background: true, worker: backgroundKey, inputSnippet: input.slice(0, 240) };
    return { mode: 'background_json', tools, lastRole, toolResults, prompt, workerKey: backgroundKey, text: JSON.stringify(answer ?? {}), chunks: [JSON.stringify(answer ?? {})] };
  }
  const roleAt = joined.indexOf('# 项目协作');
  const lastUserIndex = messages.findLastIndex((message) => message?.role === 'user');
  const lastUser = lastUserIndex >= 0 ? textOf(messages[lastUserIndex]) : '';
  const toolResultAfterUser = lastUserIndex >= 0 && messages.slice(lastUserIndex + 1).some((message) => message?.role === 'tool');
  const context = requestContext(body);
  // Ticket #10: Mira's role prompt and durable memory snapshot are materialized by DSH 0.3 into
  // user-role messages, so look at every message instead of assuming the last user turn is the words.
  const personalAssistant = joined.includes('# 个人助理');
  const executorRole = roleAt >= 0 && joined.includes('## 你是执行者');
  const aboutMemorySeen = joined.includes('## 关于用户') && joined.includes(STUB_MEMORY_TEXT);
  const lookNameSeen = joined.includes(`「${STUB_LOOK_NAME}」`);
  const memoryInUserMessage = messages.some((message) => message?.role === 'user' && textOf(message).includes('## 关于用户') && textOf(message).includes(STUB_MEMORY_TEXT));
  // DSH 0.3 replays the whole conversation plus user-role context material (role prompt, memory
  // snapshot, system reminders, wake notices). A scripted trigger belongs only to the newest real
  // user message of the current turn: scan back from the end, skip injected context, and stop at the
  // previous final assistant reply. A tool-call continuation has no final reply yet, so its trigger
  // is still found; an older turn's trigger can never turn a plain follow-up into a memory reply.
  const isInjectedUserText = (text) => /^\s*</.test(text) || text.includes('# 个人助理') || text.includes('## 关于用户');
  let trigger = null, triggerIndex = -1, selectedUserText = null;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === 'assistant' && !(Array.isArray(message.tool_calls) && message.tool_calls.length > 0)) break;
    if (message?.role !== 'user') continue;
    const text = messageText(message);
    if (isInjectedUserText(text)) continue;
    selectedUserText = text;
    triggerIndex = index;
    trigger = [STUB_MEMORY_TRIGGER, STUB_MEMORY_USE_TRIGGER, STUB_MEMORY_RESTART_TRIGGER].find((candidate) => text.includes(candidate)) ?? null;
    break;
  }
  const toolResultAfterTrigger = triggerIndex >= 0 && messages.slice(triggerIndex + 1).some((message) => message?.role === 'tool');
  // DSH 0.3 can append user-role context (runtime, skills, time reminder) after the real user message.
  // The scripted project-chat trigger belongs to the newest real user message, not those injected reminders.
  const chatTrigger = STUB_CHAT_TRIGGERS.some((candidate) => (selectedUserText ?? lastUser).includes(candidate));
  // Ticket #12: the newest real user message decides whether this is a connector-material turn.
  let connectorKind = null, connectorTriggerIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === 'assistant' && !(Array.isArray(message.tool_calls) && message.tool_calls.length > 0)) break;
    if (message?.role !== 'user') continue;
    const text = textOf(message);
    if (isInjectedUserText(text)) continue;
    const found = [[STUB_CONNECTOR_TRIGGER, 'summary'], [STUB_CONNECTOR_ASK_TRIGGER, 'ask'], [STUB_CONNECTOR_RESTART_TRIGGER, 'restart']].find(([candidate]) => text.includes(candidate));
    if (found) { connectorKind = found[1]; connectorTriggerIndex = index; }
    break;
  }
  const prompt = {
    projectCollab: roleAt >= 0, roleSnippet: roleAt >= 0 ? joined.slice(roleAt, roleAt + 420) : null,
    lastUserSnippet: lastUser.slice(0, 240), chatTrigger,
    roleKind: context.roleKind, workerThreadId: context.workerThreadId, wakeReason: context.wakeReason,
    calledToolsAfterUser: context.calledToolsAfterUser, toolResultSnippet: context.toolTextAfterUser.slice(-400),
    lastUserTail: lastUser.slice(-300),
    personalAssistant, executorRole, aboutMemorySeen, memoryInUserMessage, lookNameSeen, trigger,
  };
  // Ticket #16: screenshot routing side call (shots.ask) picks the personal assistant deterministically.
  if (joined.includes('你帮他把一张截图送到对的对话里')) {
    const text = JSON.stringify({ pick: 'a', others: [], why: 'MIRA_T16_MOCK 截图问题归个人助理回答' });
    return { mode: 'mira_final', tools, lastRole, toolResults, prompt: { ...prompt, t16: 'shot-match' }, chunkDelayMs: 5, text, chunks: [text] };
  }
  // Ticket #16: screenshot question wake. Only the still-open turn's newest wake counts: DSH replays
  // completed turns, so an older wake must never script a later typed or unrelated turn. A conversation
  // wake is only a candidate until the real inbox shows the unique mock screenshot reminder beside it.
  let wakeIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === 'assistant' && !(Array.isArray(message.tool_calls) && message.tool_calls.length > 0)) break;
    if (message?.role !== 'user') continue;
    const text = textOf(message);
    if (!text.includes('<mira-wake')) continue;
    if (text.includes('reason="conversation"')) wakeIndex = index;
    break;
  }
  // Ticket #16: only a real routed screenshot request opts this pending wake into probing.
  // Single-pending-flow assumption: the first open conversation wake while armed is that pending
  // screenshot flow; its inbox must prove the screenshot reminder, otherwise it falls through and
  // the reducer disarms. Generic wakes, typed screenshots, connectors and background stay ordinary.
  if (options?.t16WakeArmed === true && personalAssistant && tools.includes('hub_inbox_read') && wakeIndex >= 0) {
    const after = messages.slice(wakeIndex + 1);
    const calls = [];
    for (const message of after) {
      if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
      for (const call of message.tool_calls) calls.push(call?.function?.name ?? call?.name ?? '');
    }
    const results = after.filter((message) => message?.role === 'tool').map(textOf);
    const inboxIndexes = calls.map((name, index) => name === 'hub_inbox_read' ? index : -1).filter((index) => index >= 0);
    const probeCall = (pageNumber) => ({
      mode: 'mira_tool_call', tools, lastRole, toolResults,
      prompt: { ...prompt, t16: 'wake-inbox-probe', t16InboxPage: pageNumber }, chunkDelayMs: 5,
      // Each page is a new real tool call with its own id; earlier real results stay in messages.
      toolCallId: pageNumber === 1 ? STUB_T16_CALL.inbox : `${STUB_T16_CALL.inbox}_page_${pageNumber}`,
      tool: { name: 'hub_inbox_read', arguments: JSON.stringify({ limit: T16_INBOX_PAGE_LIMIT }) },
    });
    if (inboxIndexes.length === 0) return probeCall(1);
    // Paging only follows the real hub_inbox_read results in this open turn. The first page may hold
    // older unread mail; the screenshot reminder can only come from the latest real rendered page.
    let messageId = null;
    let awaitingMore = false;
    let halted = false;
    for (const index of inboxIndexes) {
      const inboxRaw = results[index];
      const inbox = parseT16ToolResult(inboxRaw);
      const inboxText = typeof inbox === 'string' ? inbox : String(inboxRaw ?? '');
      const footer = t16InboxFooter(inboxText);
      if (footer === null) { halted = true; break; }
      const found = t16ScreenshotInboxMessage(inboxText);
      if (found !== null) { messageId = found; break; }
      if (!footer.more) { halted = true; break; }
      awaitingMore = true;
    }
    if (messageId === null && !halted && awaitingMore) {
      if (inboxIndexes.length < T16_INBOX_MAX_PAGES) return probeCall(inboxIndexes.length + 1);
    }
    if (messageId !== null) {
      const t16Prompt = { ...prompt, t16: 'shot-conversation', t16Calls: calls };
      const toolCall = (id, name, args) => ({ mode: 'mira_tool_call', tools, lastRole, toolResults, prompt: t16Prompt, chunkDelayMs: 5, toolCallId: id, tool: { name, arguments: JSON.stringify(args) } });
      const searchIndex = calls.indexOf('hub_search');
      if (searchIndex < 0) return toolCall(STUB_T16_CALL.search, 'hub_search', { query: STUB_T16_SEARCH_QUERY, limit: 20 });
      const items = t16SearchItems(results[searchIndex]);
      const refs = [...new Set(items.map((item) => item?.ref).filter((ref) => typeof ref === 'string' && ref.startsWith('hub#')))].slice(0, 6);
      const shotItem = items.find((item) => item?.kind === 'shot.matched' && typeof item?.ref === 'string');
      if (shotItem && !calls.includes('hub_source')) return toolCall(STUB_T16_CALL.source, 'hub_source', { ref: shotItem.ref });
      if (!calls.includes('hub_reply')) {
        const parts = t16Headlines(items);
        const text = parts.length > 0 ? `${STUB_T16_SHOT_REPLY_OK}：${parts.join('；')}` : `${STUB_T16_SHOT_REPLY_OK}_EMPTY`;
        return toolCall(STUB_T16_CALL.reply, 'hub_reply', { text, reply_to: messageId, refs });
      }
      return { mode: 'mira_final', tools, lastRole, toolResults, prompt: t16Prompt, chunkDelayMs: 5, text: STUB_T16_REPLY_SENT, chunks: [STUB_T16_REPLY_SENT] };
    }
    prompt.t16WakeOutcome = 'no-screenshot-reminder';
  }
  // Ticket #16: owner types into Mira's own conversation (optionally with the pasted mock screenshot):
  // search the personal history through hub_search, read one source through hub_source, then answer.
  if (personalAssistant && tools.includes('hub_search') && typeof selectedUserText === 'string' && selectedUserText.includes(STUB_T16_DIRECT_TRIGGER)) {
    const after = messages.slice(triggerIndex + 1);
    const calls = [];
    for (const message of after) {
      if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
      for (const call of message.tool_calls) calls.push(call?.function?.name ?? call?.name ?? '');
    }
    const results = after.filter((message) => message?.role === 'tool').map(textOf);
    const t16Prompt = { ...prompt, t16: 'personal-search', t16Calls: calls };
    const toolCall = (id, name, args) => ({ mode: 'mira_tool_call', tools, lastRole, toolResults, prompt: t16Prompt, chunkDelayMs: 5, toolCallId: id, tool: { name, arguments: JSON.stringify(args) } });
    const searchIndex = calls.indexOf('hub_search');
    if (searchIndex < 0) return toolCall(STUB_T16_CALL.directSearch, 'hub_search', { query: STUB_T16_SEARCH_QUERY, limit: 20 });
    const items = t16SearchItems(results[searchIndex]);
    if (!calls.includes('hub_source') && items.length > 0) {
      const sourceItem = items.find((item) => item?.kind === 'shot.matched' && typeof item?.ref === 'string') ?? items.find((item) => typeof item?.ref === 'string');
      if (sourceItem) return toolCall(STUB_T16_CALL.directSource, 'hub_source', { ref: sourceItem.ref });
    }
    const parts = t16Headlines(items);
    const reply = parts.length > 0 ? `${STUB_T16_DIRECT_REPLY_OK}：${parts.join('；')}` : `${STUB_T16_DIRECT_REPLY_OK}_EMPTY`;
    return { mode: 'mira_final', tools, lastRole, toolResults, prompt: t16Prompt, chunkDelayMs: 5, text: reply, chunks: [reply] };
  }
  // Ticket #6: host-authored rules for member arrivals, slow turns and pure text replies.
  const scripted = planWithScript(body, script);
  if (scripted) return scripted;
  if (tools.includes(STUB_TOOL_NAME) && prompt.projectCollab && toolResultAfterUser) return { mode: 'final_text', text: STUB_TOOL_REPLY, textChunks: STUB_TOOL_REPLY_CHUNKS, chunkDelayMs: STUB_CHUNK_DELAY_MS, tools, lastRole, toolResults, prompt };
  if (tools.includes(STUB_TOOL_NAME) && prompt.projectCollab && chatTrigger) return { mode: 'tool_call', chunkDelayMs: STUB_CHUNK_DELAY_MS, toolCallId: TOOL_CALL_ID, tools, lastRole, toolResults, prompt, tool: { name: STUB_TOOL_NAME, arguments: STUB_TOOL_ARGS } };
  const miraFinal = (text, chunks) => ({ mode: 'mira_final', tools, lastRole, toolResults, prompt, text, chunks });
  if (personalAssistant && tools.includes(STUB_MEMORY_TOOL_NAME) && trigger === STUB_MEMORY_TRIGGER) {
    if (toolResultAfterTrigger) return miraFinal(STUB_MEMORY_SAVED_REPLY, STUB_MEMORY_SAVED_CHUNKS);
    return { mode: 'mira_tool_call', tools, lastRole, toolResults, prompt, toolCallId: STUB_MEMORY_CALL_ID, tool: { name: STUB_MEMORY_TOOL_NAME, arguments: STUB_MEMORY_TOOL_ARGS } };
  }
  if (personalAssistant && tools.includes(STUB_MEMORY_TOOL_NAME) && trigger === STUB_MEMORY_USE_TRIGGER && aboutMemorySeen) return miraFinal(STUB_MEMORY_USED_REPLY, STUB_MEMORY_USED_CHUNKS);
  if (personalAssistant && tools.includes(STUB_MEMORY_TOOL_NAME) && trigger === STUB_MEMORY_RESTART_TRIGGER && aboutMemorySeen) {
    const tail = lookNameSeen ? `对花生过敏，我是${STUB_LOOK_NAME}。` : '对花生过敏。';
    return miraFinal(`MIRA_MEMORY_RESTART_OK：${tail}`, ['MIRA_MEMORY_', 'RESTART_OK：', tail]);
  }
  // Ticket #12: connector material is only known to the assistant through real hub_search results.
  if (personalAssistant && connectorKind && tools.includes('hub_search')) {
    const after = messages.slice(connectorTriggerIndex + 1);
    const connectorCalls = [];
    for (const message of after) {
      if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
      for (const call of message.tool_calls) connectorCalls.push(call?.function?.name ?? call?.name ?? '');
    }
    const results = after.filter((message) => message?.role === 'tool').map(textOf);
    const searchIndex = connectorCalls.indexOf('hub_search');
    let items = [];
    if (searchIndex >= 0 && typeof results[searchIndex] === 'string') {
      const raw = results[searchIndex];
      const candidates = [raw];
      const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
      if (start >= 0 && end > start) candidates.push(raw.slice(start, end + 1));
      for (const candidate of candidates) {
        try { const parsed = JSON.parse(candidate); if (parsed && Array.isArray(parsed.items)) { items = parsed.items; break; } } catch {}
      }
    }
    const parts = items.slice(0, 3).map((item) => `${item?.title ?? ''}：${String(item?.text ?? '').slice(0, 18)}`);
    const connectorPrompt = { ...prompt, connectorKind, connectorCalls, connectorTitles: parts };
    if (searchIndex < 0) {
      return { mode: 'mira_tool_call', tools, lastRole, toolResults, prompt: connectorPrompt, toolCallId: STUB_CONNECTOR_SEARCH_CALL_ID, tool: { name: 'hub_search', arguments: JSON.stringify({ query: STUB_CONNECTOR_SEARCH_QUERY, limit: 20 }) } };
    }
    if (connectorKind === 'summary' && !connectorCalls.includes('hub_card_propose')) {
      const refs = [...new Set(items.map((item) => item?.ref).filter((ref) => typeof ref === 'string' && ref.startsWith('hub#')))].slice(0, 4);
      if (refs.length === 0) return miraFinal(`${STUB_CONNECTOR_SUMMARY_OK}_EMPTY`, [`${STUB_CONNECTOR_SUMMARY_OK}_EMPTY`]);
      return { mode: 'mira_tool_call', tools, lastRole, toolResults, prompt: connectorPrompt, toolCallId: STUB_CONNECTOR_CARD_CALL_ID, tool: { name: 'hub_card_propose', arguments: JSON.stringify({ kind: 'next_step', title: STUB_CONNECTOR_CARD_TITLE, body: STUB_CONNECTOR_CARD_BODY, refs, level: 'board' }) } };
    }
    const marker = connectorKind === 'summary' ? STUB_CONNECTOR_SUMMARY_OK : connectorKind === 'ask' ? STUB_CONNECTOR_ASK_OK : STUB_CONNECTOR_RESTART_OK;
    const reply = parts.length > 0 ? `${marker}：${parts.join('；')}` : `${marker}_EMPTY`;
    return { mode: 'mira_final', tools, lastRole, toolResults, prompt, text: reply, chunks: [reply] };
  }
  return { mode: 'plain', text: STUB_REPLY, tools, lastRole, toolResults, prompt };
}

function completion(model, usage, plan) {
  const toolCall = plan.mode === 'tool_call' || plan.mode === 'mira_tool_call';
  const message = toolCall
    ? { role: 'assistant', content: null, tool_calls: [{ id: plan.toolCallId ?? TOOL_CALL_ID, type: 'function', function: { name: plan.tool.name, arguments: plan.tool.arguments } }] }
    : { role: 'assistant', content: plan.mode === 'final_text' ? (plan.text ?? STUB_TOOL_REPLY) : plan.mode === 'mira_final' || plan.mode === 'background_json' ? plan.text : (plan.text ?? STUB_REPLY) };
  return {
    id: COMPLETION_ID,
    object: 'chat.completion',
    created: CREATED,
    model,
    system_fingerprint: 'mira-deterministic',
    choices: [{ index: 0, message, logprobs: null, finish_reason: toolCall ? 'tool_calls' : 'stop' }],
    usage,
  };
}

async function streamCompletion(res, model, usage, includeUsage, plan) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const base = { id: COMPLETION_ID, object: 'chat.completion.chunk', created: CREATED, model, system_fingerprint: 'mira-deterministic' };
  const toolCallId = plan.toolCallId ?? TOOL_CALL_ID;
  const chunkDelayMs = plan.chunkDelayMs ?? STUB_CHUNK_DELAY_MS;
  let closed = false;
  res.on('close', () => { closed = true; });
  const send = (payload) => { if (!closed && !res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`); };
  const pause = async (ms) => { if (!closed) await sleep(ms); };
  const finish = (reason) => {
    plan.finished = true;
    if (includeUsage) {
      send({ ...base, choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: reason }] });
      send({ ...base, choices: [], usage });
    } else {
      send({ ...base, choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: reason }], usage });
    }
    if (!closed && !res.writableEnded) { res.write('data: [DONE]\n\n'); res.end(); }
  };
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, logprobs: null, finish_reason: null }] });
  if (plan.mode === 'plain') {
    send({ ...base, choices: [{ index: 0, delta: { content: plan.text ?? STUB_REPLY }, logprobs: null, finish_reason: null }] });
    return finish('stop');
  }
  if (plan.mode === 'tool_call' || plan.mode === 'mira_tool_call') {
    await pause(chunkDelayMs);
    send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: toolCallId, type: 'function', function: { name: plan.tool.name, arguments: '' } }] }, logprobs: null, finish_reason: null }] });
    await pause(chunkDelayMs);
    send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: plan.tool.arguments } }] }, logprobs: null, finish_reason: null }] });
    await pause(chunkDelayMs);
    return finish('tool_calls');
  }
  if (plan.mode === 'background_json') {
    // 'slow' holds the stream open (role chunk already sent) until the caller cancels or the hold runs out.
    if (plan.slow) {
      for (let waited = 0; waited < STUB_SLOW_MS && !closed && !res.writableEnded; waited += 250) await sleep(250);
      if (closed || res.writableEnded) return;
    }
    send({ ...base, choices: [{ index: 0, delta: { content: plan.text }, logprobs: null, finish_reason: null }] });
    return finish('stop');
  }
  const textChunks = plan.textChunks ?? plan.chunks ?? STUB_TOOL_REPLY_CHUNKS;
  for (const chunk of textChunks) {
    await pause(chunkDelayMs);
    send({ ...base, choices: [{ index: 0, delta: { content: chunk }, logprobs: null, finish_reason: null }] });
  }
  await pause(chunkDelayMs);
  return finish('stop');
}

/**
 * Start the stub on loopback. The returned close() is async; logPath receives
 * one JSON line per request so evidence proves the stub served traffic.
 */
export async function startStub({ port = 4010, host = '127.0.0.1', logPath, controlPath, scriptPath } = {}) {
  if (logPath) mkdirSync(dirname(logPath), { recursive: true });
  const log = (entry) => {
    if (logPath) appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  };
  // Ticket #6 scripted turns: re-read on every request so the host can arm a
  // new rule between UI actions without restarting the stub or the container.
  const scriptFile = scriptPath ?? process.env.MIRA_STUB_SCRIPT ?? '/verify/config/stub-script.json';
  const readScript = () => {
    try {
      const parsed = JSON.parse(readFileSync(scriptFile, 'utf8'));
      return parsed !== null && typeof parsed === 'object' ? parsed : { rules: [] };
    } catch {
      return { rules: [] };
    }
  };
  let requestSeq = 0;
  let toolSeq = 0;
  let t16WakeArmed = false;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        log({ event: 'healthz' });
        return sendJson(res, 200, { status: 'ok', service: 'mira-model-stub', model: STUB_MODEL_ID });
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        log({ event: 'models' });
        return sendJson(res, 200, { object: 'list', data: CATALOG_MODELS });
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const startedAt = Date.now();
        const requestId = `req-${++requestSeq}`;
        const raw = await readBody(req);
        const body = JSON.parse(raw);
        const model = typeof body.model === 'string' && body.model ? body.model : STUB_MODEL_ID;
        const usage = usageFor(raw);
        const plan = planFor(body, readScript(), { t16WakeArmed });
        const t16WakeBefore = t16WakeArmed;
        const t16WakeNext = nextT16WakeState(t16WakeBefore, plan);
        t16WakeArmed = t16WakeNext.armed;
        const t16Wake = { before: t16WakeBefore, after: t16WakeArmed, changed: t16WakeNext.changed, reason: t16WakeNext.reason };
        if (plan.scripted && plan.mode === 'tool_call') {
          plan.toolCallId = `call_mira_script_${++toolSeq}_${String(plan.tool.name).replace(/[^a-zA-Z0-9_]/g, '_')}`;
        }
        // Ticket #11: scenario control is read from a file on every request, so the harness can switch the background
        // workers between success / invalid-json / http-500 / slow and restore them without restarting the stub.
        let decision = plan.mode;
        let scenario = null;
        if (plan.mode === 'background_json') {
          scenario = scenarioMatches(readStubScenario(controlPath), plan.workerKey) ?? 'success';
          if (scenario === 'http-500') decision = 'background_http_500';
          else if (scenario === 'invalid-json') { plan.text = 'MIRA_STUB_BACKGROUND_NOT_JSON'; decision = 'background_invalid_json'; }
          else if (scenario === 'slow') { plan.slow = true; decision = 'background_slow'; }
          else scenario = 'success';
        }
        const lastUserMessage = (Array.isArray(body.messages) ? body.messages : []).filter((message) => message?.role === 'user').at(-1);
        const lastUserText = typeof lastUserMessage?.content === 'string' ? lastUserMessage.content : JSON.stringify(lastUserMessage?.content ?? '');
        log({
          event: 'chat.completions', requestId, startedAt, provider: STUB_PROVIDER_ID, lastUser: lastUserText.slice(0, 8000), model, reasoningEffort: typeof body.reasoning_effort === 'string' && body.reasoning_effort ? body.reasoning_effort : null, stream: body.stream === true, messages: Array.isArray(body.messages) ? body.messages.length : 0,
          roles: (Array.isArray(body.messages) ? body.messages : []).map((message) => message?.role ?? null),
          tools: plan.tools, lastRole: plan.lastRole, decision, ruleId: plan.ruleId ?? null, toolCall: plan.tool ?? null, toolResults: plan.toolResults,
          prompt: plan.prompt,
          t16Wake,
          images: imagePartCount(Array.isArray(body.messages) ? body.messages : []),
          ...(plan.workerKey !== undefined ? { worker: plan.workerKey, scenario } : {}),
          ...(plan.chunks !== undefined || plan.textChunks !== undefined || plan.mode === 'final_text' ? { textChunks: plan.textChunks ?? plan.chunks ?? STUB_TOOL_REPLY_CHUNKS, chunkDelayMs: plan.chunkDelayMs ?? STUB_CHUNK_DELAY_MS } : {}),
          ...(plan.delayMs ? { delayMs: plan.delayMs } : {}),
        });
        if (decision === 'background_http_500') return sendJson(res, 500, { error: { message: 'MIRA_STUB_HTTP_500', type: 'server_error' } });
        if (plan.delayMs > 0) await sleep(plan.delayMs);
        if (body.stream === true) await streamCompletion(res, model, usage, body.stream_options?.include_usage === true, plan);
        else sendJson(res, 200, completion(model, usage, plan));
        log({
          event: 'chat.completions.end', requestId, ruleId: plan.ruleId ?? null, decision,
          roleKind: plan.prompt?.roleKind ?? null, workerThreadId: plan.prompt?.workerThreadId ?? null,
          durationMs: Date.now() - startedAt, finishedAt: Date.now(), aborted: body.stream === true && plan.finished !== true,
        });
        return;
      }
      log({ event: 'not-found', method: req.method, path: url.pathname });
      return sendJson(res, 404, { error: { message: `mira model stub: unsupported ${req.method} ${url.pathname}`, type: 'invalid_request_error' } });
    } catch (error) {
      log({ event: 'error', message: String(error) });
      if (!res.headersSent) return sendJson(res, 400, { error: { message: String(error), type: 'invalid_request_error' } });
      res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;
  log({ event: 'listening', host, port: actualPort });
  return {
    port: actualPort,
    server,
    get t16WakeArmed() { return t16WakeArmed; },
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

if (import.meta.main) {
  // ponytail: in-process with container-main; running standalone only for manual probes.
  const stub = await startStub({ port: Number(process.env.MIRA_STUB_PORT ?? 4010), logPath: process.env.MIRA_STUB_LOG });
  console.log(`mira model stub listening on 127.0.0.1:${stub.port}`);
}
