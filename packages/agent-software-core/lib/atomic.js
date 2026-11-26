/**
 * atomic.js — crash-safe file primitives.
 *
 * A JSON write goes to a temporary file in the same directory, is fsynced,
 * renamed over the target, and the directory is fsynced so the rename survives
 * power loss. A reader that meets invalid JSON renames the file to
 * `<name>.corrupt-<timestamp>` before throwing, so the broken bytes are never
 * silently discarded.
 *
 * @module agent-software-core/atomic
 */
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { AgentSoftwareError, CODES, messageOf } from './errors.js'

/** Directory fsync errors that only mean "this filesystem cannot do that". */
const IGNORED_FSYNC_CODES = new Set(['EINVAL', 'EBADF', 'EPERM', 'ENOTSUP', 'EISDIR'])

/**
 * fsync one directory so a rename in it is durable.
 *
 * @param {string} dir absolute directory
 * @returns {void}
 */
export function fsyncDirectory(dir) {
  let fd
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } catch (error) {
    if (!IGNORED_FSYNC_CODES.has(String(error?.code))) throw error
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

/**
 * Atomically replace one file.
 *
 * @param {string} target absolute path
 * @param {string | Buffer} data new contents
 * @param {{ mode?: number }} [options] file mode, defaults to 0o600
 * @returns {void}
 * @throws {AgentSoftwareError} when the temporary file cannot be written
 */
export function atomicWriteFile(target, data, options = {}) {
  const dir = path.dirname(target)
  mkdirSync(dir, { recursive: true })
  const temp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`)
  let fd
  try {
    fd = openSync(temp, 'wx', options.mode ?? 0o600)
    writeSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, target)
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
    try { unlinkSync(temp) } catch {}
    throw new AgentSoftwareError(CODES.IO, `原子写入失败：${target}：${messageOf(error)}`, { cause: error })
  }
  fsyncDirectory(dir)
}

/**
 * Read and parse one JSON file.
 *
 * @param {string} file absolute path
 * @returns {{ exists: false } | { exists: true, value: unknown }} parse result
 * @throws {AgentSoftwareError} `E_CORRUPT_JSON` after backing the file up
 */
export function readJsonFile(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false }
    throw new AgentSoftwareError(CODES.IO, `读取失败：${file}：${messageOf(error)}`, { cause: error })
  }
  try {
    return { exists: true, value: JSON.parse(text) }
  } catch (parseError) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backup = `${file}.corrupt-${stamp}`
    try {
      renameSync(file, backup)
    } catch (renameError) {
      throw new AgentSoftwareError(
        CODES.CORRUPT_JSON,
        `${file} 不是合法 JSON（${messageOf(parseError)}），且无法备份为 ${backup}：${messageOf(renameError)}`,
        { cause: parseError },
      )
    }
    throw new AgentSoftwareError(
      CODES.CORRUPT_JSON,
      `${file} 不是合法 JSON（${messageOf(parseError)}）；原文件已备份为 ${backup}。`,
      { cause: parseError, details: { file, backup } },
    )
  }
}
