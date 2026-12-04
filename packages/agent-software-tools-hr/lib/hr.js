/**
 * hr.js — recruitment, dismissal, roster, and the job-template catalogue.
 *
 * This module is pure Node (no DSH imports) so the unit tests can run without a
 * DSH host. It reads its services from the injected `ctx.get`, exactly like the
 * other company tool packages.
 *
 * ## Reuse, not a second implementation
 *
 * `hire_role` calls `agentSoftwareRoles.hire()` with `strictSession: true`, so a
 * role whose persistent session cannot start is reported as a coded failure
 * instead of a silent half-hire. `fire_role` calls `retire()` — the roles
 * service owns session release, tool-restriction release, and the
 * session→role mapping — and then archives the employee record and appends an
 * audit line. This package never starts a subagent session itself.
 *
 * ## Permissions
 *
 * Only an unmapped caller (the human's main session) may recruit or dismiss by
 * default. A role session gets `E_ROLE_CALLER` / `E_FORBIDDEN`, so a role cannot
 * expand (or shrink) the company on its own. Installing an actual HR role is
 * opt-in through `recruiterTemplates: ['HR']`.
 *
 * ## Data written by this plugin
 *
 * - `hr/roster.jsonl` — append-only audit: one line per hire/fire attempt that
 *   reached the service (`{ at, action, roleId, by, via, ... }`).
 * - `hr/retired/<roleId>-<epoch>.json` — archived profile/state/tasks/notes
 *   names for a dismissed employee (unless `archiveRetired: false`).
 * - `journals/<date>/<roleId>.md` — one "离职" entry written through the store
 *   before an optional purge, so the journal survives the purge.
 *
 * @module agent-software-tools-hr/hr
 */

/** @typedef {{ ok: true } & Record<string, any>} OkResult */
/** @typedef {{ ok: false, code: string, error: string } & Record<string, any>} FailResult */

/** Tool error codes used by this plugin. */
export const CODES = Object.freeze({
  NO_ROLE: 'E_NO_ROLE',
  NO_STORE: 'E_NO_STORE',
  BAD_ARGS: 'E_BAD_ARGS',
  UNKNOWN_TEMPLATE: 'E_UNKNOWN_TEMPLATE',
  ROLE_CALLER: 'E_ROLE_CALLER',
  FORBIDDEN: 'E_FORBIDDEN',
  SELF: 'E_SELF',
  PROTECTED: 'E_PROTECTED',
  ROLE_NOT_FOUND: 'E_ROLE_NOT_FOUND',
  ROLE_RETIRED: 'E_ROLE_RETIRED',
  HIRE: 'E_HIRE',
  FIRE: 'E_FIRE',
  STORE: 'E_STORE',
  CONFIG: 'E_CONFIG',
})

/** Role states from SPEC-P1 §2.3, plus `retired` for roster filtering. */
export const ROLE_STATES = Object.freeze(['idle', 'working', 'resting', 'offline', 'retired'])

/** Role ids become path segments; keep them to one safe segment. */
export const ROLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Default bound for a display name / reason. */
export const MAX_NAME_CHARS = 120
/** Default bound for a dismissal reason. */
export const DEFAULT_MAX_REASON_CHARS = 1000
/** Default roster page size. */
export const DEFAULT_ROSTER_LIMIT = 200
/** Largest roster page size. */
export const MAX_ROSTER_LIMIT = 500
/** Default template page size. */
export const DEFAULT_TEMPLATE_LIMIT = 100
/** Largest template page size. */
export const MAX_TEMPLATE_LIMIT = 200

/** Codes the roles service may throw from `hire()` and their public mapping. */
export const HIRE_ERROR_CODES = Object.freeze({
  E_TEMPLATE_NOT_FOUND: CODES.UNKNOWN_TEMPLATE,
  E_CONFIG: CODES.CONFIG,
  E_HIRE_TIMEOUT: 'E_HIRE_TIMEOUT',
  E_NO_SUBAGENTS: 'E_NO_SUBAGENTS',
  E_NO_PARENT: 'E_NO_PARENT',
  E_SESSION_START: 'E_SESSION_START',
  E_SERVICE_EXISTS: 'E_SERVICE_EXISTS',
})

/**
 * Build one failure result.
 *
 * @param {string} code stable error code
 * @param {string} error human readable reason
 * @param {Record<string, any>} [extra] additive fields
 * @returns {FailResult} failure result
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
 * Read the caller's role id. Session ids are never guessed.
 *
 * @param {any} roles `agentSoftwareRoles` service, or undefined
 * @param {any} agent calling agent from the tool execution context
 * @returns {string | undefined} role id, when resolvable and safe
 */
export function callerRoleId(roles, agent) {
  if (typeof roles?.resolveCaller !== 'function') return undefined
  try {
    const id = roles.resolveCaller(agent)
    return typeof id === 'string' && ROLE_ID_PATTERN.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

/**
 * Trim and bound one text argument.
 *
 * @param {unknown} value raw argument
 * @param {number} [max] maximum characters
 * @returns {string} trimmed, bounded text
 */
export function cleanText(value, max = MAX_NAME_CHARS) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Normalize a string-array setting, dropping non-strings, empties, and
 * duplicates while preserving order.
 *
 * @param {unknown} value raw setting
 * @returns {string[]} normalized list
 */
/**
 * Unwrap one live setting.
 *
 * DSH hands plugins a *reactive* config: values may be `{ get() }` wrappers.
 * Reading `config.recruiterTemplates` directly therefore always produced an
 * empty list — which is why an HR role was refused as a recruiter even with
 * `recruiterTemplates: ['HR']` in the profile (found by the org-flow trial).
 *
 * @param {unknown} value raw setting
 * @returns {unknown} plain value
 */
export function setting(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try { return value.get() } catch { return undefined }
  }
  return value
}

export function stringList(value) {
  if (!Array.isArray(value)) return []
  const list = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text !== '' && !list.includes(text)) list.push(text)
  }
  return list
}

/**
 * Read one positive integer setting.
 *
 * @param {unknown} value raw setting
 * @param {number} fallback default value
 * @param {number} max upper bound
 * @returns {number} bounded integer
 */
export function intSetting(value, fallback, max) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1) return fallback
  return number > max ? max : number
}

/**
 * Current simulated stamp, falling back to wall-clock time.
 *
 * @param {any} clock `companyClock` service, or undefined
 * @returns {{ date: string, time: string, at: string }} stamp
 */
export function stamp(clock) {
  let live
  try {
    live = clock?.now?.()
  } catch {
    live = undefined
  }
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  return {
    date: typeof live?.date === 'string' ? live.date : `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: typeof live?.time === 'string' ? live.time : `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    at: now.toISOString(),
  }
}

/**
 * Audit log path.
 *
 * @returns {string} relative path
 */
export function rosterLogPath() {
  return 'hr/roster.jsonl'
}

/**
 * Archive path for one dismissed role. The file name is derived from a safe
 * role id plus a millisecond stamp, never from caller-supplied text.
 *
 * @param {string} roleId safe role id
 * @param {number} [epochMs] dismissal instant
 * @returns {string} relative path
 */
export function archivePath(roleId, epochMs = Date.now()) {
  return `hr/retired/${roleId}-${epochMs}.json`
}

/**
 * Validate a target role id from tool arguments.
 *
 * @param {unknown} value raw argument
 * @returns {{ ok: true, roleId: string } | FailResult} validation result
 */
export function normalizeRoleId(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    return fail(CODES.BAD_ARGS, 'roleId 不能为空')
  }
  const roleId = value.trim()
  if (!ROLE_ID_PATTERN.test(roleId)) {
    return fail(CODES.BAD_ARGS, `roleId 必须是单段安全名字（字母数字开头，允许 . _ -，最长 128）：${JSON.stringify(value)}`)
  }
  return { ok: true, roleId }
}

/**
 * Resolve the store and roles services.
 *
 * @param {any} env plugin environment
 * @returns {{ ok: true, store: any, roles: any } | FailResult} services
 */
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
    return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法读写花名册/档案')
  }
  const roles = get('agentSoftwareRoles')
  if (roles === undefined || roles === null || typeof roles.hire !== 'function') {
    return fail(CODES.NO_ROLE, 'agentSoftwareRoles 服务不可用：无法招聘/解雇')
  }
  return { ok: true, store, roles }
}

/**
 * Resolve the caller and decide whether it may manage the company.
 *
 * @param {{ store: any, roles: any, agent?: any, config?: any }} input permission input
 * @param {'hire'|'fire'} action action being attempted
 * @returns {{ ok: true, callerRoleId: string | null, caller: any | null, via: 'human'|'recruiter' } | FailResult} permission
 */
export function authorize(input, action) {
  const roleId = callerRoleId(input.roles, input.agent)
  if (roleId === undefined) {
    return { ok: true, callerRoleId: null, caller: null, via: 'human' }
  }
  let caller
  try {
    caller = input.roles.get?.(roleId)
  } catch {
    caller = undefined
  }
  if (caller === undefined || caller === null) {
    return fail(CODES.FORBIDDEN, `调用方角色 ${roleId} 不存在或不可读，不能管理公司`)
  }
  if (caller.retired === true) {
    return fail(CODES.FORBIDDEN, `调用方角色 ${roleId} 已离职，不能管理公司`)
  }
  const recruiters = stringList(setting(input.config?.recruiterTemplates))
  if (!recruiters.includes(String(caller.templateId ?? ''))) {
    if (action === 'hire') {
      return fail(
        CODES.ROLE_CALLER,
        `角色 ${roleId}（${caller.name ?? caller.templateId ?? ''}）不能招聘新角色：公司扩编只能由人类主会话执行（或把岗位模板加入 recruiterTemplates）。`,
      )
    }
    return fail(
      CODES.FORBIDDEN,
      `角色 ${roleId}（${caller.name ?? caller.templateId ?? ''}）不能解雇其他角色：解雇只能由人类主会话执行（或把岗位模板加入 recruiterTemplates）。`,
    )
  }
  return { ok: true, callerRoleId: roleId, caller, via: 'recruiter' }
}

/**
 * Append one audit line without failing the operation.
 *
 * @param {any} store store service
 * @param {object} record audit record
 * @param {(level: string, message: string, error?: unknown) => void} log logger
 * @returns {boolean} whether the line was written
 */
export function appendAudit(store, record, log = () => {}) {
  try {
    store.appendJsonl(rosterLogPath(), record)
    return true
  } catch (error) {
    log('warn', `写入花名册审计 ${rosterLogPath()} 失败（操作本身已完成）`, error)
    return false
  }
}

/**
 * Map one `hire()` failure to a public code.
 *
 * @param {unknown} error thrown value
 * @returns {string} public code
 */
export function mapHireError(error) {
  const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
  return HIRE_ERROR_CODES[code] ?? CODES.HIRE
}

/**
 * `hire_role({ templateId, name?, modelProvider?, model? })`.
 *
 * @param {{ templateId?: unknown, name?: unknown, modelProvider?: unknown, model?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} hire result
 */
export async function hireRole(args, env) {
  const log = env.log ?? (() => {})
  const config = env.getConfig?.() ?? {}
  const templateId = cleanText(args?.templateId, 120)
  if (templateId === '') {
    return fail(CODES.UNKNOWN_TEMPLATE, 'templateId 不能为空；先用 list_job_templates 查看岗位模板')
  }

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { store, roles } = services
  if (roles.recruitmentEnabled === false) {
    return fail('E_HIRING_DISABLED', '招聘当前关闭（固定名单阶段）；如需重新开启，请打开 enableRecruitment。')
  }

  if (typeof store.template === 'function' && store.template(templateId) === undefined) {
    return fail(CODES.UNKNOWN_TEMPLATE, `没有岗位模板 ${JSON.stringify(templateId)}；先用 list_job_templates 查看可用模板`)
  }

  const permission = authorize({ roles, agent: env.agent, config }, 'hire')
  if (permission.ok !== true) return permission

  const name = cleanText(args?.name, MAX_NAME_CHARS)
  const modelProvider = cleanText(args?.modelProvider, 200)
  const model = cleanText(args?.model, 200)
  if ((model === '') !== (modelProvider === '')) {
    return fail(CODES.CONFIG, 'model 与 modelProvider 必须成对设置为空或非空')
  }

  const options = { strictSession: true }
  if (name !== '') options.name = name
  if (model !== '') {
    options.model = model
    options.modelProvider = modelProvider
  }
  if (env.agent !== null && typeof env.agent === 'object') options.parent = env.agent

  let role
  try {
    role = await roles.hire(templateId, options)
  } catch (error) {
    const code = mapHireError(error)
    const details = error !== null && typeof error === 'object' && error.details !== undefined ? error.details : {}
    const roleId = typeof details.roleId === 'string' ? details.roleId : undefined
    if (roleId !== undefined) {
      appendAudit(store, {
        ...stamp(env.ctx?.get?.('companyClock')),
        action: 'hire',
        result: 'session-failed',
        roleId,
        name: name === '' ? undefined : name,
        templateId,
        by: permission.callerRoleId,
        via: permission.via,
        code,
      }, log)
    }
    return fail(code, messageOf(error), roleId === undefined ? {} : { roleId })
  }

  const at = stamp(env.ctx?.get?.('companyClock'))
  const sessionId = role.sessionId ?? null
  const record = {
    ...at,
    action: 'hire',
    result: 'ok',
    roleId: role.id,
    name: role.name,
    templateId: role.templateId,
    by: permission.callerRoleId,
    via: permission.via,
    sessionId,
  }
  appendAudit(store, record, log)
  log('info', `招聘 ${role.id}（${role.name}）by=${permission.via}`)

  return {
    ok: true,
    roleId: role.id,
    name: role.name,
    template: { id: role.templateId, title: role.title, titleZh: role.titleZh },
    state: role.state,
    session: sessionId === null ? null : { id: sessionId },
    hiredAt: at.at,
    hiredBy: permission.callerRoleId,
    via: permission.via,
  }
}

/**
 * Read the employee archive snapshot before retirement.
 *
 * @param {any} store store service
 * @param {string} roleId safe role id
 * @param {any} role live role record
 * @returns {object} snapshot
 */
export function snapshotRole(store, roleId, role) {
  const read = (rel, fallback) => {
    try {
      return store.readJson(rel, fallback)
    } catch {
      return fallback
    }
  }
  const tasks = read(`roles/${roleId}/tasks.json`, [])
  return {
    role,
    profile: read(`roles/${roleId}/profile.json`, null),
    state: read(`roles/${roleId}/state.json`, null),
    tasks: Array.isArray(tasks) ? tasks.slice(-200) : [],
    notes: (() => {
      try {
        return store.list(`roles/${roleId}/notes`, { suffix: '.md' })
      } catch {
        return []
      }
    })(),
  }
}

/**
 * `fire_role({ roleId, reason?, purge? })`.
 *
 * Retirement itself is delegated to `agentSoftwareRoles.retire()`, which
 * releases the persistent session, the tool restriction, and the session→role
 * mapping. This handler then archives the record, writes a journal entry, and
 * optionally purges the role directory.
 *
 * @param {{ roleId?: unknown, id?: unknown, reason?: unknown, purge?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} fire result
 */
export async function fireRole(args, env) {
  const log = env.log ?? (() => {})
  const config = env.getConfig?.() ?? {}
  const target = normalizeRoleId(args?.roleId ?? args?.id)
  if (target.ok !== true) return target
  const { roleId } = target

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { store, roles } = services

  // Self-dismissal is refused before the recruiter policy, so a role always
  // gets E_SELF rather than a generic E_FORBIDDEN for its own id.
  if (callerRoleId(roles, env.agent) === roleId) {
    return fail(CODES.SELF, `角色 ${roleId} 不能解雇自己；请让人类主会话执行`)
  }

  const permission = authorize({ roles, agent: env.agent, config }, 'fire')
  if (permission.ok !== true) return permission

  let role
  try {
    role = roles.get?.(roleId)
  } catch (error) {
    return fail(CODES.STORE, `读取角色 ${roleId} 失败：${messageOf(error)}`)
  }
  if (role === undefined || role === null) {
    return fail(CODES.ROLE_NOT_FOUND, `没有角色 ${JSON.stringify(roleId)}`)
  }
  if (role.retired === true) {
    return fail(CODES.ROLE_RETIRED, `角色 ${roleId} 已经离职`)
  }

  const protectedTemplates = stringList(setting(config.protectedTemplates))
  if (protectedTemplates.includes(String(role.templateId ?? ''))) {
    return fail(
      CODES.PROTECTED,
      `角色 ${roleId} 的岗位模板 ${role.templateId} 受保护，不能解雇（protectedTemplates 可配置）`,
    )
  }

  const reason = cleanText(args?.reason, intSetting(setting(config.maxReasonChars), DEFAULT_MAX_REASON_CHARS, 10_000))
  const snapshot = snapshotRole(store, roleId, role)
  const at = stamp(env.ctx?.get?.('companyClock'))

  let retired
  try {
    retired = roles.retire(roleId)
  } catch (error) {
    return fail(CODES.FIRE, `解雇角色 ${roleId} 失败：${messageOf(error)}`)
  }

  // Journal first: it survives a later purge of roles/<roleId>/.
  try {
    store.journal(roleId, {
      title: '离职',
      body: `由 ${permission.callerRoleId ?? '人类主会话'} 解雇。${reason === '' ? '' : `原因：${reason}`}`,
      tags: ['hr', 'retired'],
    })
  } catch (error) {
    log('warn', `写角色 ${roleId} 的离职期刊失败（继续清理）`, error)
  }

  let archive = null
  let archiveError
  if (setting(config.archiveRetired) !== false) {
    archive = archivePath(roleId, Date.parse(at.at) || Date.now())
    try {
      store.writeJson(archive, {
        roleId,
        firedAt: at.at,
        firedBy: permission.callerRoleId,
        firedVia: permission.via,
        reason,
        snapshot,
      })
    } catch (error) {
      archiveError = messageOf(error)
      archive = null
      log('warn', `归档角色 ${roleId} 失败（角色已退休）`, error)
    }
  }

  const purge = args?.purge === true || setting(config.purgeOnFire) === true
  let purged = false
  if (purge) {
    try {
      store.remove(`roles/${roleId}`)
      purged = true
    } catch (error) {
      log('warn', `清理角色目录 roles/${roleId} 失败（档案仍在）`, error)
    }
  }

  appendAudit(store, {
    ...at,
    action: 'fire',
    result: 'ok',
    roleId,
    name: role.name,
    templateId: role.templateId,
    by: permission.callerRoleId,
    via: permission.via,
    reason,
    archive,
    purged,
  }, log)
  log('info', `解雇 ${roleId}（${role.name}）by=${permission.via}${purged ? '，目录已清理' : ''}`)

  const result = {
    ok: true,
    roleId,
    name: role.name,
    state: retired?.state ?? 'offline',
    retired: true,
    session: role.sessionId === null || role.sessionId === undefined
      ? null
      : { id: role.sessionId, released: true },
    archive,
    purged,
    reason,
    firedAt: at.at,
  }
  if (archiveError !== undefined) {
    result.warning = `角色已退休，但档案写入失败：${archiveError}`
  }
  return result
}

/**
 * Merge a roster filter setting.
 *
 * @param {unknown} value raw filter
 * @param {string[]} allowed allowed values
 * @returns {string | undefined} normalized filter, or undefined for "all"
 */
export function optionalFilter(value, allowed) {
  if (typeof value !== 'string') return undefined
  const text = value.trim().toLowerCase()
  if (text === '' || text === 'all') return undefined
  return allowed.includes(text) ? text : ''
}

/**
 * `list_roster({ group?, state?, includeRetired?, limit? })`.
 *
 * Read-only and callable by the human main session as well as by roles.
 *
 * @param {{ group?: unknown, state?: unknown, includeRetired?: unknown, limit?: unknown }} args tool arguments
 * @param {{ ctx: any, getConfig?: () => any, log?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} roster
 */
export async function listRoster(args, env) {
  const config = env.getConfig?.() ?? {}
  const state = optionalFilter(args?.state, [...ROLE_STATES])
  if (state === '') {
    return fail(CODES.BAD_ARGS, `state 必须是 all / ${ROLE_STATES.join(' / ')} 之一`)
  }
  const limit = intSetting(args?.limit, DEFAULT_ROSTER_LIMIT, MAX_ROSTER_LIMIT)
  if (args?.limit !== undefined && args?.limit !== null) {
    const number = Number(args.limit)
    if (!Number.isInteger(number) || number < 1 || number > MAX_ROSTER_LIMIT) {
      return fail(CODES.BAD_ARGS, `limit 必须是 1–${MAX_ROSTER_LIMIT} 的整数`)
    }
  }

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { roles } = services

  let all
  try {
    all = roles.list()
  } catch (error) {
    return fail(CODES.STORE, `读取角色列表失败：${messageOf(error)}`)
  }
  const includeRetired = args?.includeRetired === undefined
    ? setting(config.includeRetired) === true
    : args.includeRetired === true
  const group = typeof args?.group === 'string' ? args.group.trim().toLowerCase() : ''

  const rows = []
  for (const role of Array.isArray(all) ? all : []) {
    if (role === null || typeof role !== 'object') continue
    if (role.retired === true && includeRetired !== true) continue
    if (state !== undefined && (role.state ?? 'offline') !== state) continue
    if (group !== '' && String(role.group ?? '').toLowerCase() !== group) continue
    rows.push({
      id: role.id,
      name: role.name,
      title: role.titleZh ?? role.title,
      titleEn: role.title,
      templateId: role.templateId,
      group: role.group ?? '',
      state: role.state,
      retired: role.retired === true,
      sessionId: role.sessionId ?? null,
      model: role.model ?? null,
      skills: Array.isArray(role.skills) ? role.skills : [],
      wakeCount: role.wakeCount ?? 0,
      lastWakeAt: role.lastWakeAt ?? null,
      currentTask: role.currentTask ?? null,
      createdAt: role.createdAt ?? null,
    })
    if (rows.length >= limit) break
  }
  return {
    ok: true,
    count: rows.length,
    total: Array.isArray(all) ? all.length : rows.length,
    roles: rows,
    filters: { group: group === '' ? null : group, state: state ?? 'all', includeRetired: includeRetired === true },
  }
}

/**
 * `list_job_templates({ group?, keyword?, detail?, limit? })`.
 *
 * The 55 templates come from the core store. Only selection fields are returned
 * by default; `detail: true` adds responsibilities/skills/defaultTools.
 *
 * @param {{ group?: unknown, keyword?: unknown, detail?: unknown, limit?: unknown }} args tool arguments
 * @param {{ ctx: any, getConfig?: () => any, log?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} templates
 */
export async function listJobTemplates(args, env) {
  const limit = intSetting(args?.limit, DEFAULT_TEMPLATE_LIMIT, MAX_TEMPLATE_LIMIT)
  if (args?.limit !== undefined && args?.limit !== null) {
    const number = Number(args.limit)
    if (!Number.isInteger(number) || number < 1 || number > MAX_TEMPLATE_LIMIT) {
      return fail(CODES.BAD_ARGS, `limit 必须是 1–${MAX_TEMPLATE_LIMIT} 的整数`)
    }
  }

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { store } = services
  if (typeof store.templates !== 'function') {
    return fail(CODES.STORE, 'agentSoftwareStore 没有 templates()：无法读取岗位模板')
  }

  let all
  try {
    all = store.templates()
  } catch (error) {
    return fail(CODES.STORE, `读取岗位模板失败：${messageOf(error)}`)
  }
  const group = typeof args?.group === 'string' ? args.group.trim().toLowerCase() : ''
  const keyword = typeof args?.keyword === 'string' ? args.keyword.trim().toLowerCase() : ''
  const detail = args?.detail === true

  const rows = []
  for (const template of Array.isArray(all) ? all : []) {
    if (template === null || typeof template !== 'object') continue
    if (group !== '' && String(template.group ?? '').toLowerCase() !== group) continue
    if (keyword !== '') {
      const haystack = [
        template.id,
        template.title,
        template.titleZh,
        template.group,
        template.responsibilities,
        ...(Array.isArray(template.skills) ? template.skills : []),
      ].map(value => String(value ?? '').toLowerCase()).join('\n')
      if (!haystack.includes(keyword)) continue
    }
    const row = {
      id: template.id,
      title: template.title,
      titleZh: template.titleZh ?? template.title,
      group: template.group ?? '',
      skills: Array.isArray(template.skills) ? template.skills.slice(0, 12) : [],
    }
    if (detail) {
      row.responsibilities = template.responsibilities ?? ''
      row.personality = template.personality ?? ''
      row.defaultTools = Array.isArray(template.defaultTools) ? template.defaultTools : []
      row.systemPromptExtra = template.systemPromptExtra ?? ''
      row.isDefault = template.isDefault === true
    }
    rows.push(row)
    if (rows.length >= limit) break
  }
  return {
    ok: true,
    count: rows.length,
    total: Array.isArray(all) ? all.length : rows.length,
    templates: rows,
  }
}

/**
 * Read recent audit records, newest first.
 *
 * @param {any} store store service
 * @param {number} [limit] page size
 * @returns {object[]} records
 */
export function readHistory(store, limit = 50) {
  const records = store.readJsonl(rosterLogPath(), { limit: Math.max(1, limit) })
  return [...records].reverse()
}
