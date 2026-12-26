/**
 * Session driver: one ordinary DSH Session per (assistant, thread), woken
 * serially by a Raft-style notice.
 *
 * A wake is delivered only while nothing is running for that session key, and
 * only when the inbox holds an event newer than the last one already
 * announced, so an assistant that ignores its inbox is not woken in a loop.
 * Items read inside a woken turn are acknowledged when that turn ends; a turn
 * that crashes leaves them unread and the next wake announces them again.
 *
 * Project assistants are DSH Sessions with inboxes. A member may in turn use
 * DSH's own `subagent` tool; those children belong to the member's Session,
 * not to the project, and the driver only lists them for the card.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { COORDINATOR, MIRA, workerKey } from './store.js'
import { continuityNotice, DELIVERED, NUDGE, rolePrompt, steerText, UNANSWERED, wakeText } from './protocol.js'
import { ThreadWorkspaces } from './worktrees.js'
import { RETURN_NOTICE } from './external-runtime.js'
import { defaultFolder, folderName } from './folders.js'
import { cutNotice, placeOf } from './computers.js'

const DEBOUNCE_MS = 250
/** A change of executor goes out after a moment, so the model or computer picked right after it counts from the first round. */
const HANDOFF_MS = 5_000
const MAX_ROUNDS = 6
/** Ticket #8: how many times a failed wake gives its batch back before leaving it unread for the next schedule. */
const MAX_WAKE_RETRIES = 3
const CHILDREN_TTL_MS = 8_000
/** Ticket #6: how long a wake of an interrupted turn waits at start-up for DSH's own auto-resume to pick the session up. */
const ADOPT_WAIT_MS = 15_000
/** What happens inside tasks reaches the project assistant once things go quiet, and at the latest after this long. */
const DIGEST_QUIET_MS = 10 * 60_000
const DIGEST_MAX_MS = 30 * 60_000

export { defaultFolder, folderName }

export class Driver {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context with agents and sessions.
   * @param {import('./store.js').ProjectStore} store
   * @param {(content: object[]) => object} makeMessage - builds a UserMessage for followup.
   */
  constructor(ctx, store, makeMessage, text = {}) {
    this.ctx = ctx
    /** Prompt builders; the hub driver passes its own (see hub.js). */
    this.text = { rolePrompt, wakeText, continuityNotice, steerText, nudge: NUDGE, unanswered: UNANSWERED, delivered: DELIVERED, ...text }
    this.store = store
    this.workspaces = new ThreadWorkspaces(store)
    this.makeMessage = makeMessage
    this.controller = undefined
    this.slots = new Map()
    /** agent id → active woken turn */
    this.turns = new Map()
    this.scoped = new WeakSet()
    this.watched = new WeakSet()
    this.stopped = false
    /** parent session id → { at, rows, pending } */
    this.children = new Map()
    /** session id → { provider, model } the session last sent a request with */
    this.models = new Map()
    /** Ticket #6: sessions that answered in a turn whose wake this process has not adopted yet (DSH auto-resume after a restart). */
    this.replies = new Set()
    /** agent id → the last agent/error message; DSH's loop swallows a failed turn, so whenIdle alone cannot tell us. */
    this.errors = new Map()
    this.installModelSelection = text.installModelSelection
    this.handoffMs = text.handoffMs ?? HANDOFF_MS
    /** How long a pending wake stays visible as queued; the isolated verification profile widens this window to observe the real UI. */
    this.debounceMs = text.debounceMs ?? DEBOUNCE_MS
    /** Replacement sessions whose first wake still has to carry the continuity notice. */
    this.pendingContinuity = new Set()
    /** project id + inbox key → the one in-flight creation/resume, shared by opening a conversation and its wakes. */
    this.opening = new Map()
    /** project id → the digest waiting to wake the project assistant: { first, timer } */
    this.digests = new Map()
    this.digestQuietMs = text.digestQuietMs ?? DIGEST_QUIET_MS
    this.digestMaxMs = text.digestMaxMs ?? DIGEST_MAX_MS
    /** Ticket #8: DSH message id → the owner message that steer became: { projectId, key, messageId, seq, sessionId } */
    this.pendingSteers = new Map()
  }

  setController(controller) {
    this.controller = controller
    if (controller !== undefined) this.recover()
  }

  stop() {
    this.stopped = true
    for (const slot of this.slots.values()) clearTimeout(slot.timer)
    for (const digest of this.digests.values()) clearTimeout(digest.timer)
  }

  /**
   * A task replied, or the owner spoke inside a task: the project assistant hears of it as one digest, after the task has
   * been quiet for a while (and at most DIGEST_MAX_MS after the first item), not once per message. A wake for any other
   * reason before then reads the same items.
   */
  digestSoon(projectId) {
    if (this.stopped) return
    const digest = this.digests.get(projectId) ?? { first: Date.now(), timer: null }
    clearTimeout(digest.timer)
    const wait = Math.max(0, Math.min(this.digestQuietMs, digest.first + this.digestMaxMs - Date.now()))
    digest.timer = setTimeout(() => {
      this.digests.delete(projectId)
      const project = this.store.projects?.get(projectId)
      if (project && !project.hub && this.store.unread(project, COORDINATOR).some(e => e.digest === true)) this.schedule(projectId, COORDINATOR, 'digest')
    }, wait)
    digest.timer.unref?.()
    this.digests.set(projectId, digest)
  }

  /** Runtime status per session key for the UI: running, queued or idle. */
  status(projectId, key) {
    const slot = this.slots.get(`${projectId}|${key}`)
    const project = this.store.projects?.get?.(projectId)
    const binding = project?.sessions?.get?.(key)
    // Ticket #6: a wake held at start-up until the interrupted session settles is queued work, not an executing round.
    if (slot?.running && slot?.waiting) return 'queued'
    // DSH can resume a parent on a subagent completion without a Driver wake.
    if (slot?.running || (binding && this.ctx.agents?.get?.(binding.sessionId)?.status === 'running')) return 'running'
    if (slot && slot.timer !== null) return 'queued'
    // Ticket #6: before the first timer fires after a restart, a batch that was in flight (or still unread) is queued.
    if (!project?.hub && key.startsWith('w:') && project?.inflight?.has?.(key)) return 'queued'
    return 'idle'
  }

  /** Re-announce unread inbox items and take up in-flight turns after a Host restart (at-least-once). */
  recover() {
    for (const project of this.store.projects.values()) {
      const keys = new Set()
      for (const event of project.events) for (const key of event.to ?? []) keys.add(key)
      for (const key of project.inflight?.keys?.() ?? []) keys.add(key)
      // A task's reply only ever reaches the project assistant as a digest (events to: []), so its pending wake has no
      // key in any event.to: keep it when the digest timer was in memory at the stop.
      if (!project.hub && this.store.unread(project, COORDINATOR).some(e => e.digest === true)) keys.add(COORDINATOR)
      for (const key of keys) {
        if (project.inflight?.has?.(key) || this.store.unread(project, key).length > 0) this.schedule(project.id, key, 'recover')
      }
    }
  }

  schedule(projectId, key, reason) {
    if (this.stopped) return
    const id = `${projectId}|${key}`
    let slot = this.slots.get(id)
    if (slot === undefined) {
      slot = { timer: null, running: false, again: false, reason, wokenThrough: 0 }
      this.slots.set(id, slot)
    }
    slot.reason = reason
    slot.settleUntil = reason === 'handoff' ? Date.now() + this.handoffMs : 0
    if (slot.running) {
      slot.again = true
      return
    }
    clearTimeout(slot.timer)
    // A wake scheduled from inside another Agent's tool call must not inherit that Agent as its initiator.
    slot.timer = this.ctx.agents.withoutInitiator(() => setTimeout(() => {
      slot.timer = null
      this.ctx.agents.withoutInitiator(() => this.run(projectId, key, slot)).catch((error) => {
        this.ctx.logger.warn(`mira-projects: wake for ${key} failed`, error)
      })
    }, reason === 'handoff' ? this.handoffMs : this.debounceMs))
    this.store.touch()
  }

  /** The owner is still choosing (a model, a computer) for a switch that has not gone out: wait a moment longer. */
  settle(projectId, key) {
    const slot = this.slots.get(`${projectId}|${key}`)
    if (slot && slot.timer !== null && !slot.running && slot.settleUntil > Date.now()) this.schedule(projectId, key, 'handoff')
  }

  /** A computer can take work again: whatever waited for it is looked at. */
  computerReady(computerId) {
    for (const project of this.store.projects.values()) {
      if (project.hub) continue
      for (const thread of project.threads.values()) {
        const key = workerKey(thread.id)
        if (placeOf(project, key) === computerId && this.store.unread(project, key).length) this.schedule(project.id, key, 'computer')
      }
    }
  }

  /** v4: the project assistant answered in text in its own conversation, so the woken turn needs no nudge. */
  replied(sessionId) {
    const turn = this.turns.get(sessionId)
    if (turn !== undefined) {
      if (turn.replied) return
      turn.platform = true
      turn.replied = true
      // Ticket #6: a reply that arrives before the turn ends is durable, so a stop right after it does not re-announce the batch.
      if (turn.started !== false && this.store.projects?.get(turn.projectId)?.inflight?.has?.(turn.key)) {
        try { this.store.append(turn.projectId, { type: 'turn.replied', key: turn.key, sessionId }) } catch { /* the project may be gone */ }
      }
      return
    }
    if (this.replies.has(sessionId)) return
    const binding = this.store.bySession?.(sessionId)
    if (binding?.key?.startsWith('w:')) {
      this.replies.add(sessionId)
      if (this.store.projects?.get(binding.projectId)?.inflight?.has?.(binding.key)) {
        try { this.store.append(binding.projectId, { type: 'turn.replied', key: binding.key, sessionId }) } catch { /* the project may be gone */ }
      }
    }
  }

  /** Ticket #6: did this session answer while its interrupted turn was still waiting to be adopted (DSH auto-resume)? */
  wasReplied(sessionId) {
    return this.replies.has(sessionId)
  }

  /** The woken turn an Agent is running now, if the driver started it. */
  turnOf(agentId) {
    return this.turns.get(agentId)
  }

  registerScoped(agent) {
    if (this.scoped.has(agent)) return
    const binding = this.store.bySession(agent.id)
    if (binding === undefined) return
    const project = this.store.get(binding.projectId)
    const member = project.members.find(m => m.id === this.assigneeOf(project, binding.key))
    if (binding.key.startsWith('w:')) this.retitleTask(agent, project, project.threads.get(binding.key.slice(2)))
    else this.retitleMember(agent, project, member)
    if (member?.active === false) throw new Error('这位成员已移出项目')
    if (member?.modelSelection && !this.installModelSelection) throw new Error('成员模型选择服务尚未就绪')
    if (this.installModelSelection) {
      // DSH 0.3: the agent owns its selection; installModelSelection only adds the switch notice.
      // A configured task/member pick is pushed into the agent before its first wake. Absent one, the session keeps its own model.
      this.installModelSelection(agent.ctx)
      const desired = this.configuredSelection(binding.projectId, binding.key)
      if (desired) {
        try { agent.model?.select?.(desired) } catch (error) { this.ctx.logger.warn(`mira-projects: could not select the configured model for ${agent.id}`, error) }
      }
    }
    this.watchModel(agent)
    this.text.toolPolicy?.(agent)
    try {
      agent.ctx.systemPrompt.section({
        name: 'mira-projects:role',
        order: 10100,
        interpolate: false,
        // Frozen for the session so the prompt prefix stays cacheable; later changes arrive as wake text.
        text: this.text.rolePrompt(project, binding.key),
      })
      this.scoped.add(agent)
    } catch (error) {
      this.ctx.logger.warn(`mira-projects: could not add the role prompt to ${agent.id}`, error)
    }
    // Text that changes between turns (the hub's 关于你): DSH appends it as runtime context, never as the owner's message.
    if (this.text.liveContext && this.scoped.has(agent)) try {
      agent.ctx.systemPrompt.context?.({ name: 'mira-projects:live', order: 300, interpolate: false,
        text: () => { try { return this.text.liveContext(this.store.projects.get(binding.projectId) ?? project, binding.key) } catch { return '' } } })
    } catch (error) { this.ctx.logger.warn(`mira-projects: could not add the live context to ${agent.id}`, error) }
  }

  // ---------------------------------------------------------------- models

  /**
   * Owner 2026-12-01: a model picked in a conversation's own model menu (DSH writes it into the conversation as
   * model/selection, and only for such a pick) becomes that task's model, or that assistant's. The configured model
   * overrides the conversation's own pick on every request, so without this the menu showed the new model while the
   * requests kept going to the configured one. The reasoning level picked with it is kept too. Returns whether it was recorded.
   */
  adoptSessionPick(sessionId, pick) {
    if (!pick || typeof pick.provider !== 'string' || typeof pick.model !== 'string' || !pick.provider || !pick.model) return false
    const binding = this.store.bySession(sessionId)
    const project = binding === undefined ? undefined : this.store.get(binding.projectId)
    if (project === undefined) return false
    const selection = { provider: pick.provider, model: pick.model, ...(typeof pick.reasoningEffort === 'string' && pick.reasoningEffort ? { reasoningEffort: pick.reasoningEffort } : {}) }
    const same = current => current?.provider === selection.provider && current?.model === selection.model && (current?.reasoningEffort ?? null) === (selection.reasoningEffort ?? null)
    const by = { kind: 'human', id: 'owner' }
    if (binding.key.startsWith('w:')) {
      const thread = project.threads.get(binding.key.slice(2))
      if (thread === undefined || same(thread.modelSelection)) return false
      this.store.append(project.id, { type: 'thread.model', threadId: thread.id, modelSelection: selection, by, via: 'model-menu' })
      return true
    }
    const memberId = this.assigneeOf(project, binding.key)
    const member = project.members.find(m => m.id === memberId)
    if (member === undefined || same(member.modelSelection)) return false
    this.store.append(project.id, { type: 'member.model', memberId, modelSelection: selection, by, via: 'model-menu' })
    return true
  }

  /**
   * Remember which model a project session runs on, for the avatars. DSH has no
   * public `agent.model`: the routed provider/model shows on each request
   * (`agent/request` resolves to it, after model selection applies) and in the
   * session's last request header. Never throws; a miss leaves the default.
   */
  watchModel(agent) {
    if (this.watched.has(agent)) return
    this.watched.add(agent)
    const note = (route) => {
      if (route && typeof route.model === 'string' && route.model !== '') {
        const next = { provider: typeof route.provider === 'string' ? route.provider : null, model: route.model, ...(typeof route.reasoningEffort === 'string' && route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) }
        const prev = this.models.get(agent.id)
        if (prev?.model === next.model && prev?.provider === next.provider && (prev?.reasoningEffort ?? null) === (next.reasoningEffort ?? null)) return
        this.models.set(agent.id, next)
        this.store.touch()
      }
    }
    // 0.3 agent.model.current() knows the session's own (possibly persisted) selection; the header covers older agents.
    try { note(agent.model?.current?.()) } catch { /* not available on this agent */ }
    try { if (!this.models.has(agent.id)) note(agent.session?.requestHeader?.()?.config) } catch { /* no header yet */ }
    try {
      agent.ctx?.on?.('agent/status', () => this.store.touch())
      // Ticket #6: DSH's agent loop swallows a failed turn (whenIdle resolves), so remember the error for run() to record.
      agent.ctx?.on?.('agent/error', (payload) => {
        const error = payload?.error
        this.errors?.set(agent.id, String(error?.message ?? error ?? 'agent failed'))
      })
      agent.ctx?.on?.('agent/request', async (_payload, next) => {
        const resolved = await next()
        try { note(resolved) } catch { /* display only */ }
        return resolved
      }, { prepend: true })
    } catch (error) {
      this.ctx.logger.warn(`mira-projects: cannot watch the model of ${agent.id}`, error)
    }
  }

  /** The model a session last used, else DSH's current default for new agents. */
  modelOf(sessionId) {
    const seen = sessionId ? this.models.get(sessionId) : undefined
    if (seen !== undefined) return { ...seen, source: 'session' }
    // After a restart the map is empty until the first request: 0.3 keeps the session's own selection in the agent.
    try {
      const current = sessionId ? this.ctx.agents?.get?.(sessionId)?.model?.current?.() : undefined
      if (current && typeof current.model === 'string' && current.model !== '') {
        return { provider: typeof current.provider === 'string' ? current.provider : null, model: current.model, ...(typeof current.reasoningEffort === 'string' && current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}), source: 'session' }
      }
    } catch { /* not available on this profile */ }
    return this.defaultModel()
  }

  defaultModel() {
    try {
      const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.()
      if (selection && typeof selection.model === 'string' && selection.model !== '') {
        return { provider: selection.provider ?? null, model: selection.model, ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}), source: 'default' }
      }
    } catch { /* not available on this profile */ }
    return null
  }

  async modelCatalog() {
    const controller = this.ctx.get?.('modelController')
    if (typeof controller?.catalog !== 'function') throw new Error('DSH 模型列表尚未就绪')
    return controller.catalog()
  }

  /** The task's own pick wins over its member's; undefined leaves the session on its own model. */
  configuredSelection(projectId, key) {
    const now = this.store.projects.get(projectId)
    const own = key.startsWith('w:') ? now?.threads.get(key.slice(2))?.modelSelection : undefined
    const configured = own ?? now?.members.find(m => m.id === this.assigneeOf(now, key))?.modelSelection
    return configured ? { provider: configured.provider, model: configured.model, ...(typeof configured.reasoningEffort === 'string' && configured.reasoningEffort ? { reasoningEffort: configured.reasoningEffort } : {}) } : undefined
  }

  /**
   * Push a changed task model (key 'w:<thread>') or member model (key = member id) into its live sessions.
   * DSH uses the selection from the next step; a task's own pick still wins over its member's, and clearing both
   * goes back to DSH's own default selection (agent.model.select accepts any selection; there is no clear).
   */
  syncModel(projectId, key) {
    const project = this.store.get(projectId)
    if (project === undefined) return
    for (const [bindingKey, binding] of project.sessions) {
      if (bindingKey !== key && this.assigneeOf(project, bindingKey) !== key) continue
      const agent = this.ctx.agents?.get?.(binding.sessionId)
      const fallback = this.defaultModel()
      const desired = this.configuredSelection(projectId, bindingKey)
        ?? (fallback ? { provider: fallback.provider, model: fallback.model, ...(fallback.reasoningEffort ? { reasoningEffort: fallback.reasoningEffort } : {}) } : undefined)
      if (agent !== undefined && desired) {
        try { agent.model?.select?.(desired) } catch (error) { this.ctx.logger.warn(`mira-projects: could not switch the model of ${agent.id}`, error) }
      }
    }
  }

  /** A member's model: the newest of its sessions that has one, else the default. */
  memberModel(project, memberId) {
    const member = project.members.find(m => m.id === memberId)
    if (member?.runtimeSelection?.provider === 'claude') return { provider: 'claude', model: 'Claude Code', source: 'runtime' }
    if (member?.runtimeSelection?.provider === 'codex') return { provider: 'codex', model: 'Codex', source: 'runtime' }
    let best
    for (const binding of project.sessions.values()) {
      if (binding.assignee !== memberId) continue
      const seen = this.models.get(binding.sessionId)
      if (seen !== undefined && (best === undefined || binding.boundAt > best.at)) best = { at: binding.boundAt, model: seen }
    }
    const selection = project.members.find(m => m.id === memberId)?.modelSelection
    return best !== undefined ? { ...best.model, source: 'session' } : selection ? { ...selection, source: 'member' } : this.defaultModel()
  }

  /**
   * The DSH Workspace that holds a project's sessions, so they group under the
   * project in the sidebar: the project's own folder when it has one, otherwise
   * a folder named after the project, apart from the project's log (folders.js).
   * @returns the Workspace id, or undefined when no registry is available.
   */
  async workspaceFor(project, thread) {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return undefined
    try {
      const path = thread?.workspace?.cwd ?? project.cwd ?? defaultFolder(this.store, project)
      if (project.cwd === undefined) mkdirSync(path, { recursive: true })
      return (await registry.create(path, thread?.workspace ? `${project.name} · ${thread.title}` : project.name)).id
    } catch (error) {
      this.ctx.logger.warn(`mira-projects: no workspace for project ${project.id}`, error)
      return undefined
    }
  }

  assigneeOf(project, key) {
    if (key === COORDINATOR) return 'coordinator'
    if (key === MIRA) return MIRA
    return project.threads.get(key.slice(2))?.assignee ?? 'worker'
  }

  async ensureAgent(project, key) {
    const id = `${project.id}|${key}`
    const inFlight = this.opening.get(id)
    if (inFlight !== undefined) return inFlight
    const opening = this.ensureAgentNow(project, key)
    this.opening.set(id, opening)
    try {
      return await opening
    } finally {
      // A failed creation must be retryable; a later call may already own the next attempt.
      if (this.opening.get(id) === opening) this.opening.delete(id)
    }
  }

  async ensureAgentNow(project, key) {
    const controller = this.controller
    const thread = key.startsWith('w:') ? project.threads.get(key.slice(2)) : undefined
    if (thread !== undefined && !(this.repositories && await this.repositories.ensureThread(project, thread))) this.workspaces.ensure(project, thread)
    const binding = project.sessions.get(key)
    // v4 harness: the task was with Claude Code / Codex and comes back to DSH. Its own DSH session of this task is
    // picked up again while it still fits the project's settings, so going away and back does not cost it what it knew.
    if (binding !== undefined && (binding.runtime ?? 'dsh') !== 'dsh') {
      const earlier = project.events.findLast(e => e.type === 'session.bound' && e.key === key && (e.runtime ?? 'dsh') === 'dsh' && (e.node ?? 'local') === 'local')
      if (earlier !== undefined && (earlier.configRevision ?? 0) === (project.configRevision ?? 0)) {
        let agent = this.ctx.agents.get(earlier.sessionId)
        if (agent === undefined && controller !== undefined) {
          const resolved = await controller.resolveAgent(earlier.sessionId)
          if ('error' in resolved) this.ctx.logger.warn(`mira-projects: session ${earlier.sessionId} could not be picked up again (${String(resolved.error?.message ?? resolved.error)}); starting a new one`)
          else agent = resolved.agent
        }
        if (agent !== undefined) {
          this.store.append(project.id, {
            type: 'session.bound', key, sessionId: earlier.sessionId, node: 'local', assignee: this.assigneeOf(project, key),
            generation: (binding.generation ?? 0) + 1, continuity: false, configRevision: project.configRevision ?? 0,
          })
          return { agent, continuity: false, returning: true }
        }
      }
    } else if (binding !== undefined && (binding.configRevision ?? 0) === (project.configRevision ?? 0)) {
      const live = this.ctx.agents.get(binding.sessionId)
      if (live !== undefined) return { agent: live, continuity: false }
      if (controller !== undefined) {
        const resolved = await controller.resolveAgent(binding.sessionId)
        if (!('error' in resolved)) return { agent: resolved.agent, continuity: false }
        this.ctx.logger.warn(`mira-projects: session ${binding.sessionId} could not resume (${String(resolved.error?.message ?? resolved.error)}); starting a new one`)
      }
    }
    if (controller === undefined) throw new Error('DSH 会话服务还没就绪（需要 Web profile）')
    const assignee = this.assigneeOf(project, key)
    const member = project.members.find(m => m.id === assignee)
    const sessionId = `session-${randomUUID()}`
    // Bind before creation so the agent/created hook already knows this is a project session.
    this.store.append(project.id, {
      type: 'session.bound', key, sessionId, node: 'local', assignee,
      generation: (binding?.generation ?? 0) + 1, continuity: binding !== undefined,
      configRevision: project.configRevision ?? 0,
    })
    const workspaceId = await this.workspaceFor(project, thread)
    const created = await controller.create({
      sessionId,
      ...(workspaceId !== undefined ? { workspaceId } : thread?.workspace?.cwd || project.cwd ? { cwd: thread?.workspace?.cwd ?? project.cwd } : {}),
      ...(member?.preset ? { agentPreset: member.preset } : {}),
    })
    if (created.sessionId !== sessionId) {
      this.store.append(project.id, {
        type: 'session.bound', key, sessionId: created.sessionId, node: 'local', assignee,
        generation: (binding?.generation ?? 0) + 1, continuity: binding !== undefined,
        configRevision: project.configRevision ?? 0,
      })
    }
    const resolved = await controller.resolveAgent(created.sessionId)
    if ('error' in resolved) throw resolved.error
    this.nameSession(resolved.agent, project, thread, member)
    const continuity = binding !== undefined
    // Recorded once before any concurrent opener or wake resumes, so its first wake gets one notice.
    if (continuity) this.pendingContinuity.add(resolved.agent.id)
    return { agent: resolved.agent, continuity }
  }

  /**
   * v4: a conversation the owner opens from the page is that assistant's own DSH Session: the project assistant's for a
   * project, Mira's for the hub. Returns that Session, making it when there is none yet or the configuration changed since.
   */
  async openChat(project, key = COORDINATOR) {
    const { agent } = await this.ensureAgent(project, key)
    this.registerScoped(agent)
    return agent.id
  }

  nameSession(agent, project, thread, member) {
    const titles = this.ctx.get('sessionTitle')
    if (titles === undefined) return
    try {
      // A task's title is the task alone: the page shows its project and member beside the title.
      titles.rename(agent.session, thread === undefined ? this.memberTitle(project, member) : thread.title)
    } catch (error) {
      this.ctx.logger.warn(`mira-projects: session ${agent.id} was not named`, error)
    }
  }

  /**
   * The project conversation (the project assistant's Session) is titled with the project's name alone; another member's
   * is `项目的成员`. The personal assistant's is its name alone, which is also the hub's. No separator dots in titles.
   */
  memberTitle(project, member) {
    if (project.hub || !member || member.id === COORDINATOR) return project.name
    return `${project.name}的${member.name}`
  }

  /**
   * Both assistants were called Mira until 2026-11, so their Sessions are titled `项目 · Mira` (the hub's `Mira 总管 · Mira`).
   * A title still in that shape gets today's name when its Session next comes up; any other title is the owner's and stays.
   */
  retitleMember(agent, project, member) {
    // Best effort, like retitleTask.
    try {
      const titles = this.ctx.get('sessionTitle'), current = titles?.get(agent.session)?.title
      if (typeof current !== 'string') return
      // Older shapes: `项目 · Mira` (both assistants were Mira until 2026-11) and `项目 · 成员` (until 2026-11-15).
      const old = current === `${project.name} · ${member?.name ?? '协调员'}` || (member?.id === MIRA && current.endsWith(' · Mira'))
      if (old && current !== this.memberTitle(project, member)) titles.rename(agent.session, this.memberTitle(project, member))
    } catch (error) {
      this.ctx.logger.warn(`mira-projects: session ${agent.id} kept its old title`, error)
    }
  }

  /**
   * Tasks used to be titled `项目 · 任务 · 成员`. A title still in that shape is cut down to the task when its Session
   * next comes up; any other title is one the owner gave it and stays. DSH cuts titles at 80 bytes, so the old title may
   * stop inside the task name, or carry whichever member held the task when it was named.
   */
  retitleTask(agent, project, thread) {
    // Best effort, and never in the way of the role prompt that registerScoped goes on to install.
    try {
      const current = thread && this.ctx.get('sessionTitle')?.get(agent.session)?.title
      if (typeof current !== 'string') return
      const clean = text => String(text).replace(/\s+/gu, ' ').trim()
      const task = clean(thread.title), old = `${clean(project.name)} · ${task}`
      if (task.startsWith(current) || !current.startsWith(`${clean(project.name)} ·`)) return
      if (old.startsWith(current) || current.startsWith(`${old} ·`)) this.ctx.get('sessionTitle').rename(agent.session, thread.title)
    } catch (error) {
      this.ctx.logger.warn(`mira-projects: session ${agent.id} kept its old title`, error)
    }
  }

  /** Ticket #6: DSH's own restart recovery status for a session ('awaiting-decision' | 'queued' | 'resuming' | 'resumed' | 'failed'), else undefined. */
  autoResumeStatus(sessionId) {
    try {
      const items = this.ctx.get?.('sessionAutoResume')?.view?.items
      return Array.isArray(items) ? items.find(item => item?.sessionId === sessionId)?.status : undefined
    } catch { return undefined }
  }

  async snapshotFiles(projectId, key) {
    try { return await this.files?.snapshotWorkspace?.(projectId, key) } catch (error) {
      this.ctx.logger?.debug?.(`mira-projects: could not look at the work folder of ${key}: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  /** Ticket #6: publish what the member produced in its work folder/this turn at the end of the turn, into the same file store. */
  async collectFiles(projectId, key, options) {
    if (!key.startsWith('w:')) return
    try {
      const published = await this.files?.collectWorkspace?.(projectId, key, options)
      if (published?.length) this.store.touch?.()
    } catch (error) {
      this.ctx.logger?.debug?.(`mira-projects: could not collect the work folder of ${key}: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Ticket #6: this key had a turn in flight when the host stopped. DSH's auto-resume may continue that session on
   * its own: adopt that turn (no second wake, no second set of tool calls) and finish its bookkeeping here. When
   * nothing continues on its own, report the cut and let run() re-announce the same items through the normal path.
   * Returns 'done' (batch finished), 'retry' (re-announce) or 'stop'.
   */
  async recoverTurn(projectId, key, slot, flight) {
    await this.devices?.assertStopped(projectId, key)
    const project = this.store.get(projectId)
    const { agent } = await this.ensureAgent(project, key)
    this.registerScoped(agent)
    slot.waiting = true
    try {
      const started = Date.now()
      for (;;) {
        if (this.stopped) return 'stop'
        if (agent.status === 'running') break
        const state = this.autoResumeStatus(agent.id)
        if (state !== 'queued' && state !== 'resuming') break
        if (Date.now() - started >= ADOPT_WAIT_MS) break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    } finally {
      slot.waiting = false
    }
    if (this.stopped) return 'stop'
    const through = Number.isSafeInteger(flight.through) ? flight.through : 0
    const answered = () => this.replies.has(agent.id) || this.store.get(projectId)?.inflight?.get(key)?.replied === true || flight.replied === true
    if (agent.status !== 'running') {
      if (answered()) {
        // The interrupted turn had already answered (auto-resume finished, or the reply was recorded before the stop).
        await this.collectFiles(projectId, key, { sinceAt: flight.at })
        this.replies.delete(agent.id)
        this.errors?.delete(agent.id)
        slot.wokenThrough = Math.max(slot.wokenThrough ?? 0, through)
        if (this.store.get(projectId)?.inflight?.has?.(key)) this.store.append(projectId, { type: 'turn.ended', key, sessionId: agent.id, silent: false, nudged: false, cursor: through })
        return 'done'
      }
      this.replies.delete(agent.id)
      this.errors?.delete(agent.id)
      try { this.store.append(projectId, { type: 'turn.cut', key, error: '宿主重启中断了本轮，重新唤醒' }) } catch { /* the project may be gone */ }
      return 'retry'
    }
    // DSH is continuing the interrupted turn in this session: adopt it rather than waking the member a second time.
    const turn = { projectId, key, platform: answered(), replied: answered(), readThrough: 0, wokenBy: [], ownerWords: [], adopted: true, started: false, through }
    this.turns.set(agent.id, turn)
    try {
      await agent.whenIdle()
      if (this.stopped) return 'stop'
      const replied = turn.replied || answered()
      const failure = this.errors?.get(agent.id)
      this.replies.delete(agent.id)
      this.errors?.delete(agent.id)
      if (failure !== undefined && !replied) {
        this.store.append(projectId, { type: 'turn.failed', key, sessionId: agent.id, error: failure })
        return 'done'
      }
      if (!replied) {
        this.store.append(projectId, { type: 'turn.cut', key, error: '中断后的续跑没有交付回复' })
        return 'retry'
      }
      await this.collectFiles(projectId, key, { sinceAt: flight.at })
      const cursor = Math.max(through, turn.steered ? slot.wokenThrough ?? 0 : 0)
      slot.wokenThrough = Math.max(slot.wokenThrough ?? 0, cursor)
      this.store.append(projectId, { type: 'turn.ended', key, sessionId: agent.id, silent: false, nudged: false, cursor })
      return 'done'
    } finally {
      this.turns.delete(agent.id)
    }
  }

  async run(projectId, key, slot) {
    slot.running = true
    if (slot.reason !== 'retry') slot.failures = 0
    let before
    this.store.touch()
    try {
      for (let round = 0; round < MAX_ROUNDS && !this.stopped; round++) {
        slot.again = false
        let project = this.store.get(projectId)
        // v4 harness: the owner is driving this task. Nothing is dispatched to an executor, and what arrives stays
        // unread, until the owner hands it back (which wakes this key again).
        if (key.startsWith('w:') && project.threads?.get(key.slice(2))?.heldAt) break
        // It runs on one of the owner's computers, and that one cannot take work now: what arrives stays unread until it can.
        if (this.computers?.waiting(project, key)) break
        // Ticket #6: a turn was in flight when the host stopped. Adopt DSH's auto-resumed turn, or cut and re-announce.
        const flight = project.inflight?.get?.(key)
        if (flight !== undefined && !this.external?.handles?.(project, key)) {
          const outcome = await this.recoverTurn(projectId, key, slot, flight)
          if (outcome === 'stop') break
          if (outcome === 'retry') continue
          project = this.store.get(projectId)
          slot.reason = 'recover'
        }
        let unread = this.store.unread(project, key)
        let newest = unread.at(-1)?.seq ?? 0
        if (unread.length === 0 || newest <= slot.wokenThrough) break
        before = slot.wokenThrough
        if (this.external?.handles(project, key)) {
          // The task's DSH session may still be finishing a turn from before the switch (or one the owner typed into
          // it). Two executors never work on one task at once: wait, then look at everything again.
          const bound = project.sessions.get(key)
          const native = bound !== undefined && (bound.runtime ?? 'dsh') === 'dsh' ? this.ctx.agents.get(bound.sessionId) : undefined
          if (native?.status === 'running') {
            await native.whenIdle()
            if (this.stopped) break
            continue
          }
          slot.wokenThrough = newest
          slot.undo = () => { slot.wokenThrough = before }
          const addressed = unread.some(e => e.type === 'message.posted' && e.author?.kind === 'human' && Array.isArray(e.to) && e.to.includes(key))
          const { binding, turn, unanswered } = await this.external.run({ project, key, unread, reason: slot.reason, notice: false, addressed })
          if (turn.readThrough > 0) this.store.append(projectId, { type: 'inbox.acked', key, cursor: turn.readThrough })
          this.store.append(projectId, { type: 'turn.ended', key, sessionId: binding.sessionId, silent: !turn.platform, nudged: false, ...(unanswered ? { unanswered: true } : {}) })
          slot.lost = 0
          continue
        }
        await this.devices?.assertStopped(projectId, key)
        const { agent, continuity, returning } = await this.ensureAgent(project, key)
        this.registerScoped(agent)
        if (agent.status === 'running') {
          // A native continuation owns its own tool calls until it settles.
          // It may itself consume inbox entries; recalculate after waiting.
          await agent.whenIdle()
          if (this.stopped) break
          unread = this.store.unread(project, key)
          newest = unread.at(-1)?.seq ?? 0
          if (unread.length === 0 || newest <= slot.wokenThrough) break
        }
        slot.wokenThrough = newest
        // The tasks whose news woke this turn: a chat post in a turn woken by one task alone is about that task (actions.assistantPost).
        const turn = { projectId, key, platform: false, replied: false, readThrough: 0, started: true, through: newest, wokenBy: [...new Set(unread.map(e => e.threadId).filter(id => typeof id === 'string'))],
          // The owner's own chat words that woke it: a task it opens carries them even when none was cited (open_thread).
          ownerWords: unread.filter(e => e.type === 'message.posted' && e.author?.kind === 'human' && !e.threadId).map(e => e.messageId) }
        // A human message addressed to this member (an @, or a line in its thread) deserves a visible answer or an explicit no_reply.
        const addressed = unread.some(e => e.type === 'message.posted' && e.author?.kind === 'human' && Array.isArray(e.to) && e.to.includes(key)) || this.text.addressed?.(unread) === true
        this.turns.set(agent.id, turn)
        // Ticket #6: what the work folder held before this turn, and a durable record of the batch, so a restart neither drops nor repeats it.
        const filesBefore = key.startsWith('w:') ? await this.snapshotFiles(projectId, key) : undefined
        this.errors?.delete(agent.id)
        this.replies.delete(agent.id)
        try {
          this.store.append(projectId, { type: 'turn.started', key, sessionId: agent.id, through: newest, addressed, ...(key.startsWith('w:') ? { workspace: project.threads?.get(key.slice(2))?.workspace?.cwd } : {}) })
        } catch { /* a store that does not project turns still runs the wake */ }
        const notice = this.pendingContinuity.delete(agent.id) || continuity
        const where = this.computers?.note(project, key) ?? ''
        const text = this.text.wakeText(project, key, unread, slot.reason, [returning ? RETURN_NOTICE : notice ? this.text.continuityNotice(project, key) : '', where, cutNotice(project, key)].filter(Boolean).join('\n\n'))
        try {
          agent.followup(this.makeMessage([{ type: 'text', text }]))
          await this.ctx.sessions.flush(agent.session)
          await agent.whenIdle()
          let nudged = false
          let unanswered = false
          let failure = this.errors?.get(agent.id)
          if (failure === undefined && !turn.platform && !turn.replied && !this.stopped) {
            nudged = true
            agent.followup(this.makeMessage([{ type: 'text', text: this.text.nudge }]))
            await agent.whenIdle()
            failure = this.errors?.get(agent.id)
          } else if (failure === undefined && (addressed || turn.published) && !turn.replied && !this.stopped) {
            // bug 19 (cloud-run-10 R6): 「@Mira 帮我记一句」 got a memory_write and no reply, so the owner saw nothing.
            // One follow-up asks for a line (or an explicit no_reply); the turn is recorded as unanswered either way.
            unanswered = true
            nudged = true
            agent.followup(this.makeMessage([{ type: 'text', text: addressed ? this.text.unanswered : this.text.delivered }]))
            await agent.whenIdle()
            failure = this.errors?.get(agent.id)
          }
          // Ticket #6: the host is stopping mid-turn (DSH settles the interrupted turn without an answer). Leave the
          // batch in flight and unacknowledged: the next host adopts the auto-resumed turn or re-announces the batch.
          if (this.stopped) break
          if (failure !== undefined) {
            // Ticket #6: DSH's agent loop swallows a failed turn (whenIdle resolves without an answer). Record it as failed,
            // do not nudge it into a retry, do not collect half-written files and do not acknowledge the batch.
            this.errors?.delete(agent.id)
            this.replies.delete(agent.id)
            this.store.append(projectId, { type: 'turn.failed', key, sessionId: agent.id, error: failure })
            // Ticket #8 (at-least-once): a failed model call must not swallow the wake. Give the same batch back and try
            // again a bounded number of times; after that it stays unread for the next schedule.
            slot.failures = (slot.failures ?? 0) + 1
            if (slot.failures <= MAX_WAKE_RETRIES) {
              slot.wokenThrough = before
              slot.again = true
              slot.reason = 'retry'
              continue
            }
            break
          }
          await this.devices?.assertStopped(projectId, key)
          // Its computer went away in the middle: what it was asked stays unread and is taken up again when that one is back.
          if (turn.away && (slot.lost = (slot.lost ?? 0) + 1) <= 5) {
            this.store.append(projectId, { type: 'turn.cut', key, error: turn.away })
            slot.wokenThrough = before;slot.again = true;slot.reason = 'computer'
            break
          }
          slot.lost = 0
          slot.failures = 0
          // Ticket #6: files the member produced in its own work folder/turn become task deliveries through the existing file store.
          if (key.startsWith('w:')) await this.collectFiles(projectId, key, { before: filesBefore })
          // Ticket #8: words handed to this round that it ended without answering, or that DSH never claimed (a steer
          // arriving as the turn closed), stay unacknowledged and wake the executor again.
          const unclaimed = (turn.steers ?? []).some(item => item.state !== 'claimed')
          const giveBack = turn.steeredFrom !== undefined && ((turn.steered && !turn.replied) || unclaimed)
          if (giveBack) slot.wokenThrough = turn.steeredFrom
          // Ticket #6: one event both acknowledges an answered turn and closes it (no window where items are acked but the turn never ended).
          const cursor = (turn.replied && !unclaimed) ? Math.max(newest, slot.wokenThrough ?? 0) : (turn.readThrough > 0 ? Math.min(turn.readThrough, slot.wokenThrough ?? turn.readThrough) : 0)
          this.store.append(projectId, { type: 'turn.ended', key, sessionId: agent.id, silent: !turn.platform, nudged, ...(unanswered ? { unanswered: true } : {}), ...(cursor > 0 ? { cursor } : {}) })
          const acked = giveBack ? cursor : turn.readThrough
          if (acked > 0) this.store.append(projectId, { type: 'inbox.acked', key, cursor: acked })
        } finally {
          this.turns.delete(agent.id)
        }
      }
    } catch (error) {
      this.ctx.logger.warn(`mira-projects: delivering to ${key} failed`, error)
      // Cut off by the computer (paused, out of reach, its program restarted), not by the work: the same items are taken up
      // again, at once if it can take work, else when it comes back (computerReady). Not for ever.
      const cut = Boolean(error?.lost) && (slot.lost = (slot.lost ?? 0) + 1) <= 5
      try {
        this.store.append(projectId, { type: cut ? 'turn.cut' : 'turn.failed', key, error: String(error?.message ?? error) })
      } catch { /* the project may be gone */ }
      if (cut) { slot.undo?.(); slot.again = true; slot.reason = 'computer' }
      // Ticket #8: any other delivery failure is retried with the same batch, bounded like a failed turn.
      else if (before !== undefined && (slot.failures = (slot.failures ?? 0) + 1) <= MAX_WAKE_RETRIES) { slot.wokenThrough = before; slot.again = true; slot.reason = 'retry' }
    } finally {
      slot.running = false
      this.store.touch()
      if (slot.again && !this.stopped) this.schedule(projectId, key, slot.reason)
    }
  }

  /** Wake every recipient of a committed event; one already at work hears the owner at once (steerIn). */
  deliver(event, reason) {
    if (event.digest === true && !(event.to ?? []).includes(COORDINATOR)) this.digestSoon(event.projectId)
    for (const key of event.to ?? []) {
      this.steerIn(event.projectId, key, event)
      this.schedule(event.projectId, key, reason)
    }
  }

  /**
   * The owner spoke to someone who is in the middle of a round: hand the words to that round instead of letting them
   * wait for it to end. Only DSH's own sessions can be spoken to mid-round; a round carried out elsewhere still waits.
   */
  steerIn(projectId, key, event) {
    if (event?.type !== 'message.posted' || event.author?.kind !== 'human' || !Number.isSafeInteger(event.seq)) return false
    const project = this.store.projects?.get(projectId), binding = project?.sessions.get(key)
    if (!project || !binding || (binding.runtime ?? 'dsh') !== 'dsh') return false
    const agent = this.ctx.agents.get(binding.sessionId)
    if (agent?.status !== 'running') return false
    const turn = this.turns.get(agent.id)
    if (turn === undefined || turn.key !== key) return false
    const message = this.makeMessage([{ type: 'text', text: this.text.steerText(project, key, event) }])
    // Ticket #8: DSH gives the user message its own id and emits it back on agent/inbox/claimed (processed) or
    // agent/inbox/discarded (dropped). Remember that id so the receipt follows the real session, not a hope.
    const dshId = typeof message?.id === 'string' && message.id ? message.id : undefined
    const receipt = event.messageId === undefined ? undefined : { key, messageId: event.messageId, seq: event.seq }
    const row = { seq: event.seq, dshId, state: dshId === undefined ? 'claimed' : 'queued' }
    if (dshId !== undefined && receipt !== undefined) this.pendingSteers.set(dshId, { projectId, ...receipt, sessionId: agent.id })
    turn.steers = [...(turn.steers ?? []), row]
    try { agent.steer(message) }
    catch (error) {
      turn.steers = turn.steers.filter(item => item !== row)
      if (dshId !== undefined) this.pendingSteers.delete(dshId)
      this.ctx.logger.warn(`mira-projects: could not hand ${key} the owner's words mid-round`, error)
      return false
    }
    turn.steered = Math.max(turn.steered ?? 0, event.seq)
    const slot = this.slots.get(`${projectId}|${key}`)
    // That round now carries these words: no second round for them, unless it ends without answering him.
    if (slot) { turn.steeredFrom ??= slot.wokenThrough; slot.wokenThrough = Math.max(slot.wokenThrough, event.seq) }
    if (receipt !== undefined) {
      this.receipt(projectId, 'steer.delivered', { ...receipt, sessionId: agent.id })
      // A message without an id (test doubles, older providers) is taken as read at once; with an id, only DSH's
      // claim marks it processed (or a claim that happened synchronously inside agent.steer).
      if (row.state === 'claimed') this.receipt(projectId, 'steer.processed', { ...receipt, sessionId: agent.id })
      else if (row.state === 'discarded') this.receipt(projectId, 'steer.discarded', { ...receipt, sessionId: agent.id })
    }
    this.store.touch()
    return true
  }

  /** Append a steer receipt; a store that cannot keep it never breaks the running turn. */
  receipt(projectId, type, payload) {
    try { this.store.append(projectId, { type, ...payload }) }
    catch (error) { this.ctx.logger.warn(`mira-projects: could not record ${type}`, error) }
  }

  /** DSH claimed the inbox message a steer became: the model's next step reads it. */
  steerClaimed(agent, message) {
    return this.settleSteer(agent, message, 'processed')
  }

  /** DSH dropped a steered message from its inbox (turn cancelled): mark it, and let the wake loop give its words back. */
  steerDiscarded(agent, message) {
    return this.settleSteer(agent, message, 'discarded')
  }

  settleSteer(agent, message, state) {
    const id = message?.id
    const entry = id === undefined ? undefined : this.pendingSteers.get(id)
    if (entry === undefined) return false
    this.pendingSteers.delete(id)
    const row = this.turns.get(agent?.id ?? entry.sessionId)?.steers?.find(item => item.dshId === id)
    if (row) row.state = state === 'processed' ? 'claimed' : 'discarded'
    this.receipt(entry.projectId, state === 'processed' ? 'steer.processed' : 'steer.discarded', { key: entry.key, messageId: entry.messageId, seq: entry.seq, sessionId: agent?.id ?? entry.sessionId })
    this.store.touch()
    return true
  }

  /**
   * Ticket #8: the owner typed straight into a task's DSH Session while its executor was mid-round. The Web sends that
   * as a native steer (agent.steer), not through ownerPost, so the wake loop never saw it. Follow DSH's own message id:
   * delivered now, processed when DSH claims it for a step, discarded when DSH drops it (the round tail gives it back).
   */
  trackTypedSteer(agent, message, receipt) {
    const dshId = typeof message?.id === 'string' && message.id ? message.id : undefined
    if (dshId === undefined || message?.source?.kind !== 'user' || !receipt || !Number.isSafeInteger(receipt.seq)) return false
    const { projectId, key, messageId, seq } = receipt
    if (this.pendingSteers.has(dshId)) return false
    const turn = this.turns.get(agent?.id)
    if (turn === undefined || turn.key !== key) return false
    this.pendingSteers.set(dshId, { projectId, key, messageId, seq, sessionId: agent.id })
    turn.steers = [...(turn.steers ?? []), { seq, dshId, state: 'queued' }]
    const slot = this.slots.get(`${projectId}|${key}`)
    // Never a second round for words this round already heard; if it ends without claiming them, the wake loop gives them back.
    if (slot) turn.steeredFrom ??= slot.wokenThrough
    this.receipt(projectId, 'steer.delivered', { key, messageId, seq, sessionId: agent.id })
    this.store.touch()
    return true
  }

  // ---------------------------------------------------------------- sub-agents

  /**
   * Cached list of a member session's DSH sub-agents (children spawned with the
   * `subagent` tool). Sync for the snapshot; `refreshChildren` fills the cache.
   */
  childrenOf(sessionId) {
    if (!sessionId) return []
    return this.children.get(sessionId)?.rows ?? []
  }

  /** Descendants remain attached to their real parent, even when an intermediate agent is idle. */
  descendantsOf(sessionId) {
    const rows = [], seen = new Set([sessionId])
    const visit = (parentId, depth) => {
      for (const child of this.childrenOf(parentId)) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        rows.push({ ...child, parentId, rootSessionId: sessionId, depth })
        visit(child.id, depth + 1)
      }
    }
    visit(sessionId, 1)
    return rows
  }

  /** Refresh child lists for the given session ids when the cache is stale; never throws. */
  async refreshChildren(sessionIds, visited = new Set()) {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined || typeof query.observeSession !== 'function') return
    const now = Date.now()
    await Promise.all([...new Set(sessionIds.filter(Boolean))].map(async (sessionId) => {
      if (visited.has(sessionId)) return
      visited.add(sessionId)
      const cached = this.children.get(sessionId)
      if (cached !== undefined && (cached.pending || now - cached.at < CHILDREN_TTL_MS)) {
        if (!cached.pending) await this.refreshChildren(cached.rows.map(c => c.id), visited)
        return
      }
      const entry = { at: now, rows: cached?.rows ?? [], pending: true }
      this.children.set(sessionId, entry)
      try {
        const observation = await query.observeSession(sessionId)
        let rows
        try {
          rows = observation?.projections?.values?.subagentCatalog
        } finally {
          try { observation?.dispose?.() } catch { /* lease already released */ }
        }
        entry.rows = (Array.isArray(rows) ? rows : []).map((row) => {
          const live = this.ctx.agents.get(row.id)
          return {
            id: row.id, label: row.label ?? row.name ?? '', mode: row.mode ?? 'unknown', createdAt: row.createdAt ?? null,
            running: live !== undefined && live.status !== 'idle',
            status: live?.status ?? 'not_loaded',
          }
        })
        if (JSON.stringify(entry.rows) !== JSON.stringify(cached?.rows ?? [])) this.store.touch()
      } catch (error) {
        // A session without a catalog is normal; keep what we had.
        if (!/catalog|not found|unavailable/i.test(String(error?.message ?? error))) {
          this.ctx.logger.warn(`mira-projects: listing sub-agents of ${sessionId} failed`, error)
        }
      } finally {
        entry.pending = false
        entry.at = Date.now()
      }
      await this.refreshChildren(entry.rows.map(c => c.id), visited)
    }))
  }
}

export { COORDINATOR, MIRA, workerKey }
