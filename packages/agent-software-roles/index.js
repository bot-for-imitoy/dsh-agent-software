/**
 * agent-software-roles — role instances, state machine, and persistent sessions.
 *
 * Provides `agentSoftwareRoles`. Each role owns one directory and one
 * persistent subagent session; `wake()` delivers a task summary to that session
 * without blocking the caller. Tool availability is resolved from
 * `ctx.get('tools')`/optional provider services on every wake, so an
 * uninstalled tool plugin is never advertised to the role.
 *
 * It also registers the P1 bootstrap tools `hire_role` and `list_templates`:
 * without them a fresh installation has no model-facing way to create the first
 * role (P2's HR plugin will take over the recruitment flow).
 *
 * @module agent-software-roles
 */
import { AgentSoftwareError, messageOf } from './lib/errors.js'
import { Config, readConfig } from './lib/config.js'
import { createRolesService } from './lib/roles.js'
import { registerRoleTools } from './lib/tools.js'

/** Cordis diagnostic name (must match the package name). */
export const name = 'agent-software-roles'

/** Required services: the core store owns role directories. */
export const inject = ['agentSoftwareStore']

export { Config }

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {Record<string, unknown>} config live plugin configuration
 * @returns {void}
 * @throws {AgentSoftwareError} `E_CONFIG`, `E_SERVICE_EXISTS`
 */
/**
 * Self-registration descriptor for the unified panel. Must match the panel
 * seed exactly; registration is an idempotent no-op on a normal profile.
 */
export const PANEL_ENTRY = Object.freeze({
  "entryId": "agent-software-roles",
  "service": "agentSoftwareRoles",
  "page": "roles",
  "method": "panel",
  "takesRole": false,
  "packageName": "agent-software-roles",
  "zh": "角色与预算",
  "en": "Roles and budget"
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
  ctx.inject?.(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  const settings = readConfig(config)

  if (ctx.get('agentSoftwareRoles') !== undefined) {
    throw new AgentSoftwareError(
      'E_SERVICE_EXISTS',
      'agentSoftwareRoles 已被另一个插件注册；请只启用一个 agent-software-roles（或先卸载重复的插件）。',
    )
  }

  const store = ctx.get('agentSoftwareStore')
  if (store === undefined) {
    throw new AgentSoftwareError(
      'E_CONFIG',
      'agent-software-roles 需要 agentSoftwareStore：请先加载 agent-software-core。',
    )
  }

  const roles = createRolesService({ ctx, settings, store, logger: ctx.logger })
  try {
    ctx.provide('agentSoftwareRoles', roles)
  } catch (error) {
    void roles.dispose()
    throw new AgentSoftwareError(
      'E_SERVICE_EXISTS',
      `注册 agentSoftwareRoles 失败（同名服务已存在）：${messageOf(error)}`,
      { cause: error },
    )
  }

  ctx.effect?.(() => () => { void roles.dispose() })

  /**
   * Run the company-root bootstrap once the agents service is available.
   *
   * `agents` may be registered after this plugin; the inject callback retries.
   * `bootstrapSessions()` is idempotent and guards concurrency.
   *
   * @returns {void}
   */
  const runBootstrap = () => {
    void roles.bootstrapSessions()
      .then(outcome => {
        if (outcome.created.length > 0) {
          ctx.logger?.info?.(`[agent-software-roles] bootstrap 会话：${outcome.created.join(', ')}（root=${outcome.root ?? 'none'}）`)
        } else if (outcome.reason !== 'no-missing-sessions') {
          ctx.logger?.warn?.(`[agent-software-roles] bootstrap 未创建会话：${outcome.reason ?? 'unknown'}`)
        }
      })
      .catch(error => ctx.logger?.warn?.(`[agent-software-roles] bootstrap 失败：${messageOf(error)}`, error))
  }
  ctx.inject?.(['agents'], () => runBootstrap())
  if (ctx.get('agents') !== undefined) runBootstrap()

  // Fixed roster: bootstrap seeds the management group minus the disabled CFO
  // (CEO/COO/HR/CTO/business_analyst). Sessions need a parent agent, so this
  // seeds records and the `seed_default_roles` tool attaches sessions later.
  if (settings.autoSeedDefaults === true) {
    try {
      const seeded = roles.registerDefaultRoles()
      if (seeded.created.length > 0) {
        ctx.logger?.warn?.(
          `[agent-software-roles] 已登记初始大组（无会话）：${seeded.created.join(', ')}；由公司根 bootstrap 补会话。`,
        )
      }
      // Company-root bootstrap: create the initial admitted cohort's resident
      // sessions programmatically. No human/system session is involved; the
      // root is initialization-only and hidden from top-level session lists.
      setTimeout(() => runBootstrap(), 0)
    } catch (error) {
      ctx.logger?.warn?.(`[agent-software-roles] 默认角色登记失败（不影响启动）：${messageOf(error)}`, error)
    }
  }

  let toolsRegistration = { registered: [], reason: 'skipped' }
  try {
    toolsRegistration = registerRoleTools({
      ctx,
      service: roles,
      store,
      logger: ctx.logger,
      hireTimeoutMs: settings.hireTimeoutMs,
    })
  } catch (error) {
    ctx.logger?.warn?.(`[agent-software-roles] 工具注册失败，服务继续提供：${messageOf(error)}`, error)
  }

  try {
    ctx.logger?.info?.(
      `[agent-software-roles] ready; provider=${settings.subagentProvider}, roles=${roles.list().length}, tools=${toolsRegistration.registered.join(', ') || 'none'}, budget=$${settings.dailyBudgetUsd}/day（只记录）`,
    )
  } catch {}
}
