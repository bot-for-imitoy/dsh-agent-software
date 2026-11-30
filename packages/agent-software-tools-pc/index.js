/**
 * agent-software-tools-pc — the model-facing command entry point for a role's
 * computer: `pc_exec`, `pc_status`, `pc_start`, `pc_stop`, `pc_logs`,
 * `pc_destroy`.
 *
 * Identity comes from `agentSoftwareRoles.resolveCaller()`; there is no roleId
 * argument, so a human/main session cannot operate another role's computer.
 * The command policy (`allowlist`/`denylist`/danger rules) lives in this
 * plugin and is independent of DSH's permission mode; the actual isolation
 * comes from the computer backend.
 *
 * `computerManager` is looked up on every call, so this plugin can be loaded
 * before the computers/backend plugins and degrades with `E_NO_COMPUTER`
 * instead of failing activation.
 *
 * @module agent-software-tools-pc
 */
import { loadShipped } from './lib/shipped.js'
import { createTools, TOOL_NAMES } from './lib/tools.js'
import { DEFAULTS, readConfig } from './lib/config.js'
import { createHandlers } from './lib/pc.js'
import { messageOf } from './lib/errors.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name (must match the package name). */
export const name = 'agent-software-tools-pc'

/** Required service: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. Every field is volatile. */
export const Config = z.object({
  dangerPolicy: z.union([z.const('deny'), z.const('confirm'), z.const('allow')]).default(DEFAULTS.dangerPolicy).volatile()
    .description('危险命令策略：deny 直接拒绝；confirm 需带 confirm:true 重试；allow 放行（硬禁止命令仍拒绝）。'),
  allowlist: z.array(z.string()).default([]).volatile()
    .description('命令 allowlist；非空时每个命令段都必须匹配其中一项（命令名或“命令 前缀”）。'),
  denylist: z.array(z.string()).default([]).volatile()
    .description('额外的命令 denylist；命中即拒绝，优先于 allowlist 和危险策略。'),
  defaultTimeoutMs: z.number().default(DEFAULTS.defaultTimeoutMs).volatile()
    .description('pc_exec 的默认超时（毫秒）。'),
  maxTimeoutMs: z.number().default(DEFAULTS.maxTimeoutMs).volatile()
    .description('pc_exec 允许的最大超时（毫秒）。'),
  maxCommandChars: z.number().default(DEFAULTS.maxCommandChars).volatile()
    .description('单条命令的长度上限（字符）。'),
  maxOutputBytes: z.number().default(DEFAULTS.maxOutputBytes).volatile()
    .description('stdout/stderr 各自的字节上限；超出截断并标记 truncated。'),
  allowDestroy: z.boolean().default(DEFAULTS.allowDestroy).volatile()
    .description('是否允许 pc_destroy；关闭后删除电脑直接返回 E_PC_DENIED。'),
  destroyConfirmation: z.string().default(DEFAULTS.destroyConfirmation).volatile()
    .description('pc_destroy 的确认词；默认 DELETE。'),
  audit: z.boolean().default(DEFAULTS.audit).volatile()
    .description('是否把每次 pc_exec 决策写入 roles/<roleId>/pc-audit.jsonl。'),
  maxAuditChars: z.number().default(DEFAULTS.maxAuditChars).volatile()
    .description('审计记录里命令的最大字符数。'),
})

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {Record<string, unknown>} config live plugin configuration
 * @returns {void}
 */
export function apply(ctx, config) {
  const log = (level, message, error) => {
    const sink = ctx.logger?.[level]
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-pc] ${message}`, error)
    else if (level === 'error') console.error(`[tools-pc] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-pc] ${message}`, error ?? '')
  }

  let defaults
  try {
    defaults = readConfig(config)
  } catch (error) {
    log('error', `配置无效：${messageOf(error)}；工具不会注册。`)
    return
  }

  const registry = ctx.get('tools')
  if (registry === undefined || registry === null || typeof registry.register !== 'function') {
    log('error', 'tools 服务不可用：无法注册 pc_* 工具')
    return
  }

  const handlers = createHandlers({ ctx, getConfig: () => readConfig(config), log })
  const definitions = createTools({ ctx, getConfig: () => readConfig(config), log })
  const registered = []
  for (const definition of definitions) {
    try {
      registry.register(definition)
      registered.push(definition.name)
    } catch (error) {
      log('warn', `注册工具 ${definition.name} 失败：${messageOf(error)}`, error)
    }
  }

  const provider = {
    plugin: name,
    tools: [...TOOL_NAMES],
    policy() {
      const settings = readConfig(config)
      return {
        dangerPolicy: settings.dangerPolicy,
        allowlist: settings.allowlist,
        denylist: settings.denylist,
        defaultTimeoutMs: settings.defaultTimeoutMs,
        maxTimeoutMs: settings.maxTimeoutMs,
        maxCommandChars: settings.maxCommandChars,
        maxOutputBytes: settings.maxOutputBytes,
        allowDestroy: settings.allowDestroy,
        audit: settings.audit,
      }
    },
    panel(roleId) {
      const manager = ctx.get('computerManager')
      let status = null
      if (manager !== undefined && manager !== null && typeof roleId === 'string' && roleId !== '') {
        try {
          status = manager.panel?.() ?? null
        } catch {
          status = null
        }
      }
      return { policy: provider.policy(), backends: manager?.backends?.() ?? [], manager: status, handlers: Object.keys(handlers) }
    },
  }
  if (ctx.get('agentSoftwarePc') !== undefined) {
    log('warn', 'agentSoftwarePc 已存在，跳过重复注册')
  } else {
    try {
      ctx.provide('agentSoftwarePc', provider)
    } catch (error) {
      log('warn', '注册 agentSoftwarePc 失败（工具不受影响）', error)
    }
  }

  if (ctx.get('computerManager') === undefined) {
    log('warn', 'computerManager 不可用：pc_* 工具会返回 E_NO_COMPUTER，直到电脑后端插件加载')
  }
  if (ctx.get('agentSoftwareRoles') === undefined) {
    log('warn', 'agentSoftwareRoles 不可用：pc_* 工具会返回 E_NO_ROLE')
  }
  log('info', `ready；${registered.length} 个工具，dangerPolicy=${defaults.dangerPolicy}，allowlist=${defaults.allowlist.length}，denylist=${defaults.denylist.length}`)
}
