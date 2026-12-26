// Pure checks for the ticket #4 owner-flow new-task opener hardening (no browser or DSH needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { retryOpenNewTaskForm } from './lib/owner-scenario.mjs';

test('new-task opener uses one real click when the form opens immediately', async () => {
  const calls = [];
  const attempts = [];
  const result = await retryOpenNewTaskForm({
    hasButton: async () => { calls.push('has-button'); return true; },
    clickButton: async () => { calls.push('click'); },
    waitForm: async () => { calls.push('wait-form'); return 'form'; },
    waitLingeringForm: async () => { calls.push('wait-lingering'); },
    onAttempt: (n) => { calls.push('attempt:' + n); attempts.push(n); },
  });
  assert.equal(result, 1);
  assert.deepEqual(attempts, [1]);
  assert.deepEqual(calls, ['has-button', 'click', 'attempt:1', 'wait-form']);
});

test('new-task opener retries a fresh click when the first click is dropped and the button stays visible', async () => {
  let clicks = 0;
  let waits = 0;
  const attempts = [];
  const result = await retryOpenNewTaskForm({
    hasButton: async () => true,
    clickButton: async () => { clicks += 1; },
    waitForm: async () => { waits += 1; if (waits < 2) throw new Error('form not open yet'); return 'form'; },
    waitLingeringForm: async () => { throw new Error('must not wait after the retry opened the form'); },
    onAttempt: (n) => { attempts.push(n); },
  });
  assert.equal(result, 2);
  assert.equal(clicks, 2);
  assert.equal(waits, 2);
  assert.deepEqual(attempts, [1, 2]);
});

test('new-task opener stops after three dropped clicks and rethrows the strict form wait error', async () => {
  let clicks = 0;
  let waits = 0;
  let lingering = 0;
  const attempts = [];
  await assert.rejects(() => retryOpenNewTaskForm({
    hasButton: async () => true,
    clickButton: async () => { clicks += 1; },
    waitForm: async () => { waits += 1; throw new Error('timed out waiting for 新建任务 form'); },
    waitLingeringForm: async () => { lingering += 1; },
    onAttempt: (n) => { attempts.push(n); },
  }), /timed out waiting for 新建任务 form/);
  assert.equal(clicks, 3);
  assert.equal(waits, 3);
  assert.equal(lingering, 0);
  assert.deepEqual(attempts, [1, 2, 3]);
});

test('new-task opener waits strictly for a late form after the button disappears following a click', async () => {
  let clicks = 0;
  let lingering = 0;
  const attempts = [];
  const result = await retryOpenNewTaskForm({
    hasButton: async () => clicks === 0,
    clickButton: async () => { clicks += 1; },
    waitForm: async () => { throw new Error('button already replaced by a not-yet-mounted form'); },
    waitLingeringForm: async () => { lingering += 1; return 'form'; },
    onAttempt: (n) => { attempts.push(n); },
  });
  assert.equal(result, 1);
  assert.equal(clicks, 1);
  assert.equal(lingering, 1);
  assert.deepEqual(attempts, [1]);
});

test('new-task opener never clicks without the visible enabled button and surfaces a missing form', async () => {
  let clicks = 0;
  await assert.rejects(() => retryOpenNewTaskForm({
    hasButton: async () => false,
    clickButton: async () => { clicks += 1; },
    waitForm: async () => { throw new Error('must not short-wait without a click'); },
    waitLingeringForm: async () => { throw new Error('timed out after 15000 ms waiting for 新建任务 form'); },
  }), /timed out after 15000 ms waiting for 新建任务 form/);
  assert.equal(clicks, 0);
});

test('new-task opener does not retry a failed real click', async () => {
  let clicks = 0;
  let waits = 0;
  let lingering = 0;
  const attempts = [];
  await assert.rejects(() => retryOpenNewTaskForm({
    hasButton: async () => true,
    clickButton: async () => { clicks += 1; throw new Error('click target is obscured: 新建任务'); },
    waitForm: async () => { waits += 1; },
    waitLingeringForm: async () => { lingering += 1; },
    onAttempt: (n) => { attempts.push(n); },
  }), /click target is obscured/);
  assert.equal(clicks, 1);
  assert.equal(waits, 0);
  assert.equal(lingering, 0);
  assert.deepEqual(attempts, []);
});
