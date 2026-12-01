/**
 * sandbox.js — the bubblewrap isolation layer for the `local` backend.
 *
 * The Host account that runs DSH belongs to `root`, `docker`, `lxd`, `libvirt`
 * and `wheel`; membership in the `docker` group alone is equivalent to root,
 * and a plain `/bin/sh -c` inside that uid is therefore not a security
 * boundary. Every command runs inside a bubblewrap sandbox instead:
 *
 * - a new user/pid/net/ipc/uts/cgroup namespace (`--unshare-all`), still a
 *   non-root uid inside (never `--uid 0`);
 * - a cleared environment (`--clearenv`) with a fixed, small whitelist
 *   (`PATH`, `HOME`, `TMPDIR`, `LANG`, `TERM`) plus explicitly configured
 *   `envPassthrough` names;
 * - a read-only `/usr`, `/bin`, `/lib`, `/etc` and a fresh tmpfs `/tmp`;
 * - `/run` mounted as an empty tmpfs and remounted read-only, `/var/run` and
 *   `/var` never mounted at all — so Docker/LXD sockets, D-Bus and other
 *   Host IPC are invisible;
 * - the role directory bound read-write at `/work` (the cwd), and a fresh
 *   0700 `<state>/sandbox/<runid>/home` bound at `$HOME`;
 * - `/proc` from the new pid namespace only.
 *
 * Known residual risk: a same-uid readable Host file is still readable when
 * it is reachable through a mounted read-only tree (`/etc/shadow` when the
 * account is in the `shadow` group, for example). Fixing that needs the
 * account's group membership changed, which is out of scope here.
 *
 * @module agent-software-computers/sandbox
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync, mkdirSync, rmSync,
} from 'node:fs'
import path from 'node:path'
import { CODES, ComputerError, messageOf } from './errors.js'

/** Hard cap for both probe steps. */
export const PROBE_TIMEOUT_MS = 2_000

/** In-sandbox `$HOME` (bound to a fresh per-run 0700 directory). */
export const SANDBOX_HOME = '/home/agent'

/** In-sandbox mount point for the role directory (also the cwd). */
export const SANDBOX_WORKDIR = '/work'

/** Environment names must be plain POSIX identifiers. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Fallback `PATH` when the Host has none. */
const DEFAULT_PATH = '/usr/local/bin:/usr/bin:/bin'

/** `/etc` entries kept when `local.etc` is `tmpfs` (the rest is hidden). */
const ETC_TMPFS_BINDS = Object.freeze([
  '/etc/passwd', '/etc/group', '/etc/nsswitch.conf', '/etc/hosts',
  '/etc/hostname', '/etc/resolv.conf', '/etc/ld.so.cache', '/etc/localtime',
  '/etc/ssl', '/etc/ca-certificates', '/etc/ca-certificates.conf',
  '/etc/alternatives', '/etc/pki',
])

/** Last successful probe, reused for the process lifetime. */
let cachedProbe

/**
 * Keep a positive finite number, otherwise `undefined`.
 *
 * @param {unknown} value candidate
 * @returns {number | undefined} positive number
 */
function positive(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

/**
 * Run one probe step, never throwing.
 *
 * @param {string[]} args bwrap arguments
 * @param {number} timeoutMs spawn timeout
 * @returns {{ status: number | null, stdout: string, stderr: string, error?: Error }} result
 */
function runProbe(args, timeoutMs) {
  try {
    const result = spawnSync('bwrap', args, {
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 1_048_576,
    })
    return {
      status: typeof result.status === 'number' ? result.status : null,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
      ...(result.error ? { error: result.error } : {}),
    }
  } catch (error) {
    return { status: null, stdout: '', stderr: '', error: /** @type {Error} */ (error) }
  }
}

/**
 * Probe bubblewrap and the kernel's unprivileged user-namespace support.
 *
 * Successful probes are cached for the process lifetime; failures are not, so
 * an operator who fixes `kernel.unprivileged_userns_clone` or an AppArmor
 * restriction is not forced to restart DSH.
 *
 * @param {{ timeoutMs?: number, force?: boolean }} [options] probe options
 * @returns {{ ok: boolean, version: string, detail: string, stderr: string }} probe result
 */
export function probeBwrap(options = {}) {
  if (cachedProbe !== undefined && options.force !== true) return cachedProbe
  const timeoutMs = positive(options.timeoutMs) ?? PROBE_TIMEOUT_MS

  const versionRun = runProbe(['--version'], timeoutMs)
  const stderr = [versionRun.stderr, versionRun.error?.message ?? ''].filter(text => text !== '').join('\n').trim()
  if (versionRun.error || versionRun.status !== 0) {
    return {
      ok: false,
      version: '',
      detail: `无法运行 bwrap --version：${stderr || '没有输出'}`,
      stderr,
    }
  }
  const version = versionRun.stdout.trim()

  const functional = runProbe([
    '--die-with-parent',
    '--unshare-all',
    '--ro-bind', '/', '/',
    '--proc', '/proc',
    '--dev', '/dev',
    '--', '/bin/sh', '-c', 'exit 0',
  ], timeoutMs)
  const functionalError = [functional.stderr, functional.error?.message ?? ''].filter(text => text !== '').join('\n').trim()
  if (functional.error || functional.status !== 0) {
    return {
      ok: false,
      version,
      detail: `${version || 'bwrap'} 存在，但无法创建非特权沙箱：${functionalError || '没有输出'}`,
      stderr: functionalError,
    }
  }

  cachedProbe = {
    ok: true,
    version,
    detail: `${version}：非特权用户命名空间可用`,
    stderr: '',
  }
  return cachedProbe
}

/**
 * Build the bubblewrap argument vector (without the trailing command).
 *
 * @param {object} options sandbox options
 * @param {string} options.workdir Host role directory bound at `/work`
 * @param {string} options.homeDir Host per-run directory bound at `$HOME`
 * @param {Record<string, string>} [options.env] whitelisted environment
 * @param {boolean} [options.network] keep the Host network (`--share-net`)
 * @param {'bind' | 'tmpfs'} [options.etcMode] how `/etc` is provided
 * @returns {string[]} bwrap arguments
 * @throws {ComputerError} `E_BAD_ARGS` for a non-absolute `workdir`/`homeDir`
 */
export function buildBwrapArgs(options = {}) {
  const workdir = absoluteDir(options.workdir, 'workdir')
  const homeDir = absoluteDir(options.homeDir, 'homeDir')
  const env = options.env !== null && typeof options.env === 'object' ? options.env : {}
  const etcMode = options.etcMode === 'bind' ? 'bind' : 'tmpfs'

  const args = ['--die-with-parent', '--new-session', '--unshare-all']
  if (options.network !== false) args.push('--share-net')
  args.push('--clearenv')
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_NAME.test(name) || typeof value !== 'string' || value.includes('\0')) continue
    args.push('--setenv', name, value)
  }

  // Read-only system trees. /lib64 and /sbin exist only on some layouts.
  args.push('--ro-bind', '/usr', '/usr')
  args.push('--ro-bind', '/bin', '/bin')
  args.push('--ro-bind', '/lib', '/lib')
  args.push('--ro-bind-try', '/lib64', '/lib64')
  args.push('--ro-bind-try', '/sbin', '/sbin')

  if (etcMode === 'tmpfs') {
    args.push('--tmpfs', '/etc')
    for (const entry of ETC_TMPFS_BINDS) args.push('--ro-bind-try', entry, entry)
    // The tmpfs itself is owned by the invoking uid inside the user namespace,
    // so it must be remounted read-only after the whitelist is bound.
    args.push('--remount-ro', '/etc')
  } else {
    args.push('--ro-bind', '/etc', '/etc')
  }

  args.push('--proc', '/proc')
  args.push('--dev', '/dev')
  args.push('--tmpfs', '/tmp')

  // /run is an empty tmpfs and then read-only; /var/run is never mounted, so
  // docker.sock / lxd.sock / D-Bus cannot appear regardless of /run.
  args.push('--tmpfs', '/run')
  args.push('--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve')
  args.push('--remount-ro', '/run')

  args.push('--bind', workdir, SANDBOX_WORKDIR)
  args.push('--bind', homeDir, SANDBOX_HOME)
  args.push('--chdir', SANDBOX_WORKDIR)
  return args
}

/**
 * Resolve and validate an absolute directory option.
 *
 * @param {unknown} value candidate
 * @param {string} name option name for the error message
 * @returns {string} absolute path
 * @throws {ComputerError} `E_BAD_ARGS`
 */
function absoluteDir(value, name) {
  const text = typeof value === 'string' ? value : ''
  if (text.trim() === '' || !path.isAbsolute(text)) {
    throw new ComputerError(CODES.BAD_ARGS, `沙箱参数 ${name} 必须是绝对路径：${JSON.stringify(value)}`)
  }
  return text
}

/**
 * Build the whitelisted sandbox environment.
 *
 * Only the fixed base variables plus explicitly configured `envPassthrough`
 * names are injected after `--clearenv`; `SSH_AUTH_SOCK`, cloud credentials and
 * every other Host variable stay outside unless named in the config.
 *
 * @param {unknown} envPassthrough configured variable names
 * @returns {Record<string, string>} environment
 */
export function sandboxEnv(envPassthrough) {
  const env = {
    PATH: DEFAULT_PATH,
    HOME: SANDBOX_HOME,
    TMPDIR: '/tmp',
    LANG: 'C.UTF-8',
    TERM: 'dumb',
  }
  const names = Array.isArray(envPassthrough) ? envPassthrough : []
  for (const name of names) {
    if (typeof name !== 'string' || !ENV_NAME.test(name)) continue
    const value = process.env[name]
    if (typeof value !== 'string' || value.includes('\0')) continue
    env[name] = value
  }
  return env
}

/**
 * Fail-closed error for an unavailable sandbox, keeping bwrap's stderr verbatim.
 *
 * `wrapCommand` no longer throws this: a failed probe downgrades to a bare run
 * with a loud warning (fail-open). It stays available for callers that want to
 * refuse execution outright.
 *
 * @param {{ detail?: string, stderr?: string }} probe probe result
 * @returns {ComputerError} `E_SANDBOX`
 */
export function sandboxUnavailable(probe) {
  const stderr = typeof probe?.stderr === 'string' && probe.stderr !== '' ? probe.stderr : '（bwrap 无 stderr 输出）'
  const detail = typeof probe?.detail === 'string' && probe.detail !== '' ? probe.detail : '未知原因'
  return new ComputerError(
    CODES.SANDBOX,
    `local.isolation="bwrap" 不可用，已按 fail-closed 拒绝执行：${detail}\nbwrap stderr:\n${stderr}\n`
      + '处置建议：安装 bubblewrap（apt install bubblewrap）；确认内核允许非特权用户命名空间'
      + '（kernel.unprivileged_userns_clone=1，并解除 AppArmor 对 userns 的限制）；'
      + '如经评估接受风险，可显式设置 local.isolation="none"（每次执行都会告警，界面标红）。',
    { details: { isolation: 'bwrap', stderr, probe: detail } },
  )
}

/**
 * Bare `/bin/sh -c` plan shared by `isolation: "none"` and the bwrap fallback.
 *
 * No per-run HOME is created: without a sandbox there is nothing to isolate
 * `$HOME` from, so it points at the workdir.
 *
 * @param {string} command shell command
 * @param {string} workdir Host role directory
 * @returns {{
 *   command: string, args: string[], cwd: string, env: Record<string, string>,
 *   unsandboxed: true, cleanup: () => void,
 * }} bare spawn plan
 */
function barePlan(command, workdir) {
  return {
    command: '/bin/sh',
    args: ['-c', command],
    cwd: workdir,
    env: {
      PATH: process.env.PATH ?? DEFAULT_PATH,
      HOME: workdir,
      LANG: process.env.LANG ?? 'C.UTF-8',
      TERM: 'dumb',
    },
    unsandboxed: true,
    cleanup: () => {},
  }
}

/**
 * Loud, per-exec warning for `local.isolation="bwrap"` when the probe failed.
 *
 * Keeps bwrap's stderr verbatim: the operator must know exactly what broke,
 * what to fix, and that this uid is root-equivalent through `docker`/`lxd`.
 *
 * @param {{ detail?: string, stderr?: string }} probe probe result
 * @returns {string} warning text
 */
export function bwrapDowngradeWarning(probe) {
  const stderr = typeof probe?.stderr === 'string' && probe.stderr !== '' ? probe.stderr : '（bwrap 无 stderr 输出）'
  const detail = typeof probe?.detail === 'string' && probe.detail !== '' ? probe.detail : '未知原因'
  const uid = process.getuid?.() ?? '?'
  return '[agent-software-computers] 危险：local.isolation="bwrap" 不可用，已降级为未沙箱执行。\n'
    + `原因：${detail}\n`
    + `bwrap stderr:\n${stderr}\n`
    + '处置建议：安装 bubblewrap（apt install bubblewrap）；确认内核允许非特权用户命名空间'
    + '（kernel.unprivileged_userns_clone=1、user.max_user_namespaces 不为 0、'
    + '解除 AppArmor 对 userns 的限制）；修复后重试即可恢复沙箱。\n'
    + `风险提示：本次以当前用户（uid=${uid}，属 docker/lxd 等组，等价 root）直接在宿主机执行，`
    + '命令可读写宿主文件、访问 Docker/LXD 套接字；界面会标红 unsandboxed:true。'
}

/**
 * Wrap one shell command for execution.
 *
 * `local.js` calls only this function: it returns the executable, its argument
 * vector, the Host-side spawn environment, and an idempotent `cleanup()` for
 * the per-run sandbox home. With `isolation: 'none'` it returns the legacy
 * bare `/bin/sh -c` plan, flagged `unsandboxed: true`. When the bwrap probe
 * fails it returns the same bare plan (`unsandboxedReason: 'bwrap-missing'`)
 * and warns loudly on every exec instead of refusing to run (fail-open).
 *
 * @param {string} cmd shell command
 * @param {object} [options] plan options
 * @param {'bwrap' | 'none'} [options.isolation] isolation mode (default bwrap)
 * @param {string} options.workdir Host role directory (`/work` inside)
 * @param {string} [options.stateDir] data root for the per-run sandbox home
 * @param {boolean} [options.network] keep the Host network
 * @param {'bind' | 'tmpfs'} [options.etcMode] how `/etc` is provided
 * @param {string[]} [options.envPassthrough] extra Host variables to inject
 * @param {{ warn?: Function }} [options.logger] logger for fallback/`none` warnings
 * @param {() => any} [options.probe] probe override (tests)
 * @returns {{
 *   command: string, args: string[], cwd: string, env: Record<string, string>,
 *   unsandboxed: boolean, unsandboxedReason?: 'bwrap-missing' | 'isolation-none',
 *   homeDir?: string, cleanup: () => void,
 * }} spawn plan
 */
export function wrapCommand(cmd, options = {}) {
  const command = typeof cmd === 'string' ? cmd : String(cmd ?? '')
  if (command.trim() === '') throw new ComputerError(CODES.BAD_ARGS, 'command 不能为空')
  const workdir = absoluteDir(options.workdir, 'workdir')
  const logger = options.logger ?? console
  const isolation = options.isolation === 'none' ? 'none' : 'bwrap'

  if (isolation === 'none') {
    logger.warn?.(
      '[agent-software-computers] 危险：local.isolation="none"，命令将不经沙箱、'
      + `以当前用户（uid=${process.getuid?.() ?? '?'}，含 docker/lxd 等组权限）在本机直接执行；`
      + '容器状态标记 unsandboxed:true。',
    )
    return { ...barePlan(command, workdir), unsandboxedReason: 'isolation-none' }
  }

  let probe
  try {
    probe = typeof options.probe === 'function' ? options.probe() : probeBwrap()
  } catch (error) {
    probe = { ok: false, detail: messageOf(error), stderr: typeof error?.stderr === 'string' ? error.stderr : '' }
  }
  if (probe?.ok !== true) {
    // Fail-open by design: no bwrap must not block the task, but the operator
    // is told on every single exec that this run is unsandboxed.
    logger.warn?.(bwrapDowngradeWarning(probe))
    return { ...barePlan(command, workdir), unsandboxedReason: 'bwrap-missing' }
  }

  const stateDir = absoluteDir(options.stateDir, 'stateDir')
  mkdirSync(workdir, { recursive: true })

  const runid = `${Date.now().toString(36)}-${process.pid.toString(36)}-${randomBytes(4).toString('hex')}`
  const runDir = path.join(stateDir, 'sandbox', runid)
  const homeDir = path.join(runDir, 'home')
  try {
    mkdirSync(homeDir, { recursive: true, mode: 0o700 })
    chmodSync(homeDir, 0o700)
  } catch (error) {
    throw new ComputerError(CODES.SANDBOX, `无法创建沙箱 HOME ${homeDir}：${messageOf(error)}`, { cause: error })
  }

  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    try {
      rmSync(runDir, { recursive: true, force: true })
    } catch (error) {
      logger.warn?.(`[agent-software-computers] 清理沙箱目录 ${runDir} 失败：${messageOf(error)}`)
    }
  }

  const env = sandboxEnv(options.envPassthrough)
  const args = buildBwrapArgs({
    workdir,
    homeDir,
    env,
    network: options.network !== false,
    etcMode: options.etcMode === 'bind' ? 'bind' : 'tmpfs',
  })
  return {
    command: 'bwrap',
    args: [...args, '--', '/bin/sh', '-c', command],
    cwd: workdir,
    env: { PATH: process.env.PATH ?? DEFAULT_PATH },
    unsandboxed: false,
    homeDir,
    cleanup,
  }
}
