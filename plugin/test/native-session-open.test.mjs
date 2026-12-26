import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

function loadClient(wait = setTimeout) {
  let client
  runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } },
    setTimeout: wait, clearTimeout,
  })
  return client
}
const client = loadClient()

// A server-created agent can answer openChat before the browser's native session list
// receives its session-added frame. The native workspace correctly rejects that unknown ID;
// the project opener must wait for the list (refreshing it if needed) instead of falling back.
test('opening a freshly created native session waits until the browser list knows its id', async () => {
  let known = false
  let refreshes = 0
  const opened = []
  const sessions = {
    list: { getSnapshot: () => ({ byId: known ? { 'session-new': {} } : {} }) },
    async refresh() { refreshes += 1; await Promise.resolve(); known = true },
  }
  const workspace = {
    openSession(id) {
      opened.push({ id, known })
      if (!known) throw new Error('sessions.retain: unknown session ' + id)
    },
  }
  await client.openNativeSession(workspace, sessions, 'session-new')
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [
    { id: 'session-new', known: false },
    { id: 'session-new', known: true },
  ])
  assert.equal(refreshes, 1)
})

test('a native open error for an already listed session is not retried or hidden', async () => {
  let refreshes = 0
  const sessions = {
    list: { getSnapshot: () => ({ byId: { 'session-old': {} } }) },
    async refresh() { refreshes += 1 },
  }
  const failure = new Error('native workspace rejected a listed session')
  const workspace = { openSession() { throw failure } }
  await assert.rejects(client.openNativeSession(workspace, sessions, 'session-old'), error => error === failure)
  assert.equal(refreshes, 0)
})

// The wait/retry is only for the native unknown-id race, never a blanket retry of an
// unlisted session error such as a disposed controller or a broken workspace.
test('a non-race open error is rethrown immediately even while the id is not listed', async () => {
  let refreshes = 0
  const sessions = { list: { getSnapshot: () => ({ byId: {} }) }, async refresh() { refreshes += 1 } }
  const failure = new Error('Session Controller is disposed')
  const workspace = { openSession() { throw failure } }
  await assert.rejects(client.openNativeSession(workspace, sessions, 'session-new'), error => error === failure)
  assert.equal(refreshes, 0)
})

test('a disposed or aborted workspace stops waiting for a missing native session', async () => {
  let refreshes = 0
  const stopped = new Error('workspace disposed during open')
  const signal = { aborted: false, reason: stopped }
  const sessions = { list: { getSnapshot: () => ({ byId: {} }) }, async refresh() { refreshes += 1; signal.aborted = true } }
  const unknown = new Error('sessions.retain: unknown session session-new')
  const workspace = { lifetime: { signal }, openSession() { throw unknown } }
  await assert.rejects(client.openNativeSession(workspace, sessions, 'session-new'), error => error === stopped)
  assert.equal(refreshes, 1)
})

test('waiting for an id that never reaches the native list is bounded and surfaces the original error', async () => {
  const fast = loadClient(fn => queueMicrotask(fn))
  let opens = 0
  let refreshes = 0
  const unknown = new Error('sessions.retain: unknown session session-missing')
  const sessions = { list: { getSnapshot: () => ({ byId: {} }) }, async refresh() { refreshes += 1 } }
  const workspace = { openSession() { opens += 1; throw unknown } }
  await assert.rejects(fast.openNativeSession(workspace, sessions, 'session-missing'), error => error === unknown)
  assert.equal(opens, 200)
  assert.equal(refreshes, 50)
})
