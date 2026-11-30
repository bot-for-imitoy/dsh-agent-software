/**
 * agent-software-computer-podman — one Podman container per role.
 *
 * Registers the `podman` backend with `computerManager`. Every Config field is
 * `.volatile()`, so DSH can show an automatic settings page and edits apply to
 * the next provision/exec without remounting the plugin.
 *
 * Activation never requires a Podman service: an unavailable Podman installs the
 * backend as unavailable and leaves the manager's `local` fallback in charge.
 * The manager reports the reason in `backends()`.
 *
 * @module agent-software-computer-podman
 */
import { loadShipped } from './lib/shipped.js'
import { createPodmanBackend } from './lib/backend.js'
import { DEFAULTS } from './lib/config.js'
import { messageOf } from './lib/errors.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name (must match the package name). */
export const name = 'agent-software-computer-podman'

/** Required service: the backend registry lives in `agent-software-computers`. */
export const inject = ['computerManager']

/** Live plugin settings. Every field is volatile. */
export const Config = z.object({
  binary: z.string().default(DEFAULTS.binary).volatile()
    .description('podman CLI 路径或命令名；默认 podman。'),
  host: z.string().default(DEFAULTS.host).volatile()
    .description('可选 podman --url，例如 unix:///run/user/1000/podman/podman.sock；留空用本机。'),
  image: z.string().default(DEFAULTS.image).volatile()
    .description('每个角色容器的镜像；默认 docker.io/library/debian:bookworm-slim。'),
  pullPolicy: z.union([z.const('missing'), z.const('always'), z.const('never')]).default(DEFAULTS.pullPolicy).volatile()
    .description('镜像拉取策略：missing 只在本地没有时拉取，always 每次 provision 都拉取，never 直接报错。'),
  memory: z.string().default(DEFAULTS.memory).volatile()
    .description('容器内存上限，形如 512m / 1g；对应 podman --memory。'),
  cpus: z.number().default(DEFAULTS.cpus).volatile()
    .description('容器 CPU 上限（可小数），对应 podman --cpus。'),
  disk: z.string().default(DEFAULTS.disk).volatile()
    .description('可选的容器磁盘上限，形如 10g；以 --storage-opt size= 传入，留空表示不限制（驱动可能不支持）。'),
  network: z.string().default(DEFAULTS.network).volatile()
    .description('容器网络；默认 podman，设为 none 可断网。'),
  user: z.string().default(DEFAULTS.user).volatile()
    .description('可选的容器用户（uid[:gid]）；留空用镜像默认用户。'),
  workdir: z.string().default(DEFAULTS.workdir).volatile()
    .description('容器内工作目录；角色目录会 bind mount 到这里。'),
  mountRoleDir: z.boolean().default(DEFAULTS.mountRoleDir).volatile()
    .description('是否把 roles/<roleId>/computer 挂到 workdir；关闭后容器文件不落在 Host 数据目录。'),
  autoStart: z.boolean().default(DEFAULTS.autoStart).volatile()
    .description('exec 时容器已停止是否自动 start；关闭则返回 E_NOT_READY。'),
  init: z.boolean().default(DEFAULTS.init).volatile()
    .description('是否给容器加 --init（需要 catatonit）；Podman 默认关闭。'),
  namePrefix: z.string().default(DEFAULTS.namePrefix).volatile()
    .description('容器名前缀，最终名字是 <prefix><roleId>。'),
  stopTimeoutSec: z.number().default(DEFAULTS.stopTimeoutSec).volatile()
    .description('podman stop 等待优雅退出的秒数，之后 Podman 会 SIGKILL。'),
  execTimeoutMs: z.number().default(DEFAULTS.execTimeoutMs).volatile()
    .description('单条 podman 命令的默认超时（毫秒）；tools-pc 可再传更短的值。'),
  pullTimeoutMs: z.number().default(DEFAULTS.pullTimeoutMs).volatile()
    .description('podman pull 的超时（毫秒）。'),
  maxOutputBytes: z.number().default(DEFAULTS.maxOutputBytes).volatile()
    .description('单条 podman 命令 stdout/stderr 各自的字节上限。'),
  probeTimeoutMs: z.number().default(DEFAULTS.probeTimeoutMs).volatile()
    .description('podman info 可用性探测超时（毫秒）。'),
  probeCacheMs: z.number().default(DEFAULTS.probeCacheMs).volatile()
    .description('可用性探测缓存时间（毫秒）；0 表示每次都探测。'),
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[computer-podman] ${message}`, error)
    else if (level === 'error') console.error(`[computer-podman] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[computer-podman] ${message}`, error ?? '')
  }

  const manager = ctx.get('computerManager')
  if (manager === undefined || manager === null || typeof manager.register !== 'function') {
    log('error', 'computerManager 不可用：请先加载 agent-software-computers')
    return
  }

  const backend = createPodmanBackend({ getConfig: () => config, logger: ctx.logger })
  let dispose
  try {
    dispose = manager.register(backend)
  } catch (error) {
    log('error', `注册 podman 后端失败：${messageOf(error)}`, error)
    return
  }
  ctx.effect?.(() => dispose)

  const state = backend.available()
  log(
    state.available ? 'info' : 'warn',
    state.available
      ? `ready；${state.detail}；每角色一个容器`
      : `podman 后端已注册但不可用：${state.detail}`,
  )
}
