// Ticket #14 follow-up: the model stub must keep scripting the project-chat turn when DSH 0.3 resumes a persisted conversation.
// DSH appends user-role context (for example a time-context system-reminder) after the actual human message.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planFor, STUB_TOOL_NAME, STUB_TOOL_REPLY } from './container/stub-model.mjs';

const tools = [{ type: 'function', function: { name: STUB_TOOL_NAME } }];
const system = { role: 'system', content: '# 项目协作\n你是项目的协调者。' };
const wake = { role: 'user', content: '<mira-wake project="验收" reason="configuration" unread="1">收件箱更新</mira-wake>' };
const beforeRestart = [
  wake,
  { role: 'assistant', content: 'MIRA_STUB_OK' },
  { role: 'user', content: '请协调者查看项目线程并回复。' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: STUB_TOOL_NAME, arguments: '{"state":"all"}' } }] },
  { role: 'tool', tool_call_id: 'call_1', content: '<card thread="t_1">真实工具结果</card>' },
  { role: 'assistant', content: STUB_TOOL_REPLY },
];
const restartMessage = '重启后继续：再看看项目线程。';
const timeReminder = { role: 'user', content: '<system-reminder>\nTime sampled while preparing turn 3, step 1: 2026-12-26T07:52:24+08:00[Asia/Shanghai]\n</system-reminder>' };
const request = (...messages) => ({ messages: [system, ...messages], tools });

test('project chat still scripts a tool call when DSH appends a user-role reminder after the human message', () => {
  const plan = planFor(request(...beforeRestart, { role: 'user', content: restartMessage }, timeReminder), { rules: [] });
  assert.equal(plan.prompt.chatTrigger, true);
  assert.equal(plan.mode, 'tool_call');
  assert.equal(plan.tool.name, STUB_TOOL_NAME);
});

test('project chat returns the scripted final answer after the resumed tool call', () => {
  const plan = planFor(request(
    ...beforeRestart,
    { role: 'user', content: restartMessage },
    timeReminder,
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_2', type: 'function', function: { name: STUB_TOOL_NAME, arguments: '{"state":"all"}' } }] },
    { role: 'tool', tool_call_id: 'call_2', content: '<card thread="t_2">重启后的真实工具结果</card>' },
  ), { rules: [] });
  assert.equal(plan.prompt.chatTrigger, true);
  assert.equal(plan.mode, 'final_text');
  assert.equal(plan.text, STUB_TOOL_REPLY);
});

test('a later ordinary human follow-up is not mistaken for the earlier scripted trigger', () => {
  const plan = planFor(request(...beforeRestart, { role: 'user', content: '普通问题，请简短回答。' }, timeReminder), { rules: [] });
  assert.equal(plan.prompt.chatTrigger, false);
  assert.equal(plan.mode, 'plain');
});

test('an injected reminder alone does not replay an earlier human trigger after the final assistant reply', () => {
  const plan = planFor(request(...beforeRestart, timeReminder), { rules: [] });
  assert.equal(plan.prompt.chatTrigger, false);
  assert.equal(plan.mode, 'plain');
});

test('the pre-restart request with the human message last still scripts the same tool call', () => {
  const plan = planFor(request(...beforeRestart.slice(0, 3)), { rules: [] });
  assert.equal(plan.prompt.chatTrigger, true);
  assert.equal(plan.mode, 'tool_call');
  assert.equal(plan.tool.name, STUB_TOOL_NAME);
});
