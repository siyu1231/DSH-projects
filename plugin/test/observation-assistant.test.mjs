import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
let client
const states = [], timers = [], editors = []
const noop = () => null
const fakeReact = {
  Fragment: Symbol('Fragment'),
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: initial => {
    const box = { value: typeof initial === 'function' ? initial() : initial }
    states.push(box)
    return [box.value, value => { box.value = value }]
  },
}
const fakeReactModule = new Proxy(fakeReact, { get: (target, key) => key in target ? target[key] : noop })
const window = {
  __ModuleLoader__: { load(definition) { client = definition.factory(name => name === 'react' ? fakeReactModule : {}) } },
  getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
}
const document = {
  body: {},
  querySelectorAll: selector => selector === '[contenteditable="true"]' ? [...editors] : [],
  createRange: () => ({ selectNodeContents() {}, collapse() {} }),
  execCommand: (command, ui, value) => { active.textContent += value; return true },
}
let active = null
runInNewContext(source, { window, document, setTimeout: fn => { timers.push(fn); return timers.length } })

function editor(visible = true) {
  const node = {
    textContent: '', focused: false,
    querySelector: () => null,
    getClientRects: () => visible ? [{}] : [],
    focus() { this.focused = true;active = this },
  }
  node.parentElement = { querySelector: selector => selector === '[contenteditable="true"]' ? node : null }
  return node
}
function reset(...visibleEditors) {
  states.length = 0; timers.length = 0; editors.length = 0; active = null
  editors.push(...visibleEditors)
}
function clickAskMira(props, currentTarget) {
  const button = client.AskMira(props).children[0]
  button.props.onClick({ currentTarget })
}
const MISSING = '没找到个人助理的输入框，先打开个人助理的对话'

test('asks from the modal close it first, then fill the composer that is back in reach', () => {
  const composer = editor(true)
  reset(composer)
  let dismissed = 0
  clickAskMira({ text: '帮我接入并配置活动采集设备：', dismiss: () => { dismissed++ } })
  assert.equal(dismissed, 1, 'the dialog closes before the composer is touched')
  assert.equal(composer.textContent, '', 'nothing is typed while the composer is still inert')
  assert.equal(timers.length, 1)
  timers.shift()()
  assert.equal(composer.textContent, '帮我接入并配置活动采集设备：')
  assert.equal(composer.focused, true)
  assert.equal(states.at(-1).value, null)
})

test('asks from the modal keep it open when no composer is on screen', () => {
  reset(editor(false))
  let dismissed = 0
  clickAskMira({ text: '帮我接入并配置活动采集设备：', dismiss: () => { dismissed++ } })
  assert.equal(dismissed, 0)
  assert.equal(timers.length, 0)
  assert.equal(states.at(-1).value, MISSING)
})

test('the existing in-conversation button fills the composer beside it at once', () => {
  const composer = editor(true)
  composer.textContent = '已有内容'
  reset(composer)
  const area = { querySelector: selector => selector === '[contenteditable="true"]' ? composer : null }
  const button = { querySelector: () => null, parentElement: area }
  clickAskMira({ text: '把飞书主动提醒改成：' }, button)
  assert.equal(composer.textContent, '已有内容 把飞书主动提醒改成：')
  assert.equal(timers.length, 0)
})

test('活动与设备 dialog carries the assistant button in both tabs and sits in the mp4 token scope', () => {
  const start = source.indexOf('function ObservationWorkspace('), end = source.indexOf('const connectorStateLabel', start)
  assert.ok(start > 0 && end > start)
  const workspace = source.slice(start, end)
  assert.match(workspace, /h\("div", \{ className: "mp4-setup mp-observation-foot" \}, h\(AskMira, \{ text: "帮我接入并配置活动采集设备：", dismiss: onClose \}\)\)\);/)
  assert.match(source, /\.mp-observation-dialog,\.mp4-frame,/)
  assert.match(source, /\.mp-observation-foot\{flex:none;padding:12px 24px;border-top:\.5px solid var\(--hair\)\}/)
  assert.match(source, /\.mp-observation-foot\{padding:12px 16px\}/)
})
