/**
 * agent-software-tools-client — the human ("客户") channel of the simulated
 * company: `talk_to_client` plus the `agentSoftwareClientInbox` read/reply
 * service.
 *
 * The durable inbox is always written; DSH-session delivery and email are
 * best-effort and reported per channel. Waiting for a reply polls the
 * append-only `client/replies.jsonl`, so the human side can answer from a
 * panel, a script, or the inbox service without keeping a socket open.
 *
 * @module agent-software-tools-client
 */
import { loadShipped } from './lib/shipped.js'
import { createTools } from './lib/tools.js'
import { createClientInbox, migrateLegacyReadState } from './lib/client.js'
import { createClientInitiation } from './lib/initiation.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-tools-client'

/** Required services: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. */
export const Config = z.object({
  deliverToSession: z.boolean().default(false)
    .description('把客户消息同时投递进 DSH 会话（agents 服务不可用时自动跳过，只落盘）。'),
  notifyEmail: z.string().default('')
    .description('客户邮箱地址；留空表示不发邮件。装了 agent-software-tools-email 等提供 agentSoftwareEmail 服务的插件时才会真正发送。'),
  defaultTimeoutMs: z.number().default(120_000)
    .description('askReply=true 且未给 timeoutMs 时的等待上限（毫秒）。'),
  minTimeoutMs: z.number().default(1_000)
    .description('timeoutMs 下限（毫秒）。'),
  maxTimeoutMs: z.number().default(600_000)
    .description('timeoutMs 上限（毫秒）。'),
  replyPollMs: z.number().default(1_000)
    .description('轮询 client/replies.jsonl 的间隔（毫秒）。'),
  maxMessageChars: z.number().default(8_000)
    .description('单条客户消息的字数上限，超出截断。'),
})

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {Record<string, any>} config live plugin configuration
 * @returns {void}
 */
/**
 * Self-registration descriptor: must match the roles seed exactly. The roles
 * service starts with the seed, so this is an idempotent no-op on a normal
 * load and the fallback for profiles that load this package without roles.
 */
export const TOOL_PROVIDER = Object.freeze({
  "service": "agentSoftwareClient",
  "plugin": "agent-software-tools-client",
  "tools": [
    "talk_to_client"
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
  "entryId": "agent-software-tools-client",
  "service": "agentSoftwareClientInbox",
  "page": "tools",
  "method": "panel",
  "takesRole": false,
  "packageName": "agent-software-tools-client",
  "zh": "客户频道",
  "en": "Client channel"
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-client] ${message}`, error)
    else if (level === 'error') console.error(`[tools-client] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-client] ${message}`, error ?? '')
  }

  const getConfig = () => config
  const store = ctx.get('agentSoftwareStore')
  if (store === undefined || store === null) {
    log('warn', 'agentSoftwareStore 不可用：talk_to_client 将返回 E_NO_STORE，客户收件箱服务也会降级')
  }

  const inbox = createClientInbox({ ctx, getConfig, logger: { info: (...a) => log('info', ...a), warn: (...a) => log('warn', ...a) } })
  Object.assign(inbox, createClientInitiation({ ctx, getConfig, logger: { info: (...a) => log('info', ...a), warn: (...a) => log('warn', ...a) } }))
  // Converge the legacy read-state file into the records once, at load.
  if (store !== undefined && store !== null) {
    try {
      const migrated = migrateLegacyReadState(store, { info: (...a) => log('info', ...a) })
      if (migrated.migrated > 0) log('info', `客户通道已读状态迁移：${migrated.migrated} 条（client/state.json 已移除）`)
    } catch (error) {
      log('warn', '客户通道已读状态迁移失败（按未读处理，不影响写入）', error)
    }
  }
  // `agentSoftwareClient` is the name the roles plugin probes when it resolves
  // a role's tool set; the longer name is the documented inbox API.
  inbox.plugin = name
  inbox.tools = ['talk_to_client']
  for (const serviceName of ['agentSoftwareClientInbox', 'agentSoftwareClient']) {
    if (ctx.get(serviceName) !== undefined) {
      log('warn', `${serviceName} 已存在，跳过重复注册（另一个实例在用）`)
      continue
    }
    try {
      ctx.provide(serviceName, inbox)
    } catch (error) {
      log('warn', `注册 ${serviceName} 失败（面板/回复接口不可用，工具不受影响）`, error)
    }
  }

  const tools = createTools({ ctx, getConfig, log })
  for (const tool of tools) ctx.tools.register(tool)
  log('info', `ready；1 个工具，会话投递=${config.deliverToSession !== false}，邮件=${config.notifyEmail === '' ? '关闭' : config.notifyEmail}`)
}
