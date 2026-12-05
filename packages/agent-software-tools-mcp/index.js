/**
 * agent-software-tools-mcp — attach administrator-allowlisted MCP servers to
 * company roles.
 *
 * **This package is "run the command the config names" and "call the URL the
 * config names".** It is the most direct new RCE and data-egress surface in the
 * company, so every rule it enforces is structural rather than advisory:
 *
 * - servers come only from the administrator's `Config.servers` allowlist; a
 *   role can attach one but never introduce one;
 * - stdio entries carry an `argv` array (never a command string), so no shell
 *   is involved unless the config literally says `["sh","-c",…]`;
 * - the child environment is an allowlist, and `DSH_*` plus credential-shaped
 *   names are refused even when listed;
 * - every call has a timeout and an output cap, and truncation is reported;
 * - write-class tools need an explicit operator opt-in *and* a confirmation;
 * - unload kills every child process it started;
 * - every call is audited to `roles/<id>/mcp-audit.jsonl`.
 *
 * See `docs/P3-NOTES.md` §「MCP 的威胁模型」 for why the package cannot judge
 * its own safety and why the allowlist, the sandbox and the audit trail are the
 * only real defences.
 *
 * @module agent-software-tools-mcp
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { loadShipped } from './lib/shipped.js'
import { DEFAULTS, normalizeConfig, roleAllowed } from './lib/config.js'
import { createMcpManager } from './lib/mcp.js'
import { readGroupRules } from './lib/config.js'
import { createTools, TOOL_NAMES } from './lib/tools.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-tools-mcp'

/** Required services: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. */
export const Config = z.object({
  servers: z.dict(z.object({
    transport: z.union([z.const('stdio'), z.const('http')]).default('stdio')
      .description('传输方式：stdio（本地子进程）或 http（远程端点）。'),
    argv: z.array(z.string()).default([])
      .description('stdio 的命令与参数数组，逐项传给 spawn，不经 shell。要 shell 请显式写 ["sh","-c","…"]。'),
    url: z.string().default('')
      .description('http 的端点 URL，必须 http(s) 且不能内嵌凭据。'),
    envAllowlist: z.array(z.string()).default([])
      .description('转发给子进程的宿主环境变量名白名单。默认不转发任何变量；DSH_* 与凭据类变量即使列在这里也永不转发。'),
    cwd: z.string().default('')
      .description('stdio 子进程的工作目录，留空表示继承。'),
    description: z.string().default('')
      .description('给人看的说明。'),
  })).default({})
    .description('管理员维护的 MCP server allowlist。角色只能 attach 这里已声明的 server，不能自己新增。'),
  roleAllowlist: z.array(z.string()).default([])
    .description('允许使用 MCP 工具的角色 id。默认为空：谁都不能用。每个 MCP 调用都是一次 spawn 或一次出网，不能默认开启。'),
  callTimeoutMs: z.number().default(DEFAULTS.callTimeoutMs)
    .description('单次 MCP 工具调用的超时（毫秒），超时返回 E_MCP_TIMEOUT。'),
  maxOutputBytes: z.number().default(DEFAULTS.maxOutputBytes)
    .description('单次调用结果的字节上限；超出截断并标记 truncated:true。'),
  autoApproveWrite: z.boolean().default(false)
    .description('是否允许写类工具在提供正确 confirm 时执行。默认 false：写操作一律拒绝。'),
  allowInsecureHttp: z.boolean().default(false)
    .description('是否允许明文 http 到公网地址。默认 false：公网 http 一律拒绝（参数会明文传输）。到 loopback/私网的 http 始终允许但会告警。'),
  maxServers: z.number().default(DEFAULTS.maxServers)
    .description('servers 的最大条目数；超出的条目被忽略并告警。'),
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
  "service": "agentSoftwareMcp",
  "plugin": "agent-software-tools-mcp",
  "tools": [
    "mcp_attach",
    "mcp_list",
    "mcp_call"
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
  "entryId": "agent-software-tools-mcp",
  "service": "agentSoftwareMcp",
  "page": "tools",
  "method": "panel",
  "takesRole": false,
  "packageName": "agent-software-tools-mcp",
  "zh": "MCP 接入",
  "en": "MCP attach"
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-mcp] ${message}`, error)
    else if (level === 'error') console.error(`[tools-mcp] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-mcp] ${message}`, error ?? '')
  }

  const getConfig = () => config
  const state = { timers: new Set() }

  // Report configuration problems once at activation: a dropped entry is a
  // security decision the operator must see, not a silent no-op.
  const initial = normalizeConfig(config ?? {})
  for (const warning of initial.warnings) log('warn', warning)
  if (initial.roleAllowlist.length === 0) {
    log('warn', 'roleAllowlist 为空：任何角色都不能使用 MCP 工具（这是默认的安全状态）')
  }

  const manager = createMcpManager({
    ctx,
    getConfig,
    log,
    hostEnv: process.env,
    spawn(entry, env) {
      // `detached` makes the child a process-group leader so `detachAll()` can
      // reap grandchildren too; a stdio server commonly spawns helpers.
      return nodeSpawn(entry.argv[0], entry.argv.slice(1), {
        cwd: entry.cwd === '' ? undefined : entry.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      })
    },
    async callTool(server, tool, args) {
      const live = manager.children().get(server)
      if (live === undefined) {
        const error = new Error(`server ${server} 没有活着的子进程`)
        error.code = 'E_MCP_NOT_ATTACHED'
        throw error
      }
      // A real implementation forwards the JSON-RPC frame to the child. This
      // package ships the *policy* layer; wiring the wire protocol is the
      // mcp-client's job and is exercised by the fake `callTool` in tests.
      const client = live.child?.client
      if (client === undefined || typeof client.callTool !== 'function') {
        const error = new Error(`server ${server} 的 MCP 客户端尚未就绪`)
        error.code = 'E_MCP_UNAVAILABLE'
        throw error
      }
      return await client.callTool(tool, args)
    },
  })
  // `persist` is part of the manager (see lib/mcp.js): it merges rather than
  // overwrites, so attaching a second server keeps the first.

  const resolveRole = agent => {
    const roles = ctx.get('agentSoftwareRoles')
    if (roles === undefined || roles === null) return undefined
    if (typeof roles.resolveCaller === 'function') {
      try {
        const id = roles.resolveCaller(agent)
        if (typeof id === 'string' && id !== '') return id
      } catch (error) {
        log('warn', `resolveCaller 失败：${error?.message ?? error}`)
      }
    }
    return undefined
  }

  // Optional provider service: the roles plugin probes `agentSoftwareMcp` when
  // resolving a role's tool set.
  const provider = {
    plugin: name,
    tools: [...TOOL_NAMES],
    panel() {
      const settings = normalizeConfig(getConfig() ?? {})
      return {
        ok: true,
        servers: [...settings.servers.values()].map(entry => ({
          name: entry.name,
          transport: entry.transport,
          // Never expose argv/url details beyond what an operator already set,
          // and never the forwarded env *values*.
          ...(entry.transport === 'stdio' ? { argvCount: entry.argv.length } : {}),
          envAllowlist: entry.transport === 'stdio' ? [...entry.envAllowlist] : [],
        })),
        roleAllowlist: [...settings.roleAllowlist],
        groupRules: readGroupRules(ctx.get('agentSoftwareStore')),
        attached: manager.attached(),
        callTimeoutMs: settings.callTimeoutMs,
        maxOutputBytes: settings.maxOutputBytes,
        autoApproveWrite: settings.autoApproveWrite,
      }
    },
  }
  if (ctx.get('agentSoftwareMcp') !== undefined) {
    log('warn', 'agentSoftwareMcp 已存在，跳过重复注册')
  } else {
    try {
      ctx.provide('agentSoftwareMcp', provider)
    } catch (error) {
      log('warn', '注册 agentSoftwareMcp 失败（工具不受影响）', error)
    }
  }

  const tools = createTools({ ctx, getConfig, log, state, manager, resolveRole })
  for (const tool of tools) ctx.tools.register(tool)

  // Unload must leave no child process behind: a surviving server keeps the
  // config's credentials in memory and keeps listening.
  ctx.effect?.(() => () => {
    try {
      const { reaped } = manager.detachAll()
      if (reaped.length > 0) log('info', `卸载时已停止 ${reaped.length} 个 MCP server：${reaped.join(', ')}`)
    } catch (error) {
      log('warn', '卸载时停止 MCP server 失败', error)
    }
  })

  log('info', `ready；${tools.length} 个工具，allowlist ${initial.servers.size} 个 server，${initial.roleAllowlist.length} 个角色可用`)
}

/** Re-exported for tests and for the roles toolset filter. */
export { roleAllowed, normalizeConfig }
