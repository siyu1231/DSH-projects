import test from 'node:test'
import assert from 'node:assert/strict'
import { Driver } from '../lib/driver.js'

function harness(options = {}) {
  const calls = []
  let touches = 0
  const ctx = { agents: { withoutInitiator: (fn) => fn() }, logger: { warn() {} } }
  const store = { touch() { touches += 1 } }
  const driver = new Driver(ctx, store, (x) => x, options)
  driver.run = async (projectId, key, slot, why) => { calls.push({ projectId, key, reason: slot.reason, why }) }
  return { driver, calls, touches: () => touches }
}

test('a wake with default configuration stays queued for the original 250 ms scheduling window', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { driver, calls, touches } = harness()
  assert.equal(driver.debounceMs, 250, 'default must keep the shipped 250 ms debounce')
  driver.schedule('p', 'w:t', 'message')
  assert.equal(driver.status('p', 'w:t'), 'queued')
  assert.equal(touches(), 1, 'scheduling one wake announces one queued state')
  t.mock.timers.tick(249)
  assert.equal(calls.length, 0, 'the wake must not run before the default window ends')
  assert.equal(driver.status('p', 'w:t'), 'queued')
  t.mock.timers.tick(1)
  assert.equal(calls.length, 1, 'the wake runs exactly when the default window ends')
  assert.equal(calls[0].projectId, 'p')
  assert.equal(calls[0].key, 'w:t')
  assert.equal(calls[0].reason, 'message')
  assert.equal(driver.status('p', 'w:t'), 'idle')
})

test('a new wake inside the window restarts the full default debounce instead of firing early', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { driver, calls } = harness()
  driver.schedule('p', 'w:t', 'message')
  t.mock.timers.tick(200)
  driver.schedule('p', 'w:t', 'relay')
  t.mock.timers.tick(249)
  assert.equal(calls.length, 0, 'the earlier timer was cleared and the restarted window has not ended')
  t.mock.timers.tick(1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].reason, 'relay')
})

test('an isolated-profile override widens the real scheduling window without changing status semantics', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { driver, calls } = harness({ debounceMs: 8000 })
  assert.equal(driver.debounceMs, 8000)
  driver.schedule('p', 'w:t', 'message')
  assert.equal(driver.status('p', 'w:t'), 'queued')
  t.mock.timers.tick(7999)
  assert.equal(calls.length, 0, 'the override keeps queued work pending for the calibrated window')
  assert.equal(driver.status('p', 'w:t'), 'queued')
  t.mock.timers.tick(1)
  assert.equal(calls.length, 1, 'the wake still runs when the override window ends')
  assert.equal(driver.status('p', 'w:t'), 'idle')
})

test('the configured debounce drives the actual Node timer, not only the reported value', async () => {
  const { driver, calls } = harness({ debounceMs: 80 })
  assert.equal(driver.debounceMs, 80)
  const ran = new Promise((resolve) => {
    driver.run = async (projectId, key, slot) => { calls.push({ projectId, key, reason: slot.reason }); resolve() }
  })
  const started = performance.now()
  driver.schedule('p', 'w:t', 'message')
  assert.equal(calls.length, 0, 'no synchronous execution without waiting')
  assert.equal(driver.status('p', 'w:t'), 'queued')
  await ran
  const elapsed = performance.now() - started
  assert.ok(elapsed >= 70, `real timer fired after ${elapsed.toFixed(1)} ms, expected the 80 ms override window`)
  assert.deepEqual(calls, [{ projectId: 'p', key: 'w:t', reason: 'message' }])
})
