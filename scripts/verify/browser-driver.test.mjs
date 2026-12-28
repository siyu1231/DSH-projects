import test from 'node:test';
import assert from 'node:assert/strict';
import { openDevToolsSocket, selectNativeOption } from './lib/browser-driver.mjs';

const TRACKED = new Set(['open', 'error', 'close']);

class FakeSocket extends EventTarget {
  static behaviors = [];
  static created = [];

  constructor(url) {
    super();
    this.url = url;
    this.closed = false;
    this.listeners = new Map();
    FakeSocket.created.push(this);
    const behavior = FakeSocket.behaviors.shift() ?? 'pending';
    if (behavior === 'open' || behavior === 'error') {
      queueMicrotask(() => this.dispatchEvent(new Event(behavior)));
    }
  }

  addEventListener(type, listener, options) {
    super.addEventListener(type, listener, options);
    if (TRACKED.has(type)) this.listeners.set(type, (this.listeners.get(type) ?? 0) + 1);
  }

  removeEventListener(type, listener, options) {
    super.removeEventListener(type, listener, options);
    if (TRACKED.has(type)) this.listeners.set(type, Math.max(0, (this.listeners.get(type) ?? 0) - 1));
  }

  trackedListeners() {
    return [...this.listeners.values()].reduce((sum, count) => sum + count, 0);
  }

  close() {
    this.closed = true;
    this.dispatchEvent(new Event('close'));
  }
}

function resetFake(...behaviors) {
  FakeSocket.behaviors = behaviors;
  FakeSocket.created = [];
}

test('a transient CDP socket error is retried until the same browser accepts', async () => {
  resetFake('error', 'open');
  const url = 'ws://127.0.0.1:6669/devtools/browser/transient';
  const socket = await openDevToolsSocket(url, { timeoutMs: 1000, retryMs: 10, WebSocketImpl: FakeSocket });
  assert.equal(socket, FakeSocket.created[1]);
  assert.equal(FakeSocket.created.length, 2);
  assert.deepEqual(FakeSocket.created.map((entry) => entry.url), [url, url]);
  assert.equal(FakeSocket.created[0].closed, true);
  assert.equal(FakeSocket.created[0].trackedListeners(), 0);
  assert.equal(FakeSocket.created[1].trackedListeners(), 0);
  FakeSocket.created[0].dispatchEvent(new Event('error'));
});

test('a child exit while the socket probe is pending fails promptly and closes the probe', async () => {
  resetFake('pending');
  let alive = true;
  const startedAt = Date.now();
  const pending = openDevToolsSocket('ws://127.0.0.1:6670/devtools/browser/gone', {
    timeoutMs: 5000, retryMs: 10, isAlive: () => alive, WebSocketImpl: FakeSocket,
  });
  setTimeout(() => { alive = false; }, 25);
  await assert.rejects(pending, /browser process exited before CDP WebSocket opened/);
  assert.ok(Date.now() - startedAt < 1500, 'must not wait for the overall deadline');
  assert.equal(FakeSocket.created.length, 1);
  assert.equal(FakeSocket.created[0].closed, true);
  assert.equal(FakeSocket.created[0].trackedListeners(), 0);
});

test('a socket that never opens times out with cleanup and no further retries', async () => {
  resetFake('pending');
  const startedAt = Date.now();
  await assert.rejects(
    openDevToolsSocket('ws://127.0.0.1:6671/devtools/browser/silent', {
      timeoutMs: 80, retryMs: 10, WebSocketImpl: FakeSocket,
    }),
    /CDP WebSocket did not open within 80 ms/,
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 60 && elapsed < 1500, `unexpected timeout duration ${elapsed} ms`);
  assert.equal(FakeSocket.created.length, 1);
  assert.equal(FakeSocket.created[0].closed, true);
  assert.equal(FakeSocket.created[0].trackedListeners(), 0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(FakeSocket.created.length, 1);
  FakeSocket.created[0].dispatchEvent(new Event('error'));
});

const EFFORT_OPTIONS = [
  { value: '', label: '默认' }, { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' },
]
const optionLabel = (value) => EFFORT_OPTIONS.find((o) => o.value === value).label
const arrowStep = (value, name) => {
  const index = EFFORT_OPTIONS.findIndex((o) => o.value === value);
  return EFFORT_OPTIONS[index + (name === 'ArrowDown' ? 1 : -1)].value;
}

// Deterministic page model: the first key starts an async save while the select is busy;
// arrows delivered while disabled are dropped, as with the real controlled TaskRunner select.
test('controlled select sends the next arrow only after the preceding async save commits and re-enables', async () => {
  let time = 0, saveDue = Infinity, pending = null;
  let state = { value: '', disabled: false };
  const presses = [], reads = [], dropped = [];
  const sleep = async (ms) => {
    time += ms;
    if (pending !== null && time >= saveDue) { state = { value: pending, disabled: false }; pending = null; }
  };
  const read = async () => {
    reads.push({ at: time, value: state.value, disabled: state.disabled });
    return { ...state, label: optionLabel(state.value) };
  };
  const pressKey = async (name) => {
    presses.push({ name, at: time, value: state.value });
    if (state.disabled || pending !== null) { dropped.push(name); return; }
    pending = arrowStep(state.value, name); saveDue = time + 180; state = { value: state.value, disabled: true };
  };
  const result = await selectNativeOption({ selector: 'effort', wanted: 'medium', options: EFFORT_OPTIONS, pressKey, read, timeoutMs: 5000, intervalMs: 50, now: () => time, sleep });
  assert.deepEqual(result, { value: 'medium', label: 'Medium' });
  assert.deepEqual(presses, [{ name: 'ArrowDown', at: 0, value: '' }, { name: 'ArrowDown', at: 250, value: 'low' }]);
  assert.deepEqual(dropped, []);
  assert.ok(reads.some((entry) => entry.disabled && entry.value === ''), 'the save was still busy at the previous value before it settled');
});

// Some controlled selects expose a brief enabled native value that rolls back while the
// in-flight snapshot is still authoritative. One sighting is not permission to send the
// next key; the intermediate low must be observed settled before requesting medium.
test('controlled select does not send the next arrow on a transient enabled value before commit', async () => {
  let time = 0, committed = '', pending = null, previous = '', start = 0, phase = 'idle', savedAt = null;
  const presses = [];
  const sleep = async (ms) => {
    time += ms;
    if (phase === 'optimistic' && time > start + 50) phase = 'rolled-back';
    if (phase === 'rolled-back' && time >= start + 220) { committed = pending; if (savedAt === null) savedAt = time; pending = null; phase = 'idle'; }
  };
  const read = async () => {
    if (phase === 'optimistic') return { value: pending, disabled: false, label: optionLabel(pending) };
    if (phase === 'rolled-back') return { value: previous, disabled: true, label: optionLabel(previous) };
    return { value: committed, disabled: false, label: optionLabel(committed) };
  };
  const pressKey = async (name) => {
    presses.push({ name, at: time, committed });
    if (phase !== 'idle') return;
    previous = committed; pending = arrowStep(committed, name); start = time; phase = 'optimistic';
  };
  const result = await selectNativeOption({ selector: 'effort', wanted: 'medium', options: EFFORT_OPTIONS, pressKey, read, timeoutMs: 5000, intervalMs: 50, now: () => time, sleep });
  assert.deepEqual(result, { value: 'medium', label: 'Medium' });
  assert.deepEqual(presses.map((p) => p.name), ['ArrowDown', 'ArrowDown']);
  assert.equal(presses[1].committed, 'low');
  assert.ok(presses[1].at >= savedAt, `second key at ${presses[1].at} ms was sent before the first save committed at ${savedAt} ms`);
});

// Real TaskRunner save sets busy/disabled on the focused select; Chrome then blurs it. The
// re-enabled select shows the committed intermediate value, but a raw ArrowDown without
// focusing it again is dispatched to <body>. Every step must re-focus the actual control.
test('controlled select refocuses after a disabling save before sending the next real key', async () => {
  let time = 0, value = '', disabled = false, focused = true, pending = null, saveDue = Infinity;
  const presses = [], dropped = [];
  let focusCalls = 0;
  const sleep = async (ms) => {
    time += ms;
    if (pending !== null && time >= saveDue) { value = pending; pending = null; disabled = false; }
  };
  const read = async () => ({ value, label: optionLabel(value), disabled });
  const focus = async () => {
    focusCalls += 1;
    if (disabled) return { focused: false, disabled: true };
    focused = true;
    return { focused: true, disabled: false };
  };
  const pressKey = async (name) => {
    presses.push({ name, at: time, value, focused });
    if (!focused || disabled || pending !== null) { dropped.push(name); return; }
    focused = false; // disabling the focused select blurs it; re-enabling does not restore focus
    pending = arrowStep(value, name); disabled = true; saveDue = time + 140;
  };
  const result = await selectNativeOption({ selector: 'effort', wanted: 'medium', options: EFFORT_OPTIONS, pressKey, read, focus, timeoutMs: 5000, intervalMs: 50, now: () => time, sleep });
  assert.deepEqual(result, { value: 'medium', label: 'Medium' });
  assert.deepEqual(presses, [{ name: 'ArrowDown', at: 0, value: '', focused: true }, { name: 'ArrowDown', at: 200, value: 'low', focused: true }]);
  assert.deepEqual(dropped, []);
  assert.equal(focusCalls, 2, 'the native control is refocused before each arrow');
});
