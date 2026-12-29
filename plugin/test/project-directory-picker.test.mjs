import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function load() {
  let client
  const sandbox = { window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } } }
  runInNewContext(source, sandbox)
  return { client, sandbox }
}

test('the project directory comes from DSH\'s own picker: the desktop bridge first, then uiWorkspace', async () => {
  const { client, sandbox } = load()
  const calls = []
  const workspace = { async pickDirectory() { calls.push('workspace'); return 'D:/workspace' } }

  sandbox.__DSH_DIRECTORY_PICKER__ = { async pick() { calls.push('desktop'); return 'D:/picked' } }
  assert.equal(await client.pickProjectDirectory(workspace), 'D:/picked')
  assert.deepEqual(calls, ['desktop'])

  delete sandbox.__DSH_DIRECTORY_PICKER__
  calls.length = 0
  assert.equal(await client.pickProjectDirectory(workspace), 'D:/workspace')
  assert.deepEqual(calls, ['workspace'])
})

test('the create-project form no longer asks for a typed path', () => {
  assert.doesNotMatch(source, /setCwd\(e\.target\.value\)/)
  assert.match(source, /pickProjectDirectory\(shell\.workspace\)/)
})

test('the directory picker stays closed until its summary trigger opens a modal dialog', () => {
  assert.match(source, /const \[open, setOpen\] = useState\(false\)/)
  assert.match(source, /"aria-haspopup": "dialog", "aria-expanded": open/)
  assert.match(source, /if \(dialog && !dialog\.open\) dialog\.showModal\(\)/)
  assert.match(source, /open \? h\("dialog", \{ ref: dialogRef, className: "mp-dir-dialog"/)
  assert.match(source, /h\("div", \{ className: "mp-dir-dialog-body" \},\s*showTabs \? tabs : null,\s*content,/)
})
