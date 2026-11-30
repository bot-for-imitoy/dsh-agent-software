/**
 * logtail.js — the developer page's read-only log view.
 *
 * DSH writes one `startup-<timestamp>-<uuid>.log` per boot under
 * `$DSH_HOME/logs`. The panel tails the newest one, bounded to the last 64 KiB,
 * and redacts credential-shaped text before it crosses to the browser. The
 * redaction is deliberately mechanical: it removes values after common secret
 * keys, bearer tokens, `sk-…` keys, and `token=` query parameters. It is a
 * guard rail, not a guarantee that arbitrary log text is safe — the whole view
 * is developer-mode only.
 *
 * @module agent-software-panel/logtail
 */
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Maximum bytes read from the log tail. */
export const TAIL_BYTES = 65_536

/** Maximum lines returned. */
export const TAIL_LINES = 200

/** Secret-shaped patterns removed from every line, in order. */
export const REDACTIONS = Object.freeze([
  [/(\bauthorization\b\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***'],
  [/(\bauthorization\b\s*[:=]\s*)[A-Za-z0-9._~+/=-]+/gi, '$1***'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***'],
  [/(\b(?:password|passwd|secret|token|api[_-]?key|apikey)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi, '$1***'],
  [/\bsk-[A-Za-z0-9._-]{6,}/g, 'sk-***'],
  [/([?&]token=)[A-Za-z0-9._~-]+/gi, '$1***'],
  [/("(?:password|secret|token|apiKey)"\s*:\s*)"[^"]*"/gi, '$1"***"'],
])

/**
 * Redact credential-shaped fragments from one line.
 *
 * @param {string} line raw line
 * @returns {string} redacted line
 */
export function redactLine(line) {
  let text = String(line ?? '')
  for (const [pattern, replacement] of REDACTIONS) text = text.replace(pattern, replacement)
  return text
}

/**
 * Resolve the DSH home directory the same way the Host does.
 *
 * @param {NodeJS.ProcessEnv} [env] environment
 * @param {string} [home] user home override (tests)
 * @returns {string} absolute DSH home
 */
export function dshHome(env = process.env, home = os.homedir()) {
  const configured = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return configured === '' ? path.join(home, '.dsh') : path.resolve(configured)
}

/**
 * Find the newest startup log.
 *
 * @param {string} dir logs directory
 * @returns {string|undefined} absolute path
 */
export function newestLog(dir) {
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return undefined
  }
  const candidates = names
    .filter(name => name.endsWith('.log'))
    .map(name => path.join(dir, name))
    .filter(file => {
      try {
        return statSync(file).isFile()
      } catch {
        return false
      }
    })
  candidates.sort((left, right) => {
    try {
      return statSync(right).mtimeMs - statSync(left).mtimeMs
    } catch {
      return 0
    }
  })
  return candidates[0]
}

/**
 * Read the tail of one file as UTF-8 text.
 *
 * @param {string} file absolute path
 * @param {number} [bytes] byte budget
 * @returns {{ text: string, truncated: boolean }} tail
 */
export function readTail(file, bytes = TAIL_BYTES) {
  const size = statSync(file).size
  const length = Math.min(size, bytes)
  const start = Math.max(0, size - length)
  const buffer = Buffer.allocUnsafe(length)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buffer, 0, length, start)
  } finally {
    closeSync(fd)
  }
  let text = buffer.toString('utf8')
  if (start > 0) {
    const newline = text.indexOf('\n')
    if (newline >= 0) text = text.slice(newline + 1)
  }
  return { text, truncated: start > 0 }
}

/**
 * Build the developer page's log view.
 *
 * @param {{ home?: string, env?: NodeJS.ProcessEnv, bytes?: number, lines?: number }} [options] overrides
 * @returns {{ available: boolean, file?: string, lines: string[], truncated: boolean, redacted: true, note?: string }} view
 */
export function logTailView(options = {}) {
  const home = options.home ?? dshHome(options.env ?? process.env)
  const dir = path.join(home, 'logs')
  if (!existsSync(dir)) {
    return { available: false, lines: [], truncated: false, redacted: true, note: `没有日志目录：${dir}` }
  }
  const file = newestLog(dir)
  if (file === undefined) {
    return { available: false, lines: [], truncated: false, redacted: true, note: `日志目录为空：${dir}` }
  }
  try {
    const { text, truncated } = readTail(file, options.bytes ?? TAIL_BYTES)
    const all = text.split('\n').filter(line => line !== '')
    const limit = options.lines ?? TAIL_LINES
    const lines = all.slice(-limit).map(redactLine)
    return { available: true, file, lines, truncated, redacted: true }
  } catch (error) {
    return {
      available: false, file, lines: [], truncated: false, redacted: true,
      note: `读取日志失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
