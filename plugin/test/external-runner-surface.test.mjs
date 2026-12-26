import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ProjectStore, workerKey } from '../lib/store.js'
import { Driver } from '../lib/driver.js'
import { Actions } from '../lib/actions.js'
import { snapshot } from '../lib/http.js'

let client
runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } },
})

// Ticket #14: what the task screen shows after an outside runner's round: its final output, and a clear failure state.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mira-external-surface-'))
  const store = new ProjectStore(join(root, 'data'), { warn() {} })
  store.load()
  const ctx = { logger: { warn() {} }, agents: { withoutInitiator: fn => fn(), get: () => undefined }, sessions: { flush: async () => {} }, get: () => undefined }
  const driver = new Driver(ctx, store, content => ({ content }))
  driver.schedule = () => {}
  const actions = new Actions(store, driver)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { projectId } = actions.createProject({ name: '外部执行' })
  const project = store.get(projectId)
  const { threadId } = actions.openThread(project, { title: '验证接入', brief: '走一遍', assignee: '工程师' })
  return { store, driver, actions, project, projectId, threadId, key: workerKey(threadId) }
}

const threadOf = f => snapshot(f.store, f.driver, f.projectId).project.threads.find(t => t.id === f.threadId)
const resultEvent = (f, text) => f.store.append(f.projectId, { type: 'runtime.event', key: f.key, kind: 'result', text })

test("an outside runner's final output is a timeline row, unless the same words are already its posted message", t => {
  const f = fixture(t)
  resultEvent(f, '执行完毕：所有检查通过')
  let view = threadOf(f)
  assert.equal(view.timeline.some(row => row.text === '执行输出：执行完毕：所有检查通过'), true, 'result row is visible')
  assert.equal(view.timeline.some(row => row.text === '外部执行：执行完毕：所有检查通过'), false, 'never folded into the tool steps count')

  // The task's own posted message is the output: show it once, not twice.
  f.actions.assistantPost(f.project, f.key, '这是最终回答')
  resultEvent(f, '这是最终回答')
  view = threadOf(f)
  assert.equal(view.timeline.filter(row => row.text === '这是最终回答').length, 1, 'mirrored output stays a single message row')
  assert.equal(view.timeline.some(row => row.text === '执行输出：这是最终回答'), false)

  // The tool log and other runners' events keep their old meaning.
  f.store.append(f.projectId, { type: 'runtime.event', key: f.key, kind: 'tool', text: JSON.stringify({ tool: 'Bash' }) })
  f.store.append(f.projectId, { type: 'runtime.event', key: 'w:t_other', kind: 'result', text: '别的任务' })
  resultEvent(f, '   ')
  view = threadOf(f)
  assert.equal(view.timeline.some(row => row.text === '外部执行：Bash'), true)
  assert.equal(view.timeline.some(row => row.text === '执行输出：别的任务'), false)
  assert.equal(view.timeline.some(row => row.text === '执行输出：'), false, 'empty output is no row')

  resultEvent(f, '长'.repeat(450))
  view = threadOf(f)
  assert.equal(view.timeline.some(row => row.text === `执行输出：${'长'.repeat(400)}…`), true, 'long output is cut at 400 characters')
})

test('a failed outside turn reads as a failure in the banner and icon, and a retry clears it', t => {
  const f = fixture(t)
  const login = '这台机器上的 Claude Code 没登录或登录已过期。在这台机器上重新登录 Claude Code 后再试，或者在任务里把执行方式换回 DSH。'
  f.store.append(f.projectId, { type: 'session.bound', key: f.key, sessionId: 'native-1', runtime: 'claude', assignee: 'engineer', externalSessionId: 'native-1' })
  f.store.append(f.projectId, { type: 'turn.failed', key: f.key, error: login })
  const view = threadOf(f)
  assert.equal(view.runtime.provider, 'claude')
  assert.equal(view.lastTurn.failed, true)
  assert.equal(client.turnFailureNotice(view), '唤醒失败：' + login, 'the task screen carries the sign-in hint')
  assert.equal(view.experience.reason, '执行失败')
  assert.equal(client.taskStatus(view), 'failed')
  const [head, detail] = [...client.bannerOf({ id: f.projectId, files: [] }, view)]
  assert.equal(head, '执行失败')
  assert.equal(detail, '查看执行记录，确认恢复方式')
  assert.equal(view.timeline.some(row => row.tone === 'error' && row.text.includes('Claude Code 这一轮没跑起来') && row.text.includes('没登录或登录已过期')), true, 'login hint is shown on the failed turn')
  assert.equal(view.timeline.some(row => row.text.includes('可以在「执行」里换回 DeepSeek Harness')), false, 'the sign-in hint already says the way out, no duplicate advice')

  // No explicit retry button: the owner writes again and the next turn's success clears the failure.
  f.store.append(f.projectId, { type: 'turn.ended', key: f.key, silent: false, unanswered: false, failed: false })
  const retried = threadOf(f)
  assert.equal(retried.lastTurn.failed, false)
  assert.equal(client.turnFailureNotice(retried), null, 'a successful retry clears the hint')
  assert.equal(retried.experience.reason, '等待继续')
  assert.equal(client.taskStatus(retried), 'working')
  assert.equal([...client.bannerOf({ id: f.projectId, files: [] }, retried)][0], '进行中')
})

test('the failure presentation is only for outside runners; DSH tasks keep their own state', () => {
  const dsh = { state: 'working', runtime: { provider: 'dsh' }, lastTurn: { failed: true }, experience: { summary: { next: '查看执行记录，确认恢复方式' } } }
  assert.equal(client.taskStatus(dsh), 'working')
  assert.equal(client.turnFailureNotice(dsh), null, 'DSH failures keep their own presentation')
  assert.equal([...client.bannerOf({ id: 'p', files: [] }, dsh)][0], '进行中')
  const unbound = { state: 'working', lastTurn: { failed: true }, experience: { summary: { next: '查看执行记录，确认恢复方式' } } }
  assert.equal(client.taskStatus(unbound), 'working')
  // A delivered task keeps its review state even if a later outside turn failed.
  const delivered = { state: 'review_ready', runtime: { provider: 'codex' }, lastTurn: { failed: true }, experience: { summary: {} } }
  assert.equal(client.taskStatus(delivered), 'review')
  assert.equal([...client.bannerOf({ id: 'p', files: [] }, delivered)][0], '已交付，待验收')
})
