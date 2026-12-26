import test from 'node:test';
import assert from 'node:assert/strict';
import { openDevToolsSocket } from './lib/browser-driver.mjs';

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
