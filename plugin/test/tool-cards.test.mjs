import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// Ticket #5: the scripted list_threads call must leave a real tool card in the conversation that can be
// opened to read what the plugin tool actually returned (parsed from DSH 0.3's result block.content).
function load() {
  let client
  const cell = { open: false }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) }),
    useState: (init) => [cell.open, (v) => { cell.open = typeof v === 'function' ? v(cell.open) : v }],
  }
  runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load(definition) { client = definition.factory((name) => name === 'react' ? React : {}) } } },
  })
  return { client, cell }
}
const textOf = (v) => typeof v === 'string' ? v : Array.isArray(v) ? v.map(textOf).join('') : v && typeof v === 'object' ? textOf(v.children) : ''
const find = (v, pred) => { if (!v || typeof v !== 'object') return null; if (pred(v)) return v; for (const c of (v.children || [])) { const f = find(c, pred); if (f) return f } return null }
const RESULT = [
  '<card thread="t_1" title="实现登录页与校验（已编辑）" state="blocked" assignee="评审员" priority="1" checklist="1/3">补充手机号 &amp; 校验<decisions>等用户答「上线？」</decisions><workspace status="ready" cwd="/w" branch="b"/></card>',
  '<card thread="t_2" title="写文档" state="working" assignee="测试员" priority="2" checklist="0/1">整理 &lt;README&gt;</card>',
  '<card thread="t_3" title="空任务" state="done" assignee="测试员" priority="3" checklist="1/1"></card>',
].join('\n')

test('threadCardsFromResult reads every <card> the list_threads tool returned, and nothing else', () => {
  const { client } = load()
  const cards = client.threadCardsFromResult(RESULT)
  assert.equal(cards.length, 3)
  assert.equal(cards[0].id, 't_1')
  assert.equal(cards[0].title, '实现登录页与校验（已编辑）')
  assert.equal(cards[0].state, 'blocked')
  assert.equal(cards[0].assignee, '评审员')
  assert.equal(cards[0].checklist, '1/3')
  assert.equal(cards[0].summary, '补充手机号 & 校验')
  assert.equal(cards[0].decisions, '等用户答「上线？」')
  assert.equal(cards[1].title, '写文档')
  assert.equal(cards[1].summary, '整理 <README>')
  assert.equal(cards[2].summary, '')
  assert.deepEqual(JSON.parse(JSON.stringify(client.threadCardsFromResult('还没有线程。'))), [])
  assert.deepEqual(JSON.parse(JSON.stringify(client.threadCardsFromResult(''))), [])
})

test('a finished list_threads call renders a named tool card; opening it shows the real thread titles and summaries', () => {
  const { client, cell } = load()
  const block = { kind: 'tool-call', call: { id: 'c1', name: 'list_threads', argsRaw: '{"state":"all"}' }, content: [{ type: 'text', text: RESULT }] }
  const render = () => client.ListThreadsView({ block })
  let tree = render()
  assert.ok(tree && typeof tree === 'object', 'the view renders an element')
  assert.equal(tree.props['data-tool'], 'list_threads')
  assert.equal(tree.props['data-state'], 'ok')
  assert.match(textOf(tree), /看了任务列表/)
  assert.doesNotMatch(textOf(tree), /实现登录页/)
  const head = find(tree, (n) => n.type === 'button')
  assert.ok(head, 'the card has a disclosure button')
  assert.equal(head.props['aria-expanded'], false)
  head.props.onClick()
  assert.equal(cell.open, true)
  tree = render()
  const opened = textOf(tree)
  assert.equal(find(tree, (n) => n.type === 'button').props['aria-expanded'], true)
  assert.match(opened, /实现登录页与校验（已编辑）/)
  assert.match(opened, /补充手机号 & 校验/)
  assert.match(opened, /评审员/)
  assert.match(opened, /等你/)
  assert.match(opened, /写文档/)
  assert.match(opened, /整理 <README>/)
  assert.match(opened, /空任务/)
  assert.doesNotMatch(opened, /cwd=|workspace status|<card/)
})

test('a running list_threads call shows progress; a finished one without threads still names the tool', () => {
  const { client } = load()
  const running = client.ListThreadsView({ block: { phase: 'start', callId: 'c1', name: 'list_threads', argsRaw: '{"state":' } })
  assert.equal(running.props['data-tool'], 'list_threads')
  assert.equal(running.props['data-state'], 'running')
  assert.match(textOf(running), /正在看任务列表/)
  assert.equal(find(running, (n) => n.type === 'button'), null)
  const empty = client.ListThreadsView({ block: { kind: 'tool-call', call: { name: 'list_threads', argsRaw: '{}' }, content: [{ type: 'text', text: '还没有线程。' }] } })
  assert.equal(empty.props['data-tool'], 'list_threads')
  assert.equal(empty.props['data-state'], 'ok')
  assert.match(textOf(empty), /看了任务列表/)
  assert.equal(find(empty, (n) => n.type === 'button'), null)
})
