/**
 * agent-software-computer-qemu — one libvirt/QEMU domain per role, local or
 * remote (SSH or a libvirt URI).
 *
 * The backend registers with `computerManager` and does not fail activation
 * when libvirt/QEMU is absent: it reports `available:false` with the probed
 * reason, and `computerManager` can keep using `local`. All Config fields are
 * `.volatile()` for DSH's automatic settings page.
 *
 * @module agent-software-computer-qemu
 */
import { loadShipped } from './lib/shipped.js'
import { createQemuBackend } from './lib/backend.js'
import { DEFAULTS } from './lib/config.js'
import { messageOf } from './lib/errors.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name (must match the package name). */
export const name = 'agent-software-computer-qemu'

/** Required service: the backend registry. */
export const inject = ['computerManager']

/** Live plugin settings. Every field is volatile. */
export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled).volatile()
    .description('是否启用 QEMU 后端；false 时 available=false，auto 选择跳过，面板显示未启用，但仍保留注册项与配置。'),
  binary: z.string().default(DEFAULTS.binary).volatile()
    .description('本机 virsh 路径/命令名；ssh 模式使用 sshHost 上的 virshPath。'),
  qemuImg: z.string().default(DEFAULTS.qemuImg).volatile()
    .description('本机 qemu-img 路径/命令名；ssh 模式使用 sshHost 上的 qemuImgPath。'),
  connection: z.union([z.const('local'), z.const('libvirt'), z.const('ssh')]).default(DEFAULTS.connection).volatile()
    .description('连接方式：local 本机 virsh；libvirt 用 virsh -c libvirtUri；ssh 所有命令走 sshHost。'),
  libvirtUri: z.string().default(DEFAULTS.libvirtUri).volatile()
    .description('connection=libvirt 时的 libvirt URI，例如 qemu:///system 或 qemu+ssh://user@host/system。'),
  sshBinary: z.string().default(DEFAULTS.sshBinary).volatile()
    .description('ssh 客户端路径/命令名。'),
  sshHost: z.string().default(DEFAULTS.sshHost).volatile()
    .description('远程主机（可含 user@）；connection=ssh 时必填，connection=libvirt 时用于磁盘/日志文件操作。'),
  sshUser: z.string().default(DEFAULTS.sshUser).volatile()
    .description('可选 SSH 用户名；sshHost 已含 @ 时忽略。'),
  sshPort: z.number().default(DEFAULTS.sshPort).volatile()
    .description('SSH 端口。'),
  sshIdentityFile: z.string().default(DEFAULTS.sshIdentityFile).volatile()
    .description('可选 SSH 私钥绝对路径。'),
  virshPath: z.string().default(DEFAULTS.virshPath).volatile()
    .description('远程主机上的 virsh 路径/命令名。'),
  qemuImgPath: z.string().default(DEFAULTS.qemuImgPath).volatile()
    .description('远程主机上的 qemu-img 路径/命令名。'),
  image: z.string().default(DEFAULTS.image).volatile()
    .description('基础 qcow2 镜像绝对路径（虚拟化主机上）；与 baseVolume 二选一。'),
  baseVolume: z.string().default(DEFAULTS.baseVolume).volatile()
    .description('可选 libvirt 基础卷名；设置后克隆该卷，不需要 qemu-img/SSH 文件操作。'),
  pool: z.string().default(DEFAULTS.pool).volatile()
    .description('baseVolume 所在的 libvirt 存储池；baseVolume 非空时必填。'),
  dataDir: z.string().default(DEFAULTS.dataDir).volatile()
    .description('虚拟化主机上存放角色磁盘/console 日志的目录。'),
  disk: z.string().default(DEFAULTS.disk).volatile()
    .description('角色磁盘大小（qcow2 虚拟大小），形如 20G。'),
  memory: z.string().default(DEFAULTS.memory).volatile()
    .description('域内存（MiB 整数）。'),
  cpus: z.number().default(DEFAULTS.cpus).volatile()
    .description('域 vCPU 数量。'),
  network: z.string().default(DEFAULTS.network).volatile()
    .description('libvirt 网络名；设为 none 表示不加网卡。'),
  domainPrefix: z.string().default(DEFAULTS.domainPrefix).volatile()
    .description('域名前缀，最终名字是 <prefix><roleId>。'),
  domainType: z.union([z.const('kvm'), z.const('qemu')]).default(DEFAULTS.domainType).volatile()
    .description('libvirt domain type：kvm（需 /dev/kvm）或 qemu（软件模拟）。'),
  workdir: z.string().default(DEFAULTS.workdir).volatile()
    .description('guest 内工作目录；exec 会先 cd 到这里。'),
  autoStart: z.boolean().default(DEFAULTS.autoStart).volatile()
    .description('exec 时域已停止是否自动 start；关闭则返回 E_NOT_READY。'),
  guestAgent: z.boolean().default(DEFAULTS.guestAgent).volatile()
    .description('是否通过 qemu-guest-agent 执行命令/传文件；关闭后 exec/logs 的可用性受限。'),
  keepDisk: z.boolean().default(DEFAULTS.keepDisk).volatile()
    .description('destroy 时是否保留磁盘；默认删除。'),
  stopTimeoutMs: z.number().default(DEFAULTS.stopTimeoutMs).volatile()
    .description('stop 等待 ACPI 关机的毫秒数，超时后 virsh destroy 强制断电。'),
  bootTimeoutMs: z.number().default(DEFAULTS.bootTimeoutMs).volatile()
    .description('provision 后等待 guest agent 的毫秒数。'),
  execTimeoutMs: z.number().default(DEFAULTS.execTimeoutMs).volatile()
    .description('单条 virsh 命令的默认超时（毫秒）。'),
  maxOutputBytes: z.number().default(DEFAULTS.maxOutputBytes).volatile()
    .description('stdout/stderr 各自的字节上限。'),
  probeTimeoutMs: z.number().default(DEFAULTS.probeTimeoutMs).volatile()
    .description('libvirt/SSH 可用性探测超时（毫秒）。'),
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[computer-qemu] ${message}`, error)
    else if (level === 'error') console.error(`[computer-qemu] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[computer-qemu] ${message}`, error ?? '')
  }
  const manager = ctx.get('computerManager')
  if (manager === undefined || manager === null || typeof manager.register !== 'function') {
    log('error', 'computerManager 不可用：请先加载 agent-software-computers')
    return
  }

  const backend = createQemuBackend({ getConfig: () => config, logger: ctx.logger })
  let dispose
  try {
    dispose = manager.register(backend)
  } catch (error) {
    log('error', `注册 qemu 后端失败：${messageOf(error)}`, error)
    return
  }
  ctx.effect?.(() => dispose)

  const state = backend.available()
  log(
    state.available ? 'info' : 'warn',
    state.available ? `ready；${state.detail}；每角色一个 libvirt 域` : `qemu 后端已注册但不可用：${state.detail}`,
  )
}
