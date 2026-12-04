/**
 * admission.js — R2 HR admission tools: admit / remove / list all employees.
 *
 * Admission is organisation membership, not hiring: the fixed roster already
 * contains every template. HR executes directly; a simple audit record is
 * written by the roles service (`membership/log.jsonl`).
 *
 * @module agent-software-tools-hr/admission
 */
import { CODES, callerRoleId, fail, messageOf, resolveServices } from './hr.js'

/**
 * Resolve an admission actor.
 *
 * @param {any} roles roles service
 * @param {any} agent calling agent
 * @param {{ allowHuman?: boolean, allowManagement?: boolean }} [options] policy
 * @returns {{ ok: true, roleId: string|null, caller: any|null } | object} actor or failure
 */
function actor(roles, agent, options = {}) {
  const roleId = callerRoleId(roles, agent)
  if (roleId === undefined) {
    if (options.allowHuman === false) return fail(CODES.FORBIDDEN, '只有 HR 可以执行准入/移出。')
    return { ok: true, roleId: null, caller: null }
  }
  let caller
  try {
    caller = roles.get?.(roleId)
  } catch {
    caller = undefined
  }
  if (caller === undefined || caller === null) return fail(CODES.ROLE_NOT_FOUND, `调用方角色 ${roleId} 不存在。`)
  const isHr = String(caller.templateId ?? '') === 'HR'
  const isManagement = typeof roles.isManagement === 'function' && roles.isManagement(roleId)
  if (isHr) return { ok: true, roleId, caller }
  if (options.allowManagement === true && isManagement) return { ok: true, roleId, caller }
  return fail(CODES.FORBIDDEN, `角色 ${roleId}（${caller.templateId ?? '?'}）不能执行该操作：准入/移出只允许 HR。`)
}

/**
 * `admit_employee({ roleId, reason? })`.
 *
 * @param {{ roleId?: unknown, reason?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, log?: any }} env plugin environment
 * @returns {Promise<object>} result
 */
export async function admitEmployee(args, env) {
  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { roles } = services
  const permission = actor(roles, env.agent, { allowHuman: true })
  if (permission.ok !== true) return permission
  const roleId = String(args?.roleId ?? args?.templateId ?? '').trim()
  if (roleId === '') return fail(CODES.BAD_ARGS, 'roleId/templateId 不能为空。')
  const reason = String(args?.reason ?? '').trim()
  try {
    const role = await roles.admit(roleId, {
      parent: env.agent,
      by: permission.roleId ?? 'human',
      reason: reason === '' ? 'admitted by HR' : reason,
    })
    env.log?.('info', `HR admitted ${roleId} (membership=${role.membership})`)
    return {
      ok: true,
      roleId: role.id,
      templateId: role.templateId ?? null,
      name: role.name ?? role.id,
      group: role.group ?? '',
      membership: role.membership ?? 'in',
      sessionId: role.sessionId ?? null,
      state: role.state ?? 'offline',
    }
  } catch (error) {
    return fail(String(error?.code ?? CODES.FORBIDDEN), `准入 ${roleId} 失败：${messageOf(error)}`)
  }
}

/**
 * `remove_employee({ roleId, reason? })`.
 *
 * @param {{ roleId?: unknown, reason?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, log?: any }} env plugin environment
 * @returns {Promise<object>} result
 */
export async function removeEmployee(args, env) {
  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { roles } = services
  const permission = actor(roles, env.agent, { allowHuman: true })
  if (permission.ok !== true) return permission
  const roleId = String(args?.roleId ?? args?.id ?? '').trim()
  if (roleId === '') return fail(CODES.BAD_ARGS, 'roleId 不能为空。')
  const reason = String(args?.reason ?? '').trim()
  try {
    const role = await roles.remove(roleId, {
      by: permission.roleId ?? 'human',
      reason: reason === '' ? 'removed by HR' : reason,
    })
    return {
      ok: true,
      roleId: role.id,
      membership: role.membership,
      state: role.state,
      sessionId: role.sessionId ?? null,
    }
  } catch (error) {
    return fail(String(error?.code ?? CODES.FORBIDDEN), `移出 ${roleId} 失败：${messageOf(error)}`)
  }
}

/**
 * `list_all_employees({ group?, membership? })` — management read-only view.
 *
 * @param {{ group?: unknown, membership?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any }} env plugin environment
 * @returns {object} result
 */
export function listAllEmployees(args, env) {
  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { roles } = services
  const permission = actor(roles, env.agent, { allowHuman: true, allowManagement: true })
  if (permission.ok !== true) return permission
  if (typeof roles.roster !== 'function') return fail(CODES.FORBIDDEN, 'roles 服务没有 roster()。')
  const roster = roles.roster({ includeOut: true, includeRetired: true })
  const group = String(args?.group ?? '').trim().toLowerCase()
  const membership = String(args?.membership ?? '').trim().toLowerCase()
  const employees = roster.employees.filter(entry => {
    if (group !== '' && String(entry.group ?? '').toLowerCase() !== group) return false
    if (membership !== '' && entry.membership !== membership) return false
    return true
  })
  return {
    ok: true,
    count: employees.length,
    total: roster.total,
    counts: roster.counts,
    employees: employees.map(entry => ({
      roleId: entry.roleId,
      templateId: entry.templateId,
      name: entry.name,
      title: entry.title,
      group: entry.group,
      membership: entry.membership,
      disabled: entry.disabled,
      retired: entry.retired,
      state: entry.state,
      hasProfile: entry.hasProfile,
      sessionId: entry.sessionId,
    })),
  }
}
