// Ticket #16: deterministic stub rules for mock device screenshots, woken screenshot questions and typed personal search.
// Pure planFor checks (no browser, Docker or real profile).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  planFor, startStub, nextT16WakeState, STUB_T16_CALL, STUB_T16_DIRECT_TRIGGER, STUB_T16_SEARCH_QUERY, STUB_T16_REPLY_SENT,
  STUB_T16_SHOT_REPLY_OK, STUB_T16_DIRECT_REPLY_OK, STUB_REPLY, STUB_MEMORY_RESTART_TRIGGER,
  STUB_MEMORY_TRIGGER, STUB_CONNECTOR_TRIGGER, STUB_LOOK_NAME,
  t16ScreenshotInboxMessage,
} from './container/stub-model.mjs';
import {
  PAUSED_OBSERVATION_CODE, PAUSED_OBSERVATION_MESSAGE, pausedObservationReceipt,
  OBS_TITLE1, OBS_TEXT1, OBS_TITLE2, OBS_TEXT2,
  t16ObservationEvents, observationSummaryContract, acceptedOwnerPost, mockGatewayResult, mockCommandResult, startedMockComputer,
  operationComputer, projectTaskCard, projectTaskReplies, personalHistoryReply,
  waitForMockComputerOnline, readProjectEvents, projectStateId, taskAssistantReplies,
  persistedRawObservationsView,
} from './lib/device-contracts.mjs';
import { devicePolicyView, settingsRowView, markSettingsRow, openRow } from './lib/device-scenario.mjs';
import { navigateShotHash } from './lib/device-scenario.mjs';

const hubTools = ['hub_inbox_read', 'hub_search', 'hub_source', 'hub_reply', 'hub_about_remember'].map((name) => ({ type: 'function', function: { name } }));
const system = { role: 'system', content: '# 个人助理\n你是用户的个人助理。' };
const assistantCall = (id, name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const tool = (content) => ({ role: 'tool', content });
const searchPayload = (raw) => JSON.stringify({ items: raw });
// Same escaping as the product's protocol.escapeText and hub.renderHubItem: the real inbox never carries raw angle brackets in a reminder.
const escapeText = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const SHOT_CONTEXT = ['他是在电脑上截了一张图来问的：截图时前台是 MIRA_T16_SHOT_APP 记账工具，窗口「MIRA_T16_SHOT_TITLE 十月报销单」。你看不到图，下面是从截图里认出来的文字。', '<screenshot-text>', 'MIRA_T16_SHOT_OCR 十月报销单需在周五前提交到共享目录。', '</screenshot-text>', '系统没找到和它有关的对话。'].join('\n');
const INBOX_DONE = '未读已全部读完。';
const inboxMore = (count) => `还有 ${count} 条未读，再调用一次。`;
// hub_inbox_read renders each item, the optional reminder, then one exact footer. Pass footer:null for an item inside a multi-item page.
const renderedInbox = (id, text, { context = SHOT_CONTEXT, reminderFor = id, footer = INBOX_DONE } = {}) => `<item seq="51" kind="personal_message" id="${id}" from="用户" trust="principal" nonce="n1">${escapeText(text)}</item>` + (context === null ? '' : `\n<system-reminder for="${reminderFor}" trust="external" nonce="n1">${escapeText(context)}</system-reminder>`) + (footer === null ? '' : `\n${footer}`);
const inboxPage = (items, footer) => [...items, footer].join('\n');
const SHOT_QUESTION = 'MIRA_T16_SHOT_QUESTION 这张截图里的报销单要在什么时候交？';
const SEARCH_ITEMS = [
  { ref: 'hub#42', kind: 'shot.matched', title: '截图：MIRA_T16_SHOT_UI_TITLE 报销附件位置', text: 'MIRA_T16_SHOT_UI_OCR 报销单附件放在共享盘的十月目录。' },
  { ref: 'hub#41', kind: 'shot.matched', title: '截图：MIRA_T16_SHOT_TITLE 十月报销单', text: 'MIRA_T16_SHOT_OCR 十月报销单需在周五前提交到共享目录。' },
  { ref: 'hub#40', kind: 'observation.accepted', title: 'MIRA_T16_OBS_TITLE2 整理报销附件', text: 'MIRA_T16_OBS_TEXT2 把十月报销单的发票扫描件放进了共享目录。' },
  { ref: 'hub#39', kind: 'observation.summary', title: '活动窗口摘要', text: '本窗口共2条观察。MIRA_T16_OBS_TEXT' },
];

test('T16 screenshot-to-conversation side call answers with a deterministic assistant pick', () => {
  const plan = planFor({ system: '你帮他把一张截图送到对的对话里。', messages: [{ role: 'user', content: '前台：MIRA_T16_SHOT_APP\n标题：MIRA_T16_SHOT_TITLE' }], tools: [] }, { rules: [{ id: 'would-hijack', match: {}, action: { type: 'final_text', text: 'WRONG' } }] });
  assert.equal(plan.mode, 'mira_final');
  assert.equal(plan.prompt.t16, 'shot-match');
  assert.deepEqual(JSON.parse(plan.text), { pick: 'a', others: [], why: 'MIRA_T16_MOCK 截图问题归个人助理回答' });
  assert.deepEqual(plan.chunks, [plan.text]);
  assert.ok(plan.chunkDelayMs <= 50);
});

test('T16 woken personal conversation reads the inbox, searches, reads the screenshot source and replies to the exact message id', () => {
  const wakeText = '<mira-wake project="总管" reason="conversation" unread="1" said="m_abc123">新动态：用户发来消息。先hub_inbox_read，再按问题hub_search或hub_source；用hub_reply回答用户消息并带实际来源。本轮必须以一次平台工具调用收尾。</mira-wake>';
  const reminder = { role: 'user', content: '<system-reminder>runtime context</system-reminder>' };
  const messages = [system, reminder, { role: 'user', content: wakeText }];
  const step = () => planFor({ messages: [...messages], tools: hubTools }, { rules: [{ id: 'would-hijack', match: {}, action: { type: 'final_text', text: 'WRONG' } }] }, { t16WakeArmed: true });

  const inbox = step();
  assert.equal(inbox.mode, 'mira_tool_call');
  assert.equal(inbox.prompt.t16, 'wake-inbox-probe');
  assert.equal(inbox.prompt.t16Calls, undefined);
  assert.equal(inbox.toolCallId, STUB_T16_CALL.inbox);
  assert.equal(inbox.tool.name, 'hub_inbox_read');
  assert.equal(JSON.parse(inbox.tool.arguments).limit, 60);
  messages.push(assistantCall(inbox.toolCallId, inbox.tool.name, JSON.parse(inbox.tool.arguments)), tool(renderedInbox('m_abc123', SHOT_QUESTION)));

  const search = step();
  assert.equal(search.prompt.t16, 'shot-conversation');
  assert.deepEqual(search.prompt.t16Calls, ['hub_inbox_read']);
  assert.equal(search.toolCallId, STUB_T16_CALL.search);
  assert.equal(search.tool.name, 'hub_search');
  assert.deepEqual(JSON.parse(search.tool.arguments), { query: STUB_T16_SEARCH_QUERY, limit: 20 });
  messages.push(assistantCall(search.toolCallId, search.tool.name, JSON.parse(search.tool.arguments)), tool(searchPayload(SEARCH_ITEMS)));

  const source = step();
  assert.equal(source.toolCallId, STUB_T16_CALL.source);
  assert.equal(source.tool.name, 'hub_source');
  assert.deepEqual(JSON.parse(source.tool.arguments), { ref: 'hub#42' });
  messages.push(assistantCall(source.toolCallId, source.tool.name, JSON.parse(source.tool.arguments)), tool(JSON.stringify({ ref: 'hub#42', kind: 'shot.matched', text: 'MIRA_T16_SHOT_UI_OCR 报销单附件放在共享盘的十月目录。' })));

  const reply = step();
  assert.equal(reply.toolCallId, STUB_T16_CALL.reply);
  assert.equal(reply.tool.name, 'hub_reply');
  const replyArgs = JSON.parse(reply.tool.arguments);
  assert.equal(replyArgs.reply_to, 'm_abc123');
  assert.ok(replyArgs.text.startsWith(STUB_T16_SHOT_REPLY_OK));
  assert.ok(replyArgs.text.includes('MIRA_T16_SHOT_UI_OCR'));
  assert.ok(replyArgs.text.includes('MIRA_T16_SHOT_TITLE'));
  assert.ok(replyArgs.text.includes('MIRA_T16_OBS_TEXT2'));
  assert.deepEqual(replyArgs.refs, ['hub#42', 'hub#41', 'hub#40', 'hub#39']);
  assert.equal(/\bhub#[1-9]/.test(replyArgs.text), false, 'reply body must never carry raw refs');
  messages.push(assistantCall(reply.toolCallId, reply.tool.name, replyArgs), tool(JSON.stringify({ ok: true, messageId: 'm_reply_1' })));

  const final = step();
  assert.equal(final.mode, 'mira_final');
  assert.equal(final.text, STUB_T16_REPLY_SENT);
  assert.deepEqual(final.chunks, [STUB_T16_REPLY_SENT]);
});

test('T16 woken conversation only considers tool calls after the newest conversation wake', () => {
  const oldWake = { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="1" said="m_old">old</mira-wake>' };
  const newWake = { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="1" said="m_new">new</mira-wake>' };
  const messages = [
    system, oldWake,
    assistantCall('old_1', 'hub_inbox_read', { limit: 10 }), tool('<item seq="1" kind="personal_message" id="m_old">old</item>'),
    assistantCall('old_2', 'hub_search', { query: 'old' }), tool(searchPayload([{ ref: 'hub#2', kind: 'observation.accepted', title: 'OLD', text: 'OLD' }])),
    assistantCall('old_3', 'hub_source', { ref: 'hub#2' }), tool('{}'),
    assistantCall('old_4', 'hub_reply', { text: 'old reply', reply_to: 'm_old', refs: ['hub#2'] }), tool('{"ok":true}'),
    { role: 'assistant', content: 'old answer' },
    newWake,
  ];
  const plan = planFor({ messages, tools: hubTools }, null, { t16WakeArmed: true });
  assert.equal(plan.mode, 'mira_tool_call');
  assert.equal(plan.tool.name, 'hub_inbox_read');
  assert.equal(plan.toolCallId, STUB_T16_CALL.inbox);
  assert.equal(plan.prompt.t16, 'wake-inbox-probe');
  assert.equal(plan.prompt.t16Calls, undefined);
});

test('T16 armed pending wake whose inbox has no screenshot reminder falls back to the normal stub and marks the arm clearable', () => {
  const wake = { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="1" said="m_other">新动态 1 条：个人对话 1。先hub_inbox_read。</mira-wake>' };
  const messages = [system, wake];
  const probe = planFor({ messages, tools: hubTools }, null, { t16WakeArmed: true });
  assert.equal(probe.mode, 'mira_tool_call');
  assert.equal(probe.prompt.t16, 'wake-inbox-probe');
  assert.equal(probe.tool.name, 'hub_inbox_read');
  messages.push(assistantCall(probe.toolCallId, probe.tool.name, JSON.parse(probe.tool.arguments)), tool('<item seq="7" kind="personal_message" id="m_other" from="用户">帮我看看旧消息</item>'));
  const plan = planFor({ messages, tools: hubTools }, null, { t16WakeArmed: true });
  assert.equal(plan.mode, 'plain');
  assert.equal(plan.text, STUB_REPLY);
  assert.equal(plan.prompt.t16, undefined);
  assert.equal(plan.prompt.t16Calls, undefined);
  assert.equal(plan.prompt.t16WakeOutcome, 'no-screenshot-reminder');
  assert.deepEqual(nextT16WakeState(true, plan), { armed: false, changed: true, reason: 'wake-without-screenshot-marker' });
});

test('T16 an inbox with no personal message falls through to the normal stub', () => {
  const plan = planFor({ messages: [system, { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="0" said="">wake</mira-wake>' }, assistantCall('c1', 'hub_inbox_read', { limit: 10 }), tool('没有未读消息。')], tools: hubTools }, null, { t16WakeArmed: true });
  assert.equal(plan.mode, 'plain');
  assert.equal(plan.text, STUB_REPLY);
  assert.equal(plan.prompt.t16, undefined);
  assert.equal(plan.prompt.t16WakeOutcome, 'no-screenshot-reminder');
});

test('T16 an older completed screenshot wake never hijacks a later ordinary typed Mira turn', () => {
  const oldWake = { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="1" said="m_old">已完成的截图提问唤醒</mira-wake>' };
  const messages = [
    system, oldWake,
    assistantCall('old_1', 'hub_inbox_read', { limit: 10 }), tool(renderedInbox('m_old', SHOT_QUESTION)),
    assistantCall('old_2', 'hub_search', { query: STUB_T16_SEARCH_QUERY, limit: 20 }), tool(searchPayload(SEARCH_ITEMS)),
    assistantCall('old_3', 'hub_source', { ref: 'hub#42' }), tool(JSON.stringify(SEARCH_ITEMS[0])),
    assistantCall('old_4', 'hub_reply', { text: 'old reply', reply_to: 'm_old', refs: ['hub#42'] }), tool('{"ok":true}'),
    { role: 'assistant', content: STUB_T16_REPLY_SENT },
    { role: 'user', content: '今天辛苦了，随便聊聊。' },
  ];
  const plan = planFor({ messages, tools: hubTools }, null);
  assert.equal(plan.mode, 'plain');
  assert.equal(plan.text, STUB_REPLY);
  assert.equal(plan.prompt.t16, undefined);
  assert.equal(plan.prompt.t16Calls, undefined);
});

test('T16 narrowing restores the existing memory restart reply for a typed Mira turn', () => {
  const messages = [
    system,
    { role: 'user', content: '## 关于用户\n长期记忆：对花生过敏。' },
    { role: 'user', content: '<system-reminder>time context</system-reminder>' },
    { role: 'user', content: STUB_MEMORY_RESTART_TRIGGER },
  ];
  const plan = planFor({ messages, tools: hubTools }, null);
  assert.equal(plan.mode, 'mira_final');
  assert.ok(plan.text.startsWith('MIRA_MEMORY_RESTART_OK：'));
  assert.ok(plan.text.includes('对花生过敏'));
  assert.equal(plan.prompt.t16, undefined);
});

test('T16 a conversation wake after an older completed wake is still served when its inbox carries the screenshot marker', () => {
  const oldWake = { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="1" said="m_old">old</mira-wake>' };
  const messages = [
    system, oldWake,
    assistantCall('old_1', 'hub_inbox_read', { limit: 10 }), tool('<item seq="1" kind="personal_message" id="m_old">old</item>'),
    assistantCall('old_2', 'hub_search', { query: STUB_T16_SEARCH_QUERY }), tool(searchPayload(SEARCH_ITEMS)),
    assistantCall('old_3', 'hub_reply', { text: 'old', reply_to: 'm_old', refs: ['hub#42'] }), tool('{"ok":true}'),
    { role: 'assistant', content: 'MIRA_T16_REPLY_SENT' },
    { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="1" said="m_new">new</mira-wake>' },
  ];
  let plan = planFor({ messages, tools: hubTools }, null, { t16WakeArmed: true });
  assert.equal(plan.mode, 'mira_tool_call');
  assert.equal(plan.prompt.t16, 'wake-inbox-probe');
  assert.equal(plan.tool.name, 'hub_inbox_read');
  messages.push(assistantCall(plan.toolCallId, plan.tool.name, JSON.parse(plan.tool.arguments)), tool(renderedInbox('m_new', SHOT_QUESTION)));
  plan = planFor({ messages, tools: hubTools }, null, { t16WakeArmed: true });
  assert.equal(plan.mode, 'mira_tool_call');
  assert.equal(plan.prompt.t16, 'shot-conversation');
  assert.equal(plan.prompt.t16Calls.includes('hub_inbox_read'), true);
  assert.equal(plan.tool.name, 'hub_search');
});

test('T16 typed personal turn searches observations and screenshots, reads a source and answers from real result content only', () => {
  const userParts = { role: 'user', content: [{ type: 'text', text: STUB_T16_DIRECT_TRIGGER }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] };
  const reminder = { role: 'user', content: '<system-reminder>time context</system-reminder>' };
  const messages = [system, userParts, reminder];
  const step = () => planFor({ messages: [...messages], tools: hubTools }, { rules: [{ id: 'would-hijack', match: {}, action: { type: 'final_text', text: 'WRONG' } }] });

  const search = step();
  assert.equal(search.mode, 'mira_tool_call');
  assert.equal(search.prompt.t16, 'personal-search');
  assert.equal(search.toolCallId, STUB_T16_CALL.directSearch);
  assert.equal(search.tool.name, 'hub_search');
  assert.deepEqual(JSON.parse(search.tool.arguments), { query: STUB_T16_SEARCH_QUERY, limit: 20 });
  messages.push(assistantCall(search.toolCallId, search.tool.name, JSON.parse(search.tool.arguments)), tool(searchPayload(SEARCH_ITEMS)));

  const source = step();
  assert.equal(source.toolCallId, STUB_T16_CALL.directSource);
  assert.equal(source.tool.name, 'hub_source');
  assert.deepEqual(JSON.parse(source.tool.arguments), { ref: 'hub#42' });
  messages.push(assistantCall(source.toolCallId, source.tool.name, JSON.parse(source.tool.arguments)), tool(JSON.stringify({ ref: 'hub#42', kind: 'shot.matched', text: 'MIRA_T16_SHOT_UI_OCR' })));

  const final = step();
  assert.equal(final.mode, 'mira_final');
  assert.equal(final.prompt.t16, 'personal-search');
  assert.ok(final.text.startsWith(STUB_T16_DIRECT_REPLY_OK));
  assert.ok(final.text.includes('MIRA_T16_SHOT_UI_OCR'));
  assert.ok(final.text.includes('MIRA_T16_OBS_TEXT2'));
  assert.ok(final.text.includes('MIRA_T16_OBS_TEXT'));
  assert.equal(/\bhub#[1-9]/.test(final.text), false, 'direct reply must not print raw refs');
  assert.deepEqual(final.chunks, [final.text]);
});

test('T16 typed personal turn says empty instead of inventing records when hub_search returns nothing', () => {
  const messages = [system, { role: 'user', content: STUB_T16_DIRECT_TRIGGER }, assistantCall('c1', 'hub_search', { query: STUB_T16_SEARCH_QUERY, limit: 20 }), tool(searchPayload([]))];
  const final = planFor({ messages, tools: hubTools }, null);
  assert.equal(final.mode, 'mira_final');
  assert.equal(final.text, STUB_T16_DIRECT_REPLY_OK + '_EMPTY');
});

test('T16 woken screenshot reply recognizes only the real XML-escaped reminder attached to the same personal message', () => {
  assert.match(renderedInbox('m_abc123', SHOT_QUESTION), /&lt;screenshot-text&gt;/);
  assert.equal(t16ScreenshotInboxMessage(renderedInbox('m_abc123', SHOT_QUESTION)), 'm_abc123');
  assert.equal(t16ScreenshotInboxMessage(renderedInbox('m_old', '普通对话', { context: null }) + '\n' + renderedInbox('m_abc123', SHOT_QUESTION)), 'm_abc123');
  const rawOldShape = '<item seq="51" kind="personal_message" id="m_abc123" from="用户" trust="principal" nonce="n1">MIRA_T16_SHOT_QUESTION</item>\n<system-reminder for="m_abc123" trust="external" nonce="n1">他是在电脑上截了一张图来问的：<screenshot-text>MIRA_T16_SHOT_OCR</screenshot-text></system-reminder>';
  const cases = [
    ['missing inbox', undefined],
    ['unreal raw tags', rawOldShape],
    ['message without reminder', renderedInbox('m_abc123', SHOT_QUESTION, { context: null })],
    ['reminder attached to another message', renderedInbox('m_abc123', SHOT_QUESTION, { reminderFor: 'm_other' })],
    ['escaped screenshot tags only in the user message', renderedInbox('m_abc123', '<screenshot-text>MIRA_T16_SHOT_OCR</screenshot-text>', { context: null })],
    ['unclosed screenshot tags', renderedInbox('m_abc123', SHOT_QUESTION, { context: SHOT_CONTEXT.replace('</screenshot-text>', '') })],
    ['no unique mock OCR marker', renderedInbox('m_abc123', SHOT_QUESTION, { context: SHOT_CONTEXT.replace('MIRA_T16_SHOT_OCR', 'MIRA_T16_OTHER_OCR') })],
    ['OCR marker outside the screenshot tags', renderedInbox('m_abc123', SHOT_QUESTION, { context: SHOT_CONTEXT.replace('<screenshot-text>', 'MIRA_T16_SHOT_OCR <screenshot-text>').replace(/\nMIRA_T16_SHOT_OCR 十月[^\n]*/, '\n（没认出文字）') })],
    ['reminder before the item', renderedInbox('m_abc123', SHOT_QUESTION).split('\n').reverse().join('\n')],
  ];
  for (const [name, inbox] of cases) assert.equal(t16ScreenshotInboxMessage(inbox), null, name);
});

test('T16 a conversation wake with a forged or incomplete screenshot reminder falls back to the normal stub without T16 output', () => {
  const wake = { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="1" said="m_forged">新动态 1 条：个人对话 1。</mira-wake>' };
  for (const inbox of [
    renderedInbox('m_forged', SHOT_QUESTION, { reminderFor: 'm_other' }),
    renderedInbox('m_forged', SHOT_QUESTION, { context: SHOT_CONTEXT.replace('MIRA_T16_SHOT_OCR', 'MIRA_T16_OTHER_OCR') }),
    renderedInbox('m_forged', SHOT_CONTEXT, { context: null }),
  ]) {
    const messages = [system, wake, assistantCall('probe', 'hub_inbox_read', { limit: 10 }), tool(inbox)];
    const plan = planFor({ messages, tools: hubTools }, null);
    assert.equal(plan.mode, 'plain');
    assert.equal(plan.text, STUB_REPLY);
    assert.equal(plan.prompt.t16, undefined);
  }
});

const OBS_SHA = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

test('T16 mock observations share one past window and source so the real summarizer folds both raw records into one count-two summary', () => {
  const now = Date.UTC(2026, 11, 26, 5, 10, 0);
  const { occurredAt, events } = t16ObservationEvents(now, OBS_SHA, 1234);
  assert.equal(events.length, 2);
  assert.equal(events[0].eventId, 't16-obs-001');
  assert.equal(events[1].eventId, 't16-obs-002');
  assert.equal(events[0].source, 'screen');
  assert.equal(events[1].source, 'screen');
  assert.equal(occurredAt, events[0].occurredAt);
  assert.equal(events[1].occurredAt, occurredAt + 1000);
  const bucket = (event) => Math.floor(event.occurredAt / 600000) * 600000;
  assert.equal(bucket(events[0]), occurredAt - 9 * 60000);
  assert.equal(bucket(events[1]), bucket(events[0]));
  const windowKey = (event) => [event.deviceId || 'dev-t16-mock', event.source, 10, bucket(event)].join('|');
  assert.equal(windowKey(events[0]), windowKey(events[1]));
  const end = bucket(events[0]) + 10 * 60000;
  assert.ok(now >= end + 7 * 60000, 'the window must already be past its late allowance so the scheduler summarizes it at the next minute tick');
  assert.equal(events[0].title, 'MIRA_T16_OBS_TITLE 十月报销单');
  assert.equal(events[1].title, 'MIRA_T16_OBS_TITLE2 整理报销附件');
  assert.deepEqual(events[0].media, { sha256: OBS_SHA, size: 1234, mime: 'image/png', width: 160, height: 90, chunks: [OBS_SHA] });
  assert.equal(events[1].media, undefined);
});

const SUMMARY_LINES = [`${OBS_TITLE1}：${OBS_TEXT1}`, `${OBS_TITLE2}：${OBS_TEXT2}`];
const SUMMARY_TEXT = ['本窗口共2条观察。', ...SUMMARY_LINES].join('\n');
const SUMMARY_SHAPE = { source: 'screen', count: 2, refs: ['hub#96', 'hub#97'], lines: SUMMARY_LINES };
const summaryRecord = (patch = {}) => ({
  ref: 'hub#99', title: '活动窗口摘要', source: 'screen', summaryVersion: 1, trust: 'observation',
  text: SUMMARY_TEXT, sourceRefs: ['hub#96', 'hub#97'], ...patch,
});

test('T16 observation summary contract accepts the real API view and the personal projection kind', () => {
  // observations.js view() is the raw snapshot API projection and omits `kind`; personal.js adds it.
  const api = summaryRecord();
  assert.equal(observationSummaryContract(api, SUMMARY_SHAPE), api);
  const personal = summaryRecord({ kind: 'observation.summary' });
  assert.equal(observationSummaryContract(personal, SUMMARY_SHAPE), personal);
});

test('T16 observation summary contract rejects the snapshot filter value and any changed summary rule or content', () => {
  const bad = [
    ['snapshot filter value used as source', { source: 'summary' }],
    ['missing source', { source: undefined }],
    ['wrong projected kind', { kind: 'observation.accepted' }],
    ['wrong title', { title: '窗口摘要' }],
    ['wrong count', { text: SUMMARY_TEXT.replace('本窗口共2条观察', '本窗口共3条观察') }],
    ['missing count line', { text: SUMMARY_LINES.join('\n') }],
    ['missing second mock observation', { text: ['本窗口共2条观察。', SUMMARY_LINES[0]].join('\n') }],
    ['changed mock text', { text: SUMMARY_TEXT.replace(OBS_TEXT1, 'MIRA_T16_OBS_TEXT changed') }],
    ['extra trailing content', { text: SUMMARY_TEXT + '\nextra' }],
    ['wrong summary version', { summaryVersion: 2 }],
    ['missing summary version', { summaryVersion: null }],
    ['wrong trust', { trust: 'external' }],
    ['missing sourceRefs', { sourceRefs: undefined }],
    ['missing first raw ref', { sourceRefs: ['hub#97'] }],
    ['extra raw ref', { sourceRefs: ['hub#96', 'hub#97', 'hub#98'] }],
  ];
  for (const [name, patch] of bad) {
    assert.throws(() => observationSummaryContract(summaryRecord(patch), SUMMARY_SHAPE), /observation summary contract mismatch/, name);
  }
});

test('T16 owner task post must return its message id and the matching persisted human message on that task thread', () => {
  const event = { type: 'message.posted', messageId: 'm_task_1', threadId: 'th_task_1', author: { kind: 'human', id: 'owner' }, trust: 'principal', text: 'MIRA_T16_TASK_ASK 请在验收电脑上整理报销单并回报。' };
  const expected = { threadId: 'th_task_1', text: event.text };
  assert.equal(acceptedOwnerPost({ messageId: 'm_task_1' }, [event], expected), event);
  const bad = [
    ['missing response', undefined, [event]],
    ['missing messageId', { ok: true, threadId: 'th_task_1', runner: 'codex' }, [event]],
    ['empty messageId', { messageId: '' }, [event]],
    ['numeric messageId', { messageId: 1 }, [event]],
    ['messageId not persisted', { messageId: 'm_task_1' }, []],
    ['persisted on another thread', { messageId: 'm_task_1' }, [{ ...event, threadId: 'th_other' }]],
    ['persisted as assistant', { messageId: 'm_task_1' }, [{ ...event, author: { kind: 'assistant', id: 'mira' } }]],
    ['persisted with changed text', { messageId: 'm_task_1' }, [{ ...event, text: event.text + '!' }]],
  ];
  for (const [name, receipt, events] of bad) assert.throws(() => acceptedOwnerPost(receipt, events, expected), /owner task post contract mismatch/, name);
});

const TASK_OWNER_EVENT = { type: 'message.posted', messageId: 'm_task_owner', threadId: 't_task_1', author: { kind: 'human', id: 'owner' }, trust: 'principal', text: 'MIRA_T16_TASK_ASK 请在验收电脑上整理报销单并回报。' };
const TASK_REPLY_EVENT = { type: 'message.posted', messageId: 'm_task_reply', threadId: 't_task_1', author: { kind: 'assistant', id: 'executor' }, trust: 'principal', text: 'MIRA_T16_COMPUTER_REPLY 已在 T16-MOCK 电脑上完成任务。' };
const taskJournalLines = (events) => events.map((event) => JSON.stringify(event)).join('\n') + '\n';

test('T16 project task messages come only from that project journal, never from a global hub decoy or another project', () => {
  const root = path.join(mkdtempSync(path.join(os.tmpdir(), 't16-project-journal-')), 'mira-projects');
  const projectId = 'p_t16abc123', wrongProject = 'p_t16wrong999', threadId = TASK_OWNER_EVENT.threadId;
  const globalDir = path.join(root, '_hub', 'hub');
  mkdirSync(globalDir, { recursive: true });
  const decoyOwner = { ...TASK_OWNER_EVENT, messageId: 'm_global_only' };
  const decoyReply = { ...TASK_REPLY_EVENT, messageId: 'm_global_reply', text: 'MIRA_T16_COMPUTER_REPLY global hub decoy' };
  const globalFile = path.join(globalDir, 'events.jsonl');
  writeFileSync(globalFile, taskJournalLines([decoyOwner, decoyReply]));
  const expected = { threadId, text: TASK_OWNER_EVENT.text };
  assert.equal(acceptedOwnerPost({ messageId: decoyOwner.messageId }, [decoyOwner], expected), decoyOwner);

  const projectDir = path.join(root, projectId);
  mkdirSync(projectDir, { recursive: true });
  const projectFile = path.join(projectDir, 'events.jsonl');
  const created = { seq: 1, type: 'project.created', projectId };
  writeFileSync(projectFile, taskJournalLines([created]));
  assert.deepEqual(readProjectEvents(root, projectId, 'message.posted'), []);
  assert.throws(() => acceptedOwnerPost({ messageId: decoyOwner.messageId }, readProjectEvents(root, projectId, 'message.posted'), expected), /no persisted message\.posted/);
  assert.deepEqual(taskAssistantReplies(readProjectEvents(root, projectId, 'message.posted'), { threadId, marker: 'MIRA_T16_COMPUTER_REPLY' }), []);

  mkdirSync(path.join(root, wrongProject), { recursive: true });
  writeFileSync(path.join(root, wrongProject, 'events.jsonl'), taskJournalLines([TASK_OWNER_EVENT, TASK_REPLY_EVENT]));
  assert.deepEqual(readProjectEvents(root, projectId, 'message.posted'), []);
  assert.throws(() => acceptedOwnerPost({ messageId: TASK_OWNER_EVENT.messageId }, readProjectEvents(root, projectId, 'message.posted'), expected), /no persisted message\.posted/);

  writeFileSync(projectFile, taskJournalLines([created, TASK_OWNER_EVENT, TASK_REPLY_EVENT]));
  const events = readProjectEvents(root, projectId, 'message.posted');
  assert.deepEqual(acceptedOwnerPost({ messageId: TASK_OWNER_EVENT.messageId }, events, expected), TASK_OWNER_EVENT);
  assert.deepEqual(taskAssistantReplies(events, { threadId, marker: 'MIRA_T16_COMPUTER_REPLY' }), [TASK_REPLY_EVENT]);
  assert.deepEqual(readProjectEvents(root, projectId), [created, TASK_OWNER_EVENT, TASK_REPLY_EVENT]);
  assert.equal(readFileSync(globalFile, 'utf8').includes('m_global_only'), true);
});

test('T16 project journal fails closed on bad ids, missing or unreadable files, and malformed lines', () => {
  const root = path.join(mkdtempSync(path.join(os.tmpdir(), 't16-project-journal-strict-')), 'mira-projects');
  const projectId = 'p_t16strict01';
  mkdirSync(path.join(root, projectId), { recursive: true });
  const file = path.join(root, projectId, 'events.jsonl');
  for (const bad of [undefined, null, '', '   ', '../p_t16', 'p_t16/..', 'p_t16\\x', 't_task', 'p_bad-id', 17]) {
    assert.throws(() => readProjectEvents(root, bad), /project id/, String(bad));
  }
  for (const badRoot of [undefined, null, '', '   ', 17]) assert.throws(() => readProjectEvents(badRoot, projectId), /projects root/, String(badRoot));
  for (const badType of ['', ' ', 17, null]) assert.throws(() => readProjectEvents(root, projectId, badType), /event type/, String(badType));
  assert.throws(() => readProjectEvents(root, projectId), /project journal.*unreadable/);
  assert.throws(() => readProjectEvents(root, 'p_t16missing'), /project journal.*unreadable/);

  writeFileSync(file, '');
  assert.throws(() => readProjectEvents(root, projectId), /project journal.*(empty|malformed)/);
  for (const text of [
    'not json\n',
    '{"type":"project.created"}\n{bad json}\n',
    'null\n',
    '[]\n',
    '"message.posted"\n',
    '{"type":"project.created"}\n\n{"type":"thread.opened"}\n',
  ]) {
    writeFileSync(file, text);
    assert.throws(() => readProjectEvents(root, projectId), /project journal.*malformed/, JSON.stringify(text));
  }
  writeFileSync(file, taskJournalLines([{ type: 'message.posted', messageId: 'm_one' }]));
  assert.deepEqual(readProjectEvents(root, projectId, 'message.posted'), [{ type: 'message.posted', messageId: 'm_one' }]);

  const directoryJournal = path.join(root, 'p_t16dir0000', 'events.jsonl');
  mkdirSync(directoryJournal, { recursive: true });
  assert.throws(() => readProjectEvents(root, 'p_t16dir0000'), /project journal.*unreadable/);

  assert.equal(projectStateId({ project: { id: 'p_t16state01', threads: [] } }), 'p_t16state01');
  for (const bad of [undefined, {}, { project: {} }, { project: { id: '' } }, { project: { id: '../p_t16' } }, { result: { project: { id: 'p_t16state01' } } }]) {
    assert.throws(() => projectStateId(bad), /project (state|id)/, JSON.stringify(bad));
  }
});

test('T16 task assistant replies match only the exact thread, assistant author and mock marker', () => {
  const all = [
    TASK_REPLY_EVENT,
    { ...TASK_REPLY_EVENT, messageId: 'm_human', author: { kind: 'human', id: 'owner' } },
    { ...TASK_REPLY_EVENT, messageId: 'm_other_thread', threadId: 't_other' },
    { ...TASK_REPLY_EVENT, messageId: 'm_system', author: { kind: 'system', id: 'executor' } },
    { ...TASK_REPLY_EVENT, messageId: 'm_other_text', text: 'other assistant message' },
    { type: 'inbox.acked', messageId: 'm_event', threadId: 't_task_1', author: { kind: 'assistant', id: 'executor' }, text: 'MIRA_T16_COMPUTER_REPLY' },
  ];
  assert.deepEqual(taskAssistantReplies(all, { threadId: 't_task_1', marker: 'MIRA_T16_COMPUTER_REPLY' }), [TASK_REPLY_EVENT]);
  assert.throws(() => taskAssistantReplies(null, { threadId: 't_task_1', marker: 'MIRA_T16_COMPUTER_REPLY' }), /project journal events/);
  assert.throws(() => taskAssistantReplies(all, { threadId: '', marker: 'MIRA_T16_COMPUTER_REPLY' }), /task assistant replies/);
  assert.throws(() => taskAssistantReplies(all, { threadId: 't_task_1', marker: '' }), /task assistant replies/);
});

const pausedReceipt = { eventId: 't16-disabled-001', status: 'error', code: 'OBSERVATION_PAUSED', error: '设备同步已暂停，待发资料保留在设备' };
// Shape returned by httpResult(await mock.rpc('raw'/'ingest', ...)): the mock's gateway() stores the decoded JSON in `body`.
const pausedResult = (receipts = [pausedReceipt]) => ({ status: 200, ok: true, body: { ok: true, receipts } });

test('T16 paused observation ingest accepts only the exact per-item error receipt', () => {
  assert.equal(PAUSED_OBSERVATION_CODE, 'OBSERVATION_PAUSED');
  assert.equal(PAUSED_OBSERVATION_MESSAGE, '设备同步已暂停，待发资料保留在设备');
  assert.deepEqual(pausedObservationReceipt(pausedResult(), 't16-disabled-001'), pausedReceipt);
});

test('T16 paused observation ingest reads the raw mock gateway result body and rejects a json-only shape', () => {
  assert.deepEqual(pausedObservationReceipt(pausedResult(), 't16-disabled-001'), pausedReceipt);
  assert.throws(() => pausedObservationReceipt({ status: 200, ok: true, json: { ok: true, receipts: [pausedReceipt] } }, 't16-disabled-001'), /JSON body missing/);
  assert.throws(() => pausedObservationReceipt({ status: 200, ok: true, body: 'not json' }, 't16-disabled-001'), /JSON body missing/);
});

test('T16 paused observation ingest rejects a top-level refusal, missing or extra receipts and any changed field', () => {
  const bad = [
    ['HTTP 409', { status: 409, ok: false, body: { error: PAUSED_OBSERVATION_MESSAGE, code: PAUSED_OBSERVATION_CODE } }],
    ['HTTP 200 with non-2xx flag', { ...pausedResult(), ok: false }],
    ['body ok false', { ...pausedResult(), body: { ok: false, receipts: [pausedReceipt] } }],
    ['missing body', { status: 200, ok: true, body: null }],
    ['zero receipts', pausedResult([])],
    ['two receipts', pausedResult([pausedReceipt, pausedReceipt])],
    ['extra receipt with another event id', pausedResult([pausedReceipt, { ...pausedReceipt, eventId: 't16-extra' }])],
    ['wrong event id', pausedResult([{ ...pausedReceipt, eventId: 't16-other' }])],
    ['accepted instead of error', pausedResult([{ ...pausedReceipt, status: 'accepted' }])],
    ['missing code', pausedResult([{ eventId: pausedReceipt.eventId, status: 'error', error: pausedReceipt.error }])],
    ['different code', pausedResult([{ ...pausedReceipt, code: 'STALE_POLICY' }])],
    ['missing error text', pausedResult([{ eventId: pausedReceipt.eventId, status: 'error', code: pausedReceipt.code }])],
    ['changed error punctuation', pausedResult([{ ...pausedReceipt, error: '设备同步已暂停,待发资料保留在设备' }])],
    ['unexpected receipt field', pausedResult([{ ...pausedReceipt, accepted: true }])],
  ];
for (const [name, result] of bad) {
  assert.throws(() => pausedObservationReceipt(result, 't16-disabled-001'), /paused observation ingest contract mismatch/, name);
}
});

// Shapes below follow the mock control loop, Settings/Link computer start, product /action and /state responses.
// They exercise the same contract helpers the isolated scenario uses, without a fake service or browser.
const controlReply = (result, id = 't16-test-1') => ({ id, ok: !(result && typeof result.status === 'number' && result.status >= 400), result, error: result && result.status >= 400 ? 'HTTP ' + result.status : null });
const gatewayReply = (status, body) => controlReply({ status, ok: status >= 200 && status < 300, body });

test('T16 raw mock RPC responses carry the gateway body for 2xx and error statuses; a json-only or inconsistent envelope is rejected', () => {
  const paused = gatewayReply(200, { ok: true, receipts: [pausedReceipt] });
  assert.deepEqual(mockGatewayResult(paused, 'ingest'), paused.result);
  assert.deepEqual(pausedObservationReceipt(mockGatewayResult(paused, 'ingest'), pausedReceipt.eventId), pausedReceipt);
  const auth = gatewayReply(401, { error: '设备凭据无效', code: 'UNAUTHORIZED' });
  const refusal = mockGatewayResult(auth, 'missing token');
  assert.equal(auth.ok, false);
  assert.equal(auth.error, 'HTTP 401');
  assert.equal(refusal.status, 401);
  assert.equal(refusal.ok, false);
  assert.equal(refusal.body.code, 'UNAUTHORIZED');
  const conflict = mockGatewayResult(gatewayReply(409, { error: 'stale', code: 'STALE_POLICY' }), 'stale chunk');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'STALE_POLICY');
  const valid = gatewayReply(200, { ok: true, sha256: OBS_SHA, size: 1234 });
  for (const [name, envelope] of [
    ['result missing', { id: 't16-test-1', ok: true, result: null, error: null }],
    ['gateway result json-only', controlReply({ status: 200, ok: true, json: { ok: true } })],
    ['gateway result missing body', controlReply({ status: 200, ok: true })],
    ['string body is not decoded JSON', gatewayReply(200, 'not json')],
    ['http ok disagrees with status', controlReply({ status: 400, ok: true, body: {} })],
    ['control ok disagrees with status', { ...valid, ok: false, error: 'HTTP 409' }],
    ['control error missing on failure', { ...auth, error: null }],
  ]) assert.throws(() => mockGatewayResult(envelope, name), /mock gateway/, name);
});

test('T16 mock computer start is a control result with real computer fields, not a raw gateway response', () => {
  const started = { id: 't16-test-2', ok: true, result: { computerId: 'pc_t16_mock', name: 'T16-MOCK 验收电脑', folderId: 'f1', online: true }, error: null };
  assert.deepEqual(mockCommandResult(started, 'ping'), started.result);
  assert.equal(startedMockComputer(started), started.result);
  assert.equal(startedMockComputer({ ...started, result: { ...started.result, folderId: null } }).folderId, null);
  for (const [name, envelope] of [
    ['gateway wrapper instead of computer', controlReply({ status: 200, ok: true, body: { computerId: 'pc_t16_mock', name: 'T16-MOCK 验收电脑', folderId: 'f1', online: true } })],
    ['missing folderId field', { ...started, result: { computerId: 'pc_t16_mock', name: 'T16-MOCK 验收电脑', online: true } }],
    ['online string', { ...started, result: { ...started.result, online: 'true' } }],
    ['failed command', { ...started, ok: false, error: 'HTTP 409' }],
    ['result missing', { ...started, result: undefined }],
  ]) assert.throws(() => startedMockComputer(envelope), /mock computer|mock command/, name);
});

const fakeClock = () => { let time = 0; const sleeps = []; return { sleeps, now: () => time, sleep: async (ms) => { sleeps.push(ms); time += ms; } }; };
const mockPong = (overrides = {}) => ({ alive: true, deviceId: 'dev-t16-mock', computer: { computerId: 'pc_t16_mock', online: true }, ...overrides });

test('T16 after-restart mock reconnect wait accepts an already online computer without sleeping', async () => {
  const clock = fakeClock();
  let pings = 0;
  const pong = await waitForMockComputerOnline(async () => { pings += 1; return mockPong(); }, { deviceId: 'dev-t16-mock', timeoutMs: 65000, intervalMs: 1000, now: clock.now, sleep: clock.sleep });
  assert.equal(pong.computer.online, true);
  assert.equal(pings, 1);
  assert.deepEqual(clock.sleeps, []);
});

test('T16 after-restart mock reconnect wait retries transient Link offline then accepts the same device', async () => {
  const clock = fakeClock();
  let pings = 0;
  const replies = [mockPong({ computer: { computerId: 'pc_t16_mock', online: false } }), mockPong({ computer: { computerId: 'pc_t16_mock', online: false } }), mockPong()];
  const pong = await waitForMockComputerOnline(async () => { pings += 1; return replies.shift(); }, { deviceId: 'dev-t16-mock', timeoutMs: 65000, intervalMs: 1000, now: clock.now, sleep: clock.sleep });
  assert.equal(pong.computer.online, true);
  assert.equal(pings, 3);
  assert.deepEqual(clock.sleeps, [1000, 1000]);
  assert.equal(clock.now(), 2000);
});

test('T16 after-restart mock reconnect wait times out strictly and never accepts another device or a truthy online value', async () => {
  for (const [name, reply] of [
    ['never online', mockPong({ computer: { computerId: 'pc_t16_mock', online: false } })],
    ['other device online', mockPong({ deviceId: 'dev_t16_other' })],
    ['missing device id', mockPong({ deviceId: undefined })],
    ['missing computer', mockPong({ computer: undefined })],
    ['string online', mockPong({ computer: { computerId: 'pc_t16_mock', online: 'true' } })],
    ['numeric online', mockPong({ computer: { computerId: 'pc_t16_mock', online: 1 } })],
  ]) {
    const clock = fakeClock();
    let pings = 0;
    await assert.rejects(() => waitForMockComputerOnline(async () => { pings += 1; return reply; }, { deviceId: 'dev-t16-mock', timeoutMs: 2500, intervalMs: 1000, now: clock.now, sleep: clock.sleep }), (error) => error.message.includes('mock computer for dev-t16-mock did not become online within 2500 ms') && error.message.includes('"computerOnline":'), name);
    assert.equal(pings, 4, name);
    assert.deepEqual(clock.sleeps, [1000, 1000, 1000], name);
    assert.equal(clock.now(), 3000, name);
  }
});

test('T16 computers action reads the direct raw operation object and its view entries', () => {
  const computer = { id: 'pc_t16_mock', name: 'T16-MOCK 验收电脑', open: true, look: 'own', online: true, paused: false, executors: { codex: { version: '0.16.0-mock', models: ['t16-mock-model'] } } };
  const response = { computers: [computer], joins: [], program: null };
  assert.equal(operationComputer(response, computer.id), computer);
  assert.equal(operationComputer({ ...response, computers: [] }, computer.id), null);
  for (const [name, wrapped] of [
    ['mock command envelope', { ok: true, result: response }],
    ['api fetch json tuple', { json: response }],
    ['missing computers array', { joins: [], program: null }],
    ['computers not an array', { computers: { pc_t16_mock: computer } }],
    ['entry lacks executors', { ...response, computers: [{ ...computer, executors: undefined }] }],
    ['entry online wrong type', { ...response, computers: [{ ...computer, online: 'yes' }] }],
  ]) assert.throws(() => operationComputer(wrapped, computer.id), /computers action/, name);
});

test('T16 task state and timeline use the raw project snapshot and assistant message rows', () => {
  const reply = { kind: 'message', id: 'm_reply', seq: 12, author: { kind: 'assistant', id: 'executor', name: '默认执行者' }, text: 'MIRA_T16_COMPUTER_REPLY 已在 T16-MOCK 电脑上完成任务。' };
  const card = { id: 't_task', computer: 'pc_t16_mock', runner: 'codex', state: 'running', timeline: [{ kind: 'event', type: 'thread.opened' }, { ...reply, id: 'm_owner', author: { kind: 'human', id: 'owner' }, text: 'MIRA_T16_TASK_ASK' }, reply, { ...reply, id: 'm_other', text: 'other' }] };
  const snapshot = { project: { id: 'p_t16', threads: [card] }, projects: [{ id: 'p_t16' }] };
  assert.equal(projectTaskCard(snapshot, card.id), card);
  assert.equal(projectTaskCard(snapshot, 'missing'), null);
  assert.deepEqual(projectTaskReplies(card, 'MIRA_T16_COMPUTER_REPLY'), [reply]);
  for (const [name, wrapped] of [
    ['threads at top level', { threads: [card] }],
    ['action wrapper', { result: snapshot }],
    ['api response wrapper', { json: snapshot }],
    ['missing project', {}],
  ]) assert.throws(() => projectTaskCard(wrapped, card.id), /project state response/, name);
  assert.throws(() => projectTaskReplies({ ...card, timeline: null }, 'MIRA_T16_COMPUTER_REPLY'), /timeline/);
});

test('T16 personal history exposes projected messages by id and the scenario reports that id after restart', () => {
  const projected = { id: 'm_reply_1', seq: 18, at: '2026-12-26T05:00:00.000Z', text: 'MIRA_T16_SHOT_REPLY_OK MIRA_T16_SHOT_OCR MIRA_T16_OBS_TEXT2', typed: null, native: true, author: { kind: 'assistant', id: 'mira', name: 'Mira' }, refs: ['hub#7', 'hub#6'], replyTo: 'm_user_1', replyToRef: 'hub#8' };
  const personal = { messages: [{ ...projected, id: 'm_host', author: { kind: 'human', id: 'owner' }, replyTo: null, refs: [], text: 'host reply' }, projected], retention: { policy: { rawDays: 1, summaryDays: 30 } } };
  const expected = { replyTo: 'm_user_1', marker: STUB_T16_SHOT_REPLY_OK };
  assert.equal(personalHistoryReply(personal, expected), projected);
  assert.equal(personalHistoryReply({ ...personal, messages: [] }, expected), null);
  for (const [name, wrapped] of [
    ['only messageId instead of projected id', { messages: [{ ...projected, id: undefined, messageId: 'm_reply_1' }] }],
    ['missing refs', { messages: [{ ...projected, refs: undefined }] }],
    ['raw messages in a mock envelope', { ok: true, result: personal }],
    ['fetch tuple messages', { json: personal }],
    ['messages not an array', { messages: { m_reply_1: projected } }],
  ]) assert.throws(() => personalHistoryReply(wrapped, expected), /personal (history message|snapshot)/, name);
});

// The scenario runs against one persistent DSH_HOME: the earlier background step leaves a real 验收设备 form in front of
// the new T16-MOCK form with the same labels. This tiny DOM models those two real <form> cards for a Node-only check.
class FakeElement {
  constructor(tagName, { attrs = {}, text = '', visible = true } = {}) {
    this.tagName = tagName.toUpperCase();
    this.attrs = { ...attrs };
    this.ownText = text;
    this.visible = visible;
    this.parent = null;
    this.children = [];
    const classes = () => String(this.attrs.class ?? '').split(/\s+/).filter(Boolean);
    this.classList = { contains: (name) => classes().includes(name) };
  }
  append(child) { if (child.parent) child.parent.children = child.parent.children.filter((node) => node !== child); child.parent = this; this.children.push(child); return child; }
  remove() { this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = null; }
  getAttribute(name) { return Object.hasOwn(this.attrs, name) ? String(this.attrs[name]) : null; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  get innerText() { return [this.ownText, ...this.children.map((child) => child.innerText)].filter(Boolean).join(' '); }
  getBoundingClientRect() { return this.visible ? { width: 100, height: 20, left: 10, top: 30 } : { width: 0, height: 0, left: 0, top: 0 }; }
  scrollIntoView() {}
  closest(selector) { for (let cur = this; cur; cur = cur.parent) if (cur.matches(selector)) return cur; return null; }
  contains(node) { for (let cur = node; cur; cur = cur.parent) if (cur === this) return true; return false; }
  matches(selector) {
    if (selector === 'label') return this.tagName === 'LABEL';
    if (selector === 'input[type=checkbox]') return this.tagName === 'INPUT' && this.getAttribute('type') === 'checkbox';
    if (selector === 'button[type=submit]') return this.tagName === 'BUTTON' && this.getAttribute('type') === 'submit';
    if (selector === '.mp4-setrow') return this.classList.contains('mp4-setrow');
    if (selector === '.mp4-setrow-title') return this.classList.contains('mp4-setrow-title');
    if (selector === '.mp4-setrow-desc') return this.classList.contains('mp4-setrow-desc');
    if (selector === '[data-t16-click]') return Object.hasOwn(this.attrs, 'data-t16-click');
    const marked = /^\[data-t16-click="(.*)"\]$/.exec(selector);
    if (marked) return this.getAttribute('data-t16-click') === marked[1];
    const form = /^form\.mp-observation-policy\[aria-label="(.*)"\]$/.exec(selector);
    if (form) return this.tagName === 'FORM' && this.classList.contains('mp-observation-policy') && this.getAttribute('aria-label') === form[1];
    if (selector === '.mp-observation-policy label') return this.tagName === 'LABEL' && this.ancestors().some((node) => node.classList.contains('mp-observation-policy'));
    throw new Error('fake DOM does not model selector ' + selector);
  }
  ancestors() { const out = []; for (let cur = this.parent; cur; cur = cur.parent) out.push(cur); return out; }
  descendants() { return this.children.flatMap((child) => [child, ...child.descendants()]); }
  querySelectorAll(selector) { return this.descendants().filter((node) => node.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

function devicePolicyDom({ earlier = true, mock = true, mockLabel = '同步此设备的观察资料', duplicateMockForm = false } = {}) {
  const document = new FakeElement('document');
  const makeForm = (name, enabled, uploadImages, syncText) => {
    const form = document.append(new FakeElement('form', { attrs: { class: 'mp-observation-policy', 'aria-label': '同步设置：' + name } }));
    const syncBox = new FakeElement('input', { attrs: { type: 'checkbox' } }); syncBox.checked = enabled;
    const uploadBox = new FakeElement('input', { attrs: { type: 'checkbox' } }); uploadBox.checked = uploadImages;
    const save = new FakeElement('button', { attrs: { type: 'submit' }, text: '保存同步设置' }); save.disabled = false;
    form.append(new FakeElement('label', { text: syncText }));
    form.children[0].append(syncBox);
    form.append(new FakeElement('label', { text: '上传选出的关键图片' }));
    form.children[1].append(uploadBox);
    form.append(save);
    return { form, syncLabel: form.children[0], uploadLabel: form.children[1], syncBox, uploadBox, save };
  };
  const old = earlier ? makeForm('验收设备', true, false, '同步此设备的观察资料') : null;
  const target = mock ? makeForm('T16-MOCK 同步设备', false, false, mockLabel) : null;
  if (duplicateMockForm) makeForm('T16-MOCK 同步设备', false, false, '同步此设备的观察资料');
  return { document, old, target };
}

test('T16 policy view is strictly scoped to the mock device form when an earlier real device has identical labels', async () => {
  const { document, old, target } = devicePolicyDom();
  const oldSelector = Array.from(document.querySelectorAll('.mp-observation-policy label'))
    .find((label) => label.innerText.includes('同步此设备的观察资料'));
  assert.equal(oldSelector, old.syncLabel, 'the old unscoped label lookup is red: it resolves to 验收设备 first');
  assert.equal(oldSelector.parent.getAttribute('aria-label'), '同步设置：验收设备');
  const view = devicePolicyView(document, 'T16-MOCK 同步设备');
  assert.equal(view.form, target.form);
  assert.equal(view.syncLabel, target.syncLabel);
  assert.equal(view.imageLabel, target.uploadLabel);
  assert.deepEqual(view.checkboxes, [target.syncBox, target.uploadBox]);
  assert.equal(view.save, target.save);
  assert.notEqual(view.form, old.form);
  const { runInNewContext } = await import('node:vm');
  const pageView = runInNewContext('(' + devicePolicyView.toString() + ')', { document })(document, 'T16-MOCK 同步设备');
  assert.equal(pageView.form, target.form, 'the serialized browser expression resolves the same scoped form');
  assert.deepEqual(Array.from(pageView.checkboxes), [target.syncBox, target.uploadBox]);
  assert.equal(pageView.save, target.save);
});

test('T16 policy view rejects missing, ambiguous, wrong-device, malformed and unsafe policy forms', () => {
  assert.throws(() => devicePolicyView(devicePolicyDom().document, 'T16-OTHER 设备'), /expected exactly one matching form, found 0/);
  assert.throws(() => devicePolicyView(devicePolicyDom({ mock: false }).document, 'T16-MOCK 同步设备'), /expected exactly one matching form, found 0/);
  assert.throws(() => devicePolicyView(devicePolicyDom({ duplicateMockForm: true }).document, 'T16-MOCK 同步设备'), /expected exactly one matching form, found 2/);
  for (const name of ['', ' T16-MOCK 同步设备', 'T16-MOCK"同步设备', 'T16-MOCK\\同步设备', 'T16-MOCK\n同步设备', null, undefined]) {
    assert.throws(() => devicePolicyView(devicePolicyDom().document, name), /device policy name/, String(name));
  }
  const missingLabel = devicePolicyDom({ mockLabel: '别的设置' });
  assert.throws(() => devicePolicyView(missingLabel.document, 'T16-MOCK 同步设备'), /sync label.*found 0/);
  const duplicatedLabel = devicePolicyDom();
  duplicatedLabel.target.form.append(new FakeElement('label', { text: '上传选出的关键图片' }));
  assert.throws(() => devicePolicyView(duplicatedLabel.document, 'T16-MOCK 同步设备'), /image label.*found 2/);
  const missingBox = devicePolicyDom();
  missingBox.target.uploadBox.remove();
  assert.throws(() => devicePolicyView(missingBox.document, 'T16-MOCK 同步设备'), /expected exactly two checkbox controls, found 1/);
  const swappedBox = devicePolicyDom();
  swappedBox.target.uploadLabel.append(swappedBox.target.syncBox);
  assert.throws(() => devicePolicyView(swappedBox.document, 'T16-MOCK 同步设备'), /checkbox controls are not in sync\/upload order/);
  const noSave = devicePolicyDom();
  noSave.target.save.remove();
  assert.throws(() => devicePolicyView(noSave.document, 'T16-MOCK 同步设备'), /expected exactly one submit button, found 0/);
  const hiddenLabel = devicePolicyDom();
  hiddenLabel.target.syncLabel.visible = false;
  assert.throws(() => devicePolicyView(hiddenLabel.document, 'T16-MOCK 同步设备'), /sync label.*found 0/);
});

// Same order as assistant settings in the real client: 活动与设备 first (its description contains 电脑), then
// 资料保留, the real computer row, 电脑文件 and 电脑名. Every whole-row substring lookup for 电脑 picks row one.
const SETTINGS_ROWS = [
  { title: '活动与设备', desc: '电脑端采集的活动和设备' },
  { title: '资料保留', desc: '原文和活动摘要保留多久' },
  { title: '电脑', desc: 'T16-MOCK 验收电脑 在线' },
  { title: '电脑文件', desc: '暂停、指定文件夹或全部文件，只读' },
  { title: '电脑名', desc: '给这台电脑起个名字' },
];

function settingsRowsDom(specs = SETTINGS_ROWS) {
  const document = new FakeElement('document');
  const rows = specs.map((spec) => {
    const row = document.append(new FakeElement('button', { attrs: { class: 'mp4-setrow', type: Object.hasOwn(spec, 'type') ? spec.type : 'button' }, visible: spec.visible ?? true }));
    const titles = spec.titles ?? (spec.title === null ? [] : [spec.title]);
    const titleEls = titles.map((title) => row.append(new FakeElement(spec.titleTag ?? 'span', { attrs: { class: 'mp4-setrow-title' }, text: title, visible: spec.titleVisible ?? true })));
    if (spec.desc !== undefined) row.append(new FakeElement('span', { attrs: { class: 'mp4-setrow-desc' }, text: spec.desc }));
    return { row, titleEl: titleEls[0] ?? null, titleEls, desc: spec.desc ?? '' };
  });
  return { document, rows };
}

test('T16 settings row lookup uses the exact visible title while the legacy whole-row contains picks 活动与设备 for 电脑', () => {
  const { document, rows } = settingsRowsDom();
  const legacyFind = (label) => Array.from(document.querySelectorAll('.mp4-setrow')).find((row) => String(row.innerText || '').replace(/\s+/g, ' ').trim().includes(label));
  assert.equal(legacyFind('电脑'), rows[0].row, 'the old contains lookup is red: it picks the 活动与设备 row whose description starts with 电脑端');
  assert.ok(rows[0].row.innerText.includes('电脑端采集的活动和设备'));
  assert.equal(legacyFind('电脑').querySelectorAll('.mp4-setrow-title')[0].innerText, '活动与设备');
  for (const [label, index] of [['活动与设备', 0], ['资料保留', 1], ['电脑', 2], ['电脑文件', 3], ['电脑名', 4]]) {
    const view = settingsRowView(document, label);
    assert.equal(view.row, rows[index].row, label);
    assert.equal(view.titleEl, rows[index].titleEl, label);
    assert.equal(view.titleText, label, label);
    assert.equal(view.description, rows[index].desc, label);
  }
  assert.notEqual(settingsRowView(document, '电脑').row, rows[0].row);
  assert.notEqual(settingsRowView(document, '电脑').row, rows[3].row);
  assert.notEqual(settingsRowView(document, '电脑').row, rows[4].row);
});

test('T16 settings row view is self-contained for serialized browser evaluation and ignores hidden duplicate titles', async () => {
  const { runInNewContext } = await import('node:vm');
  const { document, rows } = settingsRowsDom([...SETTINGS_ROWS, { title: '电脑', desc: '别的面板隐藏的同名行', visible: false }]);
  const view = runInNewContext('(' + settingsRowView.toString() + ')', { document })(document, '电脑');
  assert.equal(view.row, rows[2].row);
  assert.equal(view.titleEl, rows[2].titleEl);
  assert.equal(view.description, 'T16-MOCK 验收电脑 在线');
});

test('T16 row marker clears stale markers and is scoped only to the exact target row title', async () => {
  const { runInNewContext } = await import('node:vm');
  const { document, rows } = settingsRowsDom();
  const stale = document.append(new FakeElement('div', { attrs: { 'data-t16-click': 'stale-sibling' }, text: '旧标记' }));
  rows[0].titleEl.setAttribute('data-t16-click', 'stale-row-title');
  assert.equal(document.querySelectorAll('[data-t16-click]').length, 2);
  const marked = runInNewContext('(function(){var settingsRowView=' + settingsRowView.toString() + ';return (' + markSettingsRow.toString() + ')(document,"电脑","t16-current-row-title")})()', { document });
  assert.equal(marked.label, '电脑');
  assert.equal(marked.marker, 't16-current-row-title');
  assert.equal(marked.title, '电脑');
  assert.equal(marked.description, 'T16-MOCK 验收电脑 在线');
  assert.deepEqual({ ...marked.target }, { tag: 'SPAN', className: 'mp4-setrow-title', text: '电脑' });
  assert.deepEqual({ ...marked.row }, { tag: 'BUTTON', className: 'mp4-setrow', text: '电脑 T16-MOCK 验收电脑 在线' });
  assert.equal(marked.clearedMarkers, 2);
  assert.equal(marked.markerCount, 1);
  assert.equal(stale.getAttribute('data-t16-click'), null);
  assert.equal(rows[0].titleEl.getAttribute('data-t16-click'), null);
  assert.deepEqual(document.querySelectorAll('[data-t16-click]'), [rows[2].titleEl]);
  for (const index of [0, 1, 3, 4]) assert.equal(rows[index].titleEl.getAttribute('data-t16-click'), null);
  assert.equal(rows[2].titleEl.getAttribute('data-t16-click'), 't16-current-row-title');
  const again = markSettingsRow(document, '资料保留', 't16-current-row-title');
  assert.equal(again.clearedMarkers, 1);
  assert.deepEqual(document.querySelectorAll('[data-t16-click]'), [rows[1].titleEl]);
});

test('T16 openRow marks only the exact row title, clicks its real selector, records target identity and refuses a wrong hit', async () => {
  const { runInNewContext } = await import('node:vm');
  const { document, rows } = settingsRowsDom();
  document.elementFromPoint = () => rows[2].titleEl;
  const clicked = [];
  const page = {
    evaluate: async (expression) => runInNewContext(expression, { document }),
    click: async (selector) => { clicked.push({ selector, target: document.querySelector(selector) }); },
  };
  const ev = { data: { rowClicks: [] }, noteInteract(value) { this.interactions = [...(this.interactions || []), value]; } };

  await openRow(page, ev, '电脑');
  assert.equal(clicked.length, 1);
  assert.equal(clicked[0].selector, '[data-t16-click="t16-current-row-title"]');
  assert.equal(clicked[0].target, rows[2].titleEl, 'the scoped selector resolves the unique computer row title, never a row description or sibling');
  assert.deepEqual(document.querySelectorAll('[data-t16-click]'), [rows[2].titleEl]);
  assert.deepEqual(ev.interactions, ['ui:click:电脑']);
  assert.equal(ev.data.rowClicks.length, 1);
  const recorded = ev.data.rowClicks[0];
  assert.equal(recorded.ok, true);
  assert.equal(recorded.label, '电脑');
  assert.equal(recorded.title, '电脑');
  assert.equal(recorded.description, 'T16-MOCK 验收电脑 在线');
  assert.deepEqual({ ...recorded.target }, { tag: 'SPAN', className: 'mp4-setrow-title', text: '电脑' });
  assert.equal(recorded.hitIsRowTitle, true);
  assert.equal(recorded.hitInsideRow, true);
  assert.equal(recorded.markerCount, 1);
  assert.equal(recorded.markerIsRowTitle, true);
  assert.deepEqual({ ...recorded.point }, { x: 60, y: 40, width: 100, height: 20 });

  document.elementFromPoint = () => rows[1].titleEl;
  await assert.rejects(() => openRow(page, ev, '活动与设备'), /click target is not the unique row title/);
  assert.equal(clicked.length, 1, 'a hit on a different row must not dispatch the click');
  assert.deepEqual(document.querySelectorAll('[data-t16-click]'), [rows[0].titleEl]);
  assert.equal(ev.data.rowClicks.length, 2);
  assert.equal(ev.data.rowClicks[1].ok, true);
  assert.equal(ev.data.rowClicks[1].hitIsRowTitle, false);
  assert.equal(ev.data.rowClicks[1].hitInsideRow, false);
});

test('T16 settings row view strictly rejects missing, substring-only, duplicated, hidden, malformed and misidentified rows', () => {
  const { document, rows } = settingsRowsDom();
  const noExact = settingsRowsDom([SETTINGS_ROWS[0], SETTINGS_ROWS[3], SETTINGS_ROWS[4]]);
  assert.throws(() => settingsRowView(noExact.document, '电脑'), /expected exactly one visible \.mp4-setrow.*found 0.*活动与设备.*电脑文件.*电脑名/);
  assert.throws(() => settingsRowView(document, '电脑端'), /found 0/);
  assert.throws(() => settingsRowView(settingsRowsDom([{ title: '电脑', visible: false }]).document, '电脑'), /found 0/);
  assert.throws(() => settingsRowView(settingsRowsDom([...SETTINGS_ROWS, SETTINGS_ROWS[2]]).document, '电脑'), /found 2/);
  assert.throws(() => settingsRowView(settingsRowsDom([{ title: null, desc: '电脑' }]).document, '电脑'), /found 0/);
  const missing = settingsRowsDom([{ title: null, desc: '电脑端采集' }]);
  assert.throws(() => settingsRowView(missing.document, '电脑'), /found 0.*\[\]/);
  const multipleTitles = settingsRowsDom([{ titles: ['电脑', '电脑'], desc: '两个标题' }]);
  assert.throws(() => settingsRowView(multipleTitles.document, '电脑'), /found 0.*\[\["电脑","电脑"\]\]/);
  assert.throws(() => settingsRowView(settingsRowsDom([{ title: '电脑', type: undefined }]).document, '电脑'), /unexpected row identity/);
  const wrongType = settingsRowsDom([{ title: '电脑' }]); wrongType.rows[0].row.setAttribute('type', 'submit');
  assert.throws(() => settingsRowView(wrongType.document, '电脑'), /unexpected row identity/);
  assert.throws(() => settingsRowView(settingsRowsDom([{ title: '电脑', titleTag: 'i' }]).document, '电脑'), /unexpected title identity/);
  const badRowTag = settingsRowsDom([{ title: '电脑' }]); badRowTag.rows[0].row.tagName = 'DIV';
  assert.throws(() => settingsRowView(badRowTag.document, '电脑'), /unexpected row identity/);
  const twoDesc = settingsRowsDom([{ title: '电脑', desc: 'first' }]); twoDesc.rows[0].row.append(new FakeElement('span', { attrs: { class: 'mp4-setrow-desc' }, text: 'second' }));
  assert.throws(() => settingsRowView(twoDesc.document, '电脑'), /multiple descriptions/);
  assert.equal(rows.length, 5);
  for (const label of ['', ' 电脑', '电脑 ', '电脑"', '电脑\\', '电脑\n', null, undefined, 7]) {
    assert.throws(() => settingsRowView(document, label), /settings row label/, String(label));
  }
  for (const key of ['', 'Bad Key', 'bad_key', null, undefined]) assert.throws(() => markSettingsRow(document, '电脑', key), /marker key/, String(key));
  const untouched = settingsRowsDom();
  untouched.rows[0].titleEl.setAttribute('data-t16-click', 'stale');
  assert.throws(() => markSettingsRow(untouched.document, '不存在的行', 't16-current-row-title'), /found 0/);
  assert.deepEqual(untouched.document.querySelectorAll('[data-t16-click]'), [untouched.rows[0].titleEl]);
});

const GENERIC_REQ68_WAKE = '<mira-wake project="总管" reason="conversation" unread="3" request="attention" said="m_333560bc00"> 新动态3条 project attention1, mira requested1, personal dialogue1 ...</mira-wake>';
const T16_GENERIC_WAKE = { role: 'user', content: GENERIC_REQ68_WAKE };
const completedRestartHistory = [
  system,
  { role: 'user', content: '## 关于用户\n长期记忆：对花生过敏。' },
  { role: 'user', content: '<system-reminder>time context</system-reminder>' },
  { role: 'user', content: STUB_MEMORY_RESTART_TRIGGER },
  { role: 'assistant', content: 'MIRA_MEMORY_RESTART_OK：对花生过敏，我是' + STUB_LOOK_NAME + '。' },
];
const T16_ROUTE_BODY = { system: '你帮他把一张截图送到对的对话里。', messages: [{ role: 'user', content: '前台：MIRA_T16_SHOT_APP\n标题：MIRA_T16_SHOT_TITLE' }], tools: [] };

test('T16 unarmed req68-shaped generic conversation wake takes the ordinary plain path with no probe or T16 spill', () => {
  const messages = [...completedRestartHistory, T16_GENERIC_WAKE];
  const options = { t16WakeArmed: false };
  const plan = planFor({ messages, tools: hubTools }, null, options);
  assert.equal(plan.mode, 'plain');
  assert.equal(plan.text, STUB_REPLY);
  assert.equal(plan.tool, undefined);
  assert.equal(plan.toolCallId, undefined);
  assert.equal(plan.prompt.t16, undefined);
  assert.equal(plan.prompt.t16Calls, undefined);
  assert.equal(JSON.stringify(plan).includes('MIRA_T16'), false);
  assert.deepEqual(options, { t16WakeArmed: false });
  assert.deepEqual(nextT16WakeState(false, plan), { armed: false, changed: false, reason: 'unarmed' });
  const defaulted = planFor({ messages, tools: hubTools }, null);
  assert.equal(defaulted.mode, 'plain');
  assert.equal(defaulted.prompt.t16, undefined);
  assert.equal(defaulted.text, STUB_REPLY);
});

test('T16 typed memory save/use/restart and background requests do not arm the wake probe', () => {
  const typedRestart = planFor({ messages: [system, { role: 'user', content: '## 关于用户\n长期记忆：对花生过敏。' }, { role: 'user', content: '<system-reminder>time context</system-reminder>' }, { role: 'user', content: STUB_MEMORY_RESTART_TRIGGER }], tools: hubTools }, null);
  assert.equal(typedRestart.mode, 'mira_final');
  assert.ok(typedRestart.text.startsWith('MIRA_MEMORY_RESTART_OK：'));
  assert.ok(typedRestart.text.includes('对花生过敏'));
  const memorySave = planFor({ messages: [system, { role: 'user', content: STUB_MEMORY_TRIGGER }], tools: hubTools }, null);
  assert.equal(memorySave.mode, 'mira_tool_call');
  assert.equal(memorySave.tool.name, 'hub_about_remember');
  const background = planFor({ messages: [{ role: 'system', content: '你在给一位用户的个人助理整理长期记忆' }, { role: 'user', content: '对话：[m1] 摘要' }], tools: [] }, null);
  assert.equal(background.mode, 'background_json');
  for (const plan of [typedRestart, memorySave, background]) {
    assert.equal(JSON.stringify(plan).includes('t16'), false);
    assert.deepEqual(nextT16WakeState(false, plan), { armed: false, changed: false, reason: 'unarmed' });
  }
});

test('T16 only an actually handled routing side call arms; typed screenshots, generic tools and connector turns do not', () => {
  const routed = planFor(T16_ROUTE_BODY, null);
  assert.equal(routed.prompt.t16, 'shot-match');
  assert.deepEqual(nextT16WakeState(false, routed), { armed: true, changed: true, reason: 'shot-routing-armed' });
  assert.deepEqual(nextT16WakeState(true, routed), { armed: true, changed: false, reason: 'shot-routing-refreshed' });
  const typedShot = { role: 'user', content: [{ type: 'text', text: STUB_T16_DIRECT_TRIGGER }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] };
  const typed = planFor({ messages: [system, typedShot], tools: hubTools }, null);
  assert.equal(typed.prompt.t16, 'personal-search');
  assert.equal(typed.tool.name, 'hub_search');
  const generic = planFor({ messages: [system, { role: 'user', content: '你好，今天怎么样？' }], tools: hubTools }, null);
  assert.equal(generic.mode, 'plain');
  const connector = planFor({ messages: [system, { role: 'user', content: STUB_CONNECTOR_TRIGGER }], tools: hubTools }, null);
  assert.equal(connector.tool.name, 'hub_search');
  assert.equal(connector.prompt.connectorKind, 'summary');
  for (const plan of [typed, generic, connector]) {
    assert.equal(JSON.stringify(plan.prompt).includes('MIRA_T16_SHOT_QUESTION'), false);
    assert.deepEqual(nextT16WakeState(false, plan), { armed: false, changed: false, reason: 'unarmed' });
  }
});

test('T16 armed wake probes, keeps the arm through real reminder reply, then disarms so a later generic wake is untouched', () => {
  let state = nextT16WakeState(false, planFor(T16_ROUTE_BODY, null));
  assert.equal(state.armed, true);
  const wake = { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="1" said="m_abc123">新动态：用户发来消息。</mira-wake>' };
  const messages = [system, wake];
  const step = () => planFor({ messages: [...messages], tools: hubTools }, null, { t16WakeArmed: state.armed });
  const probe = step();
  assert.equal(probe.prompt.t16, 'wake-inbox-probe');
  assert.equal(probe.tool.name, 'hub_inbox_read');
  state = nextT16WakeState(state.armed, probe);
  assert.deepEqual(state, { armed: true, changed: false, reason: 'pending-inbox-probe' });
  messages.push(assistantCall(probe.toolCallId, probe.tool.name, JSON.parse(probe.tool.arguments)), tool(renderedInbox('m_abc123', SHOT_QUESTION)));
  const search = step();
  assert.equal(search.prompt.t16, 'shot-conversation');
  assert.equal(search.tool.name, 'hub_search');
  state = nextT16WakeState(state.armed, search);
  assert.deepEqual(state, { armed: true, changed: false, reason: 'confirmed-reminder-flow' });
  messages.push(assistantCall(search.toolCallId, search.tool.name, JSON.parse(search.tool.arguments)), tool(searchPayload(SEARCH_ITEMS)));
  const source = step();
  assert.equal(source.tool.name, 'hub_source');
  state = nextT16WakeState(state.armed, source);
  assert.equal(state.armed, true);
  messages.push(assistantCall(source.toolCallId, source.tool.name, JSON.parse(source.tool.arguments)), tool(JSON.stringify(SEARCH_ITEMS[0])));
  const reply = step();
  assert.equal(reply.tool.name, 'hub_reply');
  state = nextT16WakeState(state.armed, reply);
  assert.equal(state.armed, true);
  messages.push(assistantCall(reply.toolCallId, reply.tool.name, JSON.parse(reply.tool.arguments)), tool(JSON.stringify({ ok: true, messageId: 'm_reply_1' })));
  const final = step();
  assert.equal(final.mode, 'mira_final');
  assert.equal(final.text, STUB_T16_REPLY_SENT);
  state = nextT16WakeState(state.armed, final);
  assert.deepEqual(state, { armed: false, changed: true, reason: 'shot-reply-complete' });
  const later = planFor({ messages: [...completedRestartHistory, T16_GENERIC_WAKE], tools: hubTools }, null, { t16WakeArmed: state.armed });
  assert.equal(later.mode, 'plain');
  assert.equal(later.text, STUB_REPLY);
  assert.equal(later.prompt.t16, undefined);
});

test('T16 armed wake without a current screenshot marker falls back to the ordinary stub, emits no MIRA_T16 output and disarms', () => {
  const messages = [system, T16_GENERIC_WAKE];
  const probe = planFor({ messages, tools: hubTools }, null, { t16WakeArmed: true });
  assert.equal(probe.prompt.t16, 'wake-inbox-probe');
  assert.equal(probe.tool.name, 'hub_inbox_read');
  let state = nextT16WakeState(true, probe);
  assert.equal(state.armed, true);
  messages.push(assistantCall(probe.toolCallId, probe.tool.name, JSON.parse(probe.tool.arguments)), tool('<item seq="7" kind="personal_message" id="m_other" from="用户">帮我看看旧消息</item>'));
  const fallback = planFor({ messages, tools: hubTools }, null, { t16WakeArmed: state.armed });
  assert.equal(fallback.mode, 'plain');
  assert.equal(fallback.text, STUB_REPLY);
  assert.equal(fallback.tool, undefined);
  assert.equal(fallback.prompt.t16, undefined);
  assert.equal(fallback.prompt.t16Calls, undefined);
  assert.equal(JSON.stringify(fallback).includes('MIRA_T16'), false);
  state = nextT16WakeState(state.armed, fallback);
  assert.deepEqual(state, { armed: false, changed: true, reason: 'wake-without-screenshot-marker' });
  const later = planFor({ messages: [...messages, { role: 'user', content: '今天辛苦了，随便聊聊。' }], tools: hubTools }, null, { t16WakeArmed: state.armed });
  assert.equal(later.mode, 'plain');
  assert.equal(later.tool, undefined);
  assert.equal(later.prompt.t16, undefined);
  // Single-pending-flow assumption: the first, unrelated wake consumed the armed state without a T16 reply.
  // A later screenshot-looking reminder wake must stay on the ordinary pre-T16 path, not be hijacked.
  const laterWake = { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="1" said="m_abc123">新动态：稍后到达的截图消息。</mira-wake>' };
  const ordinary = planFor({ messages: [system, laterWake], tools: hubTools }, null, { t16WakeArmed: state.armed });
  assert.equal(ordinary.mode, 'plain');
  assert.equal(ordinary.text, STUB_REPLY);
  assert.equal(ordinary.tool, undefined);
  assert.equal(ordinary.prompt.t16, undefined);
  assert.equal(JSON.stringify(ordinary).includes('MIRA_T16'), false);
  assert.deepEqual(nextT16WakeState(state.armed, ordinary), { armed: false, changed: false, reason: 'unarmed' });
});

test('T16 live stub server arms only on the route call, survives concurrent non-routing traffic, probes and disarms after the real reminder reply', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mira-t16-stub-'));
  const logPath = path.join(dir, 'stub.log');
  const stub = await startStub({ port: 0, logPath, controlPath: path.join(dir, 'absent-control.json'), scriptPath: path.join(dir, 'absent-script.json') });
  t.after(async () => { await stub.close(); });
  const post = async (body) => {
    const response = await fetch(`http://127.0.0.1:${stub.port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const readCalls = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.event === 'chat.completions');
  assert.equal(stub.t16WakeArmed, false);
  const unarmed = await post({ messages: [...completedRestartHistory, T16_GENERIC_WAKE], tools: hubTools });
  assert.equal(unarmed.choices[0].message.content, STUB_REPLY);
  assert.equal(unarmed.choices[0].message.tool_calls, undefined);
  assert.equal(stub.t16WakeArmed, false);
  const route = await post(T16_ROUTE_BODY);
  assert.equal(JSON.parse(route.choices[0].message.content).pick, 'a');
  assert.equal(stub.t16WakeArmed, true);
  const backgroundBody = { messages: [{ role: 'system', content: '你在给一位用户的个人助理整理长期记忆' }, { role: 'user', content: '对话：[m1] 摘要' }], tools: [] };
  const [bgA, bgB, health, models] = await Promise.all([
    post(backgroundBody), post(backgroundBody),
    fetch(`http://127.0.0.1:${stub.port}/healthz`), fetch(`http://127.0.0.1:${stub.port}/v1/models`),
  ]);
  assert.equal(JSON.parse(bgA.choices[0].message.content).notes.length, 0);
  assert.equal(JSON.parse(bgB.choices[0].message.content).notes.length, 0);
  assert.equal(health.status, 200);
  assert.equal(models.status, 200);
  assert.equal(stub.t16WakeArmed, true);
  const messages = [system, { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="1" said="m_abc123">新动态：用户发来消息。</mira-wake>' }];
  const probe = await post({ messages, tools: hubTools });
  let message = probe.choices[0].message;
  assert.equal(message.tool_calls[0].id, STUB_T16_CALL.inbox);
  assert.equal(message.tool_calls[0].function.name, 'hub_inbox_read');
  assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), { limit: 60 });
  assert.equal(stub.t16WakeArmed, true);
  const olderPage = inboxPage([
    renderedInbox('m_old_a', '帮我看看旧消息', { context: null, footer: null }),
    renderedInbox('m_old_b', '另一条旧消息', { context: null, footer: null }),
  ], inboxMore(3));
  messages.push(message, tool(olderPage));
  const nextProbe = await post({ messages, tools: hubTools });
  message = nextProbe.choices[0].message;
  assert.equal(message.tool_calls[0].function.name, 'hub_inbox_read');
  assert.notEqual(message.tool_calls[0].id, STUB_T16_CALL.inbox);
  assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), { limit: 60 });
  assert.equal(stub.t16WakeArmed, true);
  messages.push(message, tool(renderedInbox('m_abc123', SHOT_QUESTION, { footer: inboxMore(2) })));
  const search = await post({ messages, tools: hubTools });
  message = search.choices[0].message;
  assert.equal(message.tool_calls[0].function.name, 'hub_search');
  assert.equal(stub.t16WakeArmed, true);
  messages.push(message, tool(searchPayload(SEARCH_ITEMS)));
  const source = await post({ messages, tools: hubTools });
  message = source.choices[0].message;
  assert.equal(message.tool_calls[0].function.name, 'hub_source');
  assert.equal(stub.t16WakeArmed, true);
  messages.push(message, tool(JSON.stringify(SEARCH_ITEMS[0])));
  const reply = await post({ messages, tools: hubTools });
  message = reply.choices[0].message;
  assert.equal(message.tool_calls[0].function.name, 'hub_reply');
  assert.equal(stub.t16WakeArmed, true);
  messages.push(message, tool(JSON.stringify({ ok: true, messageId: 'm_reply_1' })));
  const final = await post({ messages, tools: hubTools });
  assert.equal(final.choices[0].message.content, STUB_T16_REPLY_SENT);
  assert.equal(stub.t16WakeArmed, false);
  const after = await post({ messages: [...completedRestartHistory, T16_GENERIC_WAKE], tools: hubTools });
  assert.equal(after.choices[0].message.content, STUB_REPLY);
  assert.equal(after.choices[0].message.tool_calls, undefined);
  assert.equal(stub.t16WakeArmed, false);
  const calls = readCalls();
  assert.deepEqual(calls.map((e) => [e.decision, e.prompt?.t16 ?? null, e.t16Wake.before, e.t16Wake.after, e.t16Wake.reason]), [
    ['plain', null, false, false, 'unarmed'],
    ['mira_final', 'shot-match', false, true, 'shot-routing-armed'],
    ['background_json', null, true, true, 'background-preserved'],
    ['background_json', null, true, true, 'background-preserved'],
    ['mira_tool_call', 'wake-inbox-probe', true, true, 'pending-inbox-probe'],
    ['mira_tool_call', 'wake-inbox-probe', true, true, 'pending-inbox-probe'],
    ['mira_tool_call', 'shot-conversation', true, true, 'confirmed-reminder-flow'],
    ['mira_tool_call', 'shot-conversation', true, true, 'confirmed-reminder-flow'],
    ['mira_tool_call', 'shot-conversation', true, true, 'confirmed-reminder-flow'],
    ['mira_final', 'shot-conversation', true, false, 'shot-reply-complete'],
    ['plain', null, false, false, 'unarmed'],
  ]);
});
test('T16 armed wake pages past older unread mail, finds the screenshot reminder on a later real page and still completes the reply flow', () => {
  const wake = { role: 'user', content: '<mira-wake project="总管" reason="conversation" unread="3" said="m_abc123">新动态：用户发来消息。</mira-wake>' };
  const messages = [system, wake];
  let state = nextT16WakeState(false, planFor(T16_ROUTE_BODY, null));
  assert.equal(state.armed, true);
  const step = () => planFor({ messages: [...messages], tools: hubTools }, null, { t16WakeArmed: state.armed });
  const oldItems = [
    renderedInbox('m_old_a', '帮我看看旧消息', { context: null, footer: null }),
    renderedInbox('m_old_b', '另一条旧消息', { context: null, footer: null }),
  ];
  const firstPage = inboxPage(oldItems, inboxMore(385));
  assert.equal(t16ScreenshotInboxMessage(firstPage), null, 'old unread mail is not a screenshot request');
  const first = step();
  assert.equal(first.mode, 'mira_tool_call');
  assert.equal(first.toolCallId, STUB_T16_CALL.inbox);
  assert.equal(first.tool.name, 'hub_inbox_read');
  assert.deepEqual(JSON.parse(first.tool.arguments), { limit: 60 });
  assert.equal(first.prompt.t16, 'wake-inbox-probe');
  state = nextT16WakeState(state.armed, first);
  assert.deepEqual(state, { armed: true, changed: false, reason: 'pending-inbox-probe' });
  messages.push(assistantCall(first.toolCallId, first.tool.name, JSON.parse(first.tool.arguments)), tool(firstPage));
  const second = step();
  assert.equal(second.mode, 'mira_tool_call');
  assert.equal(second.prompt.t16, 'wake-inbox-probe');
  assert.equal(second.tool.name, 'hub_inbox_read');
  assert.notEqual(second.toolCallId, first.toolCallId);
  assert.deepEqual(JSON.parse(second.tool.arguments), { limit: 60 });
  state = nextT16WakeState(state.armed, second);
  assert.deepEqual(state, { armed: true, changed: false, reason: 'pending-inbox-probe' });
  const realSecondPage = inboxPage([
    renderedInbox('m_unrelated', '另一条普通消息', { context: null, footer: null }),
    renderedInbox('m_abc123', SHOT_QUESTION, { footer: null }),
  ], inboxMore(42));
  assert.equal(t16ScreenshotInboxMessage(realSecondPage), 'm_abc123', 'only the reminder attached to the mock question identifies its message');
  messages.push(assistantCall(second.toolCallId, second.tool.name, JSON.parse(second.tool.arguments)), tool(realSecondPage));
  const search = step();
  assert.equal(search.mode, 'mira_tool_call');
  assert.equal(search.prompt.t16, 'shot-conversation');
  assert.deepEqual(search.prompt.t16Calls, ['hub_inbox_read', 'hub_inbox_read']);
  assert.equal(search.tool.name, 'hub_search');
  state = nextT16WakeState(state.armed, search);
  assert.deepEqual(state, { armed: true, changed: false, reason: 'confirmed-reminder-flow' });
  messages.push(assistantCall(search.toolCallId, search.tool.name, JSON.parse(search.tool.arguments)), tool(searchPayload(SEARCH_ITEMS)));
  const source = step();
  assert.equal(source.prompt.t16, 'shot-conversation');
  assert.equal(source.tool.name, 'hub_source');
  state = nextT16WakeState(state.armed, source);
  assert.equal(state.armed, true);
  messages.push(assistantCall(source.toolCallId, source.tool.name, JSON.parse(source.tool.arguments)), tool(JSON.stringify(SEARCH_ITEMS[0])));
  const reply = step();
  assert.equal(reply.prompt.t16, 'shot-conversation');
  assert.equal(reply.tool.name, 'hub_reply');
  const replyArgs = JSON.parse(reply.tool.arguments);
  assert.equal(replyArgs.reply_to, 'm_abc123');
  assert.ok(replyArgs.text.startsWith(STUB_T16_SHOT_REPLY_OK));
  state = nextT16WakeState(state.armed, reply);
  assert.equal(state.armed, true);
  messages.push(assistantCall(reply.toolCallId, reply.tool.name, replyArgs), tool(JSON.stringify({ ok: true, messageId: 'm_reply_1' })));
  const final = step();
  assert.equal(final.mode, 'mira_final');
  assert.equal(final.text, STUB_T16_REPLY_SENT);
  state = nextT16WakeState(state.armed, final);
  assert.deepEqual(state, { armed: false, changed: true, reason: 'shot-reply-complete' });
});

test('T16 paged probe that reaches the exact terminal footer without a marker falls back to the ordinary stub, emits no T16 output and disarms', () => {
  const messages = [system, T16_GENERIC_WAKE];
  let state = nextT16WakeState(false, planFor(T16_ROUTE_BODY, null));
  const step = () => planFor({ messages: [...messages], tools: hubTools }, null, { t16WakeArmed: state.armed });
  const first = step();
  assert.equal(first.prompt.t16, 'wake-inbox-probe');
  assert.deepEqual(JSON.parse(first.tool.arguments), { limit: 60 });
  state = nextT16WakeState(state.armed, first);
  assert.equal(state.armed, true);
  assert.equal(state.reason, 'pending-inbox-probe');
  messages.push(assistantCall(first.toolCallId, first.tool.name, JSON.parse(first.tool.arguments)), tool(inboxPage([renderedInbox('m_other', '帮我看看旧消息', { context: null, footer: null })], inboxMore(1))));
  const second = step();
  assert.equal(second.mode, 'mira_tool_call');
  assert.equal(second.prompt.t16, 'wake-inbox-probe');
  assert.equal(second.tool.name, 'hub_inbox_read');
  assert.notEqual(second.toolCallId, first.toolCallId);
  assert.deepEqual(JSON.parse(second.tool.arguments), { limit: 60 });
  state = nextT16WakeState(state.armed, second);
  assert.equal(state.armed, true);
  messages.push(assistantCall(second.toolCallId, second.tool.name, JSON.parse(second.tool.arguments)), tool(inboxPage([renderedInbox('m_other_2', '另一条普通消息', { context: null, footer: null })], INBOX_DONE)));
  const fallback = step();
  assert.equal(fallback.mode, 'plain');
  assert.equal(fallback.text, STUB_REPLY);
  assert.equal(fallback.tool, undefined);
  assert.equal(fallback.prompt.t16, undefined);
  assert.equal(fallback.prompt.t16Calls, undefined);
  assert.equal(fallback.prompt.t16WakeOutcome, 'no-screenshot-reminder');
  assert.equal(JSON.stringify(fallback).includes('MIRA_T16'), false);
  state = nextT16WakeState(state.armed, fallback);
  assert.deepEqual(state, { armed: false, changed: true, reason: 'wake-without-screenshot-marker' });
  const later = planFor({ messages: [...messages, { role: 'user', content: '今天辛苦了，随便聊聊。' }], tools: hubTools }, null, { t16WakeArmed: state.armed });
  assert.equal(later.mode, 'plain');
  assert.equal(later.text, STUB_REPLY);
  assert.equal(later.tool, undefined);
  assert.equal(later.prompt.t16, undefined);
});

test('T16 malformed, truncated or unexpected inbox pages disarm instead of requesting another page or accepting a screenshot reminder', () => {
  const wake = T16_GENERIC_WAKE;
  const probe = planFor({ messages: [system, wake], tools: hubTools }, null, { t16WakeArmed: true });
  assert.equal(probe.mode, 'mira_tool_call');
  assert.equal(probe.prompt.t16, 'wake-inbox-probe');
  const oldItem = renderedInbox('m_old', '帮我看看旧消息', { context: null, footer: null });
  const cases = [
    ['truncated more footer', `${oldItem}\n还有 3 条未读`, false],
    ['truncated terminal footer', `${oldItem}\n未读已全部读`, false],
    ['unexpected more wording', `${oldItem}\n还有三条未读，再调用一次。`, false],
    ['zero remaining is not product output', `${oldItem}\n${inboxMore(0)}`, false],
    ['old empty inbox wording is not the current footer', '没有未读消息。', false],
    ['reminder with truncated terminal footer', renderedInbox('m_abc123', SHOT_QUESTION, { footer: '未读已全部读' }), true],
    ['reminder with unexpected footer', renderedInbox('m_abc123', SHOT_QUESTION, { footer: '未读已全部读完' }), true],
  ];
  for (const [name, inbox, carriesMockMarker] of cases) {
    const messages = [system, wake, assistantCall(probe.toolCallId, probe.tool.name, JSON.parse(probe.tool.arguments)), tool(inbox)];
    const fallback = planFor({ messages, tools: hubTools }, null, { t16WakeArmed: true });
    assert.equal(fallback.mode, 'plain', name);
    assert.equal(fallback.text, STUB_REPLY, name);
    assert.equal(fallback.tool, undefined, name);
    assert.equal(fallback.prompt.t16, undefined, name);
    assert.equal(fallback.prompt.t16Calls, undefined, name);
    assert.equal(fallback.prompt.t16WakeOutcome, 'no-screenshot-reminder', name);
    if (!carriesMockMarker) assert.equal(JSON.stringify(fallback).includes('MIRA_T16'), false, name);
    assert.deepEqual(nextT16WakeState(true, fallback), { armed: false, changed: true, reason: 'wake-without-screenshot-marker' }, name);
  }
});

test('T16 inbox pagination is bounded: after the page cap a still-unfinished inbox falls back and disarms, never requesting another page', () => {
  const messages = [system, T16_GENERIC_WAKE];
  let state = nextT16WakeState(false, planFor(T16_ROUTE_BODY, null));
  assert.equal(state.armed, true);
  const ids = new Set();
  for (let page = 1; page <= 20; page++) {
    const next = planFor({ messages: [...messages], tools: hubTools }, null, { t16WakeArmed: state.armed });
    assert.equal(next.mode, 'mira_tool_call', `page ${page}`);
    assert.equal(next.prompt.t16, 'wake-inbox-probe', `page ${page}`);
    assert.equal(next.tool.name, 'hub_inbox_read', `page ${page}`);
    assert.deepEqual(JSON.parse(next.tool.arguments), { limit: 60 }, `page ${page}`);
    assert.equal(ids.has(next.toolCallId), false, `page ${page} uses a distinct tool call id`);
    ids.add(next.toolCallId);
    if (page === 1) assert.equal(next.toolCallId, STUB_T16_CALL.inbox);
    state = nextT16WakeState(state.armed, next);
    assert.deepEqual(state, { armed: true, changed: false, reason: 'pending-inbox-probe' }, `page ${page}`);
    messages.push(assistantCall(next.toolCallId, next.tool.name, JSON.parse(next.tool.arguments)), tool(inboxPage([renderedInbox(`m_old_${page}`, '普通旧消息', { context: null, footer: null })], inboxMore(1000 - page))));
  }
  assert.equal(ids.size, 20);
  const stopped = planFor({ messages, tools: hubTools }, null, { t16WakeArmed: state.armed });
  assert.equal(stopped.mode, 'plain');
  assert.equal(stopped.text, STUB_REPLY);
  assert.equal(stopped.tool, undefined);
  assert.equal(stopped.prompt.t16, undefined);
  assert.equal(stopped.prompt.t16WakeOutcome, 'no-screenshot-reminder');
  assert.equal(JSON.stringify(stopped).includes('MIRA_T16'), false);
  assert.deepEqual(nextT16WakeState(state.armed, stopped), { armed: false, changed: true, reason: 'wake-without-screenshot-marker' });
});

test('T16 screenshot hash navigation uses one real page evaluate, overwrites stale fragments and never waits for a full load', async () => {
  const { runInNewContext } = await import('node:vm');
  for (const initial of [null, '#mira-projects', '#mira-task/t_previous', '#mira-shot/s_000000000000']) {
    const window = { location: { hash: initial } };
    const calls = { evaluate: [], goto: [], reload: [] };
    const page = {
      evaluate: async (expression) => { calls.evaluate.push(expression); return runInNewContext(expression, { window }); },
      goto: async () => { calls.goto.push(true); throw new Error('full-page goto must not be used for screenshot fragments'); },
      reload: async () => { calls.reload.push(true); },
    };
    await navigateShotHash(page, 's_0123456789ab');
    assert.equal(window.location.hash, '#mira-shot/s_0123456789ab', String(initial));
    assert.equal(calls.evaluate.length, 1, String(initial));
    assert.deepEqual(calls.goto, [], String(initial));
    assert.deepEqual(calls.reload, [], String(initial));
  }
});
test('T16 screenshot hash navigation rejects malformed ids and missing page evaluate before touching the page', async () => {
  const window = { location: { hash: '#stale' } };
  let evaluated = 0;
  const page = { evaluate: async () => { evaluated++; window.location.hash = '#mutated'; return true; } };
  for (const shotId of ['', 's_0123456789AB', 's_0123456789a', 's_0123456789abc', 's_0123456789ag', '#mira-shot/s_0123456789ab', 's_0123456789ab/1', 's_0123456789ab?x=1', 's_0123456789ab"); window.location.href="https://example.invalid', 's_0123456789ab\n', null, undefined, 123, {}]) {
    await assert.rejects(() => navigateShotHash(page, shotId), /shotId/, String(shotId));
  }
  assert.equal(evaluated, 0);
  assert.equal(window.location.hash, '#stale');
  for (const badPage of [undefined, null, {}, { evaluate: 'not a function' }]) {
    await assert.rejects(() => navigateShotHash(badPage, 's_0123456789ab'), /page\.evaluate/);
  }
});
test('T16 screenshot hash navigation surfaces a real evaluate failure once without reload or goto fallback', async () => {
  const calls = { evaluate: 0, goto: 0, reload: 0 };
  const page = {
    evaluate: async () => { calls.evaluate++; throw new Error('CDP evaluate failed'); },
    goto: async () => { calls.goto++; },
    reload: async () => { calls.reload++; },
  };
  await assert.rejects(() => navigateShotHash(page, 's_0123456789ab'), /CDP evaluate failed/);
  assert.deepEqual(calls, { evaluate: 1, goto: 0, reload: 0 });
});

const T16_RAW_UI_TEXT1 = '2026/12/26 18:19:00，T16-MOCK 同步设备，屏幕关键帧 ' + OBS_TITLE1 + ' ' + OBS_TEXT1;
const T16_RAW_UI_TEXT2 = '2026/12/26 18:19:01，T16-MOCK 同步设备，屏幕关键帧 ' + OBS_TITLE2 + ' ' + OBS_TEXT2;
const t16RawLoadedImage = () => ({ src: '/api/mira-projects/observation/image?ref=hub%2393', w: 160, h: 90, complete: true });
const t16Raw1Item = (img = t16RawLoadedImage()) => ({ label: OBS_TEXT1, text: T16_RAW_UI_TEXT1, img, visible: true });
const t16Raw2Item = (img = null) => ({ label: OBS_TEXT2, text: T16_RAW_UI_TEXT2, img, visible: true });
const t16EarlierDeviceItem = { label: '旧设备观察', text: '2026/12/26 17:37:23，验收设备，飞书资料 验收会话 张三：明天的部署你几点方便？', img: null, visible: true };

test('T16 after-restart raw observation view accepts the real UI order: raw2 without an image first and raw1 with its loaded key image second', () => {
  const raw1 = t16Raw1Item();
  const raw2 = t16Raw2Item();
  for (const items of [[raw2, raw1, t16EarlierDeviceItem], [raw1, raw2], [t16EarlierDeviceItem, raw1, raw2]]) {
    const view = persistedRawObservationsView(items);
    assert.equal(view.raw1, raw1);
    assert.equal(view.raw2, raw2);
    assert.notEqual(view.raw1, view.raw2);
    assert.ok(view.raw1.text.includes(OBS_TITLE1) && view.raw1.text.includes(OBS_TEXT1));
    assert.equal(view.raw1.img.complete, true);
    assert.ok(view.raw1.img.w > 0 && view.raw1.img.h > 0 && view.raw1.img.src.includes('observation/image?ref='));
    assert.ok(view.raw2.text.includes(OBS_TITLE2) && view.raw2.text.includes(OBS_TEXT2));
  }
  assert.equal(persistedRawObservationsView([t16Raw2Item(t16RawLoadedImage()), raw1]).raw2.img.complete, true);
});

test('T16 after-restart raw observation view rejects missing, duplicate or substring-confused records', () => {
  const raw1 = t16Raw1Item();
  const raw2 = t16Raw2Item();
  const combined = { text: T16_RAW_UI_TEXT1 + ' ' + T16_RAW_UI_TEXT2, img: t16RawLoadedImage() };
  const cases = [
    ['empty list', []],
    ['only raw2 even if it has a loaded image', [t16Raw2Item(t16RawLoadedImage()), t16EarlierDeviceItem]],
    ['only raw1 with no raw2', [raw1, t16EarlierDeviceItem]],
    ['raw1 title without its text', [{ text: '2026/12/26 18:19:00，T16-MOCK 同步设备，屏幕关键帧 ' + OBS_TITLE1, img: t16RawLoadedImage() }, raw2]],
    ['raw1 text without its title', [{ text: OBS_TEXT1, img: t16RawLoadedImage() }, raw2]],
    ['one combined entry for both records', [combined, t16EarlierDeviceItem]],
    ['combined entry plus a real raw2', [combined, raw2]],
    ['two raw1 candidates', [raw1, t16Raw1Item(), raw2]],
    ['two raw2 candidates', [raw1, raw2, t16Raw2Item()]],
    ['non-object records', [null, undefined, 7, 'raw', raw2]],
  ];
  for (const [name, items] of cases) assert.equal(persistedRawObservationsView(items), null, name);
  for (const bad of [undefined, null, {}, 'items', 7]) assert.throws(() => persistedRawObservationsView(bad), /observation list must be an array/, String(bad));
});

test('T16 after-restart raw observation view requires raw1 only to have a loaded observation image with finite positive dimensions', () => {
  const raw2 = t16Raw2Item();
  const imageCases = [
    ['missing img', undefined], ['null img', null], ['non-object img', 'loaded'], ['empty img', {}],
    ['not complete', { ...t16RawLoadedImage(), complete: false }],
    ['truthy string instead of complete', { ...t16RawLoadedImage(), complete: 'true' }],
    ['missing complete', { src: t16RawLoadedImage().src, w: 160, h: 90 }],
    ['zero width', { ...t16RawLoadedImage(), w: 0 }], ['negative width', { ...t16RawLoadedImage(), w: -1 }], ['missing width', { ...t16RawLoadedImage(), w: undefined }], ['NaN width', { ...t16RawLoadedImage(), w: Number.NaN }], ['infinite width', { ...t16RawLoadedImage(), w: Infinity }], ['string width', { ...t16RawLoadedImage(), w: '160' }],
    ['zero height', { ...t16RawLoadedImage(), h: 0 }], ['negative height', { ...t16RawLoadedImage(), h: -1 }], ['missing height', { ...t16RawLoadedImage(), h: undefined }], ['NaN height', { ...t16RawLoadedImage(), h: Number.NaN }], ['infinite height', { ...t16RawLoadedImage(), h: Infinity }], ['string height', { ...t16RawLoadedImage(), h: '90' }],
    ['empty src', { ...t16RawLoadedImage(), src: '' }], ['null src', { ...t16RawLoadedImage(), src: null }], ['non-string src', { ...t16RawLoadedImage(), src: 7 }],
    ['screenshot image endpoint', { ...t16RawLoadedImage(), src: '/api/mira-projects/shot/image?id=s_0123456789ab' }],
    ['observation endpoint without ref', { ...t16RawLoadedImage(), src: '/api/mira-projects/observation/image' }],
    ['observation endpoint wrong ref type', { ...t16RawLoadedImage(), src: '/api/mira-projects/observation/image?ref=..%2Fsecret' }],
    ['observation endpoint case mismatch', { ...t16RawLoadedImage(), src: '/api/mira-projects/observation/image?ref=HUB%2393' }],
    ['absolute foreign origin', { ...t16RawLoadedImage(), src: 'https://example.invalid/api/mira-projects/observation/image?ref=hub%2393' }],
    ['lookalike prefix', { ...t16RawLoadedImage(), src: '/not-api/api/mira-projects/observation/image?ref=hub%2393' }],
    ['extra trailing parameter', { ...t16RawLoadedImage(), src: '/api/mira-projects/observation/image?ref=hub%2393&x=1' }],
  ];
  for (const [name, img] of imageCases) assert.equal(persistedRawObservationsView([raw2, { ...t16Raw1Item(), img }]), null, name);
  assert.ok(persistedRawObservationsView([t16Raw1Item({ ...t16RawLoadedImage(), src: '/api/mira-projects/observation/image?ref=hub%2394' }), raw2]));
  assert.ok(persistedRawObservationsView([raw2, t16Raw1Item({ ...t16RawLoadedImage(), src: '/api/mira-projects/observation/image?ref=hub%2393', w: 1, h: 1 })]));
});
