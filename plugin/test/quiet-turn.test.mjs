import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

let client
runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } },
})

test('a woken project turn keeps assistant prose when DSH marks it with its CSS-module hash', () => {
  const rule = client.quietTurnRule('3', { keepTrigger: false, unlessText: true })
  assert.match(rule, /^\[data-chat-flow\]:has\(\[data-mp4-quiet="3"\]\)/)
  assert.match(rule, /\[data-chat-turn="3"\]\[data-chat-flow-kind="assistant-step"\] \[class\*="_markdown"\]:not\(\[data-variant="think"\] \*\)/, 'assistant markdown is spoken, but thinking markdown is not')
  assert.match(rule, /:not\(:has\(\[data-chat-turn="3"\] \.mp4-posted\)\)/, 'posted replies still keep the turn')
  assert.match(rule, /\[data-chat-turn="3"\]\{display:none\}$/)
  const substring = rule.match(/\[class\*="([^"]+)"\]/)[1]
  const spoken = (className, inThink = false) => !inThink && className.includes(substring)
  assert.equal(spoken('G5Nw3G_markdown'), true, 'DSH 0.3 CSS-module class carries assistant prose')
  assert.equal(spoken('_markdown_abc_1'), true, 'older underscore class still counts')
  assert.equal(spoken('G5Nw3G_markdown', true), false, 'thinking markdown alone is not an answer')
  assert.equal(spoken('G5Nw3G_think'), false, 'a turn with no answer text stays quiet')
})

test('a silent turn hides without waiting for markdown, and a kept trigger still hides the rest', () => {
  const silent = client.quietTurnRule('4', { keepTrigger: false })
  assert.doesNotMatch(silent, /class\*=/)
  assert.match(silent, /\[data-chat-turn="4"\]\{display:none\}$/)
  const recap = client.quietTurnRule('5', { keepTrigger: true })
  assert.match(recap, /\[data-chat-turn="5"\]:not\(\[data-chat-flow-kind="turn-trigger"\]\)\{display:none\}$/)
  assert.equal(client.quietTurnRule('', { unlessText: true }), '')
})
