/**
 * sessionlog.js — read one employee's existing DSH session log (`session.v4`
 * JSONL, usually zstd-compressed) into plain events, with a small cache.
 *
 * The session log is DSH's source of truth for what the employee actually did
 * (dialogue, reasoning, tool calls). This module only reads it; it never
 * writes session state. The Host prefers the live session's `snapshotEvents()`
 * and uses this reader when the session is not live in the process.
 *
 * Reads are cached per file identity (path + size + mtime), so paging through
 * a long stream decompresses once. A truncated or unreadable tail degrades to
 * whatever parsed plus an `error` note — never a crash.
 *
 * @module agent-software-session-ui/sessionlog
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

/** File name pattern of a session log, newest format first. */
const LOG_PATTERN = /^session\.(v\d+)\.jsonl(\.zstd)?$/

/**
 * Parse session log JSONL text into event objects.
 *
 * Lines that do not parse are skipped (counted in `skipped`), so one corrupt
 * line cannot blank the whole page.
 *
 * @param {string} text decompressed JSONL text
 * @returns {{ events: object[], skipped: number }} parsed events
 */
export function parseLogText(text) {
  const events = []
  let skipped = 0
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      events.push(JSON.parse(trimmed))
    } catch {
      skipped += 1
    }
  }
  return { events, skipped }
}

/**
 * Find the log file for one session id anywhere under `<dshHome>/sessions`.
 *
 * DSH groups sessions by a workspace slug; the plugin does not re-derive the
 * slug and instead searches the one level that owns session directories.
 *
 * @param {string} dshHome DSH home directory
 * @param {string} sessionId session id
 * @param {{ readdir?: Function, stat?: Function }} [fsApi] filesystem seams for tests
 * @returns {string|null} absolute log path or null when none exists
 */
export function findLogFile(dshHome, sessionId, fsApi = {}) {
  const readdir = fsApi.readdir ?? readdirSync
  const stat = fsApi.stat ?? statSync
  if (typeof dshHome !== 'string' || dshHome === '' || typeof sessionId !== 'string' || sessionId === '') return null
  const sessionsRoot = path.join(dshHome, 'sessions')
  let groups
  try {
    groups = readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return null
  }
  for (const group of groups) {
    if (!group.isDirectory?.()) continue
    const sessionDir = path.join(sessionsRoot, group.name, sessionId)
    let files
    try {
      files = readdir(sessionDir)
    } catch {
      continue
    }
    const candidates = files.filter(name => LOG_PATTERN.test(name)).sort()
    for (const name of candidates) {
      const file = path.join(sessionDir, name)
      try {
        if (stat(file).isFile()) return file
      } catch {
        // A file that vanished between readdir and stat is simply not a candidate.
      }
    }
  }
  return null
}

/**
 * List every session id (directory name) under `<dshHome>/sessions`.
 *
 * DSH groups sessions by a workspace slug; this scans each group's session
 * directories and returns their names (the session ids). Role-hire sessions use
 * a bare `<uuid>` directory name while task/test sessions use `session-<uuid>`;
 * callers can filter on that convention.
 *
 * @param {string} dshHome DSH home directory
 * @param {{ readdir?: Function, stat?: Function }} [fsApi] filesystem seams for tests
 * @returns {string[]} session ids
 */
export function listSessionIds(dshHome, fsApi = {}) {
  const readdir = fsApi.readdir ?? readdirSync
  if (typeof dshHome !== 'string' || dshHome === '') return []
  const sessionsRoot = path.join(dshHome, 'sessions')
  let groups
  try {
    groups = readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const ids = []
  for (const group of groups) {
    if (!group.isDirectory?.()) continue
    let entries
    try {
      entries = readdir(path.join(sessionsRoot, group.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory?.()) continue
      ids.push(entry.name)
    }
  }
  return ids
}

/**
 * Create a session-log reader with an identity-keyed cache.
 *
 * @param {object} [options] reader options
 * @param {() => string} [options.dshHome] DSH home resolver
 * @param {{ readdir?: Function, stat?: Function, readFile?: Function, zstd?: Function }} [options.fsApi] filesystem seams for tests
 * @returns {{ read: (sessionId: string) => { events: object[], file: string|null, source: string, error: string|null, skipped: number } }} reader
 */
export function createLogReader(options = {}) {
  const dshHome = options.dshHome ?? (() => process.env.DSH_HOME ?? path.join(process.env.HOME ?? '', '.dsh'))
  const fsApi = options.fsApi ?? {}
  const readFile = fsApi.readFile ?? readFileSync
  const stat = fsApi.stat ?? statSync
  const zstd = fsApi.zstd ?? zstdDecompressSync
  const cache = new Map()

  return {
    /**
     * List every session id discoverable under the DSH home.
     *
     * @returns {string[]} session ids
     */
    listIds() {
      return listSessionIds(dshHome(), fsApi)
    },
    /**
     * Read one session's log events.
     *
     * @param {string} sessionId session id
     * @returns {{ events: object[], file: string|null, source: string, error: string|null, skipped: number }} read result
     */
    read(sessionId) {
      const file = findLogFile(dshHome(), sessionId, fsApi)
      if (file === null) {
        return { events: [], file: null, source: 'none', error: null, skipped: 0 }
      }
      let identity = ''
      try {
        const info = stat(file)
        identity = `${info.size}:${info.mtimeMs}`
      } catch {
        identity = 'gone'
      }
      const cached = cache.get(file)
      if (cached !== undefined && cached.identity === identity) return cached.result
      let result
      try {
        const raw = readFile(file)
        const isZstd = file.endsWith('.zstd')
        const text = isZstd ? zstd(raw).toString('utf8') : raw.toString('utf8')
        const { events, skipped } = parseLogText(text)
        result = { events, file, source: 'file', error: null, skipped }
      } catch (error) {
        result = { events: [], file, source: 'file', error: String(error?.message ?? error), skipped: 0 }
      }
      cache.set(file, { identity, result })
      while (cache.size > 16) cache.delete(cache.keys().next().value)
      return result
    },
  }
}
