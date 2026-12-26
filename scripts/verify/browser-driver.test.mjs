// Bounded handshake regression for the shared Chrome/CDP harness (Node 24 built-ins only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { connectCdpSocket } from './lib/browser-driver.mjs';

class FakeSocket extends EventTarget {
  constructor() { super(); this.closeCalls = 0; }
  close() { this.closeCalls += 1; }
  emit(type) { this.dispatchEvent(new Event(type)); }
}

const URL = 'ws://127.0.0.1:4045/devtools/browser/test';
function fakeClock() { let time = 0; return { now: () => time, sleep: async (ms) => { time += ms; }, elapsed: () => time }; }

test('initial CDP handshake retries the same URL and closes the failed socket', async () => {
  const clock = fakeClock();
  const sockets = [];
  const ws = await connectCdpSocket(URL, {
    now: clock.now, sleep: clock.sleep,
    createSocket(url) {
      assert.equal(url, URL);
      const socket = new FakeSocket();
      sockets.push(socket);
      queueMicrotask(() => socket.emit(sockets.length === 1 ? 'error' : 'open'));
      return socket;
    },
  });
  assert.equal(sockets.length, 2);
  assert.equal(ws, sockets[1]);
  assert.equal(sockets[0].closeCalls, 1);
  assert.equal(sockets[1].closeCalls, 0);
  assert.ok(clock.elapsed() <= 30000);
});

test('a handshake that never opens fails in bounded time and does not retry after opening', async () => {
  const clock = fakeClock();
  const sockets = [];
  const timeoutMs = 250;
  await assert.rejects(connectCdpSocket(URL, {
    timeoutMs, now: clock.now, sleep: clock.sleep,
    createSocket() {
      const socket = new FakeSocket();
      sockets.push(socket);
      queueMicrotask(() => socket.emit('error'));
      return socket;
    },
  }), /browser CDP WebSocket did not open/);
  assert.ok(sockets.length > 1);
  assert.ok(sockets.length <= Math.ceil(timeoutMs / 100) + 1);
  assert.ok(clock.elapsed() >= timeoutMs);
  assert.ok(clock.elapsed() < timeoutMs + 101);
  assert.ok(sockets.every((socket) => socket.closeCalls === 1));

  const afterOpen = [];
  const opened = await connectCdpSocket(URL, {
    createSocket() {
      const socket = new FakeSocket(); afterOpen.push(socket);
      queueMicrotask(() => socket.emit('open'));
      return socket;
    },
  });
  opened.emit('error');
  await Promise.resolve();
  assert.equal(afterOpen.length, 1);
  assert.equal(opened.closeCalls, 0);
});
