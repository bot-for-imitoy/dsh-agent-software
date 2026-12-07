/**
 * backend.js — the Docker implementation registered with `computerManager`.
 *
 * One role owns one container named `<namePrefix><roleId>`. The Host-side role
 * directory (`roles/<roleId>/computer`) is bind-mounted at the configured
 * workdir, so files survive container replacement and every command runs in the
 * role's own directory. Memory, CPU, disk and image are configuration values.
 *
 * Lifecycle mapping:
 *
 * - `provision`  create (or reuse) and start the container
 * - `start`      same as provision, but keeps an existing stopped container
 * - `stop`       `docker stop` (files survive)
 * - `status`     `docker inspect` state
 * - `exec`       `docker exec ... /bin/sh -c`
 * - `logs`       `docker logs --tail`
 * - `destroy`    `docker rm -f`, then forget the instance
 * - `copyIn/out` `docker cp` into/out of the role workdir
 *
 * @module agent-software-computer-docker/backend
 */
import {
  existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { CODES, DockerError, commandFailure, messageOf } from './errors.js'
import { readConfig, setting } from './config.js'
import { runProcess, runProcessSync } from './process.js'

/** State file inside the Host-side role computer directory. */
export const STATE_FILE = 'docker.json'

/** Default log tail when the caller does not say. */
export const DEFAULT_LOG_TAIL = 200

/** Maximum log tail accepted from a tool call. */
export const MAX_LOG_TAIL = 10_000

/**
 * Validate a role id used as a container name fragment.
 *
 * @param {unknown} roleId candidate
 * @returns {string} role id
 * @throws {DockerError} `E_BAD_ARGS`
 */
export function requireRoleId(roleId) {
  const id = typeof roleId === 'string' ? roleId.trim() : ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || id.includes('..')) {
    throw new DockerError(CODES.BAD_ARGS, `roleId 非法：${JSON.stringify(roleId)}`)
  }
  return id
}

/**
 * Resolve a path inside the container workdir, refusing escapes.
 *
 * @param {string} workdir container workdir (absolute)
 * @param {unknown} remotePath caller path
 * @returns {string} absolute container path
 * @throws {DockerError} `E_PATH`
 */
export function containerPath(workdir, remotePath) {
  const text = typeof remotePath === 'string' ? remotePath.trim() : ''
  if (text === '' || text.includes('\0')) {
    throw new DockerError(CODES.PATH, `路径不能为空：${JSON.stringify(remotePath)}`)
  }
  const resolved = path.posix.normalize(text.startsWith('/') ? text : path.posix.join(workdir, text))
  const base = path.posix.normalize(workdir).replace(/\/+$/, '')
  if (resolved !== base && !resolved.startsWith(`${base}/`)) {
    throw new DockerError(CODES.PATH, `路径越界（必须位于 ${workdir} 内）：${JSON.stringify(text)}`)
  }
  return resolved
}

/**
 * Build the container name for one role.
 *
 * @param {{ namePrefix: string }} config config
 * @param {string} roleId role id
 * @returns {string} container name
 */
export function containerName(config, roleId) {
  return `${config.namePrefix}${requireRoleId(roleId)}`
}

/**
 * Build the global docker arguments (currently only `--host`).
 *
 * @param {{ host: string }} config config
 * @returns {string[]} global args
 */
function globalArgs(config) {
  return config.host === '' ? [] : ['--host', config.host]
}

/**
 * Create the Docker backend.
 *
 * @param {object} options backend options
 * @param {() => any} options.getConfig live plugin configuration
 * @param {{ info?: Function, warn?: Function, error?: Function }} [options.logger] logger
 * @param {typeof runProcess} [options.run] async runner (tests)
 * @param {typeof runProcessSync} [options.runSync] sync runner (tests)
 * @param {() => number} [options.now] clock (tests)
 * @returns {object} backend registered with `computerManager`
 */
export function createDockerBackend(options) {
  const getConfig = options.getConfig
  const logger = options.logger ?? console
  const run = options.run ?? runProcess
  const runSync = options.runSync ?? runProcessSync
  const now = options.now ?? Date.now
  let probeCache = { key: '', at: 0, value: undefined }

  /**
   * The current normalized configuration.
   *
   * @returns {any} config
   */
  function config() {
    return readConfig(getConfig())
  }

  /**
   * Run one docker command with global args.
   *
   * @param {any} cfg config
   * @param {string[]} args subcommand and arguments
   * @param {object} [runOptions] runner options
   * @returns {Promise<any>} command result
   */
  async function docker(cfg, args, runOptions = {}) {
    try {
      return await run([cfg.binary, ...globalArgs(cfg), ...args], {
        timeoutMs: runOptions.timeoutMs ?? cfg.execTimeoutMs,
        maxBytes: runOptions.maxBytes ?? cfg.maxOutputBytes,
        input: runOptions.input,
        signal: runOptions.signal,
      })
    } catch (error) {
      throw new DockerError(CODES.SPAWN, `无法执行 ${cfg.binary}：${messageOf(error)}`, { cause: error })
    }
  }

  /**
   * Run one blocking probe command.
   *
   * @param {any} cfg config
   * @param {string[]} args subcommand and arguments
   * @returns {{ code: number | null, stdout: string, stderr: string, error?: Error }} result
   */
  function dockerSync(cfg, args) {
    return runSync([cfg.binary, ...globalArgs(cfg), ...args], { timeoutMs: cfg.probeTimeoutMs })
  }

  /**
   * Synchronous availability probe (cached briefly because panel snapshots call
   * `backends()` often).
   *
   * @returns {{ available: boolean, detail: string }} availability
   */
  function available() {
    let cfg
    try {
      cfg = config()
    } catch (error) {
      return { available: false, detail: `配置无效：${messageOf(error)}` }
    }
    const key = `${cfg.binary}\0${cfg.host}`
    if (probeCache.value !== undefined && probeCache.key === key && now() - probeCache.at < cfg.probeCacheMs) {
      return probeCache.value
    }
    let value
    const result = dockerSync(cfg, ['info', '--format', '{{.ServerVersion}}'])
    if (result.error !== undefined && result.error !== null) {
      const code = result.error.code
      value = {
        available: false,
        detail: code === 'ENOENT'
          ? `找不到 ${cfg.binary} 可执行文件（请安装 Docker 或把 binary 指向 docker CLI）`
          : `${cfg.binary} 探测失败：${messageOf(result.error)}`,
      }
    } else if (result.code !== 0) {
      value = { available: false, detail: `Docker 守护进程不可用：${commandFailure(result)}` }
    } else {
      const version = result.stdout.trim().split(/\s+/)[0] || 'unknown'
      value = { available: true, detail: `Docker ${version}${cfg.host === '' ? '' : ` @ ${cfg.host}`}` }
    }
    probeCache = { key, at: now(), value }
    return value
  }

  /**
   * State file path for one role.
   *
   * @param {{ dir: string }} ctx manager context
   * @returns {string} path
   */
  function statePath(ctx) {
    if (typeof ctx?.dir !== 'string' || ctx.dir === '') {
      throw new DockerError(CODES.BAD_ARGS, 'Docker 后端缺少角色目录（agentSoftwareStore 不可用）')
    }
    return path.join(ctx.dir, STATE_FILE)
  }

  /**
   * Read the persisted state, tolerating a missing or broken file.
   *
   * @param {{ dir: string }} ctx manager context
   * @returns {any | null} state
   */
  function readState(ctx) {
    const file = statePath(ctx)
    try {
      const raw = readFileSync(file, 'utf8')
      const parsed = JSON.parse(raw)
      return parsed !== null && typeof parsed === 'object' ? parsed : null
    } catch {
      return null
    }
  }

  /**
   * Atomically write the state file.
   *
   * @param {{ dir: string }} ctx manager context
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
   * Delete the state file.
   *
   * @param {{ dir: string }} ctx manager context
   * @returns {void}
   */
  function removeState(ctx) {
    try {
      rmSync(statePath(ctx), { force: true })
    } catch {}
  }

  /**
   * Inspect one container.
   *
   * @param {any} cfg config
   * @param {string} name container name
   * @returns {Promise<{ status: string, image: string } | null>} state or null when absent
   */
  async function inspect(cfg, name) {
    const result = await docker(cfg, ['inspect', '--format', '{{.State.Status}}|{{.Config.Image}}', name], {
      timeoutMs: Math.min(cfg.execTimeoutMs, 15_000),
    })
    if (result.code === 0) {
      const [status = '', image = ''] = result.stdout.trim().split('|')
      return { status, image }
    }
    if (/no such (object|container)|not found|does not exist/i.test(`${result.stderr}\n${result.stdout}`)) return null
    throw new DockerError(CODES.DOCKER, `docker inspect ${name} 失败：${commandFailure(result)}`)
  }

  /**
   * Ensure the configured image exists locally, honoring `pullPolicy`.
   *
   * @param {any} cfg config
   * @returns {Promise<void>} resolves when the image is usable
   */
  async function ensureImage(cfg) {
    if (cfg.pullPolicy === 'always') {
      const pulled = await docker(cfg, ['pull', cfg.image], { timeoutMs: cfg.pullTimeoutMs, maxBytes: 1_048_576 })
      if (pulled.code !== 0) throw new DockerError(CODES.PULL, `docker pull ${cfg.image} 失败：${commandFailure(pulled)}`)
      return
    }
    const inspected = await docker(cfg, ['image', 'inspect', cfg.image], { timeoutMs: Math.min(cfg.execTimeoutMs, 15_000) })
    if (inspected.code === 0) return
    if (cfg.pullPolicy === 'never') {
      throw new DockerError(CODES.PULL, `本地没有镜像 ${cfg.image}，且 pullPolicy=never`)
    }
    const pulled = await docker(cfg, ['pull', cfg.image], { timeoutMs: cfg.pullTimeoutMs, maxBytes: 1_048_576 })
    if (pulled.code !== 0) throw new DockerError(CODES.PULL, `docker pull ${cfg.image} 失败：${commandFailure(pulled)}`)
  }

  /**
   * Build `docker create` arguments for one role.
   *
   * @param {any} cfg config
   * @param {{ roleId: string, dir: string }} ctx manager context
   * @param {string} name container name
   * @returns {string[]} create arguments
   */
  function createArgs(cfg, ctx, name) {
    const args = [
      'create',
      '--name', name,
      '--label', 'dsh.agent-software.backend=docker',
      '--label', `dsh.agent-software.role=${ctx.roleId}`,
      '--workdir', cfg.workdir,
      '--memory', cfg.memory,
      '--cpus', String(cfg.cpus),
      '--network', cfg.network,
    ]
    if (cfg.init) args.push('--init')
    if (cfg.user !== '') args.push('--user', cfg.user)
    if (cfg.disk !== '') args.push('--storage-opt', `size=${cfg.disk}`)
    if (cfg.mountRoleDir) {
      if (ctx.dir.includes(',')) {
        throw new DockerError(CODES.BAD_ARGS, `角色目录含逗号，无法作为 docker --mount 源：${ctx.dir}`)
      }
      mkdirSync(ctx.dir, { recursive: true })
      args.push('--mount', `type=bind,source=${ctx.dir},target=${cfg.workdir}`)
    }
    if (ctx.drive !== undefined && ctx.drive !== null) {
      args.push('--mount', `type=bind,source=${ctx.drive.hostPath},target=${ctx.drive.guestPath}`)
    }
    args.push('--entrypoint', '/bin/sh', cfg.image, '-c', 'while :; do sleep 3600; done')
    return args
  }

  /**
   * Provision (create if needed) and start the role's container.
   *
   * @param {{ roleId: string, dir: string }} ctx manager context
   * @returns {Promise<{ detail: string, running: boolean, changed: boolean }>} result
   */
  async function provision(ctx) {
    const cfg = config()
    const roleId = requireRoleId(ctx?.roleId)
    const previous = readState(ctx)
    const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, roleId)
    mkdirSync(ctx.dir, { recursive: true })
    await ensureImage(cfg)

    let state = await inspect(cfg, name)
    let changed = false
    if (state === null) {
      const created = await docker(cfg, createArgs(cfg, ctx, name), { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
      if (created.code !== 0) throw new DockerError(CODES.DOCKER, `docker create ${name} 失败：${commandFailure(created)}`)
      changed = true
      state = { status: 'created', image: cfg.image }
    }
    if (state.status !== 'running') {
      const started = await docker(cfg, ['start', name], { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
      if (started.code !== 0) throw new DockerError(CODES.DOCKER, `docker start ${name} 失败：${commandFailure(started)}`)
      changed = true
      state = { ...state, status: 'running' }
    }

    // `--workdir` must exist inside the container; with a bind mount it is
    // already there, but an image without the directory would otherwise make
    // every later exec fail with a confusing chdir error.
    const prepared = await docker(cfg, ['exec', name, 'mkdir', '-p', cfg.workdir], {
      timeoutMs: Math.min(cfg.execTimeoutMs, 15_000),
    })
    if (prepared.code !== 0) {
      throw new DockerError(CODES.DOCKER, `容器 ${name} 无法创建工作目录 ${cfg.workdir}：${commandFailure(prepared)}`)
    }

    const record = {
      backend: 'docker',
      roleId,
      name,
      image: state.image || cfg.image,
      memory: cfg.memory,
      cpus: cfg.cpus,
      disk: cfg.disk,
      network: cfg.network,
      workdir: cfg.workdir,
      host: cfg.host,
      provisionedAt: previous?.provisionedAt ?? new Date(now()).toISOString(),
      updatedAt: new Date(now()).toISOString(),
    }
    writeState(ctx, record)
    logger.info?.(`[agent-software-computer-docker] ${roleId} 就绪：${name}（${record.image}）`)
    return { detail: `Docker 容器 ${name}（running，镜像 ${record.image}）`, running: true, changed }
  }

  return {
    id: 'docker',

    available,

    async provision(ctx) {
      return await provision(ctx)
    },

    async start(ctx) {
      return await provision(ctx)
    },

    async stop(ctx) {
      const cfg = config()
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, requireRoleId(ctx?.roleId))
      const state = await inspect(cfg, name)
      if (state === null) return { detail: `Docker 容器 ${name} 不存在`, running: false, changed: false }
      if (state.status !== 'running') return { detail: `Docker 容器 ${name} 已停止`, running: false, changed: false }
      const stopped = await docker(cfg, ['stop', '--time', String(cfg.stopTimeoutSec), name], {
        timeoutMs: (cfg.stopTimeoutSec + 10) * 1_000,
      })
      if (stopped.code !== 0) throw new DockerError(CODES.DOCKER, `docker stop ${name} 失败：${commandFailure(stopped)}`)
      writeState(ctx, { ...previous, backend: 'docker', roleId: ctx.roleId, name, updatedAt: new Date(now()).toISOString() })
      return { detail: `Docker 容器 ${name} 已停止（文件保留在 ${cfg.workdir}）`, running: false, changed: true }
    },

    async status(ctx) {
      const cfg = config()
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, requireRoleId(ctx?.roleId))
      const state = await inspect(cfg, name)
      if (state === null) {
        return { ready: false, detail: `Docker 容器 ${name} 不存在（provision 后可用）` }
      }
      const running = state.status === 'running'
      return {
        ready: running,
        detail: running
          ? `Docker 容器 ${name}（running，镜像 ${state.image || cfg.image}）`
          : `Docker 容器 ${name}（${state.status}）`,
      }
    },

    async exec(ctx, command, limits = {}) {
      const cfg = config()
      const roleId = requireRoleId(ctx?.roleId)
      const text = typeof command === 'string' ? command : ''
      if (text.trim() === '') throw new DockerError(CODES.BAD_ARGS, 'command 不能为空')
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, roleId)

      let state = await inspect(cfg, name)
      if (state === null) {
        await provision(ctx)
      } else if (state.status !== 'running') {
        if (!cfg.autoStart) throw new DockerError(CODES.NOT_READY, `Docker 容器 ${name} 未运行（${state.status}）；先 start`)
        const started = await docker(cfg, ['start', name], { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
        if (started.code !== 0) throw new DockerError(CODES.DOCKER, `docker start ${name} 失败：${commandFailure(started)}`)
      }

      const result = await docker(cfg, ['exec', '--workdir', cfg.workdir, name, '/bin/sh', '-c', text], {
        timeoutMs: Number.isFinite(limits?.timeoutMs) && limits.timeoutMs > 0 ? limits.timeoutMs : cfg.execTimeoutMs,
        maxBytes: Number.isFinite(limits?.maxBytes) && limits.maxBytes > 0 ? limits.maxBytes : cfg.maxOutputBytes,
        signal: limits?.signal,
      })
      if (result.code === 124 && result.timedOut) {
        return { code: 124, stdout: result.stdout, stderr: result.stderr || `[timeout after ${limits?.timeoutMs ?? cfg.execTimeoutMs}ms]`, timedOut: true, ...(result.truncated ? { truncated: true } : {}) }
      }
      return {
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        ...(result.truncated ? { truncated: true } : {}),
      }
    },

    async logs(ctx, options = {}) {
      const cfg = config()
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, requireRoleId(ctx?.roleId))
      const state = await inspect(cfg, name)
      if (state === null) throw new DockerError(CODES.NOT_READY, `Docker 容器 ${name} 不存在`)
      const requested = Number(options?.tail)
      const tail = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_LOG_TAIL, Math.trunc(requested))) : DEFAULT_LOG_TAIL
      const result = await docker(cfg, ['logs', '--tail', String(tail), name], { maxBytes: cfg.maxOutputBytes })
      if (result.code !== 0) throw new DockerError(CODES.DOCKER, `docker logs ${name} 失败：${commandFailure(result)}`)
      const logs = [result.stdout, result.stderr].filter(part => part !== '').join('')
      return { logs, ...(result.truncated ? { truncated: true } : {}), detail: `Docker 容器 ${name} 最近 ${tail} 行日志` }
    },

    async destroy(ctx) {
      const cfg = config()
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, requireRoleId(ctx?.roleId))
      const result = await docker(cfg, ['rm', '-f', name], { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
      if (result.code !== 0 && !/no such (object|container)|not found|does not exist/i.test(`${result.stderr}\n${result.stdout}`)) {
        throw new DockerError(CODES.DOCKER, `docker rm -f ${name} 失败：${commandFailure(result)}`)
      }
      removeState(ctx)
      logger.info?.(`[agent-software-computer-docker] 已删除 ${ctx?.roleId} 的容器 ${name}`)
    },

    async copyIn(ctx, hostPath, remotePath) {
      const cfg = config()
      const roleId = requireRoleId(ctx?.roleId)
      const source = typeof hostPath === 'string' ? hostPath : ''
      if (source.trim() === '' || !path.isAbsolute(source)) {
        throw new DockerError(CODES.BAD_ARGS, `hostPath 必须是绝对路径：${JSON.stringify(hostPath)}`)
      }
      let stats
      try {
        stats = statSync(source)
      } catch (error) {
        throw new DockerError(CODES.BAD_ARGS, `源文件不存在：${source}`, { cause: error })
      }
      if (!stats.isFile()) throw new DockerError(CODES.BAD_ARGS, `源路径不是普通文件：${source}`)
      const destination = containerPath(cfg.workdir, remotePath)
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, roleId)
      const parent = path.posix.dirname(destination)
      const prepared = await docker(cfg, ['exec', name, 'mkdir', '-p', parent], { timeoutMs: Math.min(cfg.execTimeoutMs, 15_000) })
      if (prepared.code !== 0) throw new DockerError(CODES.DOCKER, `无法创建容器目录 ${parent}：${commandFailure(prepared)}`)
      const copied = await docker(cfg, ['cp', source, `${name}:${destination}`], { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
      if (copied.code !== 0) throw new DockerError(CODES.DOCKER, `docker cp 失败：${commandFailure(copied)}`)
    },

    async copyOut(ctx, remotePath, hostPath) {
      const cfg = config()
      const roleId = requireRoleId(ctx?.roleId)
      const source = containerPath(cfg.workdir, remotePath)
      const destination = typeof hostPath === 'string' ? hostPath : ''
      if (destination.trim() === '' || !path.isAbsolute(destination)) {
        throw new DockerError(CODES.BAD_ARGS, `hostPath 必须是绝对路径：${JSON.stringify(hostPath)}`)
      }
      const previous = readState(ctx)
      const name = typeof previous?.name === 'string' && previous.name !== '' ? previous.name : containerName(cfg, roleId)
      mkdirSync(path.dirname(destination), { recursive: true })
      const copied = await docker(cfg, ['cp', `${name}:${source}`, destination], { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
      if (copied.code !== 0) throw new DockerError(CODES.DOCKER, `docker cp 失败：${commandFailure(copied)}`)
      if (!existsSync(destination)) throw new DockerError(CODES.DOCKER, `docker cp 未生成目标文件：${destination}`)
    },

    /**
     * Small snapshot for panels and tests; not part of the manager contract.
     *
     * @param {{ dir: string }} ctx manager context
     * @returns {object} state snapshot
     */
    panel(ctx) {
      const cfg = config()
      return {
        ...(readState(ctx) ?? { backend: 'docker', name: containerName(cfg, requireRoleId(ctx?.roleId)) }),
        config: { image: cfg.image, memory: cfg.memory, cpus: cfg.cpus, disk: cfg.disk, network: cfg.network },
      }
    },
  }
}

export { setting }
