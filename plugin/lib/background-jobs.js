// Background side calls and the job ledger (ticket #11).
//
// Every background worker talks to the model through DSH 0.3's real LLM contract: prepareCall once, stream the answer
// once, assemble the chunks with BlockAssembler. Adapter or dispatch failures arrive as an in-stream finish error/aborted,
// never as a throw, so they are turned into ordinary errors here. A job runs inside its own abort signal (cancelled by
// the owner or by a timeout) without touching any foreground session. Every run is recorded in the hub log before it
// starts and again when it settles, so the record survives a full Web restart; a run still marked running from a
// previous process is reported as interrupted.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { createUserMessage, BlockAssembler } from '@deepseek-ai/dsh-llm'
import { HUB_ID } from './hub.js'

/** The background jobs the owner may trigger by name. */
export const BACKGROUND_KINDS = ['autoMemory', 'dream', 'nextSteps', 'boardDigest', 'threadProgress', 'projectIcons', 'assistantLook', 'followups']
export const BACKGROUND_LABELS = { autoMemory: '自动记忆', dream: '梦境日记', nextSteps: '下一步建议', boardDigest: '待决定摘要', threadProgress: '任务进展摘要', projectIcons: '项目图标', assistantLook: '助理外观', followups: '未回复跟进' }

const jobs = new AsyncLocalStorage()
/** The AbortSignal of the background job the current async call belongs to, when there is one. */
export const currentBackgroundSignal = () => jobs.getStore()?.signal

export class BackgroundCallError extends Error {
  constructor(message, code) { super(message); this.name = 'BackgroundCallError'; this.code = code }
}
const cancelled = (message = '后台调用已取消') => new BackgroundCallError(message, 'BACKGROUND_CANCELLED')
export const isBackgroundCancel = error => error?.code === 'BACKGROUND_CANCELLED' || error?.name === 'AbortError'

/**
 * One tool-less side call over DSH 0.3's LLM contract. `signal` (the job's abort signal, found through
 * AsyncLocalStorage) and the per-call timeout are combined; prepareCall and stream both receive it. A call that is
 * aborted, times out, finishes in-stream as error/aborted, or has no model ready always rejects with a
 * BackgroundCallError carrying a stable code (BACKGROUND_CANCELLED / MODEL_TIMEOUT / MODEL_FAILED / MODEL_NOT_READY).
 */
export function createSideCall({ kind, maxTokens = 4000, timeoutMs = 120_000, getLlm, getModel, pinned = null, logger }) {
  return async ({ system, input, signal: ownSignal } = {}) => {
    const llm = getLlm(), route = pinned ?? getModel()
    if (!llm || !route?.provider) throw new BackgroundCallError('DSH 默认模型尚未就绪', 'MODEL_NOT_READY')
    const jobSignal = currentBackgroundSignal() ?? ownSignal ?? undefined
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = jobSignal ? AbortSignal.any([timeout, jobSignal]) : timeout
    const aborted = () => Boolean(jobSignal?.aborted || ownSignal?.aborted)
    const timedOut = () => new BackgroundCallError('后台模型调用超时', 'MODEL_TIMEOUT')
    try {
      if (aborted()) throw cancelled()
      const call = await llm.prepareCall({ provider: route.provider, model: route.model, maxTokens }, signal,
        (controls, model) => { const effort = model.reasoning?.efforts?.[0]?.id; return effort === undefined ? controls : { ...controls, reasoningEffort: effort } })
      if (aborted()) throw cancelled()
      const assembler = new BlockAssembler()
      const messages = [createUserMessage({ content: [{ type: 'text', text: input }], source: { kind } })]
      for await (const chunk of call.stream({ ...call.config, messages, system, signal })) assembler.push(chunk)
      if (['error', 'aborted'].includes(assembler.finish?.kind)) {
        const failure = assembler.finish.failure?.message
        if (aborted()) throw cancelled(failure || '后台调用已取消')
        if (timeout.aborted) throw timedOut()
        if (assembler.finish.kind === 'aborted') throw cancelled(failure || '后台模型调用被中止')
        throw new BackgroundCallError(failure || '模型调用失败', 'MODEL_FAILED')
      }
      if (aborted()) throw cancelled()
      return assembler.blocks().filter(b => b.type === 'text').map(b => b.text).join('')
    } catch (error) {
      if (error instanceof BackgroundCallError) throw error
      if (aborted()) throw error instanceof BackgroundCallError ? error : cancelled()
      if (timeout.aborted) throw timedOut()
      if (isBackgroundCancel(error)) throw cancelled()
      throw new BackgroundCallError(String(error?.message ?? error) || '模型调用失败', 'MODEL_FAILED')
    }
  }
}

const clipError = error => String(error?.message ?? error ?? '未知错误').replace(/\s+/g, ' ').trim().slice(0, 400) || '未知错误'
const KINDS = new Set(BACKGROUND_KINDS)
const resultOf = value => {
  if (value === undefined || value === null) return null
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return null
    return text.length > 4000 ? { clipped: text.slice(0, 4000) } : JSON.parse(text)
  } catch { return { text: String(value).slice(0, 400) } }
}
const inputOf = value => {
  if (value === undefined || value === null) return null
  try {
    const text = JSON.stringify(value)
    return text === undefined ? null : text.length > 2000 ? { clipped: text.slice(0, 2000) } : JSON.parse(text)
  } catch { return null }
}

/**
 * The background job ledger: persisted as `background.job` events in the hub log. `run` appends a running record and
 * returns it at once; the work settles asynchronously and appends the final record (succeeded / failed / cancelled /
 * timeout). `cancel` aborts the job's signal and resolves with the final record. `list` / `get` fold the log and
 * report a running record from an earlier process as interrupted.
 */
export class BackgroundJobs {
  constructor({ hubStore, workers, now = Date.now, timeoutMs = 120_000, logger }) {
    this.hubStore = hubStore; this.workers = workers ?? {}; this.now = now; this.timeoutMs = timeoutMs; this.logger = logger
    this.running = new Map()
  }
  get hub() { return this.hubStore.get(HUB_ID) }
  ledger() {
    const out = new Map()
    for (const e of this.hub?.events ?? []) if (e.type === 'background.job' && e.job?.id) out.set(e.job.id, e.job)
    return out
  }
  #shape(job) {
    if (job.status !== 'running' || this.running.has(job.id)) return { ...job }
    return { ...job, status: 'interrupted', finishedAt: null, error: job.error ?? '上次进程退出时作业没有完成' }
  }
  list() {
    return [...this.ledger().values()].map(job => this.#shape(job)).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
  }
  get(jobId) { const job = this.ledger().get(jobId); return job ? this.#shape(job) : null }

  run(kind, { input = null, trigger = 'owner' } = {}) {
    if (!KINDS.has(kind) || typeof this.workers[kind] !== 'function') throw new BackgroundCallError(`未知的后台作业：${String(kind)}`, 'UNKNOWN_BACKGROUND_KIND')
    const record = { id: `bg_${randomUUID().replace(/-/g, '').slice(0, 12)}`, kind, status: 'running', trigger: trigger === 'owner' ? 'owner' : 'system', startedAt: this.now(), finishedAt: null, input: inputOf(input), result: null, error: null }
    this.hubStore.append(HUB_ID, { type: 'background.job', job: record })
    const entry = { record, controller: new AbortController(), timedOut: false, timer: null, done: null, final: null }
    this.running.set(record.id, entry)
    entry.timer = setTimeout(() => { entry.timedOut = true; entry.controller.abort() }, this.timeoutMs)
    entry.timer.unref?.()
    entry.done = this.#execute(entry, input)
    entry.done.catch(() => {})
    return { ...record }
  }

  async #execute(entry, input) {
    const { record, controller } = entry
    let final
    try {
      const result = await jobs.run({ signal: controller.signal, jobId: record.id }, () => this.workers[record.kind]({ input: input ?? null, signal: controller.signal }))
      if (entry.timedOut) final = { ...record, status: 'timeout', finishedAt: this.now(), result: null, error: '后台作业超时，已停止' }
      else if (controller.signal.aborted) final = { ...record, status: 'cancelled', finishedAt: this.now(), result: null, error: '作业已取消' }
      else final = { ...record, status: 'succeeded', finishedAt: this.now(), result: resultOf(result), error: null }
    } catch (error) {
      if (entry.timedOut) final = { ...record, status: 'timeout', finishedAt: this.now(), result: null, error: '后台作业超时，已停止' }
      else if (controller.signal.aborted || isBackgroundCancel(error)) final = { ...record, status: 'cancelled', finishedAt: this.now(), result: null, error: /取消/.test(String(error?.message ?? '')) ? clipError(error) : '作业已取消' }
      else final = { ...record, status: 'failed', finishedAt: this.now(), result: null, error: clipError(error) }
    } finally { clearTimeout(entry.timer) }
    try { this.hubStore.append(HUB_ID, { type: 'background.job', job: final }) }
    catch (error) { this.logger?.warn?.('mira-projects: background job record not written', error) }
    entry.final = final
    this.running.delete(record.id)
    return final
  }

  /** Resolves with the settled record of a job (or its stored record when it is not running here). */
  async wait(jobId) {
    const entry = this.running.get(jobId)
    if (entry) return await entry.done
    return this.get(jobId)
  }

  /** Stop a running job and resolve with its final record. */
  async cancel(jobId) {
    const entry = this.running.get(jobId)
    if (!entry) {
      if (!this.get(jobId)) throw new BackgroundCallError('没有这个后台作业', 'UNKNOWN_BACKGROUND_JOB')
      throw new BackgroundCallError('这个后台作业不在运行中', 'BACKGROUND_NOT_RUNNING')
    }
    entry.controller.abort()
    return await entry.done
  }
}
