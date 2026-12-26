import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ProjectStore, COORDINATOR } from "../lib/store.js"
import { Actions } from "../lib/actions.js"

let client
const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8")
runInNewContext(source, { window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } } })
const plain = x => JSON.parse(JSON.stringify(x))

function setup(t, members) {
  const root = mkdtempSync(join(tmpdir(), "mira-owner-tasks-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new ProjectStore(root, { warn() {} }); store.load()
  store.append("p1", { type: "project.created", name: "P", instructions: "", nonce: "n1", members: members ?? [{ id: "owner", kind: "human", name: "我" }, { id: COORDINATOR, kind: "assistant", role: "coordinator", name: "项目助理" }] })
  const delivered = []
  const actions = new Actions(store, { deliver(event) { delivered.push(event) }, status: () => "idle", childrenOf: () => [], memberModel: () => null })
  return { root, store, actions, delivered }
}

test("the owner opens a task from the web UI: it is recorded as theirs, starts working, gets the project executor, and wakes nobody", t => {
  const { root, store, actions, delivered } = setup(t)
  const made = actions.ownerOpenThread({ projectId: "p1", title: "  画\n首页  ", brief: "  先出两版草稿  ", priority: "P1" })
  assert.equal(made.assigneeName, "执行者")
  const project = store.get("p1")
  const thread = project.threads.get(made.threadId)
  assert.equal(thread.title, "画 首页")
  assert.equal(thread.brief, "先出两版草稿")
  assert.equal(thread.priority, "P1")
  assert.equal(thread.state, "working")
  assert.equal(thread.assignee, made.assignee)
  assert.deepEqual(thread.openedBy, { kind: "human", id: "owner" })
  assert.equal(delivered.length, 0, "opening a task by hand never wakes an assistant worker")
  assert.equal(project.messages.size, 0, "no chat card is posted for an owner-made task")
  assert.ok(project.members.some(m => m.id === made.assignee && m.role === "worker"))
  const again = new ProjectStore(root, { warn() {} }); again.load()
  assert.equal(again.get("p1").threads.get(made.threadId).title, "画 首页")
})

test("a task opened by the owner can name an active worker member and refuses blanks, overlong text, bad priority and non-workers", t => {
  const { store, actions } = setup(t, [
    { id: "owner", kind: "human", name: "我" },
    { id: COORDINATOR, kind: "assistant", role: "coordinator", name: "项目助理", active: true },
    { id: "a_review", kind: "assistant", role: "worker", name: "评审员", persona: "", active: true },
    { id: "a_gone", kind: "assistant", role: "worker", name: "离职者", persona: "", active: false },
  ])
  const made = actions.ownerOpenThread({ projectId: "p1", title: "评审接口", assignee: "评审员", priority: "P0" })
  const project = store.get("p1")
  assert.equal(project.threads.get(made.threadId).assignee, "a_review")
  assert.equal(project.threads.get(made.threadId).brief, "")
  assert.throws(() => actions.ownerOpenThread({ projectId: "p1", title: "   " }), /任务名/)
  assert.throws(() => actions.ownerOpenThread({ projectId: "p1", title: "x".repeat(81) }), /任务名/)
  assert.throws(() => actions.ownerOpenThread({ projectId: "p1", title: "任务", brief: "x".repeat(20001) }), /任务说明/)
  assert.throws(() => actions.ownerOpenThread({ projectId: "p1", title: "任务", priority: "P9" }), /P0 到 P3/)
  assert.throws(() => actions.ownerOpenThread({ projectId: "p1", title: "任务", assignee: "项目助理" }), /执行者成员/)
  assert.throws(() => actions.ownerOpenThread({ projectId: "p1", title: "任务", assignee: "离职者" }), /执行者成员/)
})

test("the owner edits title, description, status, priority and assignee on the same task; the change persists and invalid values are refused", t => {
  const { root, store, actions } = setup(t, [
    { id: "owner", kind: "human", name: "我" },
    { id: COORDINATOR, kind: "assistant", role: "coordinator", name: "项目助理", active: true },
    { id: "a_review", kind: "assistant", role: "worker", name: "评审员", persona: "", active: true },
    { id: "a_dev", kind: "assistant", role: "worker", name: "开发员", persona: "", active: true },
  ])
  const { threadId } = actions.ownerOpenThread({ projectId: "p1", title: "旧标题", brief: "旧描述", priority: "P2", assignee: "a_review" })
  actions.ownerUpdateThread({ projectId: "p1", threadId, title: "新的\n标题", brief: "  新描述\n第二行  ", priority: "P0", state: "blocked", assignee: "开发员" })
  let thread = store.get("p1").threads.get(threadId)
  assert.equal(thread.title, "新的 标题")
  assert.equal(thread.brief, "新描述\n第二行")
  assert.equal(thread.priority, "P0")
  assert.equal(thread.state, "blocked")
  assert.equal(thread.assignee, "a_dev")
  actions.ownerUpdateThread({ projectId: "p1", threadId, state: "review_ready", priority: "P3", brief: "" })
  thread = store.get("p1").threads.get(threadId)
  assert.equal(thread.state, "review_ready")
  assert.equal(thread.priority, "P3")
  assert.equal(thread.brief, "")
  const again = new ProjectStore(root, { warn() {} }); again.load()
  const saved = again.get("p1").threads.get(threadId)
  assert.equal(saved.state, "review_ready"); assert.equal(saved.priority, "P3"); assert.equal(saved.title, "新的 标题"); assert.equal(saved.assignee, "a_dev")
  assert.throws(() => actions.ownerUpdateThread({ projectId: "p1", threadId, priority: "high" }), /P0 到 P3/)
  assert.throws(() => actions.ownerUpdateThread({ projectId: "p1", threadId, brief: "x".repeat(20001) }), /任务说明/)
  assert.throws(() => actions.ownerUpdateThread({ projectId: "p1", threadId, assignee: "项目助理" }), /执行者成员/)
  assert.throws(() => actions.ownerUpdateThread({ projectId: "p1", threadId, assignee: "不存在" }), /执行者成员/)
  assert.throws(() => actions.ownerUpdateThread({ projectId: "p1", threadId, state: "nope" }), /状态无效/)
  assert.equal(store.get("p1").threads.get(threadId).priority, "P3", "refused edits leave the task untouched")
})

test("the board reads the same threads as the list: one lane per state, archived only when it holds something", () => {
  const threads = [
    { id: "w", state: "working" },
    { id: "b", state: "blocked" },
    { id: "r", state: "review_ready" },
    { id: "d", state: "done" },
    { id: "done-then-archived", state: "done", resolved: true },
    { id: "a", state: "working", resolved: true },
  ]
  const cols = plain(client.boardColumns(threads))
  assert.deepEqual(cols.map(c => [c.label, c.items.map(t => t.id)]), [
    ["进行中", ["w"]], ["等你处理", ["b"]], ["待验收", ["r"]], ["已完成", ["d", "done-then-archived"]], ["失败", []], ["已归档", ["a"]],
  ])
  assert.deepEqual(plain(client.boardColumns([])).map(c => c.key), ["working", "blocked", "review_ready", "done", "failed"])
  assert.deepEqual(plain(client.boardColumns(undefined)).map(c => c.items.length), [0, 0, 0, 0, 0], "empty lanes remain so the owner sees where tasks can go")
  assert.equal(client.boardColumn({ state: "working", resolved: true }), "archived")
  assert.equal(client.boardColumn({ state: "done", resolved: true }), "done")
})

test("an owner-made task with no progress summary shows its description in the list, and its current worker stays selectable", () => {
  assert.equal(plain(client.taskBrief({ state: "working", brief: "先出两版草稿" })).now, "先出两版草稿")
  assert.equal(plain(client.taskBrief({ state: "working", summary: "执行者的状态", brief: "说明" })).now, "执行者的状态")
  const project = { members: [
    { id: "a_now", kind: "assistant", role: "worker", name: "评审员", active: true },
    { id: "a_gone", kind: "assistant", role: "worker", name: "旧成员", active: false },
    { id: COORDINATOR, kind: "assistant", role: "coordinator", name: "项目助理", active: true },
  ] }
  assert.deepEqual(plain(client.assigneeChoices(project, "a_gone")).map(m => m.name), ["评审员", "旧成员（已移出）"])
  assert.deepEqual(plain(client.assigneeChoices(project, "a_now")).map(m => m.name), ["评审员"])
})

test("the live project UI offers the owner task creation, a full task editor, board moves and the 看板 tab", () => {
  for (const snippet of [
    'function TaskCreate({ project })', 'await act("openThread", { projectId: project.id, title: title.trim(), brief, priority, assignee: assignee || undefined })',
    '"aria-label": "新任务标题"', '"aria-label": "新任务说明"', '"aria-label": "新任务优先级"', '"aria-label": "新任务负责人"',
    'function TaskManage({ project, thread })', '"aria-label": "编辑任务"', '"aria-label": "任务标题"', '"aria-label": "任务描述"', '"aria-label": "任务状态"', '"aria-label": "任务优先级"', '"aria-label": "任务负责人"', '"保存任务"',
    'function ProjectBoard({ project, onOpen })', '"data-column": col.key', '看板改状态：', '看板改负责人：',
    'usePanelTabs("project", ["ptasks", "pboard"])', 'pboard: { label: "看板", icon: "tasks" }', 'h(ProjectBoard, { project, onOpen: openThread })',
	]) assert.ok(source.includes(snippet), snippet)
})

test("saving project settings follows the rebound project conversation so the open right-panel tabs keep showing the project", () => {
	assert.ok(source.includes('await act("configureProject", { projectId: project.id, expectedRevision: revision, name, instructions, members });'))
	assert.ok(source.includes('if (shell.workspace) await openProject(project.id);'))
	assert.ok(source.includes('else onClose();'), 'only the legacy path without a rebound conversation closes the old tab')
	assert.doesNotMatch(source, /if \(shell\.workspace\) await openProject\(project\.id\);\s*onClose\(\);/, 'a stale onClose must not reveal tabs on the pre-save session again')
})
