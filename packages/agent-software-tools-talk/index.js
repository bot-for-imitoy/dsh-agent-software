/**
 * agent-software-tools-talk — role-to-role conversation for the simulated
 * company: `talk`, `talk_group`, and `list_roles`.
 *
 * Identity comes only from `agentSoftwareRoles.resolveCaller(agent)`; the
 * inbox is written only through `agentSoftwareStore`; waking a recipient is
 * best-effort and never fails a delivery.
 *
 * @module agent-software-tools-talk
 */
import { loadShipped } from './lib/shipped.js'
import { createTools } from './lib/tools.js'
import { loadGroups } from './lib/talk.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-tools-talk'

/** Required services: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. */
export const Config = z.object({
  dedupeWindowMs: z.number().default(60_000)
    .description('同一发送者向同一收件人重复投递相同内容的去重窗口（毫秒）。0 表示不去重。'),
  wakeMaxChars: z.number().default(2_000)
    .description('唤醒消息里引用的原文字数上限；完整正文始终在收件箱里。'),
  maxPerPairPerHour: z.number().default(12)
    .description('同一对角色 1 小时内最多互发多少条（真实时间滑窗）。默认 12；0 关闭。用来挡住"确认收到您的确认"式的无限唤醒循环——2026-12-01 第一次真实试运行里公司因此一直无法收工。'),
  defaultGroups: z.dict(z.object({
    members: z.array(z.string()).default([]),
    description: z.string().default(''),
  })).default({})
    .description('首次使用时写入 <root>/groups.json 的群组默认值；已存在该文件时不覆盖。'),
})

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {{ dedupeWindowMs: number, wakeMaxChars: number, maxPerPairPerHour: number, defaultGroups: Record<string, { members: string[], description: string }> }} config live plugin configuration
 * @returns {void}
 */
/**
 * Self-registration descriptor: must match the roles seed exactly. The roles
 * service starts with the seed, so this is an idempotent no-op on a normal
 * load and the fallback for profiles that load this package without roles.
 */
export const TOOL_PROVIDER = Object.freeze({
  "service": "agentSoftwareTalk",
  "plugin": "agent-software-tools-talk",
  "tools": [
    "talk",
    "talk_group",
    "list_roles"
  ]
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
  "entryId": "agent-software-tools-talk",
  "service": "agentSoftwareTalk",
  "page": "tools",
  "method": "panel",
  "takesRole": false,
  "packageName": "agent-software-tools-talk",
  "zh": "角色对话",
  "en": "Role talk"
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-talk] ${message}`, error)
    else if (level === 'error') console.error(`[tools-talk] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-talk] ${message}`, error ?? '')
  }

  const getConfig = () => config
  const state = { dedupe: new Map(), pairCounts: new Map() }

  // Seed groups.json from configuration when the data root already exists.
  // Failure is non-fatal: talk_group falls back to the configured defaults.
  const store = ctx.get('agentSoftwareStore')
  if (store !== undefined && store !== null) {
    try {
      loadGroups(store, config, log)
    } catch (error) {
      log('warn', '初始化 groups.json 失败（群组仍按配置生效）', error)
    }
  } else {
    log('warn', 'agentSoftwareStore 不可用：talk/talk_group 将返回 E_NO_STORE，list_roles 仍可用')
  }

  // Optional provider service: `agentSoftwareRoles` uses it (together with a
  // registered tool) to decide whether this plugin is installed. Panel data
  // lives here too, so a future company UI has one entry point.
  const provider = {
    plugin: name,
    tools: ['talk', 'talk_group', 'list_roles'],
    panel() {
      const currentStore = ctx.get('agentSoftwareStore')
      if (currentStore === undefined || currentStore === null) {
        return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用', groups: [] }
      }
      try {
        const groups = loadGroups(currentStore, config, log)
        return {
          ok: true,
          dedupeWindowMs: config.dedupeWindowMs,
          wakeMaxChars: config.wakeMaxChars,
          groups: Object.entries(groups).map(([groupName, value]) => ({
            name: groupName,
            members: value.members,
            description: value.description,
          })),
        }
      } catch (error) {
        return { ok: false, code: 'E_STORE', error: error instanceof Error ? error.message : String(error), groups: [] }
      }
    },
  }
  if (ctx.get('agentSoftwareTalk') !== undefined) {
    log('warn', 'agentSoftwareTalk 已存在，跳过重复注册')
  } else {
    try {
      ctx.provide('agentSoftwareTalk', provider)
    } catch (error) {
      log('warn', '注册 agentSoftwareTalk 失败（工具不受影响）', error)
    }
  }

  const tools = createTools({ ctx, getConfig, log, state })
  for (const tool of tools) ctx.tools.register(tool)
  log('info', `ready；${tools.length} 个工具，去重窗口 ${config.dedupeWindowMs}ms，群组 ${Object.keys(config.defaultGroups ?? {}).length} 个默认`)
}
