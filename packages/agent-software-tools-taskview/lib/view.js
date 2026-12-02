/**
 * view.js — company-wide read-only views: overview, roster, todos, task board.
 *
 * Every function in this module only reads. It never calls `writeJson`,
 * `appendJsonl`, `remove`, `journal`, or `patchCompanyState`, and the tests
 * assert that with a spy store. The roster comes from `agentSoftwareRoles` when
 * it is loaded, and falls back to scanning `roles/<id>/profile.json` +
 * `state.json` when it is not — so the human's main session can still inspect a
 * company with only core loaded.
 *
 * This package is the P2 answer to the P1 `E_NO_ROLE` limitation: the company
 * view is readable by an unmapped human session and by role sessions alike.
 *
 * @module agent-software-tools-taskview/view
 */

/** @typedef {{ ok: true } & Record<string, any>} OkResult */
/** @typedef {{ ok: false, code: string, error: string } & Record<string, any>} FailResult */

/** Tool error codes used by this plugin. */
export const CODES = Object.freeze({
  NO_STORE: 'E_NO_STORE',
  BAD_ARGS: 'E_BAD_ARGS',
  ROLE_NOT_FOUND: 'E_ROLE_NOT_FOUND',
  STORE: 'E_STORE',
})

/** Role states from SPEC-P1 §2.3, plus `retired`. */
export const ROLE_STATES = Object.freeze(['idle', 'working', 'resting', 'offline', 'retired'])
/** Todo filters. */
export const TODO_STATUSES = Object.freeze(['open', 'done', 'all'])
/** Task statuses the board knows about; unknown statuses are still reported. */
/**
 * Task statuses a caller may filter by.
 *
 * `in_progress`/`stale` come from the explicit lifecycle in
 * `agent-software-roles/lib/tasks.js`; `queued`/`working`/`cancelled` are kept
 * readable so older `tasks.json` files still render (normalized on read).
 * `stale` is never folded into `done`: a timeout is not a delivery.
 */
/**
 * Current episode id, when the company has one.
 *
 * @param {object} store `agentSoftwareStore`
 * @returns {string | null} episode id
 */
export function currentEpisodeId(store) {
  try {
    const record = store.readJson('episode.json', null)
    return record !== null && typeof record === 'object' && typeof record.id === 'string' && record.id !== ''
      ? record.id
      : null
  } catch {
    return null
  }
}

/**
 * Filter tasks to the current episode.
 *
 * Legacy tasks (no `episode`) predate the boundary and belong to the archived
 * past; showing them on the new project's board is what R3-1 was about.
 *
 * @param {object[]} tasks tasks
 * @param {string | null} episodeId current episode id (null = no boundary yet)
 * @returns {object[]} tasks belonging to the current episode
 */
export function filterByEpisode(tasks, episodeId) {
  const list = Array.isArray(tasks) ? tasks : []
  if (episodeId === null) return list
  return list.filter(task => String(task?.episode ?? '') === episodeId)
}

export const TASK_STATUSES = Object.freeze(['in_progress', 'done', 'stale', 'failed', 'cancelled', 'queued', 'working'])

/**
 * Normalize a stored task status to the current vocabulary.
 *
 * @param {unknown} status stored status
 * @returns {string} normalized status
 */
export function normalizeTaskStatus(status) {
  const value = String(status ?? '').trim()
  if (value === 'in_progress') return 'in_progress'
  if (value === 'queued' || value === 'working') return 'in_progress'
  if (value === 'stale' || value === 'done' || value === 'failed' || value === 'cancelled') return value
  return 'unknown'
}
/** Role ids become path segments. */
export const ROLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Default row bound for every view. */
export const DEFAULT_MAX_ROWS = 500
/** Largest accepted row bound. */
export const MAX_ROWS = 2000
/** Default todo body preview length. */
export const DEFAULT_PREVIEW_CHARS = 200

/**
 * Build one failure result.
 *
 * @param {string} code stable error code
 * @param {string} error human readable reason
 * @param {Record<string, any>} [extra] additive fields
 * @returns {FailResult} failure
 */
export function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra }
}

/**
 * Render one thrown value as a message.
 *
 * @param {unknown} error thrown value
 * @returns {string} message
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read one positive integer setting.
 *
 * @param {unknown} value raw value
 * @param {number} fallback default
 * @param {number} min lower bound
 * @param {number} max upper bound
 * @returns {number} bounded integer
 */
export function intIn(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) return fallback
  return number
}

/**
 * Normalize the plugin configuration.
 *
 * @param {object} [config] raw config
 * @returns {{ maxRows: number, includeRetired: boolean, todoPreviewChars: number }} settings
 */
export function normalizeConfig(config = {}) {
  const setting = value => (value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value)
  return {
    maxRows: intIn(setting(config.maxRows), DEFAULT_MAX_ROWS, 1, MAX_ROWS),
    includeRetired: setting(config.includeRetired) === true,
    todoPreviewChars: intIn(setting(config.todoPreviewChars), DEFAULT_PREVIEW_CHARS, 0, 2000),
  }
}

/**
 * Resolve the store and optional services.
 *
 * @param {any} env plugin environment
 * @returns {{ ok: true, store: any, roles: any, clock: any } | FailResult} services
 */
/**
 * Read the client (human) channel state for the overview.
 *
 * A2: the product manager sent four review requests that nobody ever saw,
 * because "waiting for the human" lived only inside the client plugin. The
 * overview must show it where the human actually looks.
 *
 * @param {object} ctx plugin context
 * @returns {{ unread: number, awaitingReply: number, total: number } | null} channel state
 */
export function clientChannelOf(ctx) {
  let panel
  try {
    panel = ctx?.get?.('agentSoftwareClient')?.panel?.()
  } catch {
    return null
  }
  if (panel?.ok !== true) return null
  return {
    unread: Number.isInteger(panel.unread) ? panel.unread : 0,
    awaitingReply: Number.isInteger(panel.awaitingReply) ? panel.awaitingReply : 0,
    total: Number.isInteger(panel.total) ? panel.total : 0,
  }
}

/**
 * Group the roster the way upstream `/api/state` does: Leadership first.
 *
 * @param {{ roleId: string, name: string, group?: string, state?: string, retired?: boolean }[]} rows rows
 * @returns {{ groups: { group: string, count: number, roleIds: string[] }[] }} grouped roster
 */
export function groupRoster(rows) {
  const buckets = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    const group = typeof row.group === 'string' && row.group !== '' ? row.group : 'Ungrouped'
    if (!buckets.has(group)) buckets.set(group, [])
    buckets.get(group).push(row)
  }
  const order = [...buckets.keys()].sort((left, right) => {
    const leftFirst = /^leadership/i.test(left) ? 0 : 1
    const rightFirst = /^leadership/i.test(right) ? 0 : 1
    if (leftFirst !== rightFirst) return leftFirst - rightFirst
    return left.localeCompare(right)
  })
  return {
    groups: order.map(group => ({ group, count: buckets.get(group).length, roleIds: buckets.get(group).map(row => row.id ?? row.roleId) })),
  }
}

/**
 * Pending recruitment requests, when the roles service exposes them.
 *
 * A2's sibling: HR asks the human for headcount; the human session approves.
 * Kept as its own field/line so "waiting for a reply" and "waiting for an
 * approval" are never mixed.
 *
 * @param {object} ctx plugin context
 * @returns {{ pending: number, total: number, fallback: string[] } | null} state
 */
export function recruitmentOf(ctx) {
  let service
  try {
    service = ctx?.get?.('agentSoftwareRoles')
  } catch {
    return null
  }
  if (service === undefined || service === null || typeof service.recruitmentRequests !== 'function') return null
  try {
    const all = service.recruitmentRequests()
    const pending = all.filter(request => request.status === 'pending').length
    return { pending, total: all.length, fallback: Array.isArray(service.staffingFallback) ? service.staffingFallback : [] }
  } catch {
    return null
  }
}

export function resolveServices(env) {
  const get = name => {
    try {
      return env?.ctx?.get?.(name)
    } catch {
      return undefined
    }
  }
  const store = get('agentSoftwareStore')
  if (store === undefined || store === null) {
    return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法读取公司视图')
  }
  return { ok: true, store, roles: get('agentSoftwareRoles'), clock: get('companyClock') }
}

/**
 * Current instant in epoch milliseconds (clock-aware).
 *
 * @param {any} clock clock service or undefined
 * @returns {number} epoch ms
 */
export function nowMs(clock) {
  try {
    const ms = Date.parse(clock?.now?.()?.iso)
    if (Number.isFinite(ms)) return ms
  } catch {}
  return Date.now()
}

/**
 * Parse a page size argument.
 *
 * @param {unknown} value raw value
 * @param {number} fallback default
 * @param {number} max maximum
 * @returns {number | undefined} size, or undefined when invalid
 */
export function pageSize(value, fallback, max) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1 || number > max) return undefined
  return number
}

/**
 * Whether a value is a plain object.
 *
 * @param {unknown} value candidate
 * @returns {boolean} plain object
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Normalize one persisted role into the view's shape.
 *
 * @param {any} profile profile fields
 * @param {any} state state fields
 * @returns {object | null} role, or null for a malformed record
 */
export function normalizeRole(profile, state) {
  if (!isObject(profile)) return null
  const id = typeof profile.id === 'string' ? profile.id : ''
  if (!ROLE_ID_PATTERN.test(id)) return null
  const stateName = isObject(state) && ROLE_STATES.includes(state.state) ? state.state : 'offline'
  return {
    id,
    name: typeof profile.name === 'string' ? profile.name : id,
    title: typeof profile.titleZh === 'string' ? profile.titleZh : (typeof profile.title === 'string' ? profile.title : ''),
    titleEn: typeof profile.title === 'string' ? profile.title : '',
    templateId: typeof profile.templateId === 'string' ? profile.templateId : '',
    group: typeof profile.group === 'string' ? profile.group : '',
    state: stateName,
    retired: isObject(state) && state.retired === true,
    sessionId: isObject(state) && typeof state.sessionId === 'string' && state.sessionId !== '' ? state.sessionId : null,
    model: isObject(profile.model) ? profile.model : null,
    skills: Array.isArray(profile.skills) ? profile.skills.filter(item => typeof item === 'string') : [],
    wakeCount: isObject(state) && Number.isInteger(state.wakeCount) ? state.wakeCount : 0,
    lastWakeAt: isObject(state) && typeof state.lastWakeAt === 'string' ? state.lastWakeAt : null,
    currentTask: isObject(state) ? state.currentTask ?? null : null,
    createdAt: typeof profile.createdAt === 'string' ? profile.createdAt : null,
  }
}

/**
 * List company roles from the roles service, falling back to disk.
 *
 * @param {{ store: any, roles: any }} services services
 * @returns {{ ok: true, roles: object[], source: 'service'|'disk' } | FailResult} roles
 */
export function collectRoles({ store, roles }) {
  let live = []
  if (roles !== undefined && roles !== null && typeof roles.list === 'function') {
    try {
      live = roles.list()
    } catch (error) {
      return fail(CODES.STORE, `读取角色列表失败：${messageOf(error)}`)
    }
    if (Array.isArray(live) && live.length > 0) {
      const rows = []
      for (const role of live) {
        if (!isObject(role)) continue
        const row = normalizeRole(role, role)
        if (row !== null) rows.push(row)
      }
      return { ok: true, roles: rows, source: 'service' }
    }
  }

  let ids = []
  try {
    ids = store.list('roles')
  } catch (error) {
    return fail(CODES.STORE, `读取 roles/ 目录失败：${messageOf(error)}`)
  }
  const rows = []
  for (const id of Array.isArray(ids) ? ids : []) {
    if (!ROLE_ID_PATTERN.test(id)) continue
    let profile
    let state
    try {
      profile = store.readJson(`roles/${id}/profile.json`, null)
      state = store.readJson(`roles/${id}/state.json`, null)
    } catch (error) {
      return fail(CODES.STORE, `读取角色 ${id} 失败：${messageOf(error)}`)
    }
    const row = normalizeRole(profile, state)
    if (row !== null) rows.push(row)
  }
  return { ok: true, roles: rows, source: 'disk' }
}

/**
 * Apply the roster filters.
 *
 * @param {object[]} roles all roles
 * @param {{ group?: unknown, state?: unknown, retired?: boolean }} filters filters
 * @returns {object[]} filtered roles
 */
export function filterRoles(roles, filters) {
  const group = typeof filters.group === 'string' ? filters.group.trim().toLowerCase() : ''
  const state = typeof filters.state === 'string' ? filters.state.trim().toLowerCase() : 'all'
  return roles.filter(role => {
    if (filters.retired !== true && role.retired && state !== 'retired') return false
    if (state === 'retired') {
      if (!role.retired) return false
    } else if (state !== '' && state !== 'all' && role.state !== state) return false
    if (group !== '' && role.group.toLowerCase() !== group) return false
    return true
  })
}

/**
 * Tolerantly read one role's todo document.
 *
 * @param {any} store store service
 * @param {string} roleId role id
 * @returns {object[]} todo items
 */
export function readTodos(store, roleId) {
  let doc
  try {
    doc = store.readJson(`roles/${roleId}/todos.json`, null)
  } catch {
    return []
  }
  const items = isObject(doc) && Array.isArray(doc.items) ? doc.items : []
  return items
    .filter(isObject)
    .map(item => ({
      id: typeof item.id === 'string' ? item.id : '',
      title: typeof item.title === 'string' ? item.title : '',
      body: typeof item.body === 'string' ? item.body : '',
      tags: Array.isArray(item.tags) ? item.tags.filter(tag => typeof tag === 'string') : [],
      done: item.done === true,
      dueAt: typeof item.dueAt === 'string' ? item.dueAt : null,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : null,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
    }))
}

/**
 * Tolerantly read one role's task document.
 *
 * @param {any} store store service
 * @param {string} roleId role id
 * @returns {object[]} tasks
 */
export function readTasks(store, roleId) {
  let tasks
  try {
    tasks = store.readJson(`roles/${roleId}/tasks.json`, null)
  } catch {
    return []
  }
  if (!Array.isArray(tasks)) return []
  return tasks
    .filter(isObject)
    .map(task => ({
      id: typeof task.id === 'string' ? task.id : '',
      title: typeof task.title === 'string' ? task.title : '',
      body: typeof task.body === 'string' ? task.body : '',
      status: typeof task.status === 'string' ? task.status : 'unknown',
      // `episode` must survive this whitelist: the board filters by it, and
      // dropping it here made every current-episode task invisible (caught by
      // the cross-shift run: company_tasks reported 0 while tasks.json had 1).
      episode: typeof task.episode === 'string' ? task.episode : null,
      createdAt: typeof task.createdAt === 'string' ? task.createdAt : null,
      updatedAt: typeof task.updatedAt === 'string' ? task.updatedAt : null,
      error: typeof task.error === 'string' ? task.error : null,
    }))
}

/**
 * Count todo states for one role.
 *
 * @param {object[]} items todos
 * @param {number} now current epoch ms
 * @returns {{ open: number, done: number, overdue: number }} counts
 */
export function todoCounts(items, now) {
  const counts = { open: 0, done: 0, overdue: 0 }
  for (const item of items) {
    if (item.done) {
      counts.done += 1
      continue
    }
    counts.open += 1
    if (item.dueAt !== null && Date.parse(item.dueAt) < now) counts.overdue += 1
  }
  return counts
}

/**
 * Whether one todo is overdue.
 *
 * @param {object} item todo
 * @param {number} now current epoch ms
 * @returns {boolean} overdue
 */
export function isOverdue(item, now) {
  return item.done !== true && item.dueAt !== null && Date.parse(item.dueAt) < now
}

/**
 * `company_overview({})` — one screen of company health.
 *
 * @param {{}} _args unused
 * @param {any} env plugin environment
 * @returns {Promise<OkResult | FailResult>} overview
 */
export async function companyOverview(_args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { store, clock } = services
  const collected = collectRoles(services)
  if (collected.ok !== true) return collected
  const now = nowMs(clock)

  const byState = { idle: 0, working: 0, resting: 0, offline: 0, retired: 0 }
  let active = 0
  let retired = 0
  const todoSummary = { total: 0, open: 0, done: 0, overdue: 0 }
  // `stale` and `delivered` are deliberately separate counters: a timed-out
  // task must never be added to the delivered total.
  const taskSummary = { total: 0, in_progress: 0, done: 0, delivered: 0, stale: 0, failed: 0, other: 0 }
  const recentWakes = []

  for (const role of collected.roles) {
    if (role.retired) retired += 1
    else active += 1
    byState[role.state] = (byState[role.state] ?? 0) + 1
    if (role.lastWakeAt !== null) recentWakes.push({ roleId: role.id, name: role.name, at: role.lastWakeAt })

    const todos = readTodos(store, role.id)
    const counts = todoCounts(todos, now)
    todoSummary.total += todos.length
    todoSummary.open += counts.open
    todoSummary.done += counts.done
    todoSummary.overdue += counts.overdue

    for (const task of filterByEpisode(readTasks(store, role.id), currentEpisodeId(store))) {
      taskSummary.total += 1
      const taskStatus = normalizeTaskStatus(task.status)
      if (taskStatus === 'in_progress') taskSummary.in_progress += 1
      else if (taskStatus === 'done') {
        taskSummary.done += 1
        taskSummary.delivered += 1
      } else if (taskStatus === 'stale') taskSummary.stale += 1
      else if (taskStatus === 'failed') taskSummary.failed += 1
      else taskSummary.other += 1
    }
  }

  let company = {}
  try {
    company = store.companyState()
  } catch {
    company = {}
  }
  recentWakes.sort((left, right) => String(right.at).localeCompare(String(left.at)))

  return {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    client: clientChannelOf(env.ctx),
    recruitment: recruitmentOf(env.ctx),
    company: {
      name: typeof company?.name === 'string' ? company.name : 'AgentSoftware',
      currency: typeof company?.currency === 'string' ? company.currency : 'USD',
      // `day` comes from clock.json (single source of truth); `null` means the
      // clock has not run yet, and callers must not invent "day 0".
      day: Number.isInteger(company?.day) ? company.day : null,
      dayDate: typeof company?.dayDate === 'string' ? company.dayDate : null,
    },
    roles: {
      total: collected.roles.length,
      active,
      retired,
      byState,
      source: collected.source,
    },
    todos: todoSummary,
    tasks: taskSummary,
    recentWakes: recentWakes.slice(0, 10),
    limits: { maxRows: config.maxRows, includeRetired: config.includeRetired },
    readOnly: true,
  }
}

/**
 * `company_roster({ group?, state?, includeRetired?, limit? })`.
 *
 * @param {{ group?: unknown, state?: unknown, includeRetired?: unknown, limit?: unknown }} args tool arguments
 * @param {any} env plugin environment
 * @returns {Promise<OkResult | FailResult>} roster
 */
export async function companyRoster(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const limit = pageSize(args?.limit, config.maxRows, config.maxRows)
  if (limit === undefined) return fail(CODES.BAD_ARGS, `limit 必须是 1–${config.maxRows} 的整数`)
  const state = typeof args?.state === 'string' ? args.state.trim().toLowerCase() : 'all'
  if (state !== '' && state !== 'all' && !ROLE_STATES.includes(state)) {
    return fail(CODES.BAD_ARGS, `state 必须是 all / ${ROLE_STATES.join(' / ')} 之一`)
  }

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const collected = collectRoles(services)
  if (collected.ok !== true) return collected
  const includeRetired = args?.includeRetired === undefined ? config.includeRetired : args.includeRetired === true
  const rows = filterRoles(collected.roles, {
    group: args?.group,
    state,
    retired: includeRetired,
  })

  const now = nowMs(services.clock)
  const enriched = rows.slice(0, limit).map(role => {
    const todos = readTodos(services.store, role.id)
    const tasks = filterByEpisode(readTasks(services.store, role.id), currentEpisodeId(services.store))
    return {
      ...role,
      todos: todoCounts(todos, now),
      tasks: {
        total: tasks.length,
        open: tasks.filter(task => normalizeTaskStatus(task.status) === 'in_progress').length,
        done: tasks.filter(task => normalizeTaskStatus(task.status) === 'done').length,
        stale: tasks.filter(task => normalizeTaskStatus(task.status) === 'stale').length,
        failed: tasks.filter(task => normalizeTaskStatus(task.status) === 'failed').length,
      },
    }
  })
  return {
    ok: true,
    count: enriched.length,
    total: rows.length,
    source: collected.source,
    filters: { group: args?.group ?? null, state, includeRetired },
    roles: enriched,
    grouped: args?.grouped === true ? groupRoster(enriched).groups : null,
    readOnly: true,
  }
}

/**
 * `company_todos({ roleId?, status?, overdueOnly?, limit? })`.
 *
 * @param {{ roleId?: unknown, status?: unknown, overdueOnly?: unknown, limit?: unknown }} args tool arguments
 * @param {any} env plugin environment
 * @returns {Promise<OkResult | FailResult>} todos
 */
export async function companyTodos(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const limit = pageSize(args?.limit, config.maxRows, config.maxRows)
  if (limit === undefined) return fail(CODES.BAD_ARGS, `limit 必须是 1–${config.maxRows} 的整数`)
  const status = args?.status === undefined || args?.status === null ? 'open' : args.status
  if (!TODO_STATUSES.includes(status)) return fail(CODES.BAD_ARGS, `status 必须是 ${TODO_STATUSES.join(' / ')} 之一`)

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const collected = collectRoles(services)
  if (collected.ok !== true) return collected

  let targets = collected.roles
  if (args?.roleId !== undefined && args?.roleId !== null && String(args.roleId).trim() !== '') {
    const roleId = String(args.roleId).trim()
    if (!ROLE_ID_PATTERN.test(roleId)) return fail(CODES.BAD_ARGS, `roleId 不合法：${JSON.stringify(args.roleId)}`)
    targets = collected.roles.filter(role => role.id === roleId)
    if (targets.length === 0) return fail(CODES.ROLE_NOT_FOUND, `没有角色 ${roleId}`)
  }

  const now = nowMs(services.clock)
  const rows = []
  const counts = { open: 0, done: 0, overdue: 0 }
  for (const role of targets) {
    for (const item of readTodos(services.store, role.id)) {
      if (item.done) counts.done += 1
      else {
        counts.open += 1
        if (isOverdue(item, now)) counts.overdue += 1
      }
      if (status === 'open' && item.done) continue
      if (status === 'done' && !item.done) continue
      const overdue = isOverdue(item, now)
      if (args?.overdueOnly === true && !overdue) continue
      rows.push({
        roleId: role.id,
        roleName: role.name,
        id: item.id,
        title: item.title,
        preview: config.todoPreviewChars <= 0
          ? ''
          : item.body.length > config.todoPreviewChars
            ? `${item.body.slice(0, config.todoPreviewChars - 1)}…`
            : item.body,
        tags: item.tags,
        done: item.done,
        dueAt: item.dueAt,
        overdue,
        createdAt: item.createdAt,
      })
    }
  }
  rows.sort((left, right) => {
    if (left.overdue !== right.overdue) return left.overdue ? -1 : 1
    const leftDue = left.dueAt === null ? Number.POSITIVE_INFINITY : Date.parse(left.dueAt)
    const rightDue = right.dueAt === null ? Number.POSITIVE_INFINITY : Date.parse(right.dueAt)
    if (leftDue !== rightDue) return leftDue < rightDue ? -1 : 1
    return `${left.roleId}/${left.id}`.localeCompare(`${right.roleId}/${right.id}`)
  })
  return {
    ok: true,
    count: Math.min(rows.length, limit),
    total: rows.length,
    counts,
    todos: rows.slice(0, limit),
    readOnly: true,
  }
}

/**
 * `company_tasks({ roleId?, status?, limit? })`.
 *
 * @param {{ roleId?: unknown, status?: unknown, limit?: unknown }} args tool arguments
 * @param {any} env plugin environment
 * @returns {Promise<OkResult | FailResult>} tasks
 */
export async function companyTasks(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const limit = pageSize(args?.limit, config.maxRows, config.maxRows)
  if (limit === undefined) return fail(CODES.BAD_ARGS, `limit 必须是 1–${config.maxRows} 的整数`)
  const status = typeof args?.status === 'string' ? args.status.trim().toLowerCase() : 'all'
  if (status !== '' && status !== 'all' && !TASK_STATUSES.includes(status) && status !== 'unknown') {
    return fail(CODES.BAD_ARGS, `status 必须是 all / ${TASK_STATUSES.join(' / ')} 之一`)
  }

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const collected = collectRoles(services)
  if (collected.ok !== true) return collected

  let targets = collected.roles
  if (args?.roleId !== undefined && args?.roleId !== null && String(args.roleId).trim() !== '') {
    const roleId = String(args.roleId).trim()
    if (!ROLE_ID_PATTERN.test(roleId)) return fail(CODES.BAD_ARGS, `roleId 不合法：${JSON.stringify(args.roleId)}`)
    targets = collected.roles.filter(role => role.id === roleId)
    if (targets.length === 0) return fail(CODES.ROLE_NOT_FOUND, `没有角色 ${roleId}`)
  }

  const rows = []
  const byStatus = { in_progress: 0, done: 0, stale: 0, failed: 0, cancelled: 0, unknown: 0, delivered: 0 }
  const episodeId = currentEpisodeId(services.store)
  for (const role of targets) {
    for (const task of filterByEpisode(readTasks(services.store, role.id), episodeId)) {
      const normalized = normalizeTaskStatus(task.status)
      byStatus[normalized] = (byStatus[normalized] ?? 0) + 1
      if (normalized === 'done') byStatus.delivered += 1
      if (status !== '' && status !== 'all' && normalized !== normalizeTaskStatus(status)) continue
      rows.push({
        roleId: role.id,
        roleName: role.name,
        id: task.id,
        title: task.title,
        status: normalized,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        completedVirtual: task.completedVirtual ?? null,
        staleAt: task.staleAt ?? null,
        staleReason: task.staleReason ?? null,
        error: task.error,
        current: role.currentTask?.title === task.title,
      })
    }
  }
  rows.sort((left, right) => {
    const leftAt = String(left.updatedAt ?? left.createdAt ?? '')
    const rightAt = String(right.updatedAt ?? right.createdAt ?? '')
    if (leftAt !== rightAt) return rightAt.localeCompare(leftAt)
    return `${left.roleId}/${left.id}`.localeCompare(`${right.roleId}/${right.id}`)
  })
  return {
    ok: true,
    count: Math.min(rows.length, limit),
    total: rows.length,
    byStatus,
    tasks: rows.slice(0, limit),
    readOnly: true,
  }
}
