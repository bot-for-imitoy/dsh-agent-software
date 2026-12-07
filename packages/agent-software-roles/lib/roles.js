/**
 * roles.js — the `agentSoftwareRoles` implementation.
 *
 * One role is one directory (`roles/<id>/`) plus one persistent subagent
 * session. The state machine is `idle → working → idle`, with `resting` for a
 * manual suspend and `offline` for the end of the shift or retirement. Only the
 * role's own session id maps back to the role (`resolveCaller`), so the main
 * session cannot impersonate a role.
 *
 * At the end of the day (`companyClock` shift-end) every on-duty role gets a
 * journal entry and its daily messages are compressed into `profile.context`.
 * The summary is written by this plugin on the role's behalf — a wake would
 * race the shift boundary and cannot be awaited by the clock.
 *
 * @module agent-software-roles/roles
 */
import { randomUUID } from 'node:crypto'
import { AgentSoftwareError, messageOf } from './errors.js'
import { uniqueRoleId, taskId, ROLE_ID_PATTERN } from './ids.js'
import { buildRolePrompt, buildWakePrompt } from './prompt.js'
import { createDelivery } from './delivery.js'
import { applyRoleToolRestriction, createToolProviderRegistry, resolveRoleTools } from './toolset.js'
import { DEFAULT_STALE_HOURS, completeTaskRecord, createScheduledTaskRecord, createTaskRecord, findDuplicateOpenTask, findTask, isOpenStatus, isScheduledStatus, summarizeTasks, sweepTaskList } from './tasks.js'
import { createEpisode, dayLabel, projectDayOf, readEpisode, sameEpisode } from './episode.js'
import { dedupeInbox } from './inbox.js'
import {
  DEFAULT_STAFFING_FALLBACK,
  STAFFING_LOG,
  appendRecruitmentEvent,
  appendRecruitmentRequest,
  chooseFallbackRole,
  foldRecruitmentRequests,
  readRecruitmentEvents,
} from './recruitment.js'

/** The four role states from SPEC-P1 §2.3. */
export const ROLE_STATES = ['idle', 'working', 'resting', 'offline']

/** Organisation membership states (ALIGN-DESIGN v1). */
export const MEMBERSHIP_STATES = ['in', 'out']

/** Events emitted through `.on()`. */
export const ROLE_EVENTS = ['role:created', 'role:woke', 'role:slept', 'role:retired']

/**
 * Create the roles service.
 *
 * @param {object} options service options
 * @param {import('@deepseek-ai/cordis').Context} options.ctx plugin context
 * @param {object} options.settings normalized settings
 * @param {object} options.store `agentSoftwareStore`
 * @param {{ info: Function, warn: Function, error: Function }} [options.logger] logger
 * @returns {object} the `agentSoftwareRoles` service
 */
export function createRolesService(options) {
  const ctx = options.ctx
  const settings = options.settings
  const store = options.store
  const logger = options.logger ?? console
  const language = store.panel?.().language ?? 'zh-CN'

  /** @type {Map<string, string>} session id → role id */
  const sessionToRole = new Map()
  /** @type {Map<string, () => void>} role id → active tool restriction disposer */
  const restrictions = new Map()
  /** @type {Map<string, object>} role id → activation handle */
  const activations = new Map()
  /** Company root AgentHandle created by bootstrap (not a role). */
  let companyRootHandle = null
  /** In-flight bootstrap promise, so plugin load + tool calls never race. */
  let bootstrapPromise = null
  /** Per-service tool-provider registry (seed + self-registered descriptors). */
  const toolProviders = createToolProviderRegistry()
  /** Scheduled task timers: `${roleId}|${taskId}` → clock timer id. */
  const scheduledTimers = new Map()
  /** @type {Map<string, Set<Function>>} */
  const handlers = new Map()
  const delivery = createDelivery({ ctx, settings, logger })

  /** membership log sequence (lazy, from the last persisted record). */
  let membershipSeq = 0

  /**
   * Template for one role/profile.
   *
   * @param {object} role role or profile
   * @returns {object | undefined} template
   */
  function templateOf(role) {
    return typeof store.template === 'function' ? store.template(String(role?.templateId ?? role?.id ?? '')) : undefined
  }

  /**
   * Whether a template is disabled by config (CFO by default).
   *
   * @param {string} templateId template id
   * @returns {boolean} disabled
   */
  function isDisabledTemplate(templateId) {
    return Array.isArray(settings.disabledTemplates) && settings.disabledTemplates.includes(String(templateId))
  }

  /**
   * Default membership for a template that has no explicit profile value.
   *
   * @param {object | undefined} template template
   * @returns {'in' | 'out'} membership
   */
  function defaultMembership(template) {
    if (template === undefined) return 'out'
    if (isDisabledTemplate(template.id)) return 'out'
    return template.group === settings.managementGroup ? 'in' : 'out'
  }

  /**
   * Effective membership of a role view or profile.
   *
   * @param {object} role role/profile
   * @returns {'in' | 'out'} membership
   */
  function membershipOf(role) {
    if (MEMBERSHIP_STATES.includes(role?.membership)) return role.membership
    return defaultMembership(templateOf(role))
  }

  /**
   * Append one membership audit record.
   *
   * @param {object} record audit fields
   * @returns {void}
   */
  function appendMembershipLog(record) {
    if (membershipSeq === 0) {
      try {
        const last = store.readJsonl('membership/log.jsonl', { limit: 1 })[0]
        membershipSeq = Number.isInteger(last?.seq) ? last.seq : 0
      } catch {}
    }
    membershipSeq += 1
    try {
      store.appendJsonl('membership/log.jsonl', {
        seq: membershipSeq,
        at: new Date().toISOString(),
        atVirtual: record.atVirtual ?? null,
        ...record,
      })
    } catch (error) {
      logger.warn?.(`[agent-software-roles] 写 membershipLog 失败：${messageOf(error)}`, error)
    }
  }

  /**
   * Persist one membership transition (no session/computer side effects yet).
   *
   * @param {string} roleId role id
   * @param {'in' | 'out'} membership target
   * @param {{ by?: string, via?: string, reason?: string, disabled?: boolean, atVirtual?: string }} [meta] audit metadata
   * @returns {object | undefined} updated role
   */
  function setMembership(roleId, membership, meta = {}) {
    if (!MEMBERSHIP_STATES.includes(membership)) {
      throw new AgentSoftwareError('E_MEMBERSHIP', `membership 必须是 ${MEMBERSHIP_STATES.join(' / ')}`)
    }
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    const disabled = meta.disabled === undefined ? role.disabled === true : meta.disabled === true
    if (membership === 'in' && (role.retired || disabled)) {
      throw new AgentSoftwareError('E_NOT_ADMITTED', `角色 ${roleId} retired/disabled，不能进组。`)
    }
    const before = role.membership
    const revision = (Number.isInteger(role.revision) ? role.revision : 0) + 1
    const next = patchProfile(roleId, {
      membership,
      disabled,
      revision,
      membershipUpdatedAt: new Date().toISOString(),
      membershipUpdatedBy: String(meta.by ?? 'system'),
      membershipReason: String(meta.reason ?? ''),
    })
    if (before !== membership || meta.disabled !== undefined) {
      appendMembershipLog({
        roleId,
        templateId: role.templateId ?? null,
        action: membership === 'in' ? 'admit' : 'remove',
        from: before,
        to: membership,
        by: String(meta.by ?? 'system'),
        byRoleId: meta.byRoleId ?? null,
        via: String(meta.via ?? 'system'),
        reason: String(meta.reason ?? ''),
        revisionBefore: Number.isInteger(role.revision) ? role.revision : 0,
        revisionAfter: revision,
        disabled,
        atVirtual: meta.atVirtual ?? null,
      })
    }
    return get(roleId) ?? { ...next, membership, disabled }
  }

  /**
   * Update one role profile from the dev-mode editor.
   *
   * Allowlisted fields only; admission/disabled go through `setMembership`.
   *
   * @param {string} roleId role id
   * @param {object} patch allowlisted fields
   * @param {{ revision?: number, by?: string }} [options] CAS + audit
   * @returns {object} updated role
   */
  function updateProfile(roleId, patch = {}, options = {}) {
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    if (Number.isInteger(options.revision) && options.revision !== (Number.isInteger(role.revision) ? role.revision : 0)) {
      throw new AgentSoftwareError('E_REVISION', `角色 ${roleId} 已被修改（revision 不匹配）。`)
    }
    const allowed = ['name', 'title', 'titleZh', 'group', 'systemPromptExtra', 'skills', 'model', 'defaultTools']
    const next = {}
    for (const key of allowed) {
      if (patch[key] === undefined) continue
      next[key] = patch[key]
    }
    if (next.name !== undefined) {
      const name = String(next.name).trim()
      if (name === '') throw new AgentSoftwareError('E_BAD_ARGS', 'name 不能为空。')
      next.name = name
    }
    if (next.group !== undefined) next.group = String(next.group).trim() || settings.managementGroup
    if (next.skills !== undefined) {
      if (!Array.isArray(next.skills)) throw new AgentSoftwareError('E_BAD_ARGS', 'skills 必须是字符串数组。')
      next.skills = next.skills.map(String).filter(Boolean)
    }
    if (next.defaultTools !== undefined) {
      if (!Array.isArray(next.defaultTools)) throw new AgentSoftwareError('E_BAD_ARGS', 'defaultTools 必须是字符串数组。')
      next.defaultTools = next.defaultTools.map(String).filter(Boolean)
    }
    if (next.systemPromptExtra !== undefined) next.systemPromptExtra = String(next.systemPromptExtra)
    if (next.model !== undefined) {
      if (next.model === null || typeof next.model !== 'object') throw new AgentSoftwareError('E_BAD_ARGS', 'model 必须是 {provider,model}。')
      next.model = { provider: String(next.model.provider ?? ''), model: String(next.model.model ?? '') }
    }
    if (Object.keys(next).length === 0) return role
    next.revision = (Number.isInteger(role.revision) ? role.revision : 0) + 1
    patchProfile(roleId, next)
    try {
      store.appendJsonl(`roles/${roleId}/profile-audit.jsonl`, {
        at: new Date().toISOString(),
        by: String(options.by ?? 'dev'),
        fields: Object.keys(next).filter(key => key !== 'revision'),
      })
    } catch (error) {
      logger.warn?.(`[agent-software-roles] 写角色 ${roleId} 编辑审计失败：${messageOf(error)}`, error)
    }
    return get(roleId)
  }

  /**
   * Stop the runtime side of one role without touching its files.
   *
   * R2 hard cleanup: dispose the session/activation, release tool restrictions
   * and ask the computer manager to stop the instance (data directory stays).
   *
   * @param {string} roleId role id
   * @returns {Promise<void>} resolves after cleanup
   */
  async function deactivate(roleId) {
    const role = get(roleId)
    if (role === undefined) return
    const release = restrictions.get(roleId)
    if (release !== undefined) {
      try { release() } catch {}
      restrictions.delete(roleId)
    }
    if (role.sessionId !== null) sessionToRole.delete(role.sessionId)
    const activation = activations.get(roleId)
    activations.delete(roleId)
    try { await activation?.dispose?.() } catch (error) {
      logger.warn?.(`[agent-software-roles] 释放角色 ${roleId} 的激活失败：${messageOf(error)}`, error)
    }
    try { await delivery.disposeRole(roleId) } catch (error) {
      logger.warn?.(`[agent-software-roles] 释放角色 ${roleId} 的投递句柄失败：${messageOf(error)}`, error)
    }
    try {
      const manager = ctx.get('computerManager')
      if (typeof manager?.stop === 'function') await manager.stop(roleId)
    } catch (error) {
      logger.warn?.(`[agent-software-roles] 停止角色 ${roleId} 的电脑失败（数据保留）：${messageOf(error)}`, error)
    }
    patchState(roleId, { state: 'offline', sessionId: null, currentTask: null })
  }

  /**
   * Admit one employee (HR / admin). Creates a session when needed, using the
   * caller's live agent as parent (no system session).
   *
   * @param {string} roleId role id or template id
   * @param {{ by?: string, parent?: object, reason?: string }} [meta] audit metadata
   * @returns {Promise<object>} admitted role
   */
  async function admit(roleId, meta = {}) {
    let role = get(roleId)
    if (role === undefined) {
      const template = typeof store.template === 'function' ? store.template(String(roleId)) : undefined
      if (template === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色/模板 ${JSON.stringify(roleId)}。`)
      if (isDisabledTemplate(template.id)) throw new AgentSoftwareError('E_DISABLED', `模板 ${template.id} 已禁用。`)
      role = await hire(template.id, { parent: meta.parent, strictSession: true })
      return role
    }
    if (role.retired) throw new AgentSoftwareError('E_ROLE_RETIRED', `角色 ${roleId} 已退休。`)
    if (role.disabled) throw new AgentSoftwareError('E_DISABLED', `角色 ${roleId} 已禁用。`)
    if (role.sessionId === null) {
      const template = templateOf(role)
      if (template === undefined) throw new AgentSoftwareError('E_TEMPLATE_NOT_FOUND', `角色 ${roleId} 没有模板。`)
      await hire(template.id, { parent: meta.parent, reuseRoleId: role.id, strictSession: true })
    }
    const admitted = setMembership(role.id, 'in', { by: meta.by ?? 'HR', via: 'tool', reason: meta.reason ?? 'admitted' })
    ensureIdentityFor(admitted.id)
    return admitted
  }

  /**
   * Remove one employee from the current cohort and stop its runtime.
   *
   * @param {string} roleId role id
   * @param {{ by?: string, reason?: string }} [meta] audit metadata
   * @returns {Promise<object>} removed role
   */
  async function remove(roleId, meta = {}) {
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    setMembership(roleId, 'out', { by: meta.by ?? 'HR', via: 'tool', reason: meta.reason ?? 'removed' })
    try { ctx.get('agentSoftwareClientInbox')?.endFor?.(roleId, 'membership-out') } catch {}
    cancelScheduledFor(roleId, 'membership-out')
    await deactivate(roleId)
    return get(roleId)
  }

  /**
   * Best-effort stable OS identity creation (B1). Missing computers plugin is
   * normal: roles still work, identity is created when it becomes available.
   *
   * @param {string} roleId role id
   * @returns {void}
   */
  function ensureIdentityFor(roleId) {
    const identity = ctx.get('agentSoftwareIdentity')
    if (identity === undefined || typeof identity.ensure !== 'function') return
    try {
      const result = identity.ensure(roleId)
      if (result?.ok !== true && result?.code !== 'E_NOT_ADMITTED') {
        logger.warn?.(`[agent-software-roles] 角色 ${roleId} 身份创建失败：${result?.error ?? 'unknown'}`)
      }
    } catch (error) {
      logger.warn?.(`[agent-software-roles] 角色 ${roleId} 身份创建异常：${messageOf(error)}`, error)
    }
  }

  /**
   * Whether one role belongs to the configured management group.
   *
   * @param {string} roleId role id
   * @returns {boolean} management
   */
  function isManagement(roleId) {
    const role = get(roleId)
    const template = role !== undefined ? templateOf(role) : (typeof store.template === 'function' ? store.template(String(roleId)) : undefined)
    return template !== undefined && template.group === settings.managementGroup
  }

  /**
   * Templates that bootstrap into the initial cohort: management group minus disabled.
   *
   * @returns {object[]} templates
   */
  function initialAdmittedTemplates() {
    const templates = typeof store.templates === 'function' ? store.templates() : []
    return templates.filter(template => template?.group === settings.managementGroup && !isDisabledTemplate(template.id))
  }

  /**
   * Relative paths for one role directory.
   *
   * @param {string} roleId role id
   * @returns {object} relative paths
   */
  function pathsOf(roleId) {
    const base = `roles/${roleId}`
    return {
      base,
      profile: `${base}/profile.json`,
      state: `${base}/state.json`,
      tasks: `${base}/tasks.json`,
      inbox: `${base}/inbox.jsonl`,
      wakes: `${base}/wakes.jsonl`,
    }
  }

  /**
   * Local date string when the clock is unavailable.
   *
   * @returns {string} `YYYY-MM-DD`
   */
  function localDate() {
    const now = new Date()
    const pad = value => String(value).padStart(2, '0')
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  }

  /**
   * Current simulated stamp. Fallback chain: the live clock service, then the
   * persisted `clock.json` virtual instant, then wall-clock time.
   *
   * The middle step matters at company creation: the clock plugin may not be
   * registered yet when the roles plugin seeds the opening records (plugin
   * load order), and wall-clock time in a `*Virtual` field is a lie the board
   * then shows forever (round-1 rerun: the CEO opening task stamped 19:15
   * instead of virtual 08:00). `source` records which rung answered.
   *
   * @returns {{ date: string, time: string, at: string, source: 'clock' | 'clock.json' | 'wall' }} stamp
   */
  function stamp() {
    let live
    try {
      live = ctx.get('companyClock')?.now?.()
    } catch {
      live = undefined
    }
    if (typeof live?.date === 'string' && typeof live?.time === 'string' && live.time !== '') {
      return { date: live.date, time: live.time, at: new Date().toISOString(), source: 'clock' }
    }
    try {
      const doc = store.readJson('clock.json', null)
      if (typeof doc?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(doc.date)
        && typeof doc?.time === 'string' && /^\d{2}:\d{2}/.test(doc.time)) {
        return { date: doc.date, time: doc.time.slice(0, 5), at: new Date().toISOString(), source: 'clock.json' }
      }
    } catch {}
    return {
      date: localDate(),
      time: new Date().toTimeString().slice(0, 5),
      at: new Date().toISOString(),
      source: 'wall',
    }
  }

  /**
   * Clock snapshot for the hire prompt (and episode creation). Falls back to
   * the persisted `clock.json` the same way `stamp()` does, so a record never
   * carries wall-clock time in a virtual field just because the clock plugin
   * activates a moment later than this one.
   *
   * @returns {object | null} snapshot
   */
  function clockSnapshot() {
    let clock
    try {
      clock = ctx.get('companyClock')
    } catch {
      clock = undefined
    }
    if (clock !== undefined && typeof clock.now === 'function') {
      const now = clock.now()
      const panel = typeof clock.panel === 'function' ? clock.panel() : undefined
      return {
        ...now,
        startHour: panel?.startHour ?? 8,
        endHour: panel?.endHour ?? 18,
        timezone: panel?.timezone ?? '',
      }
    }
    const current = stamp()
    if (current.source === 'wall') return null
    let dayIndex = null
    try {
      const doc = store.readJson('clock.json', null)
      dayIndex = Number.isInteger(doc?.dayIndex) ? doc.dayIndex : null
    } catch {}
    return {
      date: current.date,
      time: current.time,
      dayIndex,
      startHour: 8,
      endHour: 18,
      timezone: '',
    }
  }

  /**
   * Emit one role event.
   *
   * @param {string} event event name
   * @param {object} payload event payload
   * @returns {void}
   */
  function emit(event, payload) {
    for (const handler of [...(handlers.get(event) ?? [])]) {
      try {
        handler(payload)
      } catch (error) {
        logger.error?.(`[agent-software-roles] ${event} 处理器抛错：${messageOf(error)}`, error)
      }
    }
  }

  /**
   * Subscribe one handler.
   *
   * @param {string} event event name
   * @param {(payload: object) => void} handler callback
   * @returns {() => void} unsubscribe
   */
  function on(event, handler) {
    if (!ROLE_EVENTS.includes(event)) {
      throw new AgentSoftwareError('E_EVENT', `未知角色事件 ${JSON.stringify(event)}；可用：${ROLE_EVENTS.join(', ')}。`)
    }
    if (typeof handler !== 'function') {
      throw new AgentSoftwareError('E_EVENT', `on(${JSON.stringify(event)}) 需要函数。`)
    }
    if (!handlers.has(event)) handlers.set(event, new Set())
    handlers.get(event).add(handler)
    return () => handlers.get(event)?.delete(handler)
  }

  /**
   * Read the raw state object.
   *
   * @param {string} roleId role id
   * @returns {object} state
   */
  function readState(roleId) {
    return store.readJson(pathsOf(roleId).state, {}) ?? {}
  }

  /**
   * Merge and persist one state patch.
   *
   * @param {string} roleId role id
   * @param {object} patch fields
   * @returns {object} new state
   */
  function patchState(roleId, patch) {
    const next = { ...readState(roleId), ...patch, updatedAt: new Date().toISOString() }
    store.writeJson(pathsOf(roleId).state, next)
    return next
  }

  /**
   * Merge one profile patch.
   *
   * @param {string} roleId role id
   * @param {object} patch fields
   * @returns {object} new profile
   */
  function patchProfile(roleId, patch) {
    const profile = store.readJson(pathsOf(roleId).profile, null)
    if (profile === null || typeof profile !== 'object') {
      throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `角色 ${roleId} 的 profile.json 不存在。`)
    }
    const next = { ...profile, ...patch, updatedAt: new Date().toISOString() }
    store.writeJson(pathsOf(roleId).profile, next)
    return next
  }

  /**
   * Read one role with its state.
   *
   * @param {string} roleId role id
   * @returns {object | undefined} role, or undefined when unknown
   */
  function get(roleId) {
    if (typeof roleId !== 'string' || !ROLE_ID_PATTERN.test(roleId)) return undefined
    const profile = store.readJson(pathsOf(roleId).profile, null)
    if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) return undefined
    const state = readState(roleId)
    const disabled = profile.disabled === true || isDisabledTemplate(profile.templateId)
    const membership = MEMBERSHIP_STATES.includes(profile.membership)
      ? profile.membership
      : defaultMembership(templateOf(profile))
    return {
      ...profile,
      membership,
      disabled,
      retired: state.retired === true,
      revision: Number.isInteger(profile.revision) ? profile.revision : 0,
      membershipUpdatedAt: typeof profile.membershipUpdatedAt === 'string' ? profile.membershipUpdatedAt : null,
      membershipUpdatedBy: typeof profile.membershipUpdatedBy === 'string' ? profile.membershipUpdatedBy : null,
      membershipReason: typeof profile.membershipReason === 'string' ? profile.membershipReason : '',
      state: ROLE_STATES.includes(state.state) ? state.state : 'offline',
      sessionId: typeof state.sessionId === 'string' && state.sessionId !== '' ? state.sessionId : null,
      wakeCount: Number.isInteger(state.wakeCount) ? state.wakeCount : 0,
      lastWakeAt: typeof state.lastWakeAt === 'string' ? state.lastWakeAt : null,
      idleSince: typeof state.idleSince === 'string' ? state.idleSince : null,
      currentTask: state.currentTask ?? null,
      stateUpdatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : null,
    }
  }

  /**
   * All roles, oldest first.
   *
   * @returns {object[]} roles
   */
  function list(options = {}) {
    const roles = []
    for (const roleId of store.list('roles')) {
      const role = get(roleId)
      if (role === undefined) continue
      if (options.membership !== undefined && role.membership !== options.membership) continue
      if (options.admittedOnly === true && !isAdmitted(role)) continue
      roles.push(role)
    }
    return roles.sort((left, right) => {
      const leftAt = String(left.createdAt ?? '')
      const rightAt = String(right.createdAt ?? '')
      if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    })
  }

  /**
   * Whether one role/template is admitted (in the current cohort).
   *
   * Accepts a role view or a role/template id; templates without profiles are
   * admitted only when their default membership is `in`.
   *
   * @param {object | string} input role view or id
   * @returns {boolean} admitted
   */
  function isAdmitted(input) {
    if (input !== null && typeof input === 'object') {
      return input.membership === 'in' && input.retired !== true && input.disabled !== true
    }
    const id = String(input ?? '')
    const role = get(id)
    if (role !== undefined) return isAdmitted(role)
    const template = typeof store.template === 'function' ? store.template(id) : undefined
    return template !== undefined && defaultMembership(template) === 'in'
  }

  /**
   * Admitted roles only (oldest first).
   *
   * @returns {object[]} roles
   */
  function listAdmitted() {
    return list({ admittedOnly: true })
  }

  /**
   * Occupancy probe for the clock's automatic day advance.
   *
   * The clock asks a boolean question; this answer is intentionally derived
   * from persisted role states on every call (never cached) so a wake or a
   * settlement that happened a moment ago is visible immediately. `resting`
   * counts as busy: a manually suspended role is still "on the books" and the
   * clock should not silently skip the day around it. Retired roles never
   * block the calendar.
   *
   * @returns {{ busy: boolean, working: string[], resting: string[], total: number }} occupancy
   */
  function occupancy() {
    const working = []
    const resting = []
    let total = 0
    for (const role of list()) {
      if (role.retired) continue
      total += 1
      if (role.state === 'working') working.push(role.id)
      else if (role.state === 'resting') resting.push(role.id)
    }
    return { busy: working.length > 0 || resting.length > 0, working, resting, total }
  }

  /**
   * The company's task queue: every open task on every non-retired role.
   *
   * This is the "any upcoming work?" answer the clock's automations ask before
   * acting (skip the empty rest of the day / pause waiting for tasks). Open
   * means `in_progress`/`queued` — exactly what the board counts as open — and
   * the scan reads the boards fresh on every call, never a cache: work that was
   * assigned a moment ago is visible immediately.
   *
   * @returns {{ pending: number, total: number, open: object[] }} queue view
   */
  function taskQueue() {
    let pending = 0
    let total = 0
    const open = []
    for (const role of list()) {
      if (role.retired) continue
      for (const task of readTasks(role.id)) {
        if (task === null || typeof task !== 'object') continue
        total += 1
        if (isScheduledStatus(task.status)) { pending += 1; continue }
        if (!isOpenStatus(task.status)) continue
        pending += 1
        open.push({ id: String(task.id ?? ''), roleId: role.id, title: String(task.title ?? '') })
      }
    }
    return { pending, total, open }
  }

  /**
   * Tell the clock new work arrived, so a `waiting-for-tasks` auto-pause
   * resumes. Never resumes a manual pause (the clock decides that).
   *
   * @param {string} source what arrived (`task` / `client` / `wake`)
   * @returns {void}
   */
  function notifyWorkArrived(source) {
    try {
      ctx.get('companyClock')?.notifyWorkArrived?.({ source })
    } catch (error) {
      logger.warn?.(`[agent-software-roles] 通知时钟“新工作到达”失败：${messageOf(error)}`, error)
    }
  }

  /**
   * Rebuild the session→role map from disk (survives restarts).
   *
   * @returns {void}
   */
  function refreshSessionMap() {
    for (const roleId of store.list('roles')) {
      try {
        const role = get(roleId)
        if (role?.sessionId !== null && role?.sessionId !== undefined) sessionToRole.set(role.sessionId, roleId)
      } catch (error) {
        logger.warn?.(`[agent-software-roles] 读取角色 ${roleId} 失败：${messageOf(error)}`, error)
      }
    }
  }

  /**
   * Recompute and apply a role's tool restriction, releasing the previous one.
   *
   * @param {object} role role
   * @returns {{ applied: boolean, allow: string[], reason?: string }} outcome
   */
  function refreshRestriction(role, agent) {
    const previous = restrictions.get(role.id)
    if (previous !== undefined) {
      try { previous() } catch {}
      restrictions.delete(role.id)
    }
    const live = agent ?? (role.sessionId === null ? undefined : ctx.get('agents')?.get?.(role.sessionId))
    if (live === undefined) return { applied: false, allow: [], reason: 'no-live-agent' }
    const outcome = applyRoleToolRestriction(ctx, role, live, toolProviders.list())
    if (outcome.release !== undefined) restrictions.set(role.id, outcome.release)
    if (!outcome.applied) {
      logger.warn?.(`[agent-software-roles] 角色 ${role.id} 的工具限制未生效：${outcome.reason ?? 'unknown'}`)
    }
    return outcome
  }

  /**
   * Resolve the parent agent for a new role session.
   *
   * @param {object | undefined} explicit explicit parent
   * @returns {object | undefined} live agent
   */
  function resolveParent(explicit) {
    if (explicit !== undefined && explicit !== null) return explicit
    const agents = ctx.get('agents')
    try {
      return agents?.currentInitiator?.()
    } catch {
      return undefined
    }
  }

  /**
   * Race one promise against the hire deadline.
   *
   * @param {Promise<any>} promise activation promise
   * @param {number} timeoutMs deadline
   * @param {string} label role id for the error
   * @returns {Promise<any>} activation
   */
  async function withDeadline(promise, timeoutMs, label) {
    let timer
    try {
      return await Promise.race([
        promise,
        new Promise((resolve, reject) => {
          timer = setTimeout(
            () => reject(new AgentSoftwareError('E_HIRE_TIMEOUT', `角色 ${label} 的子代理会话在 ${timeoutMs}ms 内没有发布完成。`, { details: { roleId: label, timeoutMs } })),
            timeoutMs,
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Resolve the provider/model pair for one role session.
   *
   * Explicit config wins. A blank pair falls back to DSH's
   * `agentDefaultModel.currentSelection()` (the model the profile selected for
   * normal root sessions). Never return a session with no route: the Agent loop
   * throws `agent "…" has no provider/model` on the first turn.
   *
   * @param {{ provider?: string, model?: string, reasoningEffort?: string } | undefined} explicit profile/config route
   * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined} route, or undefined when none is configured
   * @throws {AgentSoftwareError} `E_CONFIG` when only one half is set
   */
  function resolveModelSelection(explicit) {
    const provider = String(explicit?.provider ?? '').trim()
    const model = String(explicit?.model ?? '').trim()
    if ((provider === '') !== (model === '')) {
      throw new AgentSoftwareError('E_CONFIG', '角色会话的 model 与 modelProvider 必须成对设置。')
    }
    if (provider !== '' && model !== '') {
      return { provider, model, ...(explicit?.reasoningEffort === undefined ? {} : { reasoningEffort: String(explicit.reasoningEffort) }) }
    }
    let fallback
    try {
      fallback = ctx.get('agentDefaultModel')?.currentSelection?.()
    } catch {
      fallback = undefined
    }
    if (typeof fallback?.provider === 'string' && fallback.provider !== '' && typeof fallback?.model === 'string' && fallback.model !== '') {
      return { provider: fallback.provider, model: fallback.model, ...(fallback.reasoningEffort === undefined ? {} : { reasoningEffort: String(fallback.reasoningEffort) }) }
    }
    return undefined
  }

  /**
   * Start the role's persistent subagent session.
   *
   * @param {object} input start input
   * @param {object} input.role role profile
   * @param {object} input.template template
   * @param {object | undefined} input.parent parent agent
   * @returns {Promise<{ sessionId: string, activation: object, parentId: string | null }>} session
   * @throws {AgentSoftwareError} `E_NO_SUBAGENTS`, `E_NO_PARENT`, `E_HIRE_TIMEOUT`, `E_SESSION_START`
   */
  async function startSession({ role, template, parent }) {
    const subagents = ctx.get('subagents')
    if (subagents === undefined || typeof subagents.startActivation !== 'function') {
      throw new AgentSoftwareError(
        'E_NO_SUBAGENTS',
        '没有 subagents 服务：角色只能登记为 offline，无法创建常驻子代理会话。请先加载 DSH 子代理与一个 provider。',
      )
    }
    const resolvedParent = resolveParent(parent)
    if (resolvedParent === undefined) {
      throw new AgentSoftwareError(
        'E_NO_PARENT',
        '无法确定招聘方 Agent：hire() 需要由工具调用（currentInitiator）或显式传入 parent。',
      )
    }

    const resolution = resolveRoleTools(ctx, role, toolProviders.list())
    const prompt = buildRolePrompt({
      role,
      template,
      availableTools: resolution.available,
      missingTools: resolution.missing,
      clock: clockSnapshot(),
    })
    const spec = {
      provider: settings.subagentProvider,
      label: `role:${role.id}`,
      prompt: [{ type: 'text', text: prompt }],
      parent: resolvedParent,
      signal: AbortSignal.timeout(settings.hireTimeoutMs),
      maxDepth: 1,
      delivery: 'caller',
    }
    const selection = resolveModelSelection(role?.model)
    if (selection === undefined) {
      throw new AgentSoftwareError(
        'E_CONFIG',
        '没有可用的 provider/model：请在 agent-software-roles 配置 modelProvider/model，或让 DSH 提供 agentDefaultModel 默认模型。',
      )
    }
    spec.agentOptions = selection

    let activation
    try {
      activation = await withDeadline(subagents.startActivation(spec), settings.hireTimeoutMs, role.id)
    } catch (error) {
      if (error instanceof AgentSoftwareError) throw error
      throw new AgentSoftwareError('E_SESSION_START', `无法为角色 ${role.id} 创建子代理会话：${messageOf(error)}`, { cause: error })
    }

    const childId = activation?.childId
    if (typeof childId !== 'string' || childId === '') {
      throw new AgentSoftwareError(
        'E_SESSION_START',
        `子代理 provider「${settings.subagentProvider}」没有返回 childId：无法登记常驻会话（返回 ${JSON.stringify(activation?.childId ?? null)}）。`,
        { details: { roleId: role.id } },
      )
    }

    activations.set(role.id, activation)
    const parentId = typeof resolvedParent.id === 'string' ? resolvedParent.id : null
    if (activation.result !== undefined && typeof activation.result.then === 'function') {
      activation.result.then(
        result => {
          if (get(role.id)?.state === 'working') patchState(role.id, { state: 'idle', currentTask: null })
          logger.info?.(`[agent-software-roles] 角色 ${role.id} 的激活结束：${result?.stopReason ?? 'unknown'}`)
        },
        error => logger.warn?.(`[agent-software-roles] 角色 ${role.id} 的激活失败：${messageOf(error)}`, error),
      )
    }
    return { sessionId: childId, activation, parentId }
  }

  /**
   * Normalize a wake payload.
   *
   * @param {unknown} message string or `{ title, body }`
   * @returns {{ title: string, body: string }} normalized message
   */
  function normalizeMessage(message) {
    if (typeof message === 'string') {
      const body = message.trim()
      if (body === '') throw new AgentSoftwareError('E_WAKE', 'wake() 的消息不能为空。')
      const firstLine = body.split('\n')[0].trim()
      return { title: firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine, body }
    }
    if (message !== null && typeof message === 'object') {
      const title = String(message.title ?? '').trim() || '任务'
      const body = String(message.body ?? message.text ?? '').trim()
      if (body === '' && title === '任务') throw new AgentSoftwareError('E_WAKE', 'wake() 需要 title 或 body。')
      return { title, body }
    }
    throw new AgentSoftwareError('E_WAKE', 'wake() 的消息必须是字符串或 { title, body }。')
  }

  /**
   * Move a role that never got a session into `roles/_failed/`.
   *
   * `_failed` is not a valid role id (leading underscore), so `get()`/`list()`
   * ignore it: the roster stays honest while the evidence (profile, state and a
   * failure.json) is kept. Archive, never delete.
   *
   * @param {string} roleId role id
   * @param {{ reason?: string, templateId?: string }} [failure] why it failed
   * @returns {string} relative archive path
   */
  function archiveFailedRole(roleId, failure = {}) {
    const stampKey = new Date().toISOString().replace(/[-:.TZ]/g, '')
    const target = `roles/_failed/${roleId}-${stampKey}`
    const files = ['profile.json', 'state.json', 'tasks.json']
    for (const name of files) {
      try {
        const doc = store.readJson(`roles/${roleId}/${name}`, null)
        if (doc !== null) store.writeJson(`${target}/${name}`, doc)
      } catch {}
    }
    try {
      store.writeJson(`${target}/failure.json`, {
        roleId,
        reason: String(failure.reason ?? ''),
        templateId: failure.templateId ?? null,
        archivedAt: new Date().toISOString(),
      })
    } catch {}
    try { store.remove(`roles/${roleId}`) } catch {}
    return target
  }

  /**
   * Hire one role.
   *
   * @param {string} templateId template id
   * @param {{
   *   name?: string, model?: string, modelProvider?: string, parent?: object,
   *   strictSession?: boolean,
   * }} [hireOptions] hire options; `strictSession` makes a failed session throw a
   *   coded error (after registering the role as offline) instead of returning a
   *   `warning`. `hire_role` uses it so the model sees E_HIRE_TIMEOUT/E_NO_SUBAGENTS.
   * @returns {Promise<object>} the new role (may carry `warning` when the session could not start)
   */
  async function hire(templateId, hireOptions = {}) {
    const template = store.template(templateId)
    if (template === undefined) {
      throw new AgentSoftwareError(
        'E_TEMPLATE_NOT_FOUND',
        `没有角色模板 ${JSON.stringify(templateId)}；可用模板见 agentSoftwareStore.templates()。`,
      )
    }

    if (isDisabledTemplate(template.id)) {
      throw new AgentSoftwareError('E_DISABLED', `模板 ${template.id} 已被禁用（disabledTemplates），不能招聘/进组。`)
    }

    const strictSession = hireOptions.strictSession === true
    // `reuseRoleId` attaches a session to a role that already exists without one
    // (the default roles seeded at company init). Without it hire() would create
    // a duplicate CEO-2 instead of waking up the seeded one.
    const reuseRoleId = String(hireOptions.reuseRoleId ?? '').trim()
    const taken = new Set(store.list('roles'))
    const name = String(hireOptions.name ?? '').trim() || template.titleZh || template.title
    const roleId = reuseRoleId !== '' ? reuseRoleId : uniqueRoleId(template.id, name, taken)
    if (reuseRoleId !== '') {
      const existing = get(reuseRoleId)
      if (existing === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(reuseRoleId)}。`)
      if (existing.sessionId !== null) return existing
    }

    const model = String(hireOptions.model ?? settings.model).trim()
    const modelProvider = String(hireOptions.modelProvider ?? settings.modelProvider).trim()
    if ((model === '') !== (modelProvider === '')) {
      throw new AgentSoftwareError('E_CONFIG', 'hire() 的 model 与 modelProvider 必须成对设置。')
    }

    const createdAt = new Date().toISOString()
    const profile = {
      id: roleId,
      name,
      templateId: template.id,
      title: template.title,
      titleZh: template.titleZh ?? template.title,
      group: template.group ?? '',
      model: { provider: modelProvider, model },
      skills: Array.isArray(template.skills) ? [...template.skills] : [],
      defaultTools: Array.isArray(template.defaultTools) ? [...template.defaultTools] : [],
      systemPromptExtra: typeof template.systemPromptExtra === 'string' ? template.systemPromptExtra : '',
      hiringSessionId: null,
      context: '',
      contextUpdatedAt: null,
      createdAt,
      updatedAt: createdAt,
      membership: 'in',
      disabled: false,
      revision: 1,
      membershipUpdatedAt: createdAt,
      membershipUpdatedBy: 'hire',
      membershipReason: 'hired into cohort',
    }
    if (reuseRoleId === '') {
      store.writeJson(pathsOf(roleId).profile, profile)
      patchState(roleId, {
        state: 'offline',
        retired: false,
        sessionId: null,
        wakeCount: 0,
        lastWakeAt: null,
        currentTask: null,
        createdAt,
      })
    }

    let warning
    try {
      const liveRole = reuseRoleId === '' ? { ...profile, sessionId: null, defaultTools: profile.defaultTools } : { ...get(roleId), sessionId: null }
      const { sessionId, parentId, model: resolvedModel } = await startSession({
        role: liveRole,
        template,
        parent: hireOptions.parent,
      })
      patchProfile(roleId, { hiringSessionId: parentId, ...(resolvedModel === undefined ? {} : { model: { provider: resolvedModel.provider, model: resolvedModel.model } }) })
      patchState(roleId, { sessionId, state: 'idle' })
      sessionToRole.set(sessionId, roleId)
      ensureIdentityFor(roleId)
      const current = get(roleId)
      if (current !== undefined) refreshRestriction(current)
      logger.info?.(`[agent-software-roles] 已招聘 ${roleId}（${name}），会话 ${sessionId}`)
    } catch (error) {
      warning = messageOf(error)
      // A failed hire must not leave a person behind: the roster would count a
      // colleague who cannot be woken, and the next hire could reuse the zombie.
      const archived = archiveFailedRole(roleId, { reason: warning, templateId: template.id })
      logger.warn?.(`[agent-software-roles] 角色 ${roleId} 会话未建立，已回滚到 ${archived}：${warning}`, error)
      if (strictSession) {
        const code = error instanceof AgentSoftwareError ? error.code : 'E_SESSION_START'
        throw new AgentSoftwareError(
          code,
          `角色 ${roleId} 的常驻会话未建立，已回滚（归档到 ${archived}）：${warning}`,
          { cause: error, details: { roleId, name, templateId: template.id, archived } },
        )
      }
      return { id: roleId, name, templateId: template.id, warning, archived, failed: true }
    }

    const role = get(roleId)
    emit('role:created', { role, warning })
    return warning === undefined ? role : { ...role, warning }
  }

  /**
   * Wake one role with a task summary; resolves after inbox acceptance.
   *
   * @param {string} roleId role id
   * @param {string | { title?: string, body?: string }} message task summary
   * @param {{ kind?: 'task' | 'reply', from?: string, fromName?: string }} [options] delivery metadata
   * @returns {Promise<void>} resolves after delivery (never waits for the turn)
   */
  async function wake(roleId, message, options = {}) {
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    if (role.retired) throw new AgentSoftwareError('E_ROLE_RETIRED', `角色 ${roleId} 已退休，不能再唤醒。`)
    if (!isAdmitted(role)) throw new AgentSoftwareError('E_NOT_ADMITTED', `角色 ${roleId} 未进组（membership=${role.membership}），不能唤醒。`)
    if (role.state === 'resting') {
      throw new AgentSoftwareError('E_ROLE_RESTING', `角色 ${roleId} 正在休息；先 resume(${JSON.stringify(roleId)}) 再唤醒。`)
    }
    if (role.state === 'offline') {
      throw new AgentSoftwareError('E_ROLE_OFFLINE', `角色 ${roleId} 不在岗（下班/停用）；先 resume 或等下一个班次。`)
    }
    if (role.sessionId === null) {
      throw new AgentSoftwareError('E_NO_SESSION', `角色 ${roleId} 没有常驻子代理会话，无法唤醒。`)
    }
    const { title, body } = normalizeMessage(message)
    // New work is here: a `waiting-for-tasks` auto-pause must not sleep through
    // it. `wake()` is the single task-arrival announcer (`assign()` wakes too),
    // and customer replies arrive through the same path or `reply()` below.
    notifyWorkArrived(options.kind === 'reply' ? 'client' : 'task')

    const restriction = refreshRestriction(role)
    const resolution = resolveRoleTools(ctx, role, toolProviders.list())
    const currentStamp = stamp()
    const clock = clockSnapshot()
    const text = buildWakePrompt({
      title,
      body,
      at: new Date().toISOString(),
      availableTools: resolution.available,
      clock,
    })

    patchState(roleId, {
      state: 'working',
      lastWakeAt: currentStamp.at,
      wakeCount: role.wakeCount + 1,
      currentTask: { title, at: currentStamp.at },
    })
    const kind = options.kind === 'reply' ? 'reply' : 'task'
    // A1: `talk` already wrote its own `kind=talk` record and passes
    // `skipInbox`, so one message is one inbox line. Without this every talk
    // produced a second `kind=task` copy that looked like a human assignment.
    if (options.skipInbox !== true) {
      store.appendJsonl(pathsOf(roleId).inbox, {
        // Two clocks, on purpose: `at` is the wall clock (forensics), `atVirtual`
        // is company time (everything a human reads uses this one).
        at: new Date().toISOString(),
        atVirtual: `${currentStamp.date}T${currentStamp.time}:00`,
        date: currentStamp.date,
        time: currentStamp.time,
        kind,
        ...(kind === 'reply' ? { from: options.from ?? 'human', fromName: options.fromName ?? '客户' } : {}),
        title,
        body,
        ...(kind === 'reply' ? { message: body } : {}),
      })
    }

    let via
    try {
      const outcome = await delivery.deliver(role, text)
      via = outcome.via
    } catch (error) {
      patchState(roleId, { state: 'idle', currentTask: null })
      throw error instanceof AgentSoftwareError
        ? error
        : new AgentSoftwareError('E_WAKE', `唤醒角色 ${roleId} 失败：${messageOf(error)}`, { cause: error })
    }

    store.appendJsonl(pathsOf(roleId).wakes, {
      at: currentStamp.at,
      date: currentStamp.date,
      time: currentStamp.time,
      title,
      chars: text.length,
      via,
      tools: resolution.available,
      missing: resolution.missing,
    })
    emit('role:woke', {
      role,
      at: currentStamp.at,
      via,
      title,
      tools: resolution.available,
      missing: resolution.missing,
      restrictionApplied: restriction.applied,
    })
  }

  /**
   * Read one role's task list, tolerating a missing/corrupt file.
   *
   * @param {string} roleId role id
   * @returns {object[]} tasks
   */
  function readTasks(roleId) {
    try {
      const tasks = store.readJson(pathsOf(roleId).tasks, [])
      return Array.isArray(tasks) ? tasks : []
    } catch (error) {
      logger.warn?.(`[agent-software-roles] 读取 roles/${roleId}/tasks.json 失败`, error)
      return []
    }
  }

  /**
   * Write one role's task list back.
   *
   * @param {string} roleId role id
   * @param {object[]} tasks tasks
   * @returns {boolean} whether the write succeeded
   */
  /**
   * One role's task records (assignments + scheduled), newest last.
   *
   * @param {string} roleId role id
   * @returns {object[]} tasks
   */
  function roleTasks(roleId) {
    return readTasks(roleId)
  }

  function writeTasks(roleId, tasks) {
    try {
      store.writeJson(pathsOf(roleId).tasks, tasks)
      return true
    } catch (error) {
      logger.warn?.(`[agent-software-roles] 写回 roles/${roleId}/tasks.json 失败`, error)
      return false
    }
  }

  /**
   * Current recruitment requests (folded from the append-only log).
   *
   * @param {{ status?: string }} [options] filter
   * @returns {object[]} requests, newest first
   */
  function recruitmentRequests(options = {}) {
    const all = foldRecruitmentRequests(readRecruitmentEvents(store))
    const status = typeof options.status === 'string' ? options.status : ''
    return status === '' ? all : all.filter(request => request.status === status)
  }

  /**
   * HR requests a hire; the human approves it later and the *human session*
   * performs the actual `hire()` (roles must not spawn children themselves —
   * DSH refuses under a cold-resumed role: `agent has no active runtime owner`).
   *
   * @param {{ templateId?: string, group?: string, justification?: string, requestedBy?: string }} input request fields
   * @returns {object} the pending request
   */
  function requestRecruitment(input = {}) {
    const templateId = String(input.templateId ?? '').trim()
    if (templateId === '') throw new AgentSoftwareError('E_TASK', 'request_recruitment 需要 templateId。')
    const template = typeof store.template === 'function' ? store.template(templateId) : undefined
    if (template === undefined) {
      throw new AgentSoftwareError('E_TEMPLATE_NOT_FOUND', `没有岗位模板 ${JSON.stringify(templateId)}。`)
    }
    const current = stamp()
    const request = appendRecruitmentRequest(store, {
      templateId,
      group: String(input.group ?? template.group ?? ''),
      justification: String(input.justification ?? ''),
      requestedBy: String(input.requestedBy ?? ''),
      at: new Date().toISOString(),
      atVirtual: `${current.date}T${current.time}:00`,
    })
    logger.info?.(`[agent-software-roles] 招聘申请 ${request.id}（${templateId}）待人类批准`)
    return request
  }

  /**
   * Approve one request: the human session hires, and if the hire fails the
   * configured fallback chain decides who works instead (recorded).
   *
   * Idempotent: an already-approved request returns its original roleId and
   * never hires twice.
   *
   * @param {string} requestId request id
   * @param {{ parent?: object, approvedBy?: string }} [options] hiring parent
   * @returns {Promise<object>} outcome `{ request, action, roleId, fallback }`
   */
  async function approveRecruitment(requestId, options = {}) {
    const wanted = String(requestId ?? '').trim()
    if (wanted === '') throw new AgentSoftwareError('E_TASK', 'approve_recruitment 需要 requestId。')
    const existing = recruitmentRequests().find(request => request.id === wanted)
    if (existing === undefined) throw new AgentSoftwareError('E_TASK_NOT_FOUND', `没有招聘申请 ${JSON.stringify(wanted)}。`)
    if (existing.status === 'approved') {
      return { request: existing, action: 'already-approved', roleId: existing.roleId, fallback: existing.fallback ?? null }
    }
    if (existing.status === 'rejected') {
      return { request: existing, action: 'already-rejected', roleId: null, fallback: null }
    }
    const now = new Date().toISOString()
    try {
      // strictSession: a silent `{ failed: true }` would be counted as a hire.
      const role = await hire(existing.templateId, { parent: options.parent, strictSession: true })
      const roleId = role?.id ?? null
      const request = appendRecruitmentEvent(store, {
        type: 'approve',
        id: wanted,
        roleId,
        approvedBy: String(options.approvedBy ?? 'human'),
        at: now,
      })
      return { request: { ...existing, status: 'approved', roleId }, action: 'hired', roleId, fallback: null }
    } catch (error) {
      // Hire failed (e.g. no runtime owner): fall back deterministically.
      const decision = chooseFallbackRole({
        roles: list(),
        group: existing.group,
        exclude: [String(options.excludeRoleId ?? '')],
      })
      appendRecruitmentEvent(store, { type: 'approve', id: wanted, roleId: null, approvedBy: String(options.approvedBy ?? 'human'), at: now })
      appendRecruitmentEvent(store, {
        type: 'fallback',
        id: wanted,
        action: decision.action,
        roleId: decision.roleId,
        at: now,
      })
      store.appendJsonl(STAFFING_LOG, {
        requestId: wanted,
        templateId: existing.templateId,
        group: existing.group,
        action: decision.action,
        roleId: decision.roleId,
        reason: decision.reason,
        hireError: messageOf(error),
        at: now,
        atVirtual: `${stamp().date}T${stamp().time}:00`,
      })
      logger.warn?.(`[agent-software-roles] 招聘 ${wanted} 失败（${messageOf(error)}）→ 降级：${decision.action} ${decision.roleId ?? ''}`)
      if (decision.roleId !== null) {
        // A decision nobody is told about is not a decision: put the work on the
        // chosen role's board and wake it (same task model as assign_task).
        try {
          await assign(decision.roleId, {
            title: `承接招聘申请 ${wanted}`,
            body: `招聘 ${existing.templateId}（${existing.group || '未分组'}）未成功（${messageOf(error)}）。按降级链 ${decision.action}，由你承接该需求。`,
          })
        } catch (notifyError) {
          logger.warn?.(`[agent-software-roles] 降级承接通知 ${decision.roleId} 失败：${messageOf(notifyError)}`, notifyError)
        }
      }
      return {
        request: { ...existing, status: 'approved', fallback: { action: decision.action, roleId: decision.roleId } },
        action: decision.action,
        roleId: decision.roleId,
        fallback: decision,
        hireError: messageOf(error),
      }
    }
  }

  /**
   * Reject one request (no role is created).
   *
   * @param {string} requestId request id
   * @param {{ reason?: string }} [options] reason
   * @returns {object} the rejected request
   */
  function rejectRecruitment(requestId, options = {}) {
    const wanted = String(requestId ?? '').trim()
    const existing = recruitmentRequests().find(request => request.id === wanted)
    if (existing === undefined) throw new AgentSoftwareError('E_TASK_NOT_FOUND', `没有招聘申请 ${JSON.stringify(wanted)}。`)
    if (existing.status !== 'pending') return existing
    appendRecruitmentEvent(store, {
      type: 'reject',
      id: wanted,
      reason: String(options.reason ?? ''),
      at: new Date().toISOString(),
    })
    return { ...existing, status: 'rejected', reason: String(options.reason ?? '') }
  }

  /**
   * Current episode, created on first use.
   *
   * The episode is the project boundary: tasks carry its id, and starting a new
   * one archives the previous tasks instead of mixing two projects on the board.
   *
   * @returns {object} episode record
   */
  function episodeOf() {
    const existing = readEpisode(store)
    if (existing !== null) return existing
    return createEpisode(store, { nowIso: new Date().toISOString(), clock: clockSnapshot() })
  }

  /**
   * Start a new episode: archive every current task, then rotate the record.
   *
   * Archiving is a move into `archive/tasks-<ts>.json` (RUNBOOK §9: archive, do
   * not delete). The archived document keeps the old episode id, so old tasks
   * remain findable without appearing on the current board.
   *
   * @returns {{ previous: object | null, episode: object, archived: string | null, tasks: number }} outcome
   */
  function startEpisode() {
    const previous = episodeOf()
    const nowIso = new Date().toISOString()
    const perRole = {}
    let total = 0
    for (const role of list()) {
      const tasks = readTasks(role.id)
      if (tasks.length === 0) continue
      perRole[role.id] = tasks
      total += tasks.length
      writeTasks(role.id, [])
    }
    let archived = null
    if (total > 0) {
      archived = `archive/tasks-${nowIso.replace(/[-:.TZ]/g, '')}.json`
      store.writeJson(archived, {
        episode: previous,
        archivedAt: nowIso,
        counts: { tasks: total, roles: Object.keys(perRole).length },
        tasks: perRole,
      })
    }
    const episode = createEpisode(store, { nowIso, clock: clockSnapshot() })
    logger.info?.(`[agent-software-roles] 新 episode ${episode.id}：归档 ${total} 个旧任务 → ${archived ?? '(无)'}`)
    return { previous, episode, archived, tasks: total }
  }

  /**
   * Episode + derived calendar for panels and tools.
   *
   * @returns {object} view with `projectDay` / `dayIndex` / `label`
   */
  function episodeView() {
    const episode = episodeOf()
    const current = stamp()
    const clock = clockSnapshot()
    const dayIndex = Number.isInteger(clock?.dayIndex) ? clock.dayIndex : null
    const projectDay = projectDayOf(episode, dayIndex)
    return {
      id: episode.id,
      startedAt: episode.startedAt ?? null,
      startedDayIndex: Number.isInteger(episode.startedDayIndex) ? episode.startedDayIndex : null,
      startedVirtual: episode.startedVirtual ?? null,
      dayIndex,
      projectDay,
      label: dayLabel(projectDay, dayIndex),
      date: current.date,
      time: current.time,
    }
  }

  /**
   * Schedule one future task and arm its clock timer.
   *
   * @param {{ roleId?: string, title?: string, body?: string, dueAt?: string, inMinutes?: number, priority?: string, createdBy?: string }} input fields
   * @returns {object} scheduled task
   */
  function createScheduledTask(input = {}) {
    const roleId = String(input.roleId ?? '').trim()
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    if (role.retired) throw new AgentSoftwareError('E_ROLE_RETIRED', `角色 ${roleId} 已退休。`)
    if (!isAdmitted(role)) throw new AgentSoftwareError('E_NOT_ADMITTED', `角色 ${roleId} 未进组，不能排任务。`)
    const title = String(input.title ?? '').trim()
    if (title === '') throw new AgentSoftwareError('E_TASK', 'createScheduledTask() 需要非空 title。')
    const clock = ctx.get('companyClock')
    const nowMs = Date.parse(String(clock?.now?.()?.iso ?? new Date().toISOString()))
    let dueMs
    if (Number.isFinite(Number(input.inMinutes)) && Number(input.inMinutes) > 0) {
      dueMs = nowMs + Number(input.inMinutes) * 60_000
    } else {
      dueMs = Date.parse(String(input.dueAt ?? ''))
    }
    if (!Number.isFinite(dueMs)) throw new AgentSoftwareError('E_BAD_ARGS', '需要合法的 dueAt 或 inMinutes。')
    if (dueMs <= nowMs) throw new AgentSoftwareError('E_BAD_ARGS', '排期时间必须在未来。')
    const tasks = readTasks(roleId)
    const record = createScheduledTaskRecord({
      id: taskId(),
      roleId,
      title,
      body: String(input.body ?? '').trim(),
      dueAt: new Date(dueMs).toISOString(),
      dueVirtual: clock?.now?.()?.iso ?? null,
      nowIso: new Date().toISOString(),
      clockIso: clockSnapshot() === null ? null : `${clockSnapshot().date}T${clockSnapshot().time}:00`,
      priority: String(input.priority ?? 'normal').toLowerCase(),
      createdBy: String(input.createdBy ?? 'system'),
      episode: episodeOf().id,
    })
    tasks.push(record)
    if (writeTasks(roleId, tasks) !== true) throw new AgentSoftwareError('E_STORE', `写角色 ${roleId} 的任务失败。`)
    armScheduledTask(record)
    return record
  }

  /**
   * Arm one scheduled task's timer.
   *
   * @param {object} task scheduled task
   * @returns {void}
   */
  function armScheduledTask(task) {
    const clock = ctx.get('companyClock')
    if (clock === undefined || typeof clock.scheduleTimer !== 'function') return
    const key = `${task.roleId}|${task.id}`
    const previous = scheduledTimers.get(key)
    if (previous !== undefined) { try { clock.cancelTimer?.(previous) } catch {} }
    try {
      const timerId = clock.scheduleTimer(task.dueAt, () => { void triggerScheduledTask(task.roleId, task.id) })
      scheduledTimers.set(key, timerId)
      const tasks = readTasks(task.roleId)
      const found = findTask(tasks, task.id)
      if (found !== undefined) { found.timerId = timerId; writeTasks(task.roleId, tasks) }
    } catch (error) {
      logger.warn?.(`[agent-software-roles] 排期任务 ${task.id} 定时失败：${messageOf(error)}`, error)
    }
  }

  /**
   * Fire one scheduled task: transition to in_progress and wake its role.
   *
   * @param {string} roleId role id
   * @param {string} taskIdValue task id
   * @returns {Promise<void>} resolves after wake attempt
   */
  async function triggerScheduledTask(roleId, taskIdValue) {
    const role = get(roleId)
    const tasks = readTasks(roleId)
    const task = findTask(tasks, taskIdValue)
    if (task === undefined || task.status !== 'scheduled') return
    if (role === undefined || role.retired || !isAdmitted(role)) {
      task.status = 'cancelled'
      task.cancelReason = 'role not admitted'
      task.updatedAt = new Date().toISOString()
      writeTasks(roleId, tasks)
      return
    }
    const clock = ctx.get('companyClock')
    const phase = clock?.now?.()?.phase
    if (phase !== undefined && phase !== 'working') {
      const next = clock?.now?.()?.nextShiftStart
      if (typeof next === 'string' && Number.isFinite(Date.parse(next))) {
        task.dueAt = new Date(next).toISOString()
        task.updatedAt = new Date().toISOString()
        writeTasks(roleId, tasks)
        armScheduledTask(task)
      }
      return
    }
    const current = stamp()
    task.status = 'in_progress'
    task.startedAt = new Date().toISOString()
    task.startedVirtual = `${current.date}T${current.time}:00`
    task.updatedAt = task.startedAt
    task.timerId = null
    if (writeTasks(roleId, tasks) !== true) return
    try {
      await wake(roleId, { title: task.title, body: withCompletionHint(task.body === '' ? task.title : task.body, task.id) })
    } catch (error) {
      task.status = 'failed'
      task.error = messageOf(error)
      task.updatedAt = new Date().toISOString()
      writeTasks(roleId, tasks)
    }
  }

  /**
   * Update a not-yet-due scheduled task.
   *
   * @param {string} roleId role id
   * @param {string} id task id
   * @param {{ title?: string, body?: string, dueAt?: string, inMinutes?: number, priority?: string }} patch fields
   * @returns {object} updated task
   */
  function updateScheduledTask(roleId, id, patch = {}) {
    const tasks = readTasks(roleId)
    const task = findTask(tasks, id)
    if (task === undefined) throw new AgentSoftwareError('E_TASK_NOT_FOUND', `角色 ${roleId} 没有任务 ${id}。`)
    if (task.status !== 'scheduled') throw new AgentSoftwareError('E_TASK', '只能修改未到期的 scheduled 任务。')
    if (patch.title !== undefined) {
      const title = String(patch.title).trim()
      if (title === '') throw new AgentSoftwareError('E_BAD_ARGS', 'title 不能为空。')
      task.title = title
    }
    if (patch.body !== undefined) task.body = String(patch.body ?? '')
    if (patch.priority !== undefined) task.priority = String(patch.priority).toLowerCase()
    if (patch.inMinutes !== undefined || patch.dueAt !== undefined) {
      const clock = ctx.get('companyClock')
      const nowMs = Date.parse(String(clock?.now?.()?.iso ?? new Date().toISOString()))
      const dueMs = Number.isFinite(Number(patch.inMinutes)) ? nowMs + Number(patch.inMinutes) * 60_000 : Date.parse(String(patch.dueAt ?? ''))
      if (!Number.isFinite(dueMs) || dueMs <= nowMs) throw new AgentSoftwareError('E_BAD_ARGS', '排期时间必须是未来。')
      task.dueAt = new Date(dueMs).toISOString()
    }
    task.updatedAt = new Date().toISOString()
    if (writeTasks(roleId, tasks) !== true) throw new AgentSoftwareError('E_STORE', '写任务失败。')
    armScheduledTask(task)
    return task
  }

  /**
   * Cancel a scheduled task.
   *
   * @param {string} roleId role id
   * @param {string} id task id
   * @param {{ reason?: string }} [options] reason
   * @returns {object} cancelled task
   */
  function cancelScheduledTask(roleId, id, options = {}) {
    const tasks = readTasks(roleId)
    const task = findTask(tasks, id)
    if (task === undefined) throw new AgentSoftwareError('E_TASK_NOT_FOUND', `角色 ${roleId} 没有任务 ${id}。`)
    if (task.status !== 'scheduled') throw new AgentSoftwareError('E_TASK', '只能取消未到期的 scheduled 任务。')
    task.status = 'cancelled'
    task.cancelReason = String(options.reason ?? 'cancelled')
    task.updatedAt = new Date().toISOString()
    const key = `${roleId}|${id}`
    const timer = scheduledTimers.get(key)
    if (timer !== undefined) { try { ctx.get('companyClock')?.cancelTimer?.(timer) } catch {} scheduledTimers.delete(key) }
    if (writeTasks(roleId, tasks) !== true) throw new AgentSoftwareError('E_STORE', '写任务失败。')
    return task
  }

  /** Cancel every scheduled task of one role (membership removal). @param {string} roleId role id @param {string} reason reason @returns {number} count */
  function cancelScheduledFor(roleId, reason = 'membership-out') {
    let count = 0
    for (const task of readTasks(roleId)) {
      if (!isScheduledStatus(task?.status)) continue
      try { cancelScheduledTask(roleId, task.id, { reason }); count += 1 } catch {}
    }
    return count
  }

  /** Re-arm all persisted scheduled tasks after restart/clock bind. @returns {number} armed */
  function rearmScheduledTasks() {
    let armed = 0
    for (const role of list()) {
      if (!isAdmitted(role)) continue
      for (const task of readTasks(role.id)) {
        if (!isScheduledStatus(task?.status)) continue
        armScheduledTask(task)
        armed += 1
      }
    }
    return armed
  }

  /**
   * Explicitly close one task as done.
   *
   * This is the only writer of `done`: completion is reported by the role (or
   * by the human session), never inferred from a process event.
   *
   * @param {string} roleId role id
   * @param {string} taskId task id
   * @param {{ result?: unknown, artifacts?: unknown, by?: string }} [options] completion details
   * @returns {object} the updated task
   */
  function completeTask(roleId, taskId, options = {}) {
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    const tasks = readTasks(roleId)
    const task = findTask(tasks, taskId)
    if (task === undefined) {
      throw new AgentSoftwareError('E_TASK_NOT_FOUND', `角色 ${roleId} 没有任务 ${JSON.stringify(taskId)}。`, {
        details: { roleId, taskId, openTasks: tasks.filter(item => isOpenStatus(item?.status)).map(item => item.id) },
      })
    }
    if (task.status === 'scheduled') {
      throw new AgentSoftwareError('E_TASK', `任务 ${taskId} 还没到期；用取消或改期，不要 complete。`)
    }
    const current = stamp()
    const outcome = completeTaskRecord(task, {
      result: options.result,
      artifacts: options.artifacts,
      by: options.by ?? 'unknown',
      nowIso: new Date().toISOString(),
      clockIso: `${current.date}T${current.time}:00`,
    })
    if (outcome.changed === true && writeTasks(roleId, tasks) !== true) {
      throw new AgentSoftwareError('E_STORE', `写回角色 ${roleId} 的任务失败。`)
    }
    // A role with no open task is not "working" any more. Without this the role
    // stayed `working` forever after its last task (round-2 R2-7: the project was
    // delivered while the product manager still showed as busy), because the
    // only "turn ended" signal is unreliable for resident sessions.
    const stillOpen = tasks.filter(task => isOpenStatus(task?.status)).length
    if (stillOpen === 0 && get(roleId)?.state === 'working') {
      patchState(roleId, { state: 'idle', currentTask: null, idleSince: new Date().toISOString() })
    }
    return outcome.task
  }

  /**
   * Declare overdue open tasks stale (never done).
   *
   * Runs on the panel read path and on the clock's hour tick, so a stuck task
   * becomes visible without anyone having to call anything.
   *
   * @returns {{ changed: number }} sweep summary
   */
  function sweepStaleTasks() {
    const current = stamp()
    const clockIso = `${current.date}T${current.time}:00`
    const nowIso = new Date().toISOString()
    let changed = 0
    for (const role of list()) {
      const tasks = readTasks(role.id)
      if (tasks.length === 0) continue
      const result = sweepTaskList(tasks, { nowIso, clockIso, staleAfterHours: settings.staleAfterHours })
      if (result.changed > 0) {
        if (writeTasks(role.id, tasks) === true) changed += result.changed
        else logger.warn?.(`[agent-software-roles] 角色 ${role.id} 的 ${result.changed} 个超时任务未能落盘`)
      }
    }
    return { changed }
  }

  /**
   * Task board view for the panel and the taskview tools.
   *
   * @returns {{ counts: Record<string, number>, rows: object[], delivered: number, staleAfterHours: number }} view
   */
  function tasksView() {
    const current = stamp()
    sweepStaleTasks()
    const episode = episodeOf()
    const perRole = list().map(role => ({
      roleId: role.id,
      roleName: role.name,
      // Tasks without an episode predate the episode boundary; they belong to
      // the archived past, so the current board hides them.
      tasks: readTasks(role.id).filter(task => sameEpisode(task?.episode, episode.id)),
    }))
    const view = summarizeTasks(perRole, {
      nowIso: new Date().toISOString(),
      clockIso: `${current.date}T${current.time}:00`,
    })
    return { ...view, staleAfterHours: settings.staleAfterHours, episode }
  }

  /**
   * Append the explicit-completion requirement to a wake message.
   *
   * The second trial only closed its task because the *prompt* spelled
   * `complete_task` out by hand. That makes delivery depend on the human
   * remembering, so the requirement is appended here instead — a role that never
   * calls `complete_task` is stale by design, not by accident.
   *
   * @param {string} text wake body
   * @param {string} id task id
   * @returns {string} body with the hint
   */
  function withCompletionHint(text, id) {
    if (settings.autoCompletionHint !== true) return text
    const hint = `[收口要求] 完成后必须调用 complete_task(taskId="${id}", result="<一句话结论>", artifacts=[<产物路径>])；未调用将被标记为 stale，且不计入已交付。`
    return `${text}\n\n${hint}`
  }

  /**
   * Append the human's answer to `client/replies.jsonl` via the client plugin.
   *
   * @param {object} pluginCtx cordis context
   * @param {unknown} repliedTo client request id
   * @param {string} message reply text
   * @param {string} atVirtual virtual instant
   * @param {object} logger logger
   * @returns {object | null} the appended reply record, or null when not applicable
   */
  function writeClientReply(pluginCtx, repliedTo, message, atVirtual, logger) {
    const requestId = typeof repliedTo === 'string' ? repliedTo.trim() : ''
    if (requestId === '') return null
    try {
      const inbox = pluginCtx?.get?.('agentSoftwareClient')
      const outcome = inbox?.reply?.({ requestId, message, atVirtual })
      if (outcome?.ok === true) return outcome.reply ?? null
      logger?.warn?.(`[agent-software-roles] 写客户回执失败：${outcome?.error ?? 'agentSoftwareClient.reply() 不可用'}`)
      return null
    } catch (error) {
      logger?.warn?.('[agent-software-roles] 写客户回执失败', error)
      return null
    }
  }

  /**
   * Whole company roster: templates ∪ existing role profiles.
   *
   * A template without a profile is an out-of-group employee ("假死"): it has
   * no session/computer and appears only in management views (`includeOut`).
   *
   * @param {{ includeOut?: boolean, includeRetired?: boolean }} [options] filters
   * @returns {{ employees: object[], total: number, counts: object }} roster
   */
  function roster(options = {}) {
    const includeOut = options.includeOut === true
    const includeRetired = options.includeRetired === true
    const templates = typeof store.templates === 'function' ? store.templates() : []
    const roles = list()
    const byTemplate = new Map()
    const leftovers = []
    for (const role of roles) {
      const templateId = String(role.templateId ?? '')
      if (templateId !== '' && !byTemplate.has(templateId)) byTemplate.set(templateId, role)
      else leftovers.push(role)
    }

    const entries = []
    for (const template of templates) {
      const role = byTemplate.get(template.id)
      byTemplate.delete(template.id)
      const membership = role !== undefined ? membershipOf(role) : defaultMembership(template)
      const disabled = role !== undefined ? role.disabled === true : isDisabledTemplate(template.id)
      entries.push({
        roleId: role?.id ?? String(template.id),
        templateId: String(template.id),
        name: role?.name ?? (typeof template.personaName === 'string' && template.personaName !== '' ? template.personaName : (template.titleZh ?? template.title ?? template.id)),
        title: role?.titleZh ?? template.titleZh ?? template.title ?? '',
        group: role?.group ?? template.group ?? 'Ungrouped',
        membership,
        disabled,
        retired: role?.retired === true,
        state: role?.state ?? 'offline',
        sessionId: role?.sessionId ?? null,
        hasProfile: role !== undefined,
        isDefault: template.isDefault === true,
        revision: Number.isInteger(role?.revision) ? role.revision : 0,
      })
    }
    for (const role of [...byTemplate.values(), ...leftovers]) {
      entries.push({
        roleId: role.id,
        templateId: String(role.templateId ?? ''),
        name: role.name ?? role.id,
        title: role.titleZh ?? role.title ?? '',
        group: role.group ?? 'Ungrouped',
        membership: membershipOf(role),
        disabled: role.disabled === true,
        retired: role.retired === true,
        state: role.state,
        sessionId: role.sessionId ?? null,
        hasProfile: true,
        isDefault: role.isDefault === true,
        revision: Number.isInteger(role.revision) ? role.revision : 0,
      })
    }

    const visible = entries.filter(entry => {
      if (entry.retired === true && !includeRetired) return false
      if (entry.membership !== 'in' && !includeOut) return false
      return true
    })
    visible.sort((left, right) => {
      const leftFirst = /^leadership/i.test(left.group) ? 0 : 1
      const rightFirst = /^leadership/i.test(right.group) ? 0 : 1
      if (leftFirst !== rightFirst) return leftFirst - rightFirst
      const groupOrder = String(left.group).localeCompare(String(right.group))
      if (groupOrder !== 0) return groupOrder
      return String(left.name).localeCompare(String(right.name)) || String(left.roleId).localeCompare(String(right.roleId))
    })
    return {
      employees: visible,
      total: visible.length,
      counts: {
        admitted: entries.filter(entry => entry.membership === 'in' && !entry.retired).length,
        out: entries.filter(entry => entry.membership === 'out' && !entry.disabled && !entry.retired).length,
        disabled: entries.filter(entry => entry.disabled === true).length,
        retired: entries.filter(entry => entry.retired === true).length,
      },
    }
  }

  /**
   * Roles grouped for the roster view, Leadership first (upstream `/api/state`).
   *
   * @param {{ includeOut?: boolean, includeRetired?: boolean }} [options] filters
   * @returns {{ groups: { group: string, count: number, roles: object[] }[], total: number }} roster
   */
  function groupRoster(options = {}) {
    const entries = roster({
      includeOut: options.includeOut === true,
      includeRetired: options.includeRetired === true,
    }).employees
    const buckets = new Map()
    for (const entry of entries) {
      const group = typeof entry.group === 'string' && entry.group !== '' ? entry.group : 'Ungrouped'
      if (!buckets.has(group)) buckets.set(group, [])
      buckets.get(group).push(entry)
    }
    const order = [...buckets.keys()].sort((left, right) => {
      const leftFirst = /^leadership/i.test(left) ? 0 : 1
      const rightFirst = /^leadership/i.test(right) ? 0 : 1
      if (leftFirst !== rightFirst) return leftFirst - rightFirst
      return left.localeCompare(right)
    })
    return {
      groups: order.map(group => ({
        group,
        count: buckets.get(group).length,
        roles: buckets.get(group).map(role => ({
          id: role.roleId,
          roleId: role.roleId,
          name: role.name,
          title: role.title,
          group,
          membership: role.membership,
          disabled: role.disabled,
          state: role.state,
          retired: role.retired === true,
          templateId: role.templateId ?? null,
        })),
      })),
      total: entries.length,
    }
  }

  /**
   * Assign the CEO the customer-communication task on company creation.
   *
   * Upstream opens the company with "Day 1: the CEO talks to the client": the
   * kickoff work exists before anybody acts, so the clock's day-start check
   * finds an upcoming task and the company starts running instead of
   * auto-pausing "waiting for tasks". Idempotent: a CEO board that already
   * holds an open customer-communication task is left alone.
   *
   * The record is stamped with **virtual** time. When the clock plugin is not
   * registered yet at this instant (plugin load order), the virtual fields stay
   * `null` and `restampOpeningRecords()` fills them the moment the clock binds
   * — wall-clock time must never leak into a `*Virtual` field (round-1 rerun:
   * the opening task read `startedVirtual = 19:15` instead of virtual 08:00).
   *
   * @returns {object | null} the task record, or null when there is no CEO
   */
  function seedCustomerCommunicationTask() {
    const ceo = get('CEO') ?? list().find(role => role.templateId === 'CEO' && role.retired !== true)
    if (ceo === undefined || ceo.retired === true) return null
    const tasks = readTasks(ceo.id)
    const existing = tasks.find(task => task?.kind === 'customer-communication' && isOpenStatus(task?.status))
    if (existing !== undefined) return existing
    const nowIso = new Date().toISOString()
    const current = stamp()
    const virtual = current.source === 'wall' ? null : `${current.date}T${current.time}:00`
    const record = createTaskRecord({
      id: taskId(),
      roleId: ceo.id,
      title: language === 'en' ? 'Customer communication' : '客户沟通',
      body: language === 'en'
        ? 'Company kickoff: talk to the customer, collect and confirm what to build today (talk_to_client / reply to client messages), then close this task with complete_task.'
        : '公司开局任务：与客户沟通，收集并确认今天的项目需求（talk_to_client / 回复客户消息）。完成后调用 complete_task 收口。',
      nowIso,
      clockIso: virtual,
    })
    record.kind = 'customer-communication'
    record.episode = episodeOf().id
    if (virtual === null) record.pendingVirtualStamp = true
    store.writeJson(pathsOf(ceo.id).tasks, [...tasks, record])
    logger.info?.(`[agent-software-roles] 公司创建：CEO 承接客户沟通任务（${record.id}${virtual === null ? '，虚拟时间戳待时钟绑定后补写' : ''}），公司开始运行，不自动暂停。`)
    return record
  }

  /**
   * Fill virtual timestamps that could not be stamped at creation.
   *
   * Runs when the clock binds (which may be after this plugin activated): the
   * opening task and the episode record get the real virtual instant, so the
   * board shows 08:00 instead of a wall-clock reading.
   *
   * @returns {number} how many records were repaired
   */
  function restampOpeningRecords() {
    const current = stamp()
    if (current.source === 'wall') return 0
    const virtual = `${current.date}T${current.time}:00`
    let repaired = 0
    const ceo = get('CEO') ?? list().find(role => role.templateId === 'CEO' && role.retired !== true)
    if (ceo !== undefined && ceo.retired !== true) {
      const tasks = readTasks(ceo.id)
      let changed = false
      for (const task of tasks) {
        if (task?.pendingVirtualStamp !== true) continue
        task.atVirtual = virtual
        task.startedVirtual = virtual
        delete task.pendingVirtualStamp
        task.updatedAt = new Date().toISOString()
        changed = true
        repaired += 1
      }
      if (changed) store.writeJson(pathsOf(ceo.id).tasks, tasks)
    }
    try {
      const episode = readEpisode(store)
      if (episode !== null && episode.startedVirtual === null) {
        store.writeJson('episode.json', { ...episode, startedVirtual: virtual })
        repaired += 1
      }
    } catch {}
    if (repaired > 0) logger.info?.(`[agent-software-roles] 时钟已绑定：补写 ${repaired} 条开局记录的虚拟时间戳（${virtual}）`)
    return repaired
  }

  /**
   * Initialize missing membership fields and align disabled templates.
   *
   * R1 is intentionally non-destructive: out-of-group roles keep their files
   * and (if the runtime still owns one) their session for R2 cleanup, but their
   * state becomes offline and every wake/list path filters them out.
   *
   * @returns {{ changed: string[] }} roles whose membership was initialized
   */
  function migrateMembership() {
    const changed = []
    for (const role of list()) {
      const template = templateOf(role)
      const disabled = isDisabledTemplate(role.templateId)
      const desired = disabled ? 'out' : (role.membership === 'in' ? 'in' : defaultMembership(template))
      const needs = role.membership !== desired || role.disabled !== disabled
      if (!needs) continue
      patchProfile(role.id, {
        membership: desired,
        disabled,
        revision: (Number.isInteger(role.revision) ? role.revision : 0) + 1,
        membershipUpdatedAt: new Date().toISOString(),
        membershipUpdatedBy: 'bootstrap',
        membershipReason: disabled ? 'disabled template' : 'initial cohort',
      })
      if (desired === 'out' && role.state !== 'offline') {
        patchState(role.id, { state: 'offline', currentTask: null })
      }
      appendMembershipLog({
        roleId: role.id,
        templateId: role.templateId ?? null,
        action: disabled ? 'disable' : 'bootstrap',
        from: role.membership,
        to: desired,
        by: 'system',
        via: 'bootstrap',
        reason: disabled ? 'disabled template' : 'initial cohort',
        revisionBefore: Number.isInteger(role.revision) ? role.revision : 0,
        revisionAfter: (Number.isInteger(role.revision) ? role.revision : 0) + 1,
        disabled,
      })
      changed.push(role.id)
    }
    return { changed }
  }

  /**
   * Ensure the company-root Agent that owns bootstrap role sessions.
   *
   * This is initialization code, not a human/system session: the root is
   * created programmatically through `ctx.agents.create()` (blank, so DSH's
   * session list hides it), persisted by id, and resumed on restart with the
   * configured/default model route. Role sessions simply hang off it in the tree.
   *
   * @returns {Promise<object | undefined>} live root Agent, or undefined when
   *   the platform has no agent factory in this context
   */
  async function ensureCompanyRoot() {
    const agents = ctx.get('agents')
    if (agents === undefined || agents === null || typeof agents.create !== 'function') return undefined
    const selection = resolveModelSelection({ provider: settings.modelProvider, model: settings.model })
    const saved = store.readJson('company-root.json', null)
    const savedId = typeof saved?.sessionId === 'string' && saved.sessionId !== '' ? saved.sessionId : null
    if (savedId !== null) {
      const live = agents.get?.(savedId)
      if (live !== undefined) return live
      if (typeof agents.resume === 'function') {
        try {
          companyRootHandle = await agents.resume({ resumeSessionId: savedId, ...(selection === undefined ? {} : { agentOptions: selection }) })
          return companyRootHandle.agent
        } catch (error) {
          logger.warn?.(`[agent-software-roles] 公司根会话恢复失败，将重建：${messageOf(error)}`, error)
        }
      }
    }
    if (typeof agents.create !== 'function') return undefined
    const sessionId = randomUUID()
    try {
      if (selection === undefined) {
        logger.warn?.('[agent-software-roles] 无法创建公司根会话：没有配置 modelProvider/model，也没有 agentDefaultModel 默认模型。')
        return undefined
      }
      companyRootHandle = await agents.create({
        sessionId,
        meta: { cwd: store.root },
        agentOptions: selection,
      })
      store.writeJson('company-root.json', {
        sessionId,
        createdAt: new Date().toISOString(),
        purpose: 'company-root for bootstrap role sessions (not a human/system actor)',
      })
      logger.info?.(`[agent-software-roles] 已创建公司根会话 ${sessionId}（用于 bootstrap，不进入 UI 员工列表）`)
      return companyRootHandle.agent
    } catch (error) {
      logger.warn?.(`[agent-software-roles] 公司根会话创建失败：${messageOf(error)}`, error)
      companyRootHandle = null
      return undefined
    }
  }

  /**
   * Bootstrap resident sessions for the initial admitted cohort using the
   * company root as parent. No human/system session is involved.
   *
   * Idempotent: roles that already have a session are skipped. Existing
   * installations whose setup script passes a human parent keep using
   * `attachDefaultSessions({parent})` unchanged.
   *
   * @returns {Promise<{ created: string[], skipped: string[], root: string|null, reason?: string }>} outcome
   */
  async function bootstrapSessions() {
    if (bootstrapPromise !== null) return await bootstrapPromise
    bootstrapPromise = (async () => {
      const admitted = list().filter(role => role.membership === 'in' && role.sessionId === null && role.retired !== true && role.disabled !== true)
      if (admitted.length === 0) return { created: [], skipped: [], root: null, reason: 'no-missing-sessions' }
      const root = await ensureCompanyRoot()
      if (root === undefined) {
        return { created: [], skipped: admitted.map(role => role.id), root: null, reason: 'no-model-selection' }
      }
      const created = []
      const skipped = []
      for (const role of admitted) {
        const template = templateOf(role)
        if (template === undefined) { skipped.push(role.id); continue }
        try {
          await hire(template.id, { parent: root, reuseRoleId: role.id, strictSession: true })
          created.push(role.id)
        } catch (error) {
          logger.warn?.(`[agent-software-roles] bootstrap 角色 ${role.id} 会话创建失败：${messageOf(error)}`, error)
          skipped.push(role.id)
        }
      }
      return { created, skipped, root: root.id ?? null }
    })()
    try {
      return await bootstrapPromise
    } finally {
      bootstrapPromise = null
    }
  }

  /**
   * Register the initial cohort without sessions: management group minus disabled.
   *
   * The fixed roster means every template is an employee; only the management
   * group (minus CFO) is admitted at bootstrap. Sessions are attached later by
   * `attachDefaultSessions()` (`seed_default_roles`).
   *
   * @returns {{ created: string[], skipped: string[] }} outcome
   */
  function registerDefaultRoles() {
    migrateMembership()
    const admitted = initialAdmittedTemplates()
    const existingByTemplate = new Map()
    for (const role of list()) {
      if (!existingByTemplate.has(role.templateId)) existingByTemplate.set(role.templateId, role)
    }
    const created = []
    const skipped = []
    for (const template of admitted) {
      const existing = existingByTemplate.get(template.id)
      if (existing !== undefined) {
        if (existing.membership !== 'in' || existing.disabled) {
          setMembership(existing.id, 'in', { by: 'bootstrap', via: 'bootstrap', reason: 'initial management cohort', disabled: false })
          created.push(existing.id)
        } else {
          skipped.push(template.id)
        }
        continue
      }
      const roleId = String(template.id)
      const now = new Date().toISOString()
      const profile = {
        id: roleId,
        name: typeof template.personaName === 'string' && template.personaName !== '' ? template.personaName : roleId,
        title: template.title ?? roleId,
        titleZh: template.titleZh ?? template.title ?? roleId,
        templateId: template.id,
        group: template.group ?? settings.managementGroup,
        skills: Array.isArray(template.skills) ? template.skills.slice() : [],
        defaultTools: Array.isArray(template.defaultTools) ? template.defaultTools.slice() : [],
        model: { provider: settings.modelProvider, model: settings.model },
        context: '',
        hiringSessionId: null,
        isDefault: template.isDefault === true,
        createdAt: now,
        updatedAt: now,
        source: 'default-role',
        membership: 'in',
        disabled: false,
        revision: 1,
        membershipUpdatedAt: now,
        membershipUpdatedBy: 'bootstrap',
        membershipReason: 'initial management cohort',
      }
      store.writeJson(pathsOf(roleId).profile, profile)
      store.writeJson(pathsOf(roleId).state, {
        state: 'offline',
        retired: false,
        sessionId: null,
        wakeCount: 0,
        lastWakeAt: null,
        currentTask: null,
        createdAt: now,
        updatedAt: now,
      })
      appendMembershipLog({
        roleId,
        templateId: template.id,
        action: 'bootstrap',
        from: 'out',
        to: 'in',
        by: 'system',
        via: 'bootstrap',
        reason: 'initial management cohort',
        revisionBefore: 0,
        revisionAfter: 1,
        disabled: false,
      })
      created.push(roleId)
    }
    // Existing disabled templates (CFO) must be out / disabled even if they were
    // seeded by an older version.
    for (const template of (typeof store.templates === 'function' ? store.templates() : [])) {
      if (!isDisabledTemplate(template.id)) continue
      const existing = existingByTemplate.get(template.id)
      if (existing === undefined) continue
      if (existing.membership !== 'out' || existing.disabled !== true) {
        setMembership(existing.id, 'out', {
          by: 'bootstrap',
          via: 'bootstrap',
          reason: 'disabled template',
          disabled: true,
        })
      }
    }
    if (created.length > 0) {
      logger.info?.(`[agent-software-roles] 已登记初始大组（无会话）：${created.join(', ')}`)
      try {
        seedCustomerCommunicationTask()
      } catch (error) {
        logger.warn?.(`[agent-software-roles] 客户沟通开局任务写入失败（不影响创建）：${messageOf(error)}`, error)
      }
    }
    return { created, skipped }
  }

  /**
   * Attach sessions to the admitted management cohort that was seeded offline.
   *
   * @param {{ parent?: object }} [options] hiring parent (the human session)
   * @returns {Promise<{ hired: string[], skipped: string[] }>} outcome
   */
  async function attachDefaultSessions(options = {}) {
    const admitted = initialAdmittedTemplates()
    const hired = []
    const skipped = []
    for (const template of admitted) {
      const role = list().find(item => item.templateId === template.id)
      if (role === undefined) {
        try {
          await hire(String(template.id), { parent: options.parent })
          hired.push(String(template.id))
        } catch (error) {
          logger.warn?.(`[agent-software-roles] 初始大组 ${template.id} 会话建立失败：${messageOf(error)}`, error)
          skipped.push(String(template.id))
        }
        continue
      }
      if (role.membership !== 'in') {
        try {
          setMembership(role.id, 'in', { by: 'bootstrap', via: 'bootstrap', reason: 'initial management cohort' })
        } catch (error) {
          logger.warn?.(`[agent-software-roles] 初始大组 ${role.id} 进组失败：${messageOf(error)}`, error)
          skipped.push(role.id)
          continue
        }
      }
      if (role.sessionId !== null) {
        skipped.push(role.id)
        continue
      }
      try {
        await hire(String(template.id), { parent: options.parent, reuseRoleId: role.id })
        hired.push(role.id)
      } catch (error) {
        logger.warn?.(`[agent-software-roles] 初始大组 ${role.id} 会话建立失败：${messageOf(error)}`, error)
        skipped.push(role.id)
      }
    }
    return { hired, skipped }
  }

  /**
   * Reply to a role without necessarily waking it.
   *
   * The first real review loop (round 2) hit this gap: the product manager asked
   * the client a question, and the only channel the human session had was
   * `assign_task` — which wakes the role to *do work* — or writing a file it may
   * never read. A reply is a different thing: it belongs in the inbox
   * (`kind: 'reply'`) and is read on the role's next turn. `wake: true` is the
   * explicit "interrupt now" variant and reuses the normal wake path (which
   * steers a session parked in `wait_agent`).
   *
   * @param {string} roleId role id
   * @param {string} text reply body
   * @param {{ wake?: boolean, repliedTo?: string }} [options] whether to wake the role, and which client request this answers
   * @returns {Promise<{ record: object, woken: boolean, via: string | null, clientReply: object | null }>} outcome
   */
  async function reply(roleId, text, options = {}) {
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    if (role.retired) throw new AgentSoftwareError('E_ROLE_RETIRED', `角色 ${roleId} 已退休，不能回复。`)
    if (!isAdmitted(role)) throw new AgentSoftwareError('E_NOT_ADMITTED', `角色 ${roleId} 未进组（membership=${role.membership}），不能回复。`)
    const body = String(text ?? '').trim()
    if (body === '') throw new AgentSoftwareError('E_REPLY', 'reply_to_role 需要非空正文。')
    // A customer message arrived: wake a `waiting-for-tasks` company even when
    // this reply only lands in the inbox (no wake requested).
    notifyWorkArrived('client')
    const current = stamp()
    const title = '来自 客户的回复'
    // Close the loop on the *client* side too: when this answers one of the
    // role's client requests, append it to client/replies.jsonl (repliedTo) and
    // mark that request read, using the client plugin's own service.
    const clientReply = writeClientReply(ctx, options.repliedTo, body, `${current.date}T${current.time}:00`, logger)
    if (options.wake === true) {
      await wake(roleId, { title, body }, { kind: 'reply', from: 'human', fromName: '客户' })
      const last = store.readJsonl(pathsOf(roleId).inbox, { limit: 1 })[0] ?? null
      const wakeRecord = store.readJsonl(pathsOf(roleId).wakes, { limit: 1 })[0] ?? null
      return { record: last, woken: true, via: wakeRecord?.via ?? null, clientReply }
    }
    const record = {
      id: `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
      atVirtual: `${current.date}T${current.time}:00`,
      date: current.date,
      time: current.time,
      kind: 'reply',
      from: 'human',
      fromName: '客户',
      to: roleId,
      title,
      body,
      message: body,
    }
    store.appendJsonl(pathsOf(roleId).inbox, record)
    return { record, woken: false, via: null, clientReply }
  }

  /**
   * Register a task and wake the role.
   *
   * **Idempotent dispatch.** The same task is never assigned twice to the same
   * role (round-1 regression: the CEO and the COO both dispatched the same
   * deliverable to the same developer two minutes apart and the board showed
   * "two identical tasks"). While the role holds an open task that is the same
   * task — same normalized title, or the same named deliverable path — a
   * repeat `assign()` returns that record with `duplicateSuppressed: true`
   * instead of creating a second one, and does not wake the role again.
   *
   * @param {string} roleId role id
   * @param {{ title: string, body?: string }} task task fields
   * @returns {Promise<object>} the task (`duplicateSuppressed`/`duplicateOf` on a repeat)
   */
  async function assign(roleId, task = {}) {
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    if (role.retired) throw new AgentSoftwareError('E_ROLE_RETIRED', `角色 ${roleId} 已退休，不能派活。`)
    if (!isAdmitted(role)) throw new AgentSoftwareError('E_NOT_ADMITTED', `角色 ${roleId} 未进组（membership=${role.membership}），不能派活。`)
    const title = String(task.title ?? '').trim()
    if (title === '') throw new AgentSoftwareError('E_TASK', 'assign() 需要非空的 title。')
    const body = String(task.body ?? '').trim()
    const existing = store.readJson(pathsOf(roleId).tasks, [])
    const tasks = Array.isArray(existing) ? existing : []
    const duplicate = findDuplicateOpenTask(tasks, title)
    if (duplicate !== undefined) {
      logger.info?.(`[agent-software-roles] 重复派单已抑制：${roleId} 已有进行中任务 ${duplicate.id}（${duplicate.title}）`)
      return { ...duplicate, duplicateSuppressed: true, duplicateOf: duplicate.id }
    }
    const nowIso = new Date().toISOString()
    const current = stamp()
    const record = createTaskRecord({
      id: taskId(),
      roleId,
      title,
      body,
      nowIso,
      clockIso: `${current.date}T${current.time}:00`,
    })
    record.episode = episodeOf().id
    const next = [...tasks, record]
    store.writeJson(pathsOf(roleId).tasks, next)
    try {
      await wake(roleId, { title, body: withCompletionHint(body === '' ? title : body, record.id) })
    } catch (error) {
      record.status = 'failed'
      record.error = messageOf(error)
      record.updatedAt = new Date().toISOString()
      store.writeJson(pathsOf(roleId).tasks, next)
      throw error
    }
    return record
  }

  /**
   * Suspend a role (state `resting`).
   *
   * @param {string} roleId role id
   * @returns {object} updated role
   */
  function suspend(roleId) {
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    if (role.retired) throw new AgentSoftwareError('E_ROLE_RETIRED', `角色 ${roleId} 已退休。`)
    patchState(roleId, { state: 'resting', currentTask: null })
    const updated = get(roleId)
    emit('role:slept', { role: updated, reason: 'suspend' })
    return updated
  }

  /**
   * Resume a suspended or off-shift role.
   *
   * @param {string} roleId role id
   * @returns {object} updated role
   */
  function resume(roleId) {
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    if (role.retired) throw new AgentSoftwareError('E_ROLE_RETIRED', `角色 ${roleId} 已退休。`)
    patchState(roleId, { state: 'idle', currentTask: null })
    return get(roleId)
  }

  /**
   * Retire a role: no more wakes, session released, mapping removed.
   *
   * @param {string} roleId role id
   * @returns {object} updated role
   */
  function retire(roleId) {
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    const release = restrictions.get(roleId)
    if (release !== undefined) {
      try { release() } catch {}
      restrictions.delete(roleId)
    }
    if (role.sessionId !== null) sessionToRole.delete(role.sessionId)
    patchProfile(roleId, {
      membership: 'out',
      disabled: false,
      revision: (Number.isInteger(role.revision) ? role.revision : 0) + 1,
      membershipUpdatedAt: new Date().toISOString(),
      membershipUpdatedBy: 'retire',
      membershipReason: 'retired',
    })
    patchState(roleId, { state: 'offline', retired: true, currentTask: null })
    const activation = activations.get(roleId)
    activations.delete(roleId)
    void Promise.resolve(activation?.dispose?.()).catch(error => {
      logger.warn?.(`[agent-software-roles] 释放角色 ${roleId} 的激活失败：${messageOf(error)}`, error)
    })
    void delivery.disposeRole(roleId)
    const updated = get(roleId)
    emit('role:retired', { role: updated })
    return updated
  }

  /**
   * Map a caller (session/subagent) back to a role id.
   *
   * @param {unknown} agentContext agent, session id, or an object carrying one
   * @returns {string | undefined} role id
   */
  function resolveCaller(agentContext) {
    const candidates = new Set()
    const add = value => {
      if (typeof value === 'string' && value !== '') candidates.add(value)
    }
    if (typeof agentContext === 'string') {
      add(agentContext)
    } else if (agentContext !== null && typeof agentContext === 'object') {
      add(agentContext.id)
      add(agentContext.sessionId)
      add(agentContext.agentId)
      add(agentContext.session?.id)
      add(agentContext.session?.header?.id)
      add(agentContext.agent?.id)
      add(agentContext.agent?.session?.header?.id)
      add(agentContext.context?.agent?.id)
      add(agentContext.exec?.agent?.id)
    }
    for (const candidate of candidates) {
      const roleId = sessionToRole.get(candidate)
      if (roleId !== undefined) {
        const role = get(roleId)
        if (role !== undefined && role.retired !== true && isAdmitted(role)) return roleId
      }
    }
    return undefined
  }

  /**
   * Compress one day into a role's `profile.context` and journal.
   *
   * **One summary per role per date.** The idle skip generates the day's
   * summary *before* skipping the rest of the day, and the skip itself (plus
   * any manual `advanceToNextDay`) crosses the same `shift-end` boundary — so
   * the same date can reach this function twice. The per-date guard keeps the
   * journal and the context compression to exactly one generation.
   *
   * @param {string} roleId role id
   * @param {{ date?: string, offline?: boolean }} [wrapOptions] date and whether to go offline
   * @returns {object} wrap summary (`alreadyWrapped: true` on a guarded repeat)
   */
  function dailyWrap(roleId, wrapOptions = {}) {
    const role = get(roleId)
    if (role === undefined) throw new AgentSoftwareError('E_ROLE_NOT_FOUND', `没有角色 ${JSON.stringify(roleId)}。`)
    const date = wrapOptions.date ?? stamp().date
    const state = readState(roleId)
    const summaries = state.dailySummaries !== null && typeof state.dailySummaries === 'object' && !Array.isArray(state.dailySummaries)
      ? { ...state.dailySummaries }
      : {}
    const existing = summaries[date]
    if (existing !== null && typeof existing === 'object') {
      return {
        roleId,
        date,
        messages: Number.isInteger(existing.messages) ? existing.messages : 0,
        wakes: Number.isInteger(existing.wakes) ? existing.wakes : 0,
        alreadyWrapped: true,
      }
    }
    // Historical `talk` produced a second copy per message; count messages, not lines.
    const inboxRaw = store.readJsonl(pathsOf(roleId).inbox, { limit: 500 })
    const inbox = dedupeInbox(inboxRaw).kept
      .filter(record => record?.date === date)
    const wakes = store.readJsonl(pathsOf(roleId).wakes, { limit: 500 })
      .filter(record => record?.date === date)

    const lines = []
    for (const record of inbox.slice(-30)) {
      const title = typeof record.title === 'string' && record.title !== '' ? record.title : '消息'
      const body = typeof record.body === 'string' ? record.body.replace(/\s+/g, ' ').trim() : ''
      const excerpt = body.length > 120 ? `${body.slice(0, 117)}…` : body
      lines.push(`- ${record.time ?? ''} ${title}${excerpt === '' ? '' : `：${excerpt}`}`)
    }
    const heading = `【${date}】收到 ${inbox.length} 条任务/消息，唤醒 ${wakes.length} 次。`
    const summary = lines.length > 0 ? `${heading}\n${lines.join('\n')}` : `${heading}\n- 今天没有收到任务。`
    const context = summary.length > settings.contextSummaryChars
      ? `${summary.slice(0, settings.contextSummaryChars - 1)}…`
      : summary

    patchProfile(roleId, { context, contextUpdatedAt: new Date().toISOString() })
    const title = language === 'en' ? 'Daily summary' : '日终总结'
    const note = language === 'en'
      ? 'Generated by agent-software-roles from the day\'s inbox.'
      : '由 agent-software-roles 根据当天收件箱自动整理。'
    store.journal(roleId, {
      title,
      body: `${context}\n\n${note}`,
      tags: ['daily', 'auto'],
    })

    // Record the generation so a second shift-end for the same date cannot
    // produce a second summary. The map is trimmed to the last 30 dates.
    summaries[date] = { at: new Date().toISOString(), messages: inbox.length, wakes: wakes.length }
    const trimmed = {}
    for (const key of Object.keys(summaries).sort().slice(-30)) trimmed[key] = summaries[key]
    patchState(roleId, { dailySummaries: trimmed })

    if (wrapOptions.offline !== false && (role.state === 'idle' || role.state === 'working')) {
      patchState(roleId, { state: 'offline', currentTask: null })
      emit('role:slept', { role: get(roleId), reason: 'shift-end', date })
    }
    return { roleId, date, messages: inbox.length, wakes: wakes.length, context, alreadyWrapped: false }
  }

  /**
   * Shift-end handler: wrap every on-duty role.
   *
   * @param {object | undefined} payload clock event payload
   * @returns {Promise<void>} resolves when every role was processed
   */
  async function handleShiftEnd(payload) {
    if (!settings.autoDailyWrap) return
    const date = typeof payload?.date === 'string' ? payload.date : undefined
    let roles
    try {
      roles = list()
    } catch (error) {
      logger.warn?.(`[agent-software-roles] shift-end 读取角色列表失败：${messageOf(error)}`, error)
      return
    }
    for (const role of roles) {
      if (role.retired) continue
      if (role.state !== 'idle' && role.state !== 'working') continue
      try {
        dailyWrap(role.id, { date })
      } catch (error) {
        logger.warn?.(`[agent-software-roles] 角色 ${role.id} 的日终总结失败：${messageOf(error)}`, error)
      }
    }
  }

  /**
   * Shift-start handler: put off-shift roles with a session back on duty.
   *
   * @returns {void}
   */
  function handleShiftStart() {
    for (const role of list()) {
      if (role.retired || role.state !== 'offline' || role.sessionId === null) continue
      try {
        patchState(role.id, { state: 'idle', currentTask: null })
      } catch (error) {
        logger.warn?.(`[agent-software-roles] shift-start 恢复角色 ${role.id} 失败：${messageOf(error)}`, error)
      }
    }
  }

  /**
   * Panel snapshot: roles, states, recent wakes, and the recorded budget.
   *
   * @returns {object} panel data
   */
  /**
   * Register one tool provider for this context only.
   *
   * Idempotent by plugin id; identical re-registration is a no-op. The shipped
   * seed remains the fallback, so packages that do not self-register yet keep
   * working.
   *
   * @param {{ service: string, plugin: string, tools: string[], always?: boolean }} provider descriptor
   * @returns {{ ok: true, added: boolean, changed: boolean, plugin: string }} outcome
   */
  function registerToolProvider(provider) {
    return toolProviders.register(provider)
  }

  /** @returns {object[]} effective tool providers (seed + registered) */
  function listToolProviders() {
    return toolProviders.list()
  }

  function panel() {
    const today = stamp().date
    const roles = list()
    let wakesToday = 0
    const recent = []
    for (const role of roles) {
      const wakes = store.readJsonl(pathsOf(role.id).wakes, { limit: 200 })
      for (const record of wakes) {
        if (record?.date === today) wakesToday += 1
        recent.push({ roleId: role.id, ...record })
      }
    }
    recent.sort((left, right) => String(right.at).localeCompare(String(left.at)))
    return {
      roles: roles.map(role => ({
        id: role.id,
        name: role.name,
        title: role.titleZh ?? role.title,
        state: role.state,
        retired: role.retired,
        membership: role.membership,
        disabled: role.disabled,
        sessionId: role.sessionId,
        model: role.model,
        wakeCount: role.wakeCount,
        lastWakeAt: role.lastWakeAt,
        idleSince: role.idleSince ?? null,
        currentTask: role.currentTask,
      })),
      count: roles.length,
      roster: roster({ includeOut: true, includeRetired: true }),
      recentWakes: recent.slice(0, 20),
      episode: episodeView(),
      groups: groupRoster({ includeOut: true }),
      recruitment: {
        pending: recruitmentRequests({ status: 'pending' }).length,
        total: recruitmentRequests().length,
        fallback: [...(settings.staffingFallback ?? DEFAULT_STAFFING_FALLBACK)],
      },
      tasks: tasksView(),
      budget: {
        dailyLimitUsd: settings.dailyBudgetUsd,
        wakesToday,
        enforced: false,
        note: 'P1 只记录每日预算与唤醒次数，不限制唤醒。',
      },
      clock: (() => {
        try {
          return ctx.get('companyClock')?.now?.() ?? null
        } catch {
          return null
        }
      })(),
      dayCycle: {
        ...occupancy(),
        queue: (() => {
          try {
            const queue = taskQueue()
            return { pending: queue.pending, total: queue.total }
          } catch {
            return null
          }
        })(),
        autoAdvance: (() => {
          try {
            return ctx.get('companyClock')?.panel?.()?.autoAdvance ?? null
          } catch {
            return null
          }
        })(),
      },
    }
  }

  /**
   * Release every registration owned by the service.
   *
   * @returns {Promise<void>} resolves after cleanup
   */
  async function dispose() {
    for (const release of restrictions.values()) {
      try { release() } catch {}
    }
    restrictions.clear()
    sessionToRole.clear()
    handlers.clear()
    await delivery.dispose()
    const root = companyRootHandle
    companyRootHandle = null
    try { await root?.dispose?.() } catch (error) {
      logger.warn?.(`[agent-software-roles] 释放公司根会话失败：${messageOf(error)}`, error)
    }
  }

  // Initialise membership for pre-existing profiles (R1 migration is
  // non-destructive: out roles are filtered/blocked; R2 cleans sessions/computers).
  try {
    migrateMembership()
  } catch (error) {
    logger.warn?.(`[agent-software-roles] membership 初始化失败（不影响启动）：${messageOf(error)}`, error)
  }

  // Rebuild the identity map before other plugins can ask resolveCaller().
  refreshSessionMap()

  // Re-apply tool restrictions when a role session is resumed/recreated, and
  // return a working role to idle when its run ends outside our own path.
  const offCreated = ctx.on?.('agent/created', payload => {
    const roleId = sessionToRole.get(payload?.agent?.id)
    if (roleId === undefined) return
    const role = get(roleId)
    if (role !== undefined) refreshRestriction(role, payload?.agent)
  })
  const offEnd = ctx.on?.('subagent/end', payload => {
    const roleId = sessionToRole.get(payload?.id)
    if (roleId === undefined) return
    const role = get(roleId)
    if (role?.state === 'working') patchState(roleId, { state: 'idle', currentTask: null })
  })
  if (typeof offCreated === 'function') ctx.effect?.(() => offCreated)
  if (typeof offEnd === 'function') ctx.effect?.(() => offEnd)

  // Bind the clock, now or when it appears.
  const bindClock = clock => {
    // The clock may bind after this plugin activated (plugin load order):
    // opening records created without virtual time get their real stamps now.
    try {
      restampOpeningRecords()
    } catch (error) {
      logger.warn?.(`[agent-software-roles] 开局记录虚拟时间补写失败：${messageOf(error)}`, error)
    }
    const offEndShift = clock.on('shift-end', payload => {
      // The day-end wrap is synchronous (local files), but `handleShiftEnd` is
      // async by contract. Notify the clock only after it has finished, so the
      // clock's idle probe sees the post-wrap states.
      void Promise.resolve(handleShiftEnd(payload))
        .then(() => {
          clock.notifyShiftEndProcessed?.({ date: payload?.date, source: 'roles' })
        })
        .catch(error => {
          logger.warn?.(`[agent-software-roles] shift-end 后通知时钟失败：${messageOf(error)}`, error)
        })
    })
    const offStartShift = clock.on('shift-start', () => handleShiftStart())
    // Every virtual hour is a chance to notice a task nobody closed. The sweep
    // only ever writes `stale`, so it cannot fake a delivery.
    const offHour = clock.on?.('hour', () => {
      try {
        const swept = sweepStaleTasks()
        if (swept.changed > 0) logger.info?.(`[agent-software-roles] ${swept.changed} 个任务超时降级为 stale`)
      } catch (error) {
        logger.warn?.(`[agent-software-roles] 超时任务扫描失败：${messageOf(error)}`, error)
      }
    })
    // The clock never depends on this service: roles installs one-way probes
    // so the clock can ask "is anybody still working/resting?" and "is the task
    // queue empty?" without looking up `agentSoftwareRoles`.
    const offProbe = clock.setOccupancyProbe?.(() => occupancy())
    const offQueueProbe = clock.setTaskQueueProbe?.(() => taskQueue())
    try { rearmScheduledTasks() } catch (error) { logger.warn?.(`[agent-software-roles] 重建排期任务失败：${messageOf(error)}`, error) }
    return () => {
      offEndShift?.()
      offStartShift?.()
      offHour?.()
      offProbe?.()
      offQueueProbe?.()
    }
  }
  const existingClock = ctx.get('companyClock')
  if (existingClock !== undefined) {
    const off = bindClock(existingClock)
    ctx.effect?.(() => off)
  } else {
    ctx.inject?.(['companyClock'], injected => bindClock(injected.companyClock))
  }

  return {
    list,
    listAdmitted,
    get,
    hire,
    wake,
    assign,
    reply,
    roster,
    isAdmitted,
    isManagement,
    setMembership,
    updateProfile,
    registerToolProvider,
    listToolProviders,
    admit,
    remove,
    deactivate,
    recruitmentEnabled: settings.enableRecruitment === true,
    managementGroup: settings.managementGroup,
    groupRoster,
    recruitmentRequests,
    requestRecruitment,
    approveRecruitment,
    rejectRecruitment,
    staffingFallback: settings.staffingFallback ?? [...DEFAULT_STAFFING_FALLBACK],
    registerDefaultRoles,
    attachDefaultSessions,
    bootstrapSessions,
    seedCustomerCommunicationTask,
    taskQueue,
    startEpisode,
    episode: episodeView,
    completeTask,
    createScheduledTask,
    roleTasks,
    updateScheduledTask,
    cancelScheduledTask,
    rearmScheduledTasks,
    tasks: tasksView,
    sweepStaleTasks,
    suspend,
    resume,
    retire,
    on,
    resolveCaller,
    // Appended optional helpers (SPEC allows optional additions at the end).
    panel,
    dailyWrap,
    dispose,
  }
}
