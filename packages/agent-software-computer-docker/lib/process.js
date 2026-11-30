/**
 * process.js — run one argv command without a shell, with a wall-clock timeout
 * and per-stream byte caps.
 *
 * Commands are always passed as an argument vector (never interpolated into a
 * shell string). The only shell that ever sees a role command is the one
 * *inside* the container (`/bin/sh -c`), which is the intended execution
 * boundary for the Docker backend.
 *
 * @module agent-software-computer-docker/process
 */
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from 'node:child_process'

/** Byte length of a string or buffer. */
const sizeOf = value => (typeof value === 'string' ? Buffer.byteLength(value) : value.length)

/**
 * Run one command asynchronously.
 *
 * @param {string[]} argv executable and arguments
 * @param {object} [options] execution options
 * @param {string} [options.input] stdin text
 * @param {number} [options.timeoutMs] timeout in milliseconds
 * @param {number} [options.maxBytes] per-stream byte cap
 * @param {string} [options.cwd] working directory on the Host
 * @param {Record<string, string>} [options.env] environment
 * @param {AbortSignal} [options.signal] cancellation
 * @param {typeof nodeSpawn} [options.spawn] spawner (tests)
 * @returns {Promise<{ code: number, stdout: string, stderr: string, timedOut?: boolean, truncated?: boolean }>} result
 */
export function runProcess(argv, options = {}) {
  const spawn = options.spawn ?? nodeSpawn
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30_000
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 65_536
  const command = Array.isArray(argv) ? argv.map(String) : []

  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command[0], command.slice(1), {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(Object.assign(new Error(`无法启动 ${command[0] ?? '命令'}：${error?.message ?? error}`), { code: 'E_SPAWN', cause: error }))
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
     * Keep one chunk under the cap, continue draining the stream afterwards.
     *
     * @param {Buffer} chunk data
     * @param {Buffer[]} target collected chunks
     * @param {'out' | 'err'} which stream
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

    if (options.input !== undefined && child.stdin !== null && child.stdin !== undefined) {
      try {
        child.stdin.end(String(options.input))
      } catch {}
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {}
    }, timeoutMs)
    timer.unref?.()

    const abort = () => {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
    options.signal?.addEventListener?.('abort', abort, { once: true })

    const finish = () => {
      options.signal?.removeEventListener?.('abort', abort)
    }

    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      finish()
      reject(Object.assign(new Error(`执行 ${command[0] ?? '命令'} 失败：${error?.message ?? error}`), { code: 'E_SPAWN', cause: error }))
    })

    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      finish()
      resolve({
        code: timedOut ? 124 : typeof code === 'number' ? code : 1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        ...(timedOut ? { timedOut: true } : {}),
        ...(truncated ? { truncated: true } : {}),
      })
    })
  })
}

/**
 * Run one command synchronously; used by availability probes only.
 *
 * @param {string[]} argv executable and arguments
 * @param {object} [options] execution options
 * @param {number} [options.timeoutMs] timeout in milliseconds
 * @param {string} [options.input] stdin text
 * @param {Record<string, string>} [options.env] environment
 * @param {typeof nodeSpawnSync} [options.spawnSync] spawner (tests)
 * @returns {{ code: number | null, stdout: string, stderr: string, error?: Error }} result
 */
export function runProcessSync(argv, options = {}) {
  const spawnSync = options.spawnSync ?? nodeSpawnSync
  const command = Array.isArray(argv) ? argv.map(String) : []
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 3_000
  let result
  try {
    result = spawnSync(command[0], command.slice(1), {
      encoding: 'utf8',
      input: options.input,
      timeout: timeoutMs,
      env: options.env ?? process.env,
      maxBuffer: 8 * 1024 * 1024,
    })
  } catch (error) {
    return { code: null, stdout: '', stderr: '', error }
  }
  if (result.error !== undefined && result.error !== null) {
    return { code: null, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? ''), error: result.error }
  }
  return {
    code: typeof result.status === 'number' ? result.status : 1,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  }
}

/**
 * Trim one output stream to a byte cap (used for combined logs).
 *
 * @param {string} text text
 * @param {number} maxBytes cap
 * @returns {{ text: string, truncated: boolean }} trimmed text
 */
export function trimBytes(text, maxBytes) {
  const value = String(text ?? '')
  if (sizeOf(value) <= maxBytes) return { text: value, truncated: false }
  return { text: Buffer.from(value).subarray(0, maxBytes).toString('utf8'), truncated: true }
}
