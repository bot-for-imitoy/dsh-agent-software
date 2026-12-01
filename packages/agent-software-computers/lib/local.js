/**
 * local.js — the always-available `local` backend.
 *
 * Commands run with `/bin/sh -c` inside a bubblewrap sandbox (see
 * `sandbox.js`) whose cwd `/work` is the role directory
 * `<root>/roles/<roleId>/computer`, with a wall-clock timeout, a per-stream
 * byte cap, and a cleared environment whose `HOME` is a fresh per-run 0700
 * directory (tools never write into the Host home). `local.isolation` selects
 * `bwrap` (default; a failed probe downgrades to a bare run with a loud
 * per-exec warning) or the explicitly unsafe `none`. A timeout
 * kills the whole process group with `SIGKILL` and reports exit code 124, the
 * conventional timeout code; the child is spawned `detached` precisely so that
 * group kill reaches grandchildren (`sh -c 'sleep 2 & echo hi'`).
 *
 * @module agent-software-computers/local
 */
import { spawn as nodeSpawn } from 'node:child_process'
import {
  copyFileSync, existsSync, mkdirSync, statSync,
} from 'node:fs'
import path from 'node:path'
import { CODES, ComputerError, messageOf } from './errors.js'
import { wrapCommand } from './sandbox.js'

/**
 * Resolve a container-relative path and refuse to leave the role directory.
 *
 * @param {string} dir role computer directory
 * @param {unknown} relative user-supplied path
 * @returns {string} absolute path inside `dir`
 * @throws {ComputerError} `E_PATH` when the path escapes
 */
export function safeJoin(dir, relative) {
  const text = typeof relative === 'string' ? relative : ''
  if (text.trim() === '' || text.includes('\0')) {
    throw new ComputerError(CODES.PATH, `路径不能为空：${JSON.stringify(relative)}`)
  }
  const resolved = path.resolve(dir, text)
  const rel = path.relative(dir, resolved)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ComputerError(CODES.PATH, `路径越界（必须位于角色电脑目录内）：${JSON.stringify(text)}`)
  }
  return resolved
}

/**
 * Kill a spawned child and every process it left behind.
 *
 * The child is spawned `detached`, so it leads a fresh process group whose id
 * equals `child.pid`; signalling the negative pid reaches grandchildren that
 * the direct child would otherwise orphan. `child.kill` stays the fallback
 * for the cases where the group is already gone or the signal is refused
 * (`ESRCH`/`EPERM`), and it is the only option when `pid` is unset.
 *
 * @param {import('node:child_process').ChildProcess} child spawned child
 * @param {'SIGKILL' | 'SIGTERM'} signal signal to send
 * @param {{ warn?: Function }} [logger] logger for a refused group kill
 * @returns {void}
 */
export function killTree(child, signal = 'SIGKILL', logger) {
  const pid = child?.pid
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal)
      return
    } catch (error) {
      const code = /** @type {any} */ (error)?.code
      // `ESRCH` means the group is already gone, which is the desired end
      // state; anything else is worth a warning before the fallback.
      if (code !== 'ESRCH') {
        logger?.warn?.(`[agent-software-computers] 终止进程组 ${pid} 失败：${messageOf(error)}`)
      }
    }
  }
  try {
    child?.kill?.(signal)
  } catch (error) {
    logger?.warn?.(`[agent-software-computers] 终止子进程失败：${messageOf(error)}`)
  }
}

/**
 * Create the local backend.
 *
 * @param {object} options backend options
 * @param {() => number} [options.now] clock source (tests)
 * @param {typeof nodeSpawn} [options.spawn] process spawner (tests)
 * @param {() => Record<string, any>} [options.getSettings] live plugin config
 * @param {() => { ok: boolean, detail?: string, stderr?: string }} [options.probe] bwrap probe (tests)
 * @param {{ info: Function, warn: Function, error: Function }} [options.logger] logger
 * @returns {object} backend implementation
 */
export function createLocalBackend(options = {}) {
  const spawn = options.spawn ?? nodeSpawn
  const logger = options.logger ?? console
  const getSettings = options.getSettings ?? (() => ({}))

  /**
   * Read the `local` config block.
   *
   * @returns {Record<string, any>} local settings
   */
  const localSettings = () => {
    const settings = getSettings() ?? {}
    const local = settings.local
    return local !== null && typeof local === 'object' && !Array.isArray(local) ? local : {}
  }

  /**
   * Effective isolation mode; anything other than an explicit `none` means bwrap.
   *
   * @returns {'bwrap' | 'none'} mode
   */
  const isolation = () => (localSettings().isolation === 'none' ? 'none' : 'bwrap')

  /**
   * Resolve one role directory from the manager-supplied context.
   *
   * @param {{ dir: string }} ctx backend context
   * @returns {string} directory
   */
  const dirOf = ctx => {
    if (typeof ctx?.dir !== 'string' || ctx.dir === '') {
      throw new ComputerError(CODES.NO_STORE, 'local 后端缺少角色目录：agentSoftwareStore 不可用')
    }
    return ctx.dir
  }

  return {
    id: 'local',

    /**
     * Local execution is available whenever the data store gave us a root.
     *
     * @returns {{ available: boolean, detail: string }} availability
     */
    available() {
      return isolation() === 'none'
        ? { available: true, detail: '本机 /bin/sh（isolation=none，未沙箱执行）' }
        : { available: true, detail: 'bwrap 沙箱内的 /bin/sh，角色目录挂载为 /work' }
    },

    /**
     * Create the role computer directory.
     *
     * @param {{ roleId: string, dir: string }} ctx backend context
     * @returns {Promise<{ detail: string, unsandboxed?: boolean }>} provision result
     */
    async provision(ctx) {
      const dir = dirOf(ctx)
      const unsandboxed = isolation() === 'none'
      try {
        mkdirSync(dir, { recursive: true })
      } catch (error) {
        throw new ComputerError(CODES.STORE, `无法创建角色电脑目录 ${dir}：${messageOf(error)}`, { cause: error })
      }
      return {
        detail: `本地目录 ${dir}${unsandboxed ? '（未沙箱执行）' : '（bwrap 沙箱）'}`,
        ...(unsandboxed ? { unsandboxed: true } : {}),
      }
    },

    /**
     * Whether the role directory exists.
     *
     * @param {{ roleId: string, dir: string }} ctx backend context
     * @returns {Promise<{ ready: boolean, detail: string, unsandboxed?: boolean }>} status
     */
    async status(ctx) {
      const dir = dirOf(ctx)
      const ready = existsSync(dir)
      const unsandboxed = isolation() === 'none'
      return {
        ready,
        detail: ready
          ? `本地目录 ${dir}${unsandboxed ? '（未沙箱执行）' : '（bwrap 沙箱）'}`
          : `目录不存在：${dir}`,
        ...(unsandboxed ? { unsandboxed: true } : {}),
      }
    },

    /**
     * `local` keeps the role's files; destroy only drops the instance record.
     *
     * @param {{ roleId: string, dir: string }} ctx backend context
     * @returns {Promise<void>} resolves after the instance is gone
     */
    async destroy(ctx) {
      const dir = dirOf(ctx)
      logger.info?.(`[agent-software-computers] local destroy ${ctx.roleId}：文件保留在 ${dir}`)
    },

    /**
     * Run one shell command in the role directory.
     *
     * @param {{ roleId: string, dir: string, store?: any }} ctx backend context
     * @param {string} command shell command
     * @param {{ timeoutMs: number, maxBytes: number, signal?: AbortSignal }} limits execution limits
     * @returns {Promise<{ code: number, stdout: string, stderr: string, timedOut?: boolean, truncated?: boolean, unsandboxed?: boolean }>} result
     */
    async exec(ctx, command, limits) {
      const dir = dirOf(ctx)
      try {
        mkdirSync(dir, { recursive: true })
      } catch (error) {
        throw new ComputerError(CODES.STORE, `无法创建角色电脑目录 ${dir}：${messageOf(error)}`, { cause: error })
      }
      const timeoutMs = Number.isFinite(limits?.timeoutMs) && limits.timeoutMs > 0 ? limits.timeoutMs : 30_000
      const maxBytes = Number.isFinite(limits?.maxBytes) && limits.maxBytes > 0 ? limits.maxBytes : 65_536

      const local = localSettings()
      const stateDir = typeof ctx?.store?.root === 'string' && ctx.store.root !== ''
        ? ctx.store.root
        : path.resolve(dir, '..', '..', '..')
      let plan
      try {
        plan = wrapCommand(command, {
          isolation: isolation(),
          workdir: dir,
          stateDir,
          network: local.network !== false,
          etcMode: local.etc === 'bind' ? 'bind' : 'tmpfs',
          envPassthrough: local.envPassthrough,
          logger,
          probe: options.probe,
        })
      } catch (error) {
        throw error instanceof ComputerError
          ? error
          : new ComputerError(CODES.SANDBOX, `无法准备沙箱执行环境：${messageOf(error)}`, { cause: error })
      }

      return await new Promise((resolve, reject) => {
        let child
        try {
          child = spawn(plan.command, plan.args, {
            cwd: plan.cwd,
            env: plan.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            // A new process group makes `child.pid` the group leader, so a
            // timeout can kill the whole tree (`killGroup`) instead of only
            // the direct child. Without this, `sh -c 'sleep 2 & echo hi'`
            // leaves `sleep 2` running after the child is reaped.
            detached: true,
          })
        } catch (error) {
          plan.cleanup?.()
          reject(new ComputerError(CODES.SPAWN, `无法启动 ${plan.command}：${messageOf(error)}`, { cause: error }))
          return
        }

        let settled = false
        let timedOut = false
        let truncated = false
        const out = []
        const err = []
        let outBytes = 0
        let errBytes = 0

        /**
         * Append one chunk under the byte cap and keep draining past it.
         *
         * @param {Buffer} chunk data
         * @param {Buffer[]} target collected chunks
         * @param {'out'|'err'} which stream
         * @returns {void}
         */
        const collect = (chunk, target, which) => {
          const used = which === 'out' ? outBytes : errBytes
          if (used >= maxBytes) {
            truncated = true
            return
          }
          const room = maxBytes - used
          const slice = chunk.length <= room ? chunk : chunk.subarray(0, room)
          if (slice.length < chunk.length) truncated = true
          target.push(slice)
          if (which === 'out') outBytes += slice.length
          else errBytes += slice.length
        }

        child.stdout?.on('data', chunk => collect(Buffer.from(chunk), out, 'out'))
        child.stderr?.on('data', chunk => collect(Buffer.from(chunk), err, 'err'))

        const timer = setTimeout(() => {
          timedOut = true
          killTree(child, 'SIGKILL', logger)
        }, timeoutMs)
        timer.unref?.()

        const abort = () => {
          killTree(child, 'SIGKILL', logger)
        }
        limits?.signal?.addEventListener?.('abort', abort, { once: true })

        const finish = () => {
          limits?.signal?.removeEventListener?.('abort', abort)
          plan.cleanup?.()
        }

        child.on('error', error => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          finish()
          reject(new ComputerError(CODES.SPAWN, `执行命令失败：${messageOf(error)}`, { cause: error }))
        })

        child.on('close', (code, signal) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          finish()
          const exitCode = typeof code === 'number' ? code : timedOut ? 124 : 1
          resolve({
            code: timedOut ? 124 : exitCode,
            stdout: Buffer.concat(out).toString('utf8'),
            stderr: timedOut && Buffer.concat(err).length === 0
              ? `[timeout after ${timeoutMs}ms; signal=${signal ?? 'SIGKILL'}]`
              : Buffer.concat(err).toString('utf8'),
            ...(timedOut ? { timedOut: true } : {}),
            ...(truncated ? { truncated: true } : {}),
            ...(plan.unsandboxed === true ? { unsandboxed: true } : {}),
          })
        })
      })
    },

    /**
     * Copy a Host file into the role directory.
     *
     * @param {{ roleId: string, dir: string }} ctx backend context
     * @param {string} hostPath source on the Host
     * @param {string} remotePath destination inside the role directory
     * @returns {Promise<void>} resolves after the copy
     */
    async copyIn(ctx, hostPath, remotePath) {
      const dir = dirOf(ctx)
      const source = typeof hostPath === 'string' ? hostPath : ''
      if (source.trim() === '' || !path.isAbsolute(source)) {
        throw new ComputerError(CODES.BAD_ARGS, `hostPath 必须是绝对路径：${JSON.stringify(hostPath)}`)
      }
      let stats
      try {
        stats = statSync(source)
      } catch (error) {
        throw new ComputerError(CODES.BAD_ARGS, `源文件不存在：${source}`, { cause: error })
      }
      if (!stats.isFile()) throw new ComputerError(CODES.BAD_ARGS, `源路径不是普通文件：${source}`)
      const destination = safeJoin(dir, remotePath)
      try {
        mkdirSync(path.dirname(destination), { recursive: true })
        copyFileSync(source, destination)
      } catch (error) {
        throw new ComputerError(CODES.STORE, `复制到角色电脑失败：${messageOf(error)}`, { cause: error })
      }
    },

    /**
     * Copy a file out of the role directory.
     *
     * @param {{ roleId: string, dir: string }} ctx backend context
     * @param {string} remotePath source inside the role directory
     * @param {string} hostPath destination on the Host
     * @returns {Promise<void>} resolves after the copy
     */
    async copyOut(ctx, remotePath, hostPath) {
      const dir = dirOf(ctx)
      const source = safeJoin(dir, remotePath)
      const destination = typeof hostPath === 'string' ? hostPath : ''
      if (destination.trim() === '' || !path.isAbsolute(destination)) {
        throw new ComputerError(CODES.BAD_ARGS, `hostPath 必须是绝对路径：${JSON.stringify(hostPath)}`)
      }
      try {
        if (!statSync(source).isFile()) throw new ComputerError(CODES.BAD_ARGS, `remotePath 不是普通文件：${remotePath}`)
        mkdirSync(path.dirname(destination), { recursive: true })
        copyFileSync(source, destination)
      } catch (error) {
        if (error instanceof ComputerError) throw error
        throw new ComputerError(CODES.STORE, `从角色电脑复制失败：${messageOf(error)}`, { cause: error })
      }
    },
  }
}
