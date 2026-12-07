/**
 * agent-software-computers — backend registry and `local` fallback for role
 * computers.
 *
 * Provides `computerManager` (SPEC-P1 §2.4) plus `register({ id, ... })` for
 * backend plugins such as docker/podman/qemu/lxc. The `local` backend executes
 * commands in `<root>/roles/<roleId>/computer` with a timeout and output cap.
 *
 * `agentSoftwareStore` is optional at activation: without it the manager still
 * lists backends and reports `E_NO_STORE` from the instance methods instead of
 * crashing the Host.
 *
 * @module agent-software-computers
 */
import { loadShipped } from './lib/shipped.js'
import { createComputerManager } from './lib/manager.js'
import { createIdentityService } from './lib/identity.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-computers'

/** Required services: none. `agentSoftwareStore` is optional (degraded). */
export const inject = []

/** Live plugin settings. */
export const Config = z.object({
  defaultBackend: z.string().default('docker')
    .description('provision 未显式指定 backend 时使用的后端 id，默认 docker。docker 未注册或不可用时按 allowFallback 决定是否降级到 local；留空则回退到 backendPriority 的旧顺序。local 是救急用法，不是主线。'),
  backendPriority: z.array(z.string()).default(['local'])
    .description('后端优先级（仅在 defaultBackend 留空时生效）；排在前面的先用，都不可用时降级到 local。'),
  localTimeoutMs: z.number().default(30_000)
    .description('local 后端单条命令的超时（毫秒），超时 SIGKILL 并返回 124。'),
  maxOutputBytes: z.number().default(65_536)
    .description('local 后端 stdout/stderr 各自的字节上限；超出截断并标记 truncated。'),
  maxCommandChars: z.number().default(4_000)
    .description('单条命令的字符上限，超出直接拒绝（E_BAD_ARGS）。'),
  allowFallback: z.boolean().default(true)
    .description('首选后端未注册/不可用或启动/执行失败时是否降级到 local；关闭则直接报错，local 只在显式指定 backend:"local" 时使用。'),
  local: z.object({
    isolation: z.union([z.const('bwrap'), z.const('none')]).default('bwrap')
      .description('local 后端的隔离方式：bwrap（默认，bubblewrap 沙箱；探测失败时降级为未沙箱执行并在每次执行时打醒目告警，不拒绝执行）或 none（不经沙箱裸执行，每次告警并标记 unsandboxed）。'),
    etc: z.union([z.const('tmpfs'), z.const('bind')]).default('tmpfs')
      .description('沙箱内 /etc 的提供方式：tmpfs（默认，空 tmpfs 后逐个只读 bind 必要文件，/etc/shadow 等不可见）或 bind（只读整棵 /etc，兼容性回退）。'),
    network: z.boolean().default(true)
      .description('沙箱是否保留宿主网络（--share-net）；关闭则不挂网络命名空间外的任何接口。'),
    envPassthrough: z.array(z.string()).default([])
      .description('显式白名单：这些宿主环境变量会注入沙箱。默认不注入任何变量，SSH_AUTH_SOCK、云凭据等也默认拒绝，只有列在这里才放行。'),
  }).default({})
    .description('local 后端的沙箱设置。'),
})

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {Record<string, any>} config live plugin configuration
 * @returns {void}
 */
/**
 * Self-registration descriptor for the unified panel. Must match the panel
 * seed exactly; registration is an idempotent no-op on a normal profile.
 */
export const PANEL_ENTRY = Object.freeze({
  "entryId": "agent-software-computers",
  "service": "computerManager",
  "page": "computers",
  "method": "panel",
  "takesRole": false,
  "packageName": "agent-software-computers",
  "zh": "电脑后端",
  "en": "Computers"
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
  const log = (level, message, error) => {
    const sink = ctx.logger?.[level]
    if (typeof sink === 'function') sink.call(ctx.logger, `[computers] ${message}`, error)
    else if (level === 'error') console.error(`[computers] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[computers] ${message}`, error ?? '')
  }

  if (ctx.get('computerManager') !== undefined) {
    log('error', 'computerManager 已被另一个插件注册；跳过本次注册（请只启用一个 computers 插件）')
    return
  }

  const identity = createIdentityService({
    getStore: () => ctx.get('agentSoftwareStore'),
    getRoles: () => ctx.get('agentSoftwareRoles'),
    getIdentity: () => ctx.get('agentSoftwareIdentity'),
    logger: ctx.logger,
  })

  if (ctx.get('agentSoftwareIdentity') === undefined) {
    try {
      ctx.provide('agentSoftwareIdentity', identity)
      ctx.inject?.(['agentSoftwareRoles'], () => {
        try { identity.reconcile() } catch (error) { log('warn', '身份 reconcile 失败（不影响启动）', error) }
      })
    } catch (error) {
      log('warn', '注册 agentSoftwareIdentity 失败（不影响电脑后端）', error)
    }
  }

  const manager = createComputerManager({
    getStore: () => ctx.get('agentSoftwareStore'),
    getSettings: () => config,
    getRoles: () => ctx.get('agentSoftwareRoles'),
    getIdentity: () => ctx.get('agentSoftwareIdentity'),
    logger: ctx.logger,
  })

  try {
    ctx.provide('computerManager', manager)
  } catch (error) {
    log('error', '注册 computerManager 失败（同名服务已存在）', error)
    return
  }

  if (ctx.get('agentSoftwareStore') === undefined) {
    log('warn', 'agentSoftwareStore 不可用：provision/exec/status/destroy 将返回 E_NO_STORE，backends() 仍可用')
  }
  log('info', `ready；后端 ${manager.backends().map(backend => `${backend.id}${backend.available ? '' : '（不可用）'}`).join(', ')}，优先级 ${JSON.stringify(config.backendPriority)}`)
}
