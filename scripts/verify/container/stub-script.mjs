// Ticket #6: scripted member turns for the isolated model stub. The host writes
// /verify/config/stub-script.json before driving the UI; this module matches a
// request's real role prompt, thread id and tool traffic against that script.
// Pure functions only, so it can be checked without starting the HTTP stub.
const DEFAULT_CHUNK_DELAY_MS = 650;

function textOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return JSON.stringify(part ?? '');
    }).join('\n');
  }
  return JSON.stringify(content ?? '');
}

function list(value) {
  return Array.isArray(value) ? value : [value];
}

export function toolResultsOf(messages) {
  return (Array.isArray(messages) ? messages : []).filter((message) => message?.role === 'tool').slice(-2).map((message) => ({
    toolCallId: message.tool_call_id ?? null,
    content: textOf(message).slice(0, 2000),
  }));
}

export function requestContext(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const tools = Array.isArray(body?.tools) ? body.tools.map((tool) => tool?.function?.name ?? tool?.name).filter((name) => typeof name === 'string') : [];
  const systemText = messages.filter((message) => message?.role === 'system').map(textOf).join('\n');
  const roleKind = systemText.includes('## 你是执行者') ? 'worker'
    : systemText.includes('## 你的角色：只协调') ? 'coordinator'
      : systemText.includes('## 你不接活') ? 'mira' : 'other';
  const threadMatch = /你负责一个线程，线程 id 是 (t_[0-9a-f]+)/.exec(systemText);
  const lastRole = messages.length > 0 ? messages[messages.length - 1]?.role ?? null : null;
  // DSH 0.3 appends its repeat-call guard as a user-role message after the tool result.
  // It is framework feedback on the call just made, not a new user turn or wake: keep
  // selecting the wake that initiated this tool round so scripted rules still see its result.
  const repeatCallNotice = (message) => message?.role === 'user'
    && textOf(message).trim().startsWith('You are repeating the exact same tool call with identical arguments.');
  const lastUserIndex = messages.findLastIndex((message) => message?.role === 'user' && !repeatCallNotice(message));
  // DSH 0.3 may append a system-reminder as its own user message after the wake text.
  let wakeStart = lastUserIndex;
  while (wakeStart > 0 && messages[wakeStart - 1]?.role === 'user') wakeStart -= 1;
  const lastUser = lastUserIndex >= 0 ? messages.slice(wakeStart, lastUserIndex + 1).map(textOf).join('\n') : '';
  // Include the assistant call, its tool result and any trailing guard notice after the wake.
  const after = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : [];
  const calledToolsAfterUser = [];
  for (const message of after) {
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      const name = call?.function?.name ?? call?.name;
      if (typeof name === 'string') calledToolsAfterUser.push(name);
    }
  }
  const toolTextAfterUser = after.filter((message) => message?.role === 'tool').map(textOf).join('\n');
  const wakeReason = /<mira-wake\b[^>]*\breason="([^"]+)"/.exec(lastUser)?.[1] ?? null;
  return { messages, tools, systemText, roleKind, workerThreadId: threadMatch?.[1] ?? null, lastRole, lastUserIndex, lastUser, calledToolsAfterUser, toolTextAfterUser, wakeReason };
}

function everyIncluded(haystack, needles) {
  return list(needles).every((needle) => haystack.includes(String(needle)));
}

function noneIncluded(haystack, needles) {
  return list(needles).every((needle) => !haystack.includes(String(needle)));
}

export function ruleMatches(match, context) {
  if (match === null || typeof match !== 'object') return false;
  if (match.role !== undefined && !list(match.role).includes(context.roleKind)) return false;
  if (match.threadId !== undefined && context.workerThreadId !== match.threadId) return false;
  if (match.lastRole !== undefined && context.lastRole !== match.lastRole) return false;
  if (match.toolsInclude !== undefined && !list(match.toolsInclude).every((name) => context.tools.includes(name))) return false;
  if (match.toolsExclude !== undefined && !list(match.toolsExclude).every((name) => !context.tools.includes(name))) return false;
  if (match.lastUserIncludes !== undefined && !everyIncluded(context.lastUser, match.lastUserIncludes)) return false;
  if (match.lastUserExcludes !== undefined && !noneIncluded(context.lastUser, match.lastUserExcludes)) return false;
  if (match.wakeReason !== undefined && !list(match.wakeReason).includes(context.wakeReason)) return false;
  if (match.toolResultIncludes !== undefined && !everyIncluded(context.toolTextAfterUser, match.toolResultIncludes)) return false;
  if (match.toolResultExcludes !== undefined && !noneIncluded(context.toolTextAfterUser, match.toolResultExcludes)) return false;
  if (match.calledTools !== undefined && !list(match.calledTools).every((name) => context.calledToolsAfterUser.includes(name))) return false;
  if (match.calledToolsExclude !== undefined && !list(match.calledToolsExclude).every((name) => !context.calledToolsAfterUser.includes(name))) return false;
  if (match.systemIncludes !== undefined && !everyIncluded(context.systemText, match.systemIncludes)) return false;
  if (match.systemExcludes !== undefined && !noneIncluded(context.systemText, match.systemExcludes)) return false;
  return true;
}

function positive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

// Returns a stub plan when a scripted rule matches, otherwise null so the
// ticket #4/#5 deterministic defaults stay in charge.
export function planWithScript(body, script) {
  if (!script || !Array.isArray(script.rules)) return null;
  const context = requestContext(body);
  const rule = script.rules.find((candidate) => ruleMatches(candidate?.match ?? {}, context));
  if (!rule) return null;
  const action = rule.action ?? {};
  const roleAt = context.systemText.indexOf('# 项目协作');
  const roleHeading = ['## 你是执行者', '## 你的角色：只协调', '## 你不接活'].find((h) => context.systemText.includes(h)) || null;
  const headingAt = roleHeading ? context.systemText.indexOf(roleHeading) : -1;
  const base = {
    scripted: true,
    ruleId: rule.id ?? null,
    delayMs: positive(action.waitMs),
    tools: context.tools,
    lastRole: context.lastRole,
    toolResults: toolResultsOf(context.messages),
    prompt: {
      projectCollab: roleAt >= 0,
      roleSnippet: roleAt >= 0 ? context.systemText.slice(roleAt, roleAt + 520) : null,
      roleHeadingSnippet: headingAt >= 0 ? context.systemText.slice(headingAt, headingAt + 320) : null,
      roleKind: context.roleKind,
      workerThreadId: context.workerThreadId,
      wakeReason: context.wakeReason,
      calledToolsAfterUser: context.calledToolsAfterUser,
      toolResultSnippet: context.toolTextAfterUser.slice(-400),
      lastUserSnippet: context.lastUser.slice(0, 240),
      lastUserTail: context.lastUser.slice(-300),
      lastUserLength: context.lastUser.length,
      // Ticket #8: full joined wake/steer text for evidence; DSH 0.3 may append user-role reminders after it.
      lastUserFull: context.lastUser.slice(0, 8000),
      chatTrigger: false,
    },
  };
  if (action.type === 'tool_call') {
    const name = action.tool ?? action.name;
    if (typeof name !== 'string' || name.length === 0) throw new Error('stub script tool_call needs a tool name: ' + String(rule.id));
    const args = typeof action.arguments === 'string' ? action.arguments : JSON.stringify(action.arguments ?? {});
    const chunkDelayMs = action.chunkDelayMs === undefined ? DEFAULT_CHUNK_DELAY_MS : Math.max(0, Number(action.chunkDelayMs) || 0);
    return { ...base, mode: 'tool_call', chunkDelayMs, tool: { name, arguments: args } };
  }
  if (action.type === 'final_text') {
    const text = typeof action.text === 'string' ? action.text : '';
    const textChunks = Array.isArray(action.chunks) && action.chunks.length > 0 ? action.chunks.map(String) : [text];
    const chunkDelayMs = action.chunkDelayMs === undefined ? 0 : Math.max(0, Number(action.chunkDelayMs) || 0);
    return { ...base, mode: 'final_text', text, textChunks, chunkDelayMs };
  }
  if (action.type === 'plain') {
    return { ...base, mode: 'plain', text: typeof action.text === 'string' ? action.text : 'MIRA_STUB_OK' };
  }
  throw new Error('stub script action type is not supported: ' + String(action.type) + ' (' + String(rule.id) + ')');
}
