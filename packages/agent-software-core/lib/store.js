/**
 * store.js — the `agentSoftwareStore` implementation.
 *
 * Everything a plugin needs to touch the company's data directory goes through
 * this service: safe path joining, JSON and JSONL IO, the journal, company
 * state, the template library, and export. Two invariants matter:
 *
 * 1. A relative path may never escape the data root (`..`, absolute paths, and
 *    NUL bytes are rejected) — role ids and note names arrive from models.
 * 2. JSON writes are atomic and reads of broken JSON preserve the bytes as
 *    `<file>.corrupt-<ts>` before throwing, so a crash or a bad hand edit is
 *    diagnosable rather than silent.
 *
 * @module agent-software-core/store
 */
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeSync,
} from 'node:fs'
import path from 'node:path'
import { atomicWriteFile, readJsonFile } from './atomic.js'
import { createArchive } from './tar.js'
import { AgentSoftwareError, CODES, messageOf } from './errors.js'

/** Role ids become directory and journal names; keep them to one safe segment. */
export const ROLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Directories `ensureLayout()` creates under the root. */
export const LAYOUT_DIRECTORIES = ['roles', 'journals', 'events']

/**
 * Default company state written on first use.
 *
 * There is deliberately **no** `dayIndex` here: the virtual day is owned by
 * `clock.json` and `companyState()` derives it on every read. The first trial
 * kept a second counter in `company.json` and it promptly drifted (company said
 * day 0 while the clock was on day 2), so the duplicate field is gone rather
 * than merely kept in sync.
 */
export const DEFAULT_COMPANY_STATE = {
  name: 'AgentSoftware',
  currency: 'USD',
  notes: [],
}

/**
 * Derive the virtual calendar fields from `clock.json`.
 *
 * `clock.json` is the single source of truth for the virtual day. When the clock
 * has never run (no file yet) the derived day is `null` and callers must show a
 * placeholder instead of inventing "day 0".
 *
 * @param {{ createdAt?: unknown }} company merged company state
 * @returns {{ day: number | null, dayDate: string | null, ageDays: number | null }} derived fields
 */
export function deriveCalendar(company, clockDoc) {
  const day = Number.isInteger(clockDoc?.dayIndex) ? clockDoc.dayIndex : null
  const dayDate = typeof clockDoc?.date === 'string' && clockDoc.date !== '' ? clockDoc.date : null
  const createdAt = typeof company?.createdAt === 'string' ? company.createdAt : null
  let ageDays = null
  if (createdAt !== null && dayDate !== null) {
    const started = Date.parse(createdAt.slice(0, 10))
    const today = Date.parse(dayDate)
    if (Number.isFinite(started) && Number.isFinite(today)) {
      ageDays = Math.max(0, Math.round((today - started) / 86_400_000))
    }
  }
  return { day, dayDate, ageDays }
}

/**
 * Local (server time zone) calendar stamp for journals when no clock runs.
 *
 * @param {Date} [at] instant
 * @returns {{ date: string, time: string }} `YYYY-MM-DD` and `HH:mm`
 */
export function localStamp(at = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  return {
    date: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`,
    time: `${pad(at.getHours())}:${pad(at.getMinutes())}`,
  }
}

/**
 * Collapse a journal body into a single-line excerpt.
 *
 * @param {string} body journal body
 * @param {number} [maxChars] excerpt length cap
 * @returns {string} excerpt
 */
export function journalExcerpt(body, maxChars = 240) {
  const flat = String(body ?? '').replace(/\s+/g, ' ').trim()
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 240
  if ([...flat].length <= limit) return flat
  return `${[...flat].slice(0, limit).join('').trimEnd()}…`
}

/**
 * Parse one journal Markdown file into entry sections.
 *
 * The writer (`store.journal`) emits `## HH:MM title` sections with an optional
 * `标签：a, b` line and the body; hand-edited files are tolerated. The full body
 * stays on the Host: the panel receives an excerpt.
 *
 * @param {string} text journal file contents
 * @param {{ date?: string, roleId?: string, excerptChars?: number }} [meta] file metadata
 * @returns {Array<{ date: string, time: string, title: string, tags: string[], excerpt: string, chars: number }>} entries
 */
export function parseJournalText(text, meta = {}) {
  const date = typeof meta.date === 'string' ? meta.date : ''
  const excerptChars = Number.isInteger(meta.excerptChars) && meta.excerptChars > 0 ? meta.excerptChars : 240
  const entries = []
  let current = null
  const push = () => {
    if (current === null) return
    const body = current.body.join('\n').trim()
    entries.push({
      date,
      time: current.time,
      title: current.title,
      tags: current.tags,
      excerpt: journalExcerpt(body, excerptChars),
      chars: body.length,
    })
    current = null
  }
  for (const line of String(text ?? '').split(/\r?\n/)) {
    // `HH:mm` is what the clock writes; `HH:mm:ss` is accepted too, so a clock
    // that reports seconds (or a hand-written journal) still parses as one entry
    // instead of leaking ":59" into the title.
    const heading = /^##[ \t]+([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?)[ \t]*(.*)$/.exec(line)
    if (heading !== null) {
      push()
      const stamp = heading[1]
      const time = stamp.length === 4 ? `0${stamp}` : stamp
      current = { time, title: heading[2].trim(), tags: [], body: [] }
      continue
    }
    if (current === null) continue
    const tagLine = /^(?:标签|Tags)[：:][ \t]*(.*)$/.exec(line)
    if (tagLine !== null && current.body.every(part => part.trim() === '')) {
      current.tags = tagLine[1].split(',').map(tag => tag.trim()).filter(tag => tag !== '')
      continue
    }
    current.body.push(line)
  }
  push()
  return entries
}

/**
 * Normalize one relative path into safe segments.
 *
 * @param {unknown} rel relative path
 * @param {{ allowEmpty?: boolean }} [options] allow `''` / `'.'` for the root
 * @returns {string[]} normalized segments
 * @throws {AgentSoftwareError} `E_PATH` for absolute, escaping, or empty paths
 */
export function normalizeRelativePath(rel, options = {}) {
  if (typeof rel !== 'string') {
    throw new AgentSoftwareError(CODES.PATH, `路径必须是字符串，收到 ${typeof rel}。`)
  }
  if (rel.includes('\0')) {
    throw new AgentSoftwareError(CODES.PATH, `路径包含 NUL 字节：${JSON.stringify(rel)}`)
  }
  const normalized = rel.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
    throw new AgentSoftwareError(CODES.PATH, `数据目录内的路径必须是相对路径：${JSON.stringify(rel)}`)
  }
  const segments = normalized.split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.includes('..')) {
    throw new AgentSoftwareError(CODES.PATH, `路径不能包含 ".."：${JSON.stringify(rel)}`)
  }
  if (segments.length === 0 && options.allowEmpty !== true) {
    throw new AgentSoftwareError(CODES.PATH, `路径不能为空：${JSON.stringify(rel)}`)
  }
  return segments
}

/**
 * Assert one role id is a single safe path segment.
 *
 * @param {unknown} roleId role id
 * @returns {string} the role id
 * @throws {AgentSoftwareError} `E_BAD_ROLE_ID`
 */
export function assertRoleId(roleId) {
  if (typeof roleId !== 'string' || !ROLE_ID_PATTERN.test(roleId)) {
    throw new AgentSoftwareError(
      CODES.BAD_ROLE_ID,
      `roleId 必须是单段安全名字（字母数字开头，允许 . _ -，最长 128）：${JSON.stringify(roleId)}`,
    )
  }
  return roleId
}

/**
 * Append text (journal sections) with a file fsync.
 *
 * @param {string} file absolute path
 * @param {string} text text to append
 * @returns {void}
 */
function appendTextDurably(file, text) {
  mkdirSync(path.dirname(file), { recursive: true })
  const fd = openSync(file, 'a', 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Create the store service.
 *
 * @param {object} options store options
 * @param {string} options.root absolute data root
 * @param {string} [options.language] `zh-CN` or `en`
 * @param {object[]} [options.templates] validated templates
 * @param {() => ({ now: () => { date: string, time: string } } | undefined)} [options.getClock] optional clock lookup
 * @param {string} [options.backupFormat] default archive format
 * @param {string} [options.defaultBackupDir] default export directory
 * @param {{ info: Function, warn: Function, error: Function }} [options.logger] logger
 * @returns {object} the `agentSoftwareStore` service
 */
export function createStore(options) {
  const root = path.resolve(options.root)
  const language = options.language === 'en' ? 'en' : 'zh-CN'
  const templates = options.templates ?? []
  const getClock = options.getClock ?? (() => undefined)
  const backupFormat = options.backupFormat === 'tar' ? 'tar' : 'tar.gz'
  const defaultBackupDir = options.defaultBackupDir ?? ''
  const logger = options.logger ?? console

  /**
   * Resolve one relative path against the root.
   *
   * @param {unknown} rel relative path
   * @param {{ allowEmpty?: boolean }} [pathOptions] allow the root
   * @returns {string} absolute path
   */
  function resolveRelative(rel, pathOptions) {
    const segments = normalizeRelativePath(rel, pathOptions)
    return segments.length === 0 ? root : path.join(root, ...segments)
  }

  /**
   * Read the current simulated date/time, falling back to wall clock time.
   *
   * @returns {{ date: string, time: string }} journal stamp
   */
  function stamp() {
    let live
    try {
      live = getClock()?.now?.()
    } catch {
      live = undefined
    }
    if (live !== undefined && typeof live.date === 'string' && typeof live.time === 'string') {
      return { date: live.date, time: live.time }
    }
    return localStamp()
  }

  const service = {
    /** Absolute data root. */
    root,

    /**
     * Join segments under the data root without creating anything.
     *
     * @param {...(string | number)} segments path segments
     * @returns {string} absolute path
     */
    path(...segments) {
      const rel = segments.filter(segment => segment !== undefined && segment !== null).map(String).join('/')
      return resolveRelative(rel, { allowEmpty: true })
    },

    /**
     * Create the root, its layout directories, and the default company state.
     *
     * Idempotent: an existing company.json is never overwritten.
     *
     * @returns {void}
     */
    ensureLayout() {
      mkdirSync(root, { recursive: true })
      for (const directory of LAYOUT_DIRECTORIES) mkdirSync(path.join(root, directory), { recursive: true })
      if (!existsSync(path.join(root, 'company.json'))) {
        service.writeJson('company.json', {
          ...DEFAULT_COMPANY_STATE,
          language,
          createdAt: new Date().toISOString(),
        })
      }
    },

    /**
     * Read one JSON file.
     *
     * @param {string} rel relative file path
     * @param {unknown} [fallback] value returned when the file does not exist
     * @returns {unknown} parsed value or the fallback
     * @throws {AgentSoftwareError} `E_CORRUPT_JSON` after backing a broken file up
     */
    readJson(rel, fallback) {
      const result = readJsonFile(resolveRelative(rel))
      return result.exists ? result.value : fallback
    },

    /**
     * Atomically write one JSON file.
     *
     * @param {string} rel relative file path
     * @param {unknown} value JSON-serializable value
     * @returns {void}
     */
    writeJson(rel, value) {
      let text
      try {
        text = `${JSON.stringify(value, null, 2)}\n`
      } catch (error) {
        throw new AgentSoftwareError(CODES.IO, `值无法序列化为 JSON（${rel}）：${messageOf(error)}`, { cause: error })
      }
      atomicWriteFile(resolveRelative(rel), text)
    },

    /**
     * Atomically rewrite one JSONL file.
     *
     * Needed by records whose status must change in place (a client request that
     * got answered): appending cannot express an update, and keeping the status
     * in a second file is exactly the double-source drift this project keeps
     * paying for.
     *
     * @param {string} rel relative file path
     * @param {unknown[]} records JSON-serializable records
     * @returns {void}
     */
    writeJsonl(rel, records) {
      const list = Array.isArray(records) ? records : []
      let text
      try {
        text = list.map(record => `${JSON.stringify(record)}\n`).join('')
      } catch (error) {
        throw new AgentSoftwareError(CODES.IO, `记录无法序列化为 JSON（${rel}）：${messageOf(error)}`, { cause: error })
      }
      atomicWriteFile(resolveRelative(rel), text)
    },

    /**
     * Append one record as a JSON line.
     *
     * @param {string} rel relative file path
     * @param {unknown} record JSON-serializable record
     * @returns {void}
     */
    appendJsonl(rel, record) {
      const file = resolveRelative(rel)
      let line
      try {
        line = `${JSON.stringify(record)}\n`
      } catch (error) {
        throw new AgentSoftwareError(CODES.IO, `记录无法序列化为 JSON（${rel}）：${messageOf(error)}`, { cause: error })
      }
      appendTextDurably(file, line)
    },

    /**
     * Read a JSONL file.
     *
     * @param {string} rel relative file path
     * @param {{ limit?: number }} [readOptions] return only the last `limit` records
     * @returns {object[]} records in file order
     * @throws {AgentSoftwareError} `E_CORRUPT_JSONL` naming the bad line
     */
    readJsonl(rel, readOptions = {}) {
      const file = resolveRelative(rel)
      let text
      try {
        text = readFileSync(file, 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw new AgentSoftwareError(CODES.IO, `读取失败：${file}：${messageOf(error)}`, { cause: error })
      }
      const records = []
      const lines = text.split('\n')
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index].trim()
        if (line === '') continue
        try {
          records.push(JSON.parse(line))
        } catch (error) {
          throw new AgentSoftwareError(
            CODES.CORRUPT_JSONL,
            `${file} 第 ${index + 1} 行不是合法 JSON：${messageOf(error)}`,
            { cause: error, details: { file, line: index + 1 } },
          )
        }
      }
      const limit = Number(readOptions.limit)
      if (Number.isInteger(limit) && limit >= 0 && records.length > limit) {
        return records.slice(records.length - limit)
      }
      return records
    },

    /**
     * Delete one file or directory, idempotently.
     *
     * @param {string} rel relative path
     * @returns {void}
     */
    remove(rel) {
      rmSync(resolveRelative(rel), { recursive: true, force: true })
    },

    /**
     * List one directory (non-recursive).
     *
     * @param {string} relDir relative directory; `''` lists the root
     * @param {{ suffix?: string }} [listOptions] only files ending with `suffix`
     * @returns {string[]} entry names, sorted
     */
    list(relDir, listOptions = {}) {
      const directory = resolveRelative(relDir, { allowEmpty: true })
      let entries
      try {
        entries = readdirSync(directory, { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw new AgentSoftwareError(CODES.IO, `无法列出目录 ${directory}：${messageOf(error)}`, { cause: error })
      }
      const suffix = typeof listOptions.suffix === 'string' && listOptions.suffix !== '' ? listOptions.suffix : undefined
      return entries
        .filter(entry => suffix === undefined || (entry.isFile() && entry.name.endsWith(suffix)))
        .map(entry => entry.name)
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    },

    /**
     * Append one entry to today's journal for a role.
     *
     * The date and time come from `companyClock` when it is running, so a
     * journal written at simulated 09:15 says 09:15 even if the host clock
     * differs.
     *
     * @param {string} roleId role id
     * @param {{ title?: string, body?: string, tags?: string[] }} entry journal entry
     * @returns {void}
     */
    journal(roleId, entry = {}) {
      assertRoleId(roleId)
      const title = typeof entry.title === 'string' && entry.title.trim() !== '' ? entry.title.trim() : (language === 'en' ? 'Entry' : '记录')
      const body = typeof entry.body === 'string' ? entry.body : String(entry.body ?? '')
      const tags = Array.isArray(entry.tags) ? entry.tags.map(tag => String(tag)).filter(tag => tag.trim() !== '') : []
      const current = stamp()
      const rel = `journals/${current.date}/${roleId}.md`
      const file = resolveRelative(rel)
      const exists = existsSync(file)
      const parts = []
      if (!exists) parts.push(`# ${roleId} · ${current.date}\n\n`)
      parts.push(`## ${current.time} ${title}\n\n`)
      if (tags.length > 0) parts.push(`${language === 'en' ? 'Tags' : '标签'}：${tags.join(', ')}\n\n`)
      if (body !== '') parts.push(`${body.replace(/\n{3,}/g, '\n\n')}\n\n`)
      appendTextDurably(file, parts.join(''))
      // Return where the entry actually landed. Callers must not re-derive the
      // date afterwards: `stamp()` may be the live clock, and two calls around
      // local midnight disagree by one day (a real full-suite failure on
      // 2026-12-02 00:0x). The write knows its path; the caller only needs it.
      return { rel, file, date: current.date, time: current.time }
    },

    /**
     * Read one role's recent journal entries (newest first).
     *
     * This is the panel's read-only journal adapter: it lists the journal dates,
     * opens at most `maxDays` newest files, and returns entry excerpts — never a
     * full document — so a 4-second snapshot poll cannot grow without bound.
     *
     * @param {string} roleId role id
     * @param {{ limit?: number, maxDays?: number, excerptChars?: number }} [journalOptions] page and excerpt sizes
     * @returns {{ roleId: string, dates: string[], entries: Array<{ date: string, time: string, title: string, tags: string[], excerpt: string, chars: number }> }} entries
     * @throws {AgentSoftwareError} `E_BAD_ROLE_ID` for an unsafe role id
     */
    journalEntries(roleId, journalOptions = {}) {
      assertRoleId(roleId)
      const limit = Number.isInteger(journalOptions.limit) && journalOptions.limit >= 0 ? journalOptions.limit : 10
      const maxDays = Number.isInteger(journalOptions.maxDays) && journalOptions.maxDays > 0 ? journalOptions.maxDays : 7
      const excerptChars = Number.isInteger(journalOptions.excerptChars) && journalOptions.excerptChars > 0
        ? journalOptions.excerptChars
        : 240
      const dates = service.list('journals', { suffix: '' })
        .filter(entry => /^\d{4}-\d{2}-\d{2}$/.test(entry))
        .sort()
        .reverse()
      const entries = []
      for (const date of dates.slice(0, maxDays)) {
        const file = resolveRelative(`journals/${date}/${roleId}.md`)
        let text
        try {
          text = readFileSync(file, 'utf8')
        } catch (error) {
          if (error?.code === 'ENOENT') continue
          throw new AgentSoftwareError(CODES.IO, `读取期刊失败：${file}：${messageOf(error)}`, { cause: error })
        }
        entries.push(...parseJournalText(text, { date, roleId, excerptChars }))
      }
      entries.sort((left, right) => {
        const leftKey = `${left.date} ${left.time}`
        const rightKey = `${right.date} ${right.time}`
        return leftKey < rightKey ? 1 : leftKey > rightKey ? -1 : 0
      })
      return { roleId, dates: dates.slice(0, maxDays), entries: entries.slice(0, limit) }
    },

    /**
     * Read a snapshot of the company state, merged over the defaults.
     *
     * @returns {object} company state
     */
    companyState() {
      const stored = service.readJson('company.json', {})
      const base = { ...DEFAULT_COMPANY_STATE, language, createdAt: null }
      const merged = { ...base, ...(stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}) }
      // A legacy company.json may still carry the duplicate counter; ignore it
      // instead of letting it win over the clock.
      delete merged.dayIndex
      let clockDoc = null
      try {
        clockDoc = service.readJson('clock.json', null)
      } catch {
        clockDoc = null
      }
      return { ...merged, ...deriveCalendar(merged, clockDoc) }
    },

    /**
     * Shallow-merge a patch into the company state and persist it.
     *
     * @param {object} patch fields to merge
     * @returns {object} the new state
     */
    patchCompanyState(patch = {}) {
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new AgentSoftwareError(CODES.IO, `patchCompanyState 需要对象，收到 ${Array.isArray(patch) ? 'array' : typeof patch}。`)
      }
      const next = { ...service.companyState(), ...patch, updatedAt: new Date().toISOString() }
      service.writeJson('company.json', next)
      return next
    },

    /**
     * All role templates, deep-copied so callers cannot mutate the library.
     *
     * @returns {object[]} templates
     */
    templates() {
      return templates.map(template => structuredClone(template))
    },

    /**
     * One role template by id.
     *
     * @param {string} id template id
     * @returns {object | undefined} a deep copy, or undefined
     */
    template(id) {
      const found = templates.find(template => template.id === id)
      return found === undefined ? undefined : structuredClone(found)
    },

    /**
     * Export the data directory as a tar or tar.gz archive.
     *
     * Node has no tar implementation and this project takes no dependencies, so
     * `lib/tar.js` writes the ustar subset directly. The archive is written
     * atomically (temp file + rename) to the destination the user selected.
     *
     * @param {{ destPath?: string, format?: 'tar' | 'tar.gz', overwrite?: boolean }} [exportOptions] destination and format
     * @returns {{ path: string, bytes: number, files: number, format: string }} export summary
     * @throws {AgentSoftwareError} `E_BACKUP` when the destination is unusable
     */
    backup(exportOptions = {}) {
      const format = exportOptions.format ?? backupFormat
      if (format !== 'tar' && format !== 'tar.gz') {
        throw new AgentSoftwareError(CODES.BACKUP, `不支持的备份格式 ${JSON.stringify(format)}；可用 "tar.gz" 或 "tar"。`)
      }
      let destination = typeof exportOptions.destPath === 'string' ? exportOptions.destPath.trim() : ''
      if (destination === '' && defaultBackupDir !== '') {
        const stampText = new Date().toISOString().replace(/[:.]/g, '-')
        destination = path.join(defaultBackupDir, `agent-software-${stampText}.${format}`)
      }
      if (destination === '') {
        throw new AgentSoftwareError(CODES.BACKUP, '没有给出导出目标路径（destPath），且未配置 backupDir。')
      }
      const destinationPath = path.resolve(destination)
      if (existsSync(destinationPath) && exportOptions.overwrite !== true) {
        throw new AgentSoftwareError(CODES.BACKUP, `目标文件已存在，拒绝覆盖：${destinationPath}（传 overwrite: true 可覆盖）。`)
      }
      try {
        const { data, files } = createArchive(root, { format, skipPaths: new Set([destinationPath]) })
        atomicWriteFile(destinationPath, data)
        logger.info?.(`[agent-software-core] 已导出 ${files} 个文件到 ${destinationPath}（${data.length} 字节，${format}）`)
        return { path: destinationPath, bytes: data.length, files, format }
      } catch (error) {
        if (error instanceof AgentSoftwareError && error.code === CODES.BACKUP) throw error
        throw new AgentSoftwareError(CODES.BACKUP, `导出失败：${messageOf(error)}`, { cause: error })
      }
    },

    /**
     * Settings/panel snapshot for the plugin page (no model-facing tool).
     *
     * @returns {object} current settings and data counts
     */
    panel() {
      const count = rel => {
        try {
          return service.list(rel).length
        } catch {
          return 0
        }
      }
      return {
        dataDir: root,
        language,
        backupFormat,
        backupDir: defaultBackupDir,
        templateCount: templates.length,
        roles: count('roles'),
        journalDays: count('journals'),
        eventFiles: count('events'),
      }
    },
  }

  return service
}
