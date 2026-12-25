import test from 'node:test'
import assert from 'node:assert/strict'
import { registerRoutes, ACTION_PATH } from '../lib/http.js'

// The browser reports owner activity on pointer/key presses even when the optional computers service is off.
test('owner activity heartbeat is a silent no-op without the optional computers service', async (t) => {
  const routes = new Map()
  const dispose = registerRoutes({ connection: { fetch: { register(route) { routes.set(route.path, route); return () => {} } } } }, { store: { rev: 0, onChange: () => () => {} }, driver: {}, actions: {} })
  t.after(dispose)
  const response = await routes.get(ACTION_PATH).fetch(new Request('http://localhost' + ACTION_PATH, { method: 'POST', body: JSON.stringify({ op: 'ownerHere', platform: 'win32' }) }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: false })
})
