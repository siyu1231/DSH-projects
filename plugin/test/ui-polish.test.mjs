import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

test('an earlier turn tail that carries a task reply is never faded or collapsed', () => {
  // Every rule that hides an earlier turn tail must leave the ones holding post_message replies alone.
  const rules = [...src.matchAll(/\[data-chat-flow-kind="turn-tail"\]:has\(~ \[data-chat-flow-kind="turn-tail"\]\)[^{]*\{([^}]*)\}/g)]
  assert.ok(rules.length >= 2)
  for (const m of rules) {
    if (/opacity:0|max-height:0/.test(m[1])) assert.match(m[0], /:not\(:has\(\.mp4-turnposts\)\)/)
  }
})

test('the sidebar 最近 rows are one line, and an empty task list says how a task gets there', () => {
  assert.doesNotMatch(src, /mp-workspace-recent-meta/)
  assert.match(src, /function TasksEmpty\(\)/)
  assert.match(src, /groups\.length \+ archived\.length === 0 \? \(q\.trim\(\) \? h\(\"p\", \{ className: \"mp4-tsearch-none\" \}, `没有找到「\$\{q\.trim\(\)\}」`\) : h\(TasksEmpty\)\)/, 'a search with no match says so; an empty project shows how a task gets there')
})

test('the plugin only adds a switch between the original project sidebar and DSH native workspaces', () => {
  assert.match(src, /ctx\.slots\.register\(\{ name: "sidebar\.workspaces", priority: -10 \}, WorkspaceProjects\)/)
  assert.match(src, /ctx\.slots\.register\(\{ name: "sidebar\.footer\.action", id: "mira-workspace-switch" \}, WorkspaceSwitch\)/)
  assert.match(src, /data-mira-workspace-switch/)
  assert.match(src, /shell\.showNative\?\.\(\)/)
  assert.match(src, /inject\("sidebar\.workspaces"[\s\S]*?inject\("main"/, 'the original sidebar registration stays before the main slots')
  assert.match(src, /if \(active === HOME_ID \|\| active === PANEL_ID\) shell\.showNav\?\.\(\);/, 'Mira panels still bring the project sidebar back')
  assert.match(src, /allTasks\(snap\)\.filter\(\(\{ t \}\) => !t\.resolved\)/, 'the original recent task list is unchanged')
})

test('the dock suggestions row never shrinks vertically in the composer stack', () => {
  assert.match(src, /\.mp4-sugs\.mp4-dock-sugs\{[^}]*flex-shrink:0/)
})
