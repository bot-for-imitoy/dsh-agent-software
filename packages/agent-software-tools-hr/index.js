/**
 * agent-software-tools-hr — recruitment and dismissal for the simulated
 * company: `hire_role`, `fire_role`, `list_roster`, and `list_job_templates`.
 *
 * The heavy lifting stays in `agentSoftwareRoles`: `hire()` creates the role and
 * its persistent session, `retire()` releases the session, the tool restriction,
 * and the session→role mapping. This package adds the HR policy (who may
 * recruit/dismiss, protected templates), an audit trail, an archived employee
 * record, and an optional purge of the role directory.
 *
 * All services are optional at the Cordis level: a missing store or roles
 * service yields a stable error code instead of breaking Host activation.
 *
 * @module agent-software-tools-hr
 */
import { loadShipped } from './lib/shipped.js'
import { createTools, registerHrTools, TOOL_NAMES } from './lib/tools.js'
import { listJobTemplates, listRoster, readHistory } from './lib/hr.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-tools-hr'

/** Required services: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. */
export const Config = z.object({
  recruiterTemplates: z.array(z.string()).default([])
    .description('允许招聘/解雇的岗位模板 id（例如 ["HR"]）。默认为空：只有人类主会话能扩编/裁员，角色会话会被拒绝。'),
  protectedTemplates: z.array(z.string()).default(['CEO'])
    .description('受保护、不可解雇的岗位模板 id；默认保护 CEO。'),
  archiveRetired: z.boolean().default(true)
    .description('解雇时是否把 profile/state/tasks/笔记名归档到 hr/retired/。'),
  purgeOnFire: z.boolean().default(false)
    .description('解雇后是否默认删除 roles/<roleId>/ 目录；单个 fire_role 可用 purge 覆盖。'),
  includeRetired: z.boolean().default(false)
    .description('list_roster 默认是否包含已离职角色；工具参数 includeRetired 可覆盖。'),
  maxReasonChars: z.number().default(1000)
    .description('解雇原因的最大字符数（1–10000）。'),
})

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {object} config live plugin configuration
 * @returns {void}
 */
/**
 * Self-registration descriptor: must match the roles seed exactly. The roles
 * service starts with the seed, so this is an idempotent no-op on a normal
 * load and the fallback for profiles that load this package without roles.
 */
export const TOOL_PROVIDER = Object.freeze({
  "service": "agentSoftwareHr",
  "plugin": "agent-software-tools-hr",
  "tools": [
    "hire_role",
    "fire_role",
    "list_roster",
    "list_job_templates"
  ],
  "always": true
})

/**
 * Register this package's tools with the roles service when it appears.
 *
 * @param {any} ctx plugin context
 * @returns {void}
 */
function registerToolProvider(ctx) {
  const bind = target => {
    try {
      const roles = target?.get?.('agentSoftwareRoles')
      if (typeof roles?.registerToolProvider === 'function') roles.registerToolProvider(TOOL_PROVIDER)
    } catch {}
  }
  bind(ctx)
  if (ctx?.get?.('agentSoftwareRoles') === undefined) ctx.inject?.(['agentSoftwareRoles'], bind)
}

/**
 * Self-registration descriptor for the unified panel. Must match the panel
 * seed exactly; registration is an idempotent no-op on a normal profile.
 */
export const PANEL_ENTRY = Object.freeze({
  "entryId": "agent-software-tools-hr",
  "service": "agentSoftwareHr",
  "page": "tools",
  "method": "panel",
  "takesRole": false,
  "packageName": "agent-software-tools-hr",
  "zh": "人事",
  "en": "HR"
})

/**
 * Register this package's panel entry when the panel service appears.
 *
 * @param {any} ctx plugin context
 * @returns {void}
 */
function registerPanelEntry(ctx) {
  const bind = target => {
    try {
      const panel = target?.get?.('agentSoftwarePanel')
      if (typeof panel?.registerEntry === 'function') panel.registerEntry(PANEL_ENTRY)
    } catch {}
  }
  bind(ctx)
  if (ctx?.get?.('agentSoftwarePanel') === undefined) ctx.inject?.(['agentSoftwarePanel'], bind)
}

export function apply(ctx, config) {
  registerPanelEntry(ctx)
  registerToolProvider(ctx)
  ctx.inject?.(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  const log = (level, message, error) => {
    const sink = ctx.logger?.[level]
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-hr] ${message}`, error)
    else if (level === 'error') console.error(`[tools-hr] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-hr] ${message}`, error ?? '')
  }

  const getConfig = () => config
  const env = { ctx, getConfig, log }

  const store = ctx.get('agentSoftwareStore')
  if (store === undefined || store === null) {
    log('warn', 'agentSoftwareStore 不可用：HR 工具将返回 E_NO_STORE')
  }
  const roles = ctx.get('agentSoftwareRoles')
  if (roles === undefined || roles === null) {
    log('warn', 'agentSoftwareRoles 不可用：招聘/解雇工具将返回 E_NO_ROLE')
  }

  // Optional provider service: roles probes `agentSoftwareHr` when it resolves
  // a role's tool set, and a panel can read the roster/audit without going
  // through the model tools.
  const service = {
    plugin: name,
    tools: [...TOOL_NAMES],
    roster(args = {}) {
      return listRoster(args, env)
    },
    templates(args = {}) {
      return listJobTemplates(args, env)
    },
    /** Whether one role's template is allowed to recruit/dismiss (used by the
     * roles bootstrap tool when HR is installed). */
    canRecruit(roleId) {
      if (typeof roleId !== 'string' || roleId === '') return false
      const currentRoles = ctx.get('agentSoftwareRoles')
      let role
      try {
        role = currentRoles?.get?.(roleId)
      } catch {
        role = undefined
      }
      if (role === undefined || role === null || role.retired === true) return false
      // The roles bootstrap tool calls this; DSH hands a *reactive* config, so
      // `config.recruiterTemplates` can be a `{ get() }` wrapper. Reading it raw
      // made HR永远不是 recruiter（组织链路试运行当场卡住）。
      const raw = config?.recruiterTemplates
      const resolved = raw !== null && raw !== undefined && typeof raw === 'object' && typeof raw.get === 'function'
        ? (() => { try { return raw.get() } catch { return undefined } })()
        : raw
      const allowed = Array.isArray(resolved) ? resolved : []
      return allowed.includes(String(role.templateId ?? ''))
    },
    history({ limit = 50 } = {}) {
      const currentStore = ctx.get('agentSoftwareStore')
      if (currentStore === undefined || currentStore === null) {
        return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用', records: [] }
      }
      try {
        const records = readHistory(currentStore, Math.min(Math.max(Number(limit) || 50, 1), 500))
        return { ok: true, count: records.length, records }
      } catch (error) {
        return { ok: false, code: 'E_STORE', error: error instanceof Error ? error.message : String(error), records: [] }
      }
    },
    panel() {
      const currentRoles = ctx.get('agentSoftwareRoles')
      const currentStore = ctx.get('agentSoftwareStore')
      let roster = []
      if (currentRoles !== undefined && currentRoles !== null) {
        try {
          roster = currentRoles.list().map(role => ({
            id: role.id,
            name: role.name,
            title: role.titleZh ?? role.title,
            templateId: role.templateId,
            state: role.state,
            retired: role.retired === true,
            sessionId: role.sessionId ?? null,
          }))
        } catch {
          roster = []
        }
      }
      let recentHires = []
      let recentFires = []
      if (currentStore !== undefined && currentStore !== null) {
        try {
          const records = readHistory(currentStore, 100)
          recentHires = records.filter(record => record.action === 'hire').slice(0, 10)
          recentFires = records.filter(record => record.action === 'fire').slice(0, 10)
        } catch {
          recentHires = []
          recentFires = []
        }
      }
      return {
        ok: roster.length > 0,
        count: roster.length,
        active: roster.filter(role => role.retired !== true).length,
        roster,
        recentHires,
        recentFires,
        recruiterTemplates: Array.isArray(config.recruiterTemplates) ? config.recruiterTemplates : [],
        protectedTemplates: Array.isArray(config.protectedTemplates) ? config.protectedTemplates : [],
        archiveRetired: config.archiveRetired !== false,
        purgeOnFire: config.purgeOnFire === true,
      }
    },
  }

  if (ctx.get('agentSoftwareHr') !== undefined) {
    log('warn', 'agentSoftwareHr 已存在，跳过重复注册')
  } else {
    try {
      ctx.provide('agentSoftwareHr', service)
    } catch (error) {
      log('warn', '注册 agentSoftwareHr 失败（工具不受影响）', error)
    }
  }

  const outcome = registerHrTools(env)
  log(
    'info',
    `ready；注册 ${outcome.registered.join(', ') || '（无）'}`
    + (outcome.skipped.length > 0 ? `；复用已有 ${outcome.skipped.join(', ')}` : '')
    + `；recruiterTemplates=${JSON.stringify(config.recruiterTemplates ?? [])}`,
  )
}
