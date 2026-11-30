/**
 * agent-software-computer-lxc — one LXC/LXD container per role, local or over
 * SSH (classic) / an LXD remote.
 *
 * Registers the `lxc` backend with `computerManager`. Activation does not need
 * LXC/LXD installed: availability is probed and reported, and the manager can
 * keep using `local`. All Config fields are `.volatile()`.
 *
 * @module agent-software-computer-lxc
 */
import { loadShipped } from './lib/shipped.js'
import { createLxcBackend } from './lib/backend.js'
import { DEFAULTS } from './lib/config.js'
import { messageOf } from './lib/errors.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name (must match the package name). */
export const name = 'agent-software-computer-lxc'

/** Required service: the backend registry. */
export const inject = ['computerManager']

/** Live plugin settings. Every field is volatile. */
export const Config = z.object({
  driver: z.union([z.const('auto'), z.const('classic'), z.const('lxd')]).default(DEFAULTS.driver).volatile()
    .description('驱动：auto 先探测 LXD 再探测 classic；classic 用 lxc-* 工具；lxd 用 lxc CLI。'),
  binary: z.string().default(DEFAULTS.binary).volatile()
    .description('LXD 的 lxc CLI 路径/命令名。'),
  connection: z.union([z.const('local'), z.const('ssh')]).default(DEFAULTS.connection).volatile()
    .description('local 本机；ssh 所有命令走 sshHost（classic 远程）。LXD 远程用 remote 字段。'),
  sshBinary: z.string().default(DEFAULTS.sshBinary).volatile()
    .description('ssh 客户端路径/命令名。'),
  sshHost: z.string().default(DEFAULTS.sshHost).volatile()
    .description('远程主机（可含 user@）；connection=ssh 时必填。'),
  sshUser: z.string().default(DEFAULTS.sshUser).volatile()
    .description('可选 SSH 用户名；sshHost 已含 @ 时忽略。'),
  sshPort: z.number().default(DEFAULTS.sshPort).volatile()
    .description('SSH 端口。'),
  sshIdentityFile: z.string().default(DEFAULTS.sshIdentityFile).volatile()
    .description('可选 SSH 私钥绝对路径。'),
  remote: z.string().default(DEFAULTS.remote).volatile()
    .description('LXD remote 名；非空时容器/镜像使用 <remote>: 前缀。'),
  image: z.string().default(DEFAULTS.image).volatile()
    .description('LXD 镜像，例如 images:debian/bookworm。'),
  distro: z.string().default(DEFAULTS.distro).volatile()
    .description('classic download 模板的发行版。'),
  release: z.string().default(DEFAULTS.release).volatile()
    .description('classic download 模板的版本。'),
  arch: z.string().default(DEFAULTS.arch).volatile()
    .description('classic download 模板的架构。'),
  template: z.string().default(DEFAULTS.template).volatile()
    .description('classic lxc-create 模板名（默认 download）。'),
  backingStore: z.string().default(DEFAULTS.backingStore).volatile()
    .description('可选 classic 存储后端（dir/lvm/btrfs/zfs/overlay）；留空用默认。'),
  disk: z.string().default(DEFAULTS.disk).volatile()
    .description('classic 磁盘上限，形如 10G；有 backingStore 时作为 --fssize 传给 lxc-create。LXD 容器不支持 limits.disk，LXD 分支忽略此值。'),
  memory: z.string().default(DEFAULTS.memory).volatile()
    .description('内存上限，形如 1G/512M/512MiB；LXD 自动规范化为 GiB/MiB 写 limits.memory，classic 转成字节写 memory.max。'),
  cpus: z.number().default(DEFAULTS.cpus).volatile()
    .description('CPU 上限；LXD 用 limits.cpu，classic 写 cpu.max。'),
  profile: z.string().default(DEFAULTS.profile).volatile()
    .description('可选 LXD profile 名。'),
  namePrefix: z.string().default(DEFAULTS.namePrefix).volatile()
    .description('容器名前缀，最终名字是 <prefix><roleId>。'),
  workdir: z.string().default(DEFAULTS.workdir).volatile()
    .description('容器内工作目录；exec 会先 cd 到这里。'),
  lxcRoot: z.string().default(DEFAULTS.lxcRoot).volatile()
    .description('classic 本地 rootfs 根目录（/var/lib/lxc）；用于本地 copy。'),
  logDir: z.string().default(DEFAULTS.logDir).volatile()
    .description('classic 日志目录（/var/log/lxc）。'),
  autoStart: z.boolean().default(DEFAULTS.autoStart).volatile()
    .description('exec 时容器已停止是否自动 start；关闭则返回 E_NOT_READY。'),
  sudo: z.boolean().default(DEFAULTS.sudo).volatile()
    .description('本机命令是否加 sudo -n（classic 常需 root；需免密 sudo）。'),
  applyLimits: z.boolean().default(DEFAULTS.applyLimits).volatile()
    .description('classic 启动后是否写 cgroup memory.max/cpu.max；失败只告警。'),
  startTimeoutMs: z.number().default(DEFAULTS.startTimeoutMs).volatile()
    .description('创建/启动容器的超时与等待 running 的超时（毫秒）。'),
  stopTimeoutSec: z.number().default(DEFAULTS.stopTimeoutSec).volatile()
    .description('优雅停止的秒数，超时后强制停止。'),
  execTimeoutMs: z.number().default(DEFAULTS.execTimeoutMs).volatile()
    .description('单条 lxc 命令的默认超时（毫秒）。'),
  maxOutputBytes: z.number().default(DEFAULTS.maxOutputBytes).volatile()
    .description('stdout/stderr 各自的字节上限。'),
  probeTimeoutMs: z.number().default(DEFAULTS.probeTimeoutMs).volatile()
    .description('LXC/LXD/SSH 可用性探测超时（毫秒）。'),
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[computer-lxc] ${message}`, error)
    else if (level === 'error') console.error(`[computer-lxc] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[computer-lxc] ${message}`, error ?? '')
  }
  const manager = ctx.get('computerManager')
  if (manager === undefined || manager === null || typeof manager.register !== 'function') {
    log('error', 'computerManager 不可用：请先加载 agent-software-computers')
    return
  }

  const backend = createLxcBackend({ getConfig: () => config, logger: ctx.logger })
  let dispose
  try {
    dispose = manager.register(backend)
  } catch (error) {
    log('error', `注册 lxc 后端失败：${messageOf(error)}`, error)
    return
  }
  ctx.effect?.(() => dispose)

  const state = backend.available()
  log(
    state.available ? 'info' : 'warn',
    state.available ? `ready；${state.detail}；每角色一个容器` : `lxc 后端已注册但不可用：${state.detail}`,
  )
}
