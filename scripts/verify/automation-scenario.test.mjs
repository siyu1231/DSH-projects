// Pure checks for the ticket #15 automation scenario rules and filters (no browser, no DSH needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REPLY_TOKEN, TITLE_A, TITLE_B, TITLE_C, TITLE_D, PROMPT_A, PROMPT_B, PROMPT_C, PROMPT_D,
  RULE_READ, RULE_REPLY, buildAutomationScript, automationChatReplies, triggeredFor,
} from './lib/automation-scenario.mjs';
import { planWithScript, requestContext } from './container/stub-script.mjs';

const SYSTEM = { role: 'system', content: '## 你的角色：只协调\n协调项目成员。' };
const WAKE = '<mira-wake project="官网改版验收" reason="automation" unread="1">收件箱更新 1 条未读。</mira-wake>';

function readRequest(extra = {}) {
  return { messages: [SYSTEM, { role: 'user', content: WAKE }], tools: [{ function: { name: 'inbox_read' } }], ...extra };
}

function replyRequest(result = '<item kind="automation_triggered" title="t15">' + REPLY_TOKEN + '</item>') {
  return {
    messages: [
      SYSTEM,
      { role: 'user', content: WAKE },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'inbox_read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: result },
    ],
    tools: [{ function: { name: 'inbox_read' } }],
  };
}

test('automation rules: coordinator wake calls inbox_read, then replies only after the delivered item is read', () => {
  const script = buildAutomationScript(null);
  const read = planWithScript(readRequest(), script);
  assert.equal(read.ruleId, RULE_READ);
  assert.equal(read.mode, 'tool_call');
  assert.equal(read.tool.name, 'inbox_read');
  const reply = planWithScript(replyRequest(), script);
  assert.equal(reply.ruleId, RULE_REPLY);
  assert.equal(reply.mode, 'final_text');
  assert.equal(reply.text, REPLY_TOKEN);
  assert.equal(planWithScript(replyRequest('<item kind="automation_triggered">other</item>'), script), null);
  assert.equal(planWithScript(replyRequest('<item kind="message">' + REPLY_TOKEN + '</item>'), script), null);
});

test('automation rules do not claim plain coordinator wakes, other roles, or non-automation reasons', () => {
  const script = buildAutomationScript(null);
  assert.equal(planWithScript({ messages: [SYSTEM, { role: 'user', content: WAKE.replace('reason="automation"', 'reason="message"') }] }, script), null);
  assert.equal(planWithScript({ messages: [SYSTEM, { role: 'user', content: '请直接回复' }] }, script), null);
  assert.equal(planWithScript({ messages: [{ role: 'system', content: '## 你不接活\nMira hub' }, { role: 'user', content: WAKE }] }, script), null);
  assert.equal(planWithScript({ messages: [{ role: 'system', content: '## 你是执行者\nworker' }, { role: 'user', content: WAKE }] }, script), null);
  assert.equal(requestContext(readRequest()).wakeReason, 'automation');
  assert.equal(requestContext(readRequest()).roleKind, 'coordinator');
});

test('buildAutomationScript is additive and idempotent: automation rules first, existing rules keep their order', () => {
  const existing = { rules: [{ id: 'worker-generic', match: { role: 'worker' }, action: { type: 'plain', text: 'W' } }, { id: 'mira-tool', match: { role: 'mira' }, action: { type: 'plain', text: 'M' } }], note: 'keep-me' };
  const before = JSON.stringify(existing);
  const built = buildAutomationScript(existing);
  assert.equal(JSON.stringify(existing), before);
  assert.deepEqual(built.rules.map((rule) => rule.id), [RULE_READ, RULE_REPLY, 'worker-generic', 'mira-tool']);
  assert.equal(built.note, 'keep-me');
  const again = buildAutomationScript(built);
  assert.deepEqual(again.rules.map((rule) => rule.id), [RULE_READ, RULE_REPLY, 'worker-generic', 'mira-tool']);
  assert.equal(planWithScript({ messages: [{ role: 'system', content: '## 你是执行者' }, { role: 'user', content: 'work' }] }, again).ruleId, 'worker-generic');
});

test('only native coordinator project-chat replies carrying the fixed token count as automation replies', () => {
  const messages = [
    { id: 'm1', native: true, threadId: null, author: { kind: 'assistant', id: 'coordinator' }, text: REPLY_TOKEN },
    { id: 'm2', native: false, threadId: null, author: { kind: 'assistant', id: 'coordinator' }, text: REPLY_TOKEN },
    { id: 'm3', native: true, threadId: 't_abc', author: { kind: 'assistant', id: 'coordinator' }, text: REPLY_TOKEN },
    { id: 'm4', native: true, threadId: null, author: { kind: 'human', id: 'owner' }, text: REPLY_TOKEN },
    { id: 'm5', native: true, threadId: null, author: { kind: 'assistant', id: 'worker' }, text: REPLY_TOKEN },
    { id: 'm6', native: true, threadId: null, author: { kind: 'assistant', id: 'coordinator' }, text: REPLY_TOKEN + ' extra' },
  ];
  assert.deepEqual(automationChatReplies(messages).map((m) => m.id), ['m1']);
  assert.equal(automationChatReplies(null).length, 0);
});

test('triggeredFor selects only automation.triggered events for the requested task', () => {
  const events = [
    { type: 'automation.created', automationId: 'a' },
    { type: 'automation.triggered', automationId: 'a', scheduledAt: '2026-01-01T00:00:00.000Z' },
    { type: 'automation.triggered', automationId: 'b', scheduledAt: '2026-01-01T00:00:00.000Z' },
    { type: 'automation.completed', automationId: 'a' },
    { type: 'automation.triggered', automationId: 'a', scheduledAt: '2026-01-01T00:01:00.000Z' },
  ];
  assert.deepEqual(triggeredFor(events, 'a').map((e) => e.scheduledAt), ['2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z']);
  assert.equal(triggeredFor(events, 'c').length, 0);
  assert.equal(triggeredFor(null, 'a').length, 0);
});

test('automation titles and prompts are distinct and every prompt carries the reply token', () => {
  assert.equal(new Set([TITLE_A, TITLE_B, TITLE_C, TITLE_D]).size, 4);
  for (const prompt of [PROMPT_A, PROMPT_B, PROMPT_C, PROMPT_D]) assert.ok(prompt.includes(REPLY_TOKEN));
});
