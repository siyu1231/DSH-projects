import test from 'node:test';
import assert from 'node:assert/strict';
import { dismissPreviewNotice } from './lib/preview-notice.mjs';

// Minimal deterministic page: state is either absent, ready, saving, or failed. A click
// records the action and either starts a slow save, drops, fails, or acknowledges immediately.
function fakeNotice({ timeline, immediate = false, timeoutMs = 120000 } = {}) {
  let time = 0;
  let state = 'ready';
  const actions = [];
  const clicksAt = [];
  const plan = timeline ? [...timeline] : null;
  const page = {
    async evaluate(script) {
      assert.doesNotThrow(() => new Function('return ' + script), 'notice probe must be valid JavaScript');
      return state;
    },
    async clickText(label, options) {
      assert.equal(label, '继续');
      assert.equal(typeof options.timeoutMs, 'number');
      clicksAt.push(time);
      if (immediate) { state = 'absent'; return; }
      if (plan) { state = plan.shift() ?? 'ready'; }
    },
  };
  const sleep = async (ms) => { time += ms; };
  return { page, actions, clicksAt, now: () => time, sleep, timeoutMs, state: () => state };
}

test('acknowledges when the notice disappears after a normal click', async () => {
  const f = fakeNotice({ immediate: true });
  const result = await dismissPreviewNotice(f.page, { actions: f.actions, now: f.now, sleep: f.sleep });
  assert.equal(result.acknowledged, true);
  assert.equal(result.clicks, 1);
  assert.deepEqual(f.actions, ['dismiss-preview-notice']);
});

test('waits for a slow saving write instead of treating it as a missed click', async () => {
  const f = fakeNotice();
  let polls = 0;
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (script) => { polls += 1; if (polls === 1) return 'ready'; if (polls < 40) return 'saving'; return 'absent'; };
  const result = await dismissPreviewNotice(f.page, { actions: f.actions, now: f.now, sleep: f.sleep });
  assert.equal(result.clicks, 1);
  assert.equal(result.observedSaving, true);
  assert.ok(result.waitedMs >= 9000, 'should wait beyond the old fixed 800 ms sleep');
  assert.deepEqual(f.actions, ['dismiss-preview-notice']);
});

test('retries a dropped click only after the settle window', async () => {
  const f = fakeNotice({ timeline: ['ready', 'absent'] });
  const result = await dismissPreviewNotice(f.page, { actions: f.actions, now: f.now, sleep: f.sleep });
  assert.equal(result.clicks, 2);
  assert.equal(f.clicksAt[0], 0);
  assert.ok(f.clicksAt[1] >= 1500, 'must not double click an in-flight save');
  assert.deepEqual(f.actions, ['dismiss-preview-notice', 'dismiss-preview-notice:retry:2']);
});

test('retries once a visible acknowledgement error leaves the button ready', async () => {
  const f = fakeNotice({ timeline: ['failed', 'absent'] });
  const result = await dismissPreviewNotice(f.page, { actions: f.actions, now: f.now, sleep: f.sleep });
  assert.equal(result.clicks, 2);
  assert.deepEqual(f.actions, ['dismiss-preview-notice', 'dismiss-preview-notice:retry:2']);
});

test('fails after bounded retries when the notice never acknowledges', async () => {
  const f = fakeNotice({ timeline: ['ready', 'ready', 'ready'] });
  await assert.rejects(() => dismissPreviewNotice(f.page, { actions: f.actions, now: f.now, sleep: f.sleep }), /not acknowledged within 120000 ms \(clicks 3, last state ready/);
  assert.equal(f.clicksAt.length, 3);
});

test('bounds a save that never settles and reports it as observed saving', async () => {
  const f = fakeNotice();
  f.page.evaluate = async () => 'saving';
  await assert.rejects(() => dismissPreviewNotice(f.page, { now: f.now, sleep: f.sleep, timeoutMs: 5000, action: 'ui:click:继续' }), /not acknowledged within 5000 ms \(clicks 0, last state saving, observed saving true\)/);
});

test('does not click when the notice is absent', async () => {
  const f = fakeNotice();
  f.page.evaluate = async () => 'absent';
  f.page.clickText = async () => { throw new Error('must not click'); };
  const result = await dismissPreviewNotice(f.page, { now: f.now, sleep: f.sleep });
  assert.equal(result.clicks, 0);
  assert.equal(result.acknowledged, true);
});
