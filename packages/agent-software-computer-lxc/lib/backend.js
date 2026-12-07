/**
 * backend.js — LXC/LXD backend for `computerManager`.
 *
 * One role owns one container named `<namePrefix><roleId>`. The backend works
 * with either the classic `lxc-*` tools or the LXD/Incus `lxc` CLI; `auto`
 * probes LXD first (`lxc list`) and then classic (`lxc-create --version`).
 *
 * Classic:
 * - provision: `lxc-create -t download` (optionally `-B <store> --fssize`)
 * - exec: `lxc-attach -n <name> -- /bin/sh -c …`
 * - limits: `lxc-cgroup memory.max` / `cpu.max`
 * - logs: `/var/log/lxc/<name>.log`
 *
 * LXD:
 * - provision: `lxc launch <image> <name> -c limits.memory=<GiB/MiB> -c limits.cpu=…`
 *   (LXD rejects `1G`/`512M`; it also rejects `limits.disk` for containers, so
 *   that key is never passed)
 * - exec: `lxc exec <name> -- /bin/sh -c …`
 * - logs: `lxc info <name> --show-log`
 *
 * Remote: classic runs every command through SSH; LXD uses the configured LXD
 * `remote` (or the CLI's default remote). Copy is supported locally (classic
 * rootfs) and through `lxc file` for LXD; remote classic copy reports
 * `E_UNSUPPORTED` with an explicit reason.
 *
 * @module agent-software-computer-lxc/backend
 */
import {
  copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { CODES, LxcError, commandFailure, messageOf } from './errors.js'
import { lxdMemoryOf, parseSize, readConfig, setting } from './config.js'
import { runProcess, runProcessSync, trimBytes } from './process.js'
import {
  createRemoteRunner, REMOTE_CODES, sshArgv, sshEnv, sshOptions as sharedSshOptions, sshTarget as sharedSshTarget,
} from '../../agent-software-computers/lib/remote.js'

/** State file inside the Host role computer directory. */
export const STATE_FILE = 'lxc.json'

/** Default log tail. */
export const DEFAULT_LOG_TAIL = 200

/** Maximum log tail. */
export const MAX_LOG_TAIL = 10_000

/**
 * Validate one role id.
 *
 * @param {unknown} roleId candidate
 * @returns {string} role id
 */
export function requireRoleId(roleId) {
  const id = typeof roleId === 'string' ? roleId.trim() : ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || id.includes('..')) {
    throw new LxcError(CODES.BAD_ARGS, `roleId 非法：${JSON.stringify(roleId)}`)
  }
  return id
}

/**
 * Container name for one role.
 *
 * @param {{ namePrefix: string }} config config
 * @param {string} roleId role id
 * @returns {string} name
 */
export function containerName(config, roleId) {
  return `${config.namePrefix}${requireRoleId(roleId)}`
}

/**
 * Resolve one guest path under the workdir.
 *
 * @param {string} workdir guest workdir
 * @param {unknown} remotePath caller path
 * @returns {string} absolute guest path
 */
export function guestPath(workdir, remotePath) {
  const text = typeof remotePath === 'string' ? remotePath.trim() : ''
  if (text === '' || text.includes('\0')) throw new LxcError(CODES.PATH, `路径不能为空：${JSON.stringify(remotePath)}`)
  const resolved = path.posix.normalize(text.startsWith('/') ? text : path.posix.join(workdir, text))
  const base = path.posix.normalize(workdir).replace(/\/+$/, '')
  if (resolved !== base && !resolved.startsWith(`${base}/`)) {
    throw new LxcError(CODES.PATH, `路径越界（必须位于 ${workdir} 内）：${JSON.stringify(text)}`)
  }
  return resolved
}

/**
 * Convert a size string (`1G`, `512M`, `1048576`) to bytes.
 *
 * @param {string} value size
 * @returns {number} bytes
 */
export function bytesOf(value) {
  return parseSize(value).bytes
}

/**
 * SSH target.
 *
 * @param {{ sshHost: string, sshUser: string }} config config
 * @returns {string} target
 */
export function sshTarget(config) {
  return sharedSshTarget(config)
}

/**
 * Keep the last N lines.
 *
 * @param {string} text log text
 * @param {number} tail count
 * @returns {string} tail
 */
export function tailLines(text, tail) {
  const lines = String(text ?? '').split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.slice(Math.max(0, lines.length - tail)).join('\n') + (lines.length > 0 ? '\n' : '')
}

/**
 * Create the LXC backend.
 *
 * @param {object} options options
 * @param {() => any} options.getConfig live configuration
 * @param {{ info?: Function, warn?: Function, error?: Function }} [options.logger] logger
 * @param {typeof runProcess} [options.run] async runner (tests)
 * @param {typeof runProcessSync} [options.runSync] sync runner (tests)
 * @param {(ms: number) => Promise<void>} [options.sleep] sleeper (tests)
 * @param {() => number} [options.now] clock (tests)
 * @returns {object} backend
 */
export function createLxcBackend(options) {
  const getConfig = options.getConfig
  const logger = options.logger ?? console
  const run = options.run ?? runProcess
  const runSync = options.runSync ?? runProcessSync
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  let probeCache = { key: '', at: 0, value: undefined }
  let selectedDriver

  /**
   * Current settings.
   *
   * @returns {any} config
   */
  function config() {
    return readConfig(getConfig())
  }

  /**
   * SSH option list — delegated to the shared runner (P3-2).
   *
   * @param {any} cfg config
   * @returns {string[]} options
   */
  function sshOptions(cfg) {
    return sharedSshOptions({ ...cfg, sshConnectTimeoutMs: cfg.probeTimeoutMs })
  }

  /**
   * The shared SSH runner, bound to this backend's launcher.
   *
   * It owns argv construction, `LC_ALL=C`, and failure classification, so this
   * backend and QEMU cannot drift apart again (QEMU-1 / LXC-1).
   */
  const remote = createRemoteRunner({ run })

  /**
   * Prefix one command with sudo and/or SSH.
   *
   * @param {any} cfg config
   * @param {string[]} argv local argv
   * @returns {string[]} argv
   */
  function baseArgv(cfg, argv) {
    const local = cfg.sudo ? ['sudo', '-n', ...argv] : argv
    if (cfg.connection === 'ssh') return sshArgv({ ...cfg, sshConnectTimeoutMs: cfg.probeTimeoutMs }, local)
    return local
  }

  /**
   * Environment for one command: `LC_ALL=C` over ssh, host env otherwise.
   *
   * @param {any} cfg config
   * @returns {Record<string, string> | undefined} environment
   */
  function envFor(cfg) {
    return cfg.connection === 'ssh' ? sshEnv(process.env) : undefined
  }

  /**
   * Run one command.
   *
   * @param {any} cfg config
   * @param {string[]} argv argv
   * @param {object} [runOptions] options
   * @returns {Promise<any>} result
   */
  async function command(cfg, argv, runOptions = {}) {
    try {
      return await run(baseArgv(cfg, argv), {
        timeoutMs: runOptions.timeoutMs ?? cfg.execTimeoutMs,
        maxBytes: runOptions.maxBytes ?? cfg.maxOutputBytes,
        input: runOptions.input,
        signal: runOptions.signal,
        env: envFor(cfg),
      })
    } catch (error) {
      throw new LxcError(CODES.SPAWN, `无法执行 ${argv[0]}：${messageOf(error)}`, { cause: error })
    }
  }

  /**
   * LXD target name (`remote:name` when a remote is configured).
   *
   * @param {any} cfg config
   * @param {string} name name
   * @returns {string} target
   */
  function lxdTarget(cfg, name) {
    return cfg.remote === '' ? name : `${cfg.remote}:${name}`
  }

  /**
   * Probe one driver synchronously.
   *
   * @param {any} cfg config
   * @param {'classic' | 'lxd'} driver driver
   * @returns {{ ok: boolean, detail: string }} probe
   */
  function probe(cfg, driver) {
    const argv = driver === 'lxd'
      ? [cfg.binary, 'list', ...(cfg.remote === '' ? [] : [`${cfg.remote}:`]), '--format', 'csv']
      : ['lxc-create', '--version']
    const result = runSync(baseArgv(cfg, argv), { timeoutMs: cfg.probeTimeoutMs, env: envFor(cfg) })
    if (result.error !== undefined && result.error !== null) {
      return {
        ok: false,
        detail: result.error.code === 'ENOENT'
          ? `找不到 ${driver === 'lxd' ? cfg.binary : 'lxc-create'} 可执行文件（请安装 LXC/LXD，或检查 binary）`
          : `${argv[0]} 探测失败：${messageOf(result.error)}`,
      }
    }
    if (result.code !== 0) {
      return { ok: false, detail: `${driver === 'lxd' ? 'LXD 守护进程不可用' : 'classic LXC 不可用'}：${commandFailure(result)}` }
    }
    return { ok: true, detail: driver === 'lxd' ? 'LXD' : 'classic LXC' }
  }

  /**
   * Availability probe with a short cache.
   *
   * @returns {{ available: boolean, detail: string, driver?: string }} availability
   */
  function available() {
    let cfg
    try {
      cfg = config()
    } catch (error) {
      return { available: false, detail: `配置无效：${messageOf(error)}` }
    }
    const key = JSON.stringify([cfg.driver, cfg.binary, cfg.connection, cfg.sshHost, cfg.sshUser, cfg.sshPort, cfg.remote, cfg.sudo])
    if (probeCache.value !== undefined && probeCache.key === key && now() - probeCache.at < cfg.probeCacheMs) {
      selectedDriver = probeCache.value.driver ?? selectedDriver
      return probeCache.value
    }
    const where = cfg.connection === 'ssh' ? `ssh ${sshTarget(cfg)}` : '本机'
    let value
    if (cfg.driver === 'lxd') {
      const result = probe(cfg, 'lxd')
      value = result.ok
        ? { available: true, driver: 'lxd', detail: `LXD（${where}${cfg.remote === '' ? '' : `，remote ${cfg.remote}`}）` }
        : { available: false, detail: result.detail }
    } else if (cfg.driver === 'classic') {
      const result = probe(cfg, 'classic')
      value = result.ok
        ? { available: true, driver: 'classic', detail: `classic LXC（${where}）` }
        : { available: false, detail: result.detail }
    } else {
      const lxd = probe(cfg, 'lxd')
      if (lxd.ok) value = { available: true, driver: 'lxd', detail: `LXD（${where}${cfg.remote === '' ? '' : `，remote ${cfg.remote}`}）` }
      else {
        const classic = probe(cfg, 'classic')
        value = classic.ok
          ? { available: true, driver: 'classic', detail: `classic LXC（${where}）` }
          : { available: false, detail: `${lxd.detail}；${classic.detail}` }
      }
    }
    if (value.available) selectedDriver = value.driver
    probeCache = { key, at: now(), value }
    return value
  }

  /**
   * Resolve the active driver for one call.
   *
   * @param {any} cfg config
   * @returns {'classic' | 'lxd'} driver
   */
  function driverOf(cfg) {
    if (cfg.driver !== 'auto') return cfg.driver
    if (selectedDriver !== undefined) return selectedDriver
    const state = available()
    if (state.available !== true || state.driver === undefined) {
      throw new LxcError(CODES.BACKEND_UNAVAILABLE, `没有可用的 LXC/LXD：${state.detail}`)
    }
    return state.driver
  }

  /**
   * State file path.
   *
   * @param {{ dir: string }} ctx manager context
   * @returns {string} path
   */
  function statePath(ctx) {
    if (typeof ctx?.dir !== 'string' || ctx.dir === '') throw new LxcError(CODES.BAD_ARGS, 'LXC 后端缺少角色目录（agentSoftwareStore 不可用）')
    return path.join(ctx.dir, STATE_FILE)
  }

  /**
   * Read state.
   *
   * @param {{ dir: string }} ctx context
   * @returns {any | null} state
   */
  function readState(ctx) {
    try {
      const parsed = JSON.parse(readFileSync(statePath(ctx), 'utf8'))
      return parsed !== null && typeof parsed === 'object' ? parsed : null
    } catch {
      return null
    }
  }

  /**
   * Write state atomically.
   *
   * @param {{ dir: string }} ctx context
   * @param {any} value state
   * @returns {void}
   */
  function writeState(ctx, value) {
    const file = statePath(ctx)
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${now()}`
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
  }

  /**
   * Remove state.
   *
   * @param {{ dir: string }} ctx context
   * @returns {void}
   */
  function removeState(ctx) {
    try {
      rmSync(statePath(ctx), { force: true })
    } catch {}
  }

  /**
   * Whether one tool's output says the object does not exist.
   *
   * LXC-1: this used to be `not found|does not exist|no such|container .* not`,
   * which was written against the **fake** runner's wording (`container not
   * found`). The real tools say `doesn't exist` (`lxc-info`) and
   * `does not exist` (`lxc info`), and `lxc-info` exits 1 for both, so the
   * classic branch reported a hard `E_LXC` and the manager fell back to local —
   * the branch never actually worked on a real host.
   *
   * The apostrophe is the part that bit: `does not exist` does not match
   * `doesn't exist`. Both forms are listed explicitly now, and the fake
   * runners were updated to speak the real wording so the tests cannot hide
   * this class of mismatch again.
   *
   * @param {{ stdout?: string, stderr?: string }} result command result
   * @param {'container' | 'instance'} noun object noun in the tool's messages
   * @returns {boolean} whether the object is reported absent
   */
  function looksAbsent(result, noun) {
    const text = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`
    return new RegExp(
      [
        `doesn'?t exist`,
        `does not exist`,
        `not found`,
        `no such`,
        `${noun} .* not`,
        `unable to find`,
        `no ${noun}`,
      ].join('|'),
      'i',
    ).test(text)
  }

  /**
   * Classic container state.
   *
   * @param {any} cfg config
   * @param {string} name name
   * @returns {Promise<string | null>} state
   */
  async function classicState(cfg, name) {
    const result = await command(cfg, ['lxc-info', '-n', name, '-s'], { timeoutMs: Math.min(cfg.execTimeoutMs, 20_000) })
    if (result.code === 0) {
      const match = /State:\s*([A-Za-z]+)/i.exec(result.stdout)
      return match === null ? result.stdout.trim().toLowerCase() : match[1].toLowerCase()
    }
    if (looksAbsent(result, 'container')) return null
    throw new LxcError(CODES.LXC, `lxc-info ${name} 失败：${commandFailure(result)}`)
  }

  /**
   * LXD instance state.
   *
   * @param {any} cfg config
   * @param {string} name name
   * @returns {Promise<string | null>} state
   */
  async function lxdState(cfg, name) {
    const target = lxdTarget(cfg, name)
    const result = await command(cfg, [cfg.binary, 'info', target], { timeoutMs: Math.min(cfg.execTimeoutMs, 20_000) })
    if (result.code === 0) {
      const match = /Status:\s*([A-Za-z]+)/i.exec(result.stdout)
      return match === null ? null : match[1].toLowerCase()
    }
    if (looksAbsent(result, 'instance')) return null
    throw new LxcError(CODES.LXC, `lxc info ${target} 失败：${commandFailure(result)}`)
  }

  /**
   * State for the active driver.
   *
   * @param {any} cfg config
   * @param {'classic' | 'lxd'} driver driver
   * @param {string} name name
   * @returns {Promise<string | null>} state
   */
  function stateOf(cfg, driver, name) {
    return driver === 'lxd' ? lxdState(cfg, name) : classicState(cfg, name)
  }

  /**
   * Wait until the expected running/stopped state is observed.
   *
   * @param {any} cfg config
   * @param {'classic' | 'lxd'} driver driver
   * @param {string} name name
   * @param {boolean} running expected running
   * @param {number} timeoutMs timeout
   * @returns {Promise<string | null>} last state
   */
  async function waitState(cfg, driver, name, running, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    let state = await stateOf(cfg, driver, name)
    while (Date.now() < deadline) {
      if (running ? state === 'running' : state !== 'running' && state !== null) return state
      await sleep(250)
      state = await stateOf(cfg, driver, name)
    }
    return state
  }

  /**
   * Apply classic cgroup limits; failures are warnings, not provisioning errors.
   *
   * @param {any} cfg config
   * @param {string} name name
   * @returns {Promise<void>} resolves after attempts
   */
  async function applyClassicLimits(cfg, name) {
    if (!cfg.applyLimits) return
    const memory = await command(cfg, ['lxc-cgroup', '-n', name, 'memory.max', String(bytesOf(cfg.memory))], { timeoutMs: 15_000 })
    if (memory.code !== 0) logger.warn?.(`[agent-software-computer-lxc] 设置 memory.max 失败：${commandFailure(memory)}`)
    const cpuQuota = Math.max(1, Math.trunc(cfg.cpus * 100_000))
    const cpu = await command(cfg, ['lxc-cgroup', '-n', name, 'cpu.max', `${cpuQuota} 100000`], { timeoutMs: 15_000 })
    if (cpu.code !== 0) logger.warn?.(`[agent-software-computer-lxc] 设置 cpu.max 失败：${commandFailure(cpu)}`)
  }

  /**
   * Provision and start the role container.
   *
   * @param {{ roleId: string, dir: string }} ctx context
   * @returns {Promise<{ detail: string, running: boolean, changed: boolean }>} result
   */
  async function provision(ctx) {
    const cfg = config()
    const roleId = requireRoleId(ctx?.roleId)
    const previous = readState(ctx)
    const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, roleId)
    const driver = driverOf(cfg)
    let state = await stateOf(cfg, driver, name)
    let changed = false

    if (state === null) {
      if (driver === 'lxd') {
        // LXD only accepts IEC/SI sizes here (`512MiB`, `1GiB`), not `512M`/`1G`;
        // container instances also reject `limits.disk` entirely.
        const args = [cfg.binary, 'launch', cfg.image, lxdTarget(cfg, name),
          '-c', `limits.memory=${lxdMemoryOf(cfg.memory)}`, '-c', `limits.cpu=${cfg.cpus}`]
        if (cfg.profile !== '') args.push('--profile', cfg.profile)
        const launched = await command(cfg, args, { timeoutMs: cfg.startTimeoutMs })
        if (launched.code !== 0) throw new LxcError(CODES.LXC, `lxc launch 失败：${commandFailure(launched)}`)
      } else {
        const args = ['lxc-create', '-n', name, '-t', cfg.template]
        if (cfg.backingStore !== '') args.push('-B', cfg.backingStore, '--fssize', cfg.disk)
        args.push('--', '-d', cfg.distro, '-r', cfg.release, '-a', cfg.arch)
        const created = await command(cfg, args, { timeoutMs: cfg.startTimeoutMs })
        if (created.code !== 0) throw new LxcError(CODES.LXC, `lxc-create 失败：${commandFailure(created)}`)
        const started = await command(cfg, ['lxc-start', '-n', name, '-d'], { timeoutMs: cfg.startTimeoutMs })
        if (started.code !== 0) throw new LxcError(CODES.LXC, `lxc-start 失败：${commandFailure(started)}`)
      }
      changed = true
      state = await waitState(cfg, driver, name, true, cfg.startTimeoutMs)
      if (state !== 'running') {
        throw new LxcError(CODES.NOT_READY, `${driver === 'lxd' ? 'LXD' : 'classic LXC'} 容器 ${name} 未在 ${cfg.startTimeoutMs}ms 内进入 running（当前 ${state ?? '未知'}）`)
      }
      if (driver === 'classic') await applyClassicLimits(cfg, name)
    } else if (state !== 'running') {
      const started = driver === 'lxd'
        ? await command(cfg, [cfg.binary, 'start', lxdTarget(cfg, name)], { timeoutMs: cfg.startTimeoutMs })
        : await command(cfg, ['lxc-start', '-n', name, '-d'], { timeoutMs: cfg.startTimeoutMs })
      if (started.code !== 0) throw new LxcError(CODES.LXC, `启动 ${name} 失败：${commandFailure(started)}`)
      changed = true
      state = await waitState(cfg, driver, name, true, cfg.startTimeoutMs)
    }

    if (ctx.drive !== undefined && ctx.drive !== null) {
      if (driver === 'lxd') {
        const target = lxdTarget(cfg, name)
        const added = await command(cfg, [cfg.binary, 'config', 'device', 'add', target, 'drive', 'disk',
          `source=${ctx.drive.hostPath}`, `path=${ctx.drive.guestPath}`], { timeoutMs: 30_000 })
        if (added.code !== 0) logger.warn?.(`[agent-software-computer-lxc] 云盘挂载失败（可能已存在）：${commandFailure(added)}`)
      } else {
        logger.warn?.('[agent-software-computer-lxc] classic LXC 云盘挂载暂未实现；identity 已创建')
      }
    }
    mkdirSync(ctx.dir, { recursive: true })
    writeState(ctx, {
      backend: 'lxc',
      driver,
      roleId,
      name,
      image: cfg.image,
      memory: driver === 'lxd' ? lxdMemoryOf(cfg.memory) : cfg.memory,
      cpus: cfg.cpus,
      disk: cfg.disk,
      remote: cfg.remote,
      provisionedAt: previous?.provisionedAt ?? new Date(now()).toISOString(),
      updatedAt: new Date(now()).toISOString(),
    })
    logger.info?.(`[agent-software-computer-lxc] ${roleId} 就绪：${name}（${driver}）`)
    const memory = driver === 'lxd' ? lxdMemoryOf(cfg.memory) : cfg.memory
    const diskNote = driver === 'lxd' ? '，LXD 容器不做磁盘限额' : ''
    return { detail: `${driver === 'lxd' ? 'LXD' : 'LXC'} 容器 ${name}（running，${memory}/${cfg.cpus} CPU${diskNote}）`, running: true, changed }
  }

  return {
    id: 'lxc',

    available,

    async provision(ctx) {
      return await provision(ctx)
    },

    async start(ctx) {
      return await provision(ctx)
    },

    async stop(ctx) {
      const cfg = config()
      const driver = driverOf(cfg)
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, requireRoleId(ctx?.roleId))
      const state = await stateOf(cfg, driver, name)
      if (state === null) return { detail: `容器 ${name} 不存在`, running: false, changed: false }
      if (state !== 'running') return { detail: `容器 ${name} 已处于 ${state}`, running: false, changed: false }

      if (driver === 'lxd') {
        const stopped = await command(cfg, [cfg.binary, 'stop', lxdTarget(cfg, name)], { timeoutMs: cfg.stopTimeoutSec * 1_000 })
        if (stopped.code !== 0) {
          const forced = await command(cfg, [cfg.binary, 'stop', lxdTarget(cfg, name), '--force'], { timeoutMs: 30_000 })
          if (forced.code !== 0) throw new LxcError(CODES.LXC, `lxc stop 失败：${commandFailure(forced)}`)
          return { detail: `LXD 容器 ${name} 已强制停止`, running: false, changed: true }
        }
        return { detail: `LXD 容器 ${name} 已停止`, running: false, changed: true }
      }

      const stopped = await command(cfg, ['lxc-stop', '-n', name, '-t', String(cfg.stopTimeoutSec)], { timeoutMs: cfg.stopTimeoutSec * 1_000 + 5_000 })
      if (stopped.code !== 0) {
        const killed = await command(cfg, ['lxc-stop', '-n', name, '-k'], { timeoutMs: 30_000 })
        if (killed.code !== 0) throw new LxcError(CODES.LXC, `lxc-stop 失败：${commandFailure(killed)}`)
        return { detail: `LXC 容器 ${name} 未优雅退出，已强制停止`, running: false, changed: true }
      }
      return { detail: `LXC 容器 ${name} 已停止（rootfs 保留）`, running: false, changed: true }
    },

    /**
     * Report the container's real state.
     *
     * **Read-only by contract** (P3-2): the answer is reconciled against the
     * driver but never written back to `state.json`. A backend that "helpfully"
     * persisted what it just observed would make the record agree with itself,
     * so the next reader could no longer tell a live container from a stale
     * record — that is the PANEL-5 failure mode one layer down. Writing back
     * belongs to an explicit reconcile step, not to a status probe.
     *
     * `stale: true` means the recorded instance and reality disagree (the
     * container is gone, or the record is missing while a container with the
     * derived name exists). Callers may surface it; nobody may fix it here.
     *
     * @param {{ roleId: string, dir: string }} ctx backend context
     * @returns {Promise<{ ready: boolean, detail: string, stale?: boolean, recorded?: boolean }>} status
     */
    async status(ctx) {
      const cfg = config()
      const driver = driverOf(cfg)
      const previous = readState(ctx)
      const recorded = previous !== null && typeof previous === 'object'
      const name = typeof previous?.name === 'string' && previous.name !== ''
        ? previous.name
        : containerName(cfg, requireRoleId(ctx?.roleId))
      const state = await stateOf(cfg, driver, name)
      if (state === null) {
        return {
          ready: false,
          detail: `容器 ${name} 不存在（provision 后可用）`,
          // A record exists but the container does not: the two disagree.
          ...(recorded ? { stale: true } : {}),
        }
      }
      return {
        ready: state === 'running',
        detail: `${driver === 'lxd' ? 'LXD' : 'LXC'} 容器 ${name}（${state}）`,
        ...(recorded ? {} : { stale: true, recorded: false }),
      }
    },

    async exec(ctx, commandText, limits = {}) {
      const cfg = config()
      const driver = driverOf(cfg)
      const roleId = requireRoleId(ctx?.roleId)
      const text = typeof commandText === 'string' ? commandText : ''
      if (text.trim() === '') throw new LxcError(CODES.BAD_ARGS, 'command 不能为空')
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, roleId)

      let state = await stateOf(cfg, driver, name)
      if (state === null) {
        await provision(ctx)
      } else if (state !== 'running') {
        if (!cfg.autoStart) throw new LxcError(CODES.NOT_READY, `容器 ${name} 未运行（${state}）；先 start`)
        const started = driver === 'lxd'
          ? await command(cfg, [cfg.binary, 'start', lxdTarget(cfg, name)], { timeoutMs: cfg.startTimeoutMs })
          : await command(cfg, ['lxc-start', '-n', name, '-d'], { timeoutMs: cfg.startTimeoutMs })
        if (started.code !== 0) throw new LxcError(CODES.LXC, `启动 ${name} 失败：${commandFailure(started)}`)
      }

      const shellCommand = `cd ${cfg.workdir} && ${text}`
      const argv = driver === 'lxd'
        ? [cfg.binary, 'exec', lxdTarget(cfg, name), '--', '/bin/sh', '-c', shellCommand]
        : ['lxc-attach', '-n', name, '--', '/bin/sh', '-c', shellCommand]
      const result = await command(cfg, argv, {
        timeoutMs: Number.isFinite(limits?.timeoutMs) && limits.timeoutMs > 0 ? limits.timeoutMs : cfg.execTimeoutMs,
        maxBytes: Number.isFinite(limits?.maxBytes) && limits.maxBytes > 0 ? limits.maxBytes : cfg.maxOutputBytes,
        signal: limits?.signal,
      })
      if (result.timedOut === true) {
        return { code: 124, stdout: result.stdout, stderr: result.stderr || `[timeout after ${limits?.timeoutMs ?? cfg.execTimeoutMs}ms]`, timedOut: true, ...(result.truncated ? { truncated: true } : {}) }
      }
      return { code: result.code, stdout: result.stdout, stderr: result.stderr, ...(result.truncated ? { truncated: true } : {}) }
    },

    async logs(ctx, options = {}) {
      const cfg = config()
      const driver = driverOf(cfg)
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, requireRoleId(ctx?.roleId))
      const requested = Number(options?.tail)
      const tail = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_LOG_TAIL, Math.trunc(requested))) : DEFAULT_LOG_TAIL
      const state = await stateOf(cfg, driver, name)

      if (driver === 'lxd') {
        const result = await command(cfg, [cfg.binary, 'info', lxdTarget(cfg, name), '--show-log'], { maxBytes: cfg.maxOutputBytes })
        if (result.code !== 0) throw new LxcError(CODES.LXC, `lxc info --show-log 失败：${commandFailure(result)}`)
        const trimmed = trimBytes(tailLines(result.stdout, tail), cfg.maxOutputBytes)
        return { logs: trimmed.text, truncated: trimmed.truncated, detail: `LXD 容器 ${name}（${state ?? '不存在'}）日志` }
      }

      const logPath = `${cfg.logDir}/${name}.log`
      let logs = ''
      if (cfg.connection === 'local') {
        try {
          logs = readFileSync(logPath, 'utf8')
        } catch (error) {
          return { logs: '', detail: `LXC 容器 ${name}（${state ?? '不存在'}）；没有日志 ${logPath}（${messageOf(error)}）` }
        }
      } else {
        const result = await command(cfg, ['tail', '-n', String(tail), logPath], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
        if (result.code !== 0) {
          if (/no such file|cannot open/i.test(`${result.stderr}\n${result.stdout}`)) return { logs: '', detail: `LXC 容器 ${name}；没有日志 ${logPath}` }
          throw new LxcError(CODES.LXC, `读取 ${logPath} 失败：${commandFailure(result)}`)
        }
        logs = result.stdout
      }
      const trimmed = trimBytes(tailLines(logs, tail), cfg.maxOutputBytes)
      return { logs: trimmed.text, truncated: trimmed.truncated, detail: `LXC 容器 ${name}（${state ?? '不存在'}）日志` }
    },

    async destroy(ctx) {
      const cfg = config()
      const driver = driverOf(cfg)
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, requireRoleId(ctx?.roleId))
      const state = await stateOf(cfg, driver, name)
      if (state !== null) {
        const argv = driver === 'lxd'
          ? [cfg.binary, 'delete', lxdTarget(cfg, name), '--force']
          : ['lxc-destroy', '-n', name, '-f']
        const result = await command(cfg, argv, { timeoutMs: cfg.startTimeoutMs })
        if (result.code !== 0) throw new LxcError(CODES.LXC, `删除 ${name} 失败：${commandFailure(result)}`)
      }
      removeState(ctx)
      logger.info?.(`[agent-software-computer-lxc] 已删除 ${ctx?.roleId} 的容器 ${name}`)
    },

    async copyIn(ctx, hostPath, remotePath) {
      const cfg = config()
      const driver = driverOf(cfg)
      const roleId = requireRoleId(ctx?.roleId)
      const source = typeof hostPath === 'string' ? hostPath : ''
      if (source.trim() === '' || !path.isAbsolute(source)) throw new LxcError(CODES.BAD_ARGS, `hostPath 必须是绝对路径：${JSON.stringify(hostPath)}`)
      let stats
      try {
        stats = statSync(source)
      } catch (error) {
        throw new LxcError(CODES.BAD_ARGS, `源文件不存在：${source}`, { cause: error })
      }
      if (!stats.isFile()) throw new LxcError(CODES.BAD_ARGS, `源路径不是普通文件：${source}`)
      const destination = guestPath(cfg.workdir, remotePath)
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, roleId)

      if (driver === 'lxd') {
        const result = await command(cfg, [cfg.binary, 'file', 'push', source, `${lxdTarget(cfg, name)}${destination}`, '--create-dirs'], { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
        if (result.code !== 0) throw new LxcError(CODES.LXC, `lxc file push 失败：${commandFailure(result)}`)
        return
      }
      if (cfg.connection !== 'local') {
        throw new LxcError(CODES.UNSUPPORTED, '远程 classic LXC 暂不支持 copyIn/copyOut；请在容器内下载，或改用 LXD file push/pull。')
      }
      const rootfs = path.join(cfg.lxcRoot, name, 'rootfs')
      const target = path.join(rootfs, destination.replace(/^\//, ''))
      try {
        mkdirSync(path.dirname(target), { recursive: true })
        copyFileSync(source, target)
      } catch (error) {
        throw new LxcError(CODES.LXC, `复制到 rootfs 失败：${messageOf(error)}`, { cause: error })
      }
    },

    async copyOut(ctx, remotePath, hostPath) {
      const cfg = config()
      const driver = driverOf(cfg)
      const roleId = requireRoleId(ctx?.roleId)
      const source = guestPath(cfg.workdir, remotePath)
      const destination = typeof hostPath === 'string' ? hostPath : ''
      if (destination.trim() === '' || !path.isAbsolute(destination)) throw new LxcError(CODES.BAD_ARGS, `hostPath 必须是绝对路径：${JSON.stringify(hostPath)}`)
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, roleId)

      if (driver === 'lxd') {
        mkdirSync(path.dirname(destination), { recursive: true })
        const result = await command(cfg, [cfg.binary, 'file', 'pull', `${lxdTarget(cfg, name)}${source}`, destination], { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
        if (result.code !== 0) throw new LxcError(CODES.LXC, `lxc file pull 失败：${commandFailure(result)}`)
        return
      }
      if (cfg.connection !== 'local') {
        throw new LxcError(CODES.UNSUPPORTED, '远程 classic LXC 暂不支持 copyOut；请改用 LXD file push/pull。')
      }
      const rootfs = path.join(cfg.lxcRoot, name, 'rootfs')
      const file = path.join(rootfs, source.replace(/^\//, ''))
      try {
        if (!statSync(file).isFile()) throw new LxcError(CODES.BAD_ARGS, `远程路径不是普通文件：${remotePath}`)
        mkdirSync(path.dirname(destination), { recursive: true })
        copyFileSync(file, destination)
      } catch (error) {
        if (error instanceof LxcError) throw error
        throw new LxcError(CODES.LXC, `从 rootfs 复制失败：${messageOf(error)}`, { cause: error })
      }
    },

    panel(ctx) {
      const cfg = config()
      return {
        ...(readState(ctx) ?? { backend: 'lxc', name: containerName(cfg, requireRoleId(ctx?.roleId)) }),
        config: { driver: cfg.driver, image: cfg.image, disk: cfg.disk, memory: cfg.memory, cpus: cfg.cpus, remote: cfg.remote },
      }
    },
  }
}

export { setting }
