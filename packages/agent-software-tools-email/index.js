/**
 * agent-software-tools-email — the company mailbox.
 *
 * Role-scoped tools: `send_email`, `list_email`, `read_email`, `fetch_email`.
 * Every message is durable in the data root first; SMTP and IMAP are optional
 * adapters configured only through this plugin's settings. Without them the
 * mailbox degrades to local files and says so explicitly.
 *
 * The optional `agentSoftwareEmail` service is what
 * `agent-software-tools-client` probes for its `notifyEmail` channel. Its
 * `send()` uses the company system sender (or `smtpFrom`), never a role, and
 * throws a coded error only when nothing could be stored locally.
 *
 * Credentials: `smtpUser`/`imapUser` plus the environment variables named by
 * `smtpPasswordEnv`/`imapPasswordEnv`. The DSH mail plugin's credentials are
 * never read or reused.
 *
 * @module agent-software-tools-email
 */
import { loadShipped } from './lib/shipped.js'
import { createEmailService, DEFAULTS, imapConfigured, normalizeConfig, smtpConfigured } from './lib/mail.js'
import { createTools, TOOL_NAMES } from './lib/tools.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-tools-email'

/** Required services: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. */
export const Config = z.object({
  companyDomain: z.string().default(DEFAULTS.companyDomain)
    .description('公司邮箱域名；角色默认地址为 <roleId>@<companyDomain>。'),
  allowExternal: z.boolean().default(false)
    .description('是否允许发给公司域名之外的地址；false 时外发返回 E_EXTERNAL。'),
  wakeRecipients: z.boolean().default(true)
    .description('内部收件人是否同时写入 roles/<roleId>/inbox.jsonl 并唤醒该角色。'),
  maxBodyChars: z.number().default(DEFAULTS.maxBodyChars)
    .description('单封正文的字符上限；超出返回 E_TOO_LARGE。'),
  maxRecipients: z.number().default(DEFAULTS.maxRecipients)
    .description('to + cc 的收件人总数上限；超出返回 E_RECIPIENT_LIMIT。'),
  smtpHost: z.string().default('')
    .description('SMTP 服务器主机；留空表示本地模式，不尝试外发。'),
  smtpPort: z.number().default(587)
    .description('SMTP 端口（默认 587）。'),
  smtpSecure: z.boolean().default(false)
    .description('是否直接使用 TLS 连接（465 常用 true；587 用 STARTTLS 时为 false）。'),
  smtpStartTls: z.boolean().default(true)
    .description('服务器声明支持时是否升级 STARTTLS。'),
  smtpUser: z.string().default('')
    .description('SMTP 用户名；留空表示不认证。'),
  smtpPasswordEnv: z.string().default(DEFAULTS.smtpPasswordEnv)
    .description('保存 SMTP 密码的环境变量名（仅本插件使用，不读取 DSH 邮件插件的凭据）。'),
  smtpFrom: z.string().default('')
    .description('外发信封/From 地址；留空使用发件角色的公司地址。'),
  smtpTimeoutMs: z.number().default(DEFAULTS.smtpTimeoutMs)
    .description('SMTP 连接/会话超时（毫秒，1000–120000）。'),
  smtpRelayInternal: z.boolean().default(false)
    .description('是否把内部收件人也交给 SMTP 外发（默认 false：内部邮件只走本地邮箱）。'),
  imapHost: z.string().default('')
    .description('IMAP 服务器主机；留空表示不同步外部邮件（fetch_email 返回本地模式提示）。'),
  imapPort: z.number().default(993)
    .description('IMAP 端口（默认 993）。'),
  imapSecure: z.boolean().default(true)
    .description('IMAP 是否直接使用 TLS。'),
  imapUser: z.string().default('')
    .description('IMAP 用户名。'),
  imapPasswordEnv: z.string().default(DEFAULTS.imapPasswordEnv)
    .description('保存 IMAP 密码的环境变量名（仅本插件使用）。'),
  imapMailbox: z.string().default('INBOX')
    .description('同步的邮箱文件夹名。'),
  imapTimeoutMs: z.number().default(DEFAULTS.imapTimeoutMs)
    .description('IMAP 连接/会话超时（毫秒，1000–120000）。'),
  imapMaxMessages: z.number().default(DEFAULTS.imapMaxMessages)
    .description('每次 fetch_email 默认最多同步的未读邮件数（1–100）。'),
  imapMarkSeen: z.boolean().default(true)
    .description('导入成功后是否在 IMAP 服务器上标记 \\Seen。'),
  wakeMaxChars: z.number().default(DEFAULTS.wakeMaxChars)
    .description('唤醒内部收件人时引用的正文长度上限；完整正文始终在邮箱里。'),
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
  "service": "agentSoftwareEmail",
  "plugin": "agent-software-tools-email",
  "tools": [
    "send_email",
    "list_email",
    "read_email",
    "fetch_email"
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
  "entryId": "agent-software-tools-email",
  "service": "agentSoftwareEmail",
  "page": "tools",
  "method": "panel",
  "takesRole": false,
  "packageName": "agent-software-tools-email",
  "zh": "邮箱",
  "en": "Email"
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-email] ${message}`, error)
    else if (level === 'error') console.error(`[tools-email] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-email] ${message}`, error ?? '')
  }

  const getConfig = () => config
  const normalized = normalizeConfig(config)

  if (ctx.get('agentSoftwareStore') === undefined || ctx.get('agentSoftwareStore') === null) {
    log('warn', 'agentSoftwareStore 不可用：邮箱工具将返回 E_NO_STORE')
  }
  if (ctx.get('agentSoftwareRoles') === undefined || ctx.get('agentSoftwareRoles') === null) {
    log('warn', 'agentSoftwareRoles 不可用：邮箱工具将返回 E_NO_ROLE')
  }

  const service = createEmailService({ ctx, getConfig, log })
  if (ctx.get('agentSoftwareEmail') !== undefined) {
    log('warn', 'agentSoftwareEmail 已存在，跳过重复注册（工具不受影响）')
  } else {
    try {
      ctx.provide('agentSoftwareEmail', service)
    } catch (error) {
      log('warn', '注册 agentSoftwareEmail 失败（工具不受影响）', error)
    }
  }

  const outcome = (() => {
    const tools = createTools({ ctx, getConfig, log })
    for (const tool of tools) ctx.tools.register(tool)
    return { registered: tools.map(tool => tool.name) }
  })()
  log(
    'info',
    `ready；${outcome.registered.length} 个工具（${TOOL_NAMES.join(', ')}）；`
    + `模式=${smtpConfigured(normalized) ? `SMTP ${normalized.smtpHost}:${normalized.smtpPort}` : 'local'}`
    + `，IMAP=${imapConfigured(normalized) ? `${normalized.imapHost}:${normalized.imapPort}` : 'off'}`
    + `，域名=${normalized.companyDomain}`,
  )
}
