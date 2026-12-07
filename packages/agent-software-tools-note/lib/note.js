/**
 * note.js — role-scoped Markdown notes: write, read, list, and search.
 *
 * This module is pure Node (no DSH imports) so the unit tests can run without a
 * DSH host. Every handler reads its services from the injected `ctx.get`.
 *
 * ## Why `node:fs` is used here
 *
 * Notes are Markdown (`roles/<roleId>/notes/<slug>.md`), not JSON. The
 * `agentSoftwareStore` contract (docs/SPEC-P1.md §2.1) has no text-write or
 * text-read method — `writeJson` would JSON-encode the document and
 * `appendJsonl` would append a JSON line — so this plugin asks the store for
 * the data root (`store.path('roles', roleId, 'notes')`) and uses `node:fs`
 * for the Markdown bytes. This is the SPEC-sanctioned exception: the store
 * still owns the root, while `noteFilePath()` re-checks with `path.relative`
 * that the resolved file stays inside `roles/<roleId>/notes/`.
 *
 * ## File format
 *
 * ```
 * ---
 * title: 标题
 * created: 2026-01-01T00:00:00.000Z
 * updated: 2026-01-01T00:00:00.000Z
 * tags: a, b
 * ---
 *
 * 正文（原样，不改写）
 * ```
 *
 * The body is stored byte-for-byte as supplied; only the title (must fit one
 * frontmatter line) and tag list are normalized.
 *
 * @module agent-software-tools-note/note
 */
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** @typedef {{ ok: true } & Record<string, any>} OkResult */
/** @typedef {{ ok: false, code: string, error: string } & Record<string, any>} FailResult */

/** Tool error codes used by this plugin. */
export const CODES = Object.freeze({
  NO_ROLE: 'E_NO_ROLE',
  NO_STORE: 'E_NO_STORE',
  BAD_ARGS: 'E_BAD_ARGS',
  TOO_LARGE: 'E_TOO_LARGE',
  NOTE_LIMIT: 'E_NOTE_LIMIT',
  NO_NOTE: 'E_NO_NOTE',
  NOTE_EXISTS: 'E_NOTE_EXISTS',
  AMBIGUOUS: 'E_AMBIGUOUS',
  STORE: 'E_STORE',
  PATH: 'E_PATH',
})

/** Longest accepted title, in characters (not bytes). */
export const MAX_TITLE_CHARS = 200

/** Longest slug, in characters before the `.md` extension. */
export const SLUG_MAX_CHARS = 60

/** Longest accepted note file name, in characters. */
export const MAX_NAME_CHARS = 200

/** Default `maxNoteBytes` (64 KiB of UTF-8 body). */
export const DEFAULT_MAX_NOTE_BYTES = 65_536

/** Default `maxNotes` per role. */
export const DEFAULT_MAX_NOTES = 200

/** Default `searchSnippetRadius`. */
export const DEFAULT_SNIPPET_RADIUS = 60

/** Smallest allowed snippet radius. */
export const MIN_SNIPPET_RADIUS = 20

/** Largest allowed snippet radius. */
export const MAX_SNIPPET_RADIUS = 200

/** Default `note_list` page size. */
export const DEFAULT_LIST_LIMIT = 50

/** Largest allowed `note_list` page size. */
export const MAX_LIST_LIMIT = 200

/** Default `note_search` page size. */
export const DEFAULT_SEARCH_LIMIT = 20

/** Largest allowed `note_search` page size. */
export const MAX_SEARCH_LIMIT = 50

/** Role ids become path segments; keep them to one safe segment. */
export const ROLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/**
 * Structured handler failure, used to carry a stable error code out of helpers.
 */
export class NoteError extends Error {
  /**
   * @param {string} code stable error code
   * @param {string} message human readable reason
   * @param {Record<string, any>} [extra] additive result fields
   */
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'NoteError'
    this.code = code
    this.extra = extra
  }
}

/**
 * Build one failure result.
 *
 * @param {string} code stable error code
 * @param {string} error human readable reason
 * @param {Record<string, any>} [extra] additive fields
 * @returns {FailResult} failure result
 */
export function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra }
}

/**
 * Extract a message from an unknown error.
 *
 * @param {unknown} error thrown value
 * @returns {string} message
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read the caller's role id. The only supported source is the roles service;
 * session ids are never used to guess an identity.
 *
 * @param {any} roles `agentSoftwareRoles` service, or undefined
 * @param {any} agent calling agent from the tool execution context
 * @returns {string | undefined} safe role id, when resolvable
 */
export function callerRoleId(roles, agent) {
  if (typeof roles?.resolveCaller !== 'function') return undefined
  try {
    const id = roles.resolveCaller(agent)
    return typeof id === 'string' && ROLE_ID_PATTERN.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

/**
 * Normalize the plugin configuration, clamping the snippet radius to 20–200.
 *
 * @param {{ maxNoteBytes?: number, maxNotes?: number, searchSnippetRadius?: number }} [config] live config
 * @returns {{ maxNoteBytes: number, maxNotes: number, searchSnippetRadius: number }} normalized limits
 */
export function normalizeConfig(config = {}) {
  const amount = (value, fallback) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback)
  const radius = Number.isFinite(config?.searchSnippetRadius)
    ? Math.min(MAX_SNIPPET_RADIUS, Math.max(MIN_SNIPPET_RADIUS, Math.floor(config.searchSnippetRadius)))
    : DEFAULT_SNIPPET_RADIUS
  return {
    maxNoteBytes: amount(config?.maxNoteBytes, DEFAULT_MAX_NOTE_BYTES),
    maxNotes: amount(config?.maxNotes, DEFAULT_MAX_NOTES),
    searchSnippetRadius: radius,
  }
}

/**
 * Normalize a title to a single trimmed frontmatter line.
 *
 * @param {unknown} value raw title
 * @returns {string} normalized title, or `''` for a non-string
 */
export function normalizeTitle(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * Normalize the optional tag list.
 *
 * @param {unknown} value raw tags
 * @returns {string[] | undefined} trimmed, de-duplicated tags, or `undefined` when malformed
 */
export function normalizeTags(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return undefined
  const tags = []
  for (const tag of value) {
    if (typeof tag !== 'string') return undefined
    const clean = tag.replace(/\s+/g, ' ').trim()
    if (clean !== '' && !tags.includes(clean)) tags.push(clean)
  }
  return tags
}

/**
 * Short stable hash used for the `note-<hash>` fallback slug.
 *
 * @param {string} text source text
 * @returns {string} 8 lowercase hex characters
 */
export function shortHash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 8)
}

/**
 * Convert a title into a file-name slug.
 *
 * Lowercase, whitespace to `-`, drop everything outside
 * `[a-z0-9\u4e00-\u9fa5-]`, collapse repeated dashes, trim edge dashes, and
 * truncate to 60 characters. An empty result falls back to
 * `note-<sha256(title).slice(0, 8)>`.
 *
 * @param {string} title normalized title
 * @returns {string} slug (no `.md`)
 */
export function slugForTitle(title) {
  const folded = String(title)
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fa5-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  const truncated = [...folded].slice(0, SLUG_MAX_CHARS).join('').replace(/-+$/g, '')
  return truncated === '' ? `note-${shortHash(title)}` : truncated
}

/**
 * Validate and normalize a note file name. A single path segment is required,
 * and `..`, absolute paths, separators, NUL bytes, and hidden names are
 * rejected before any filesystem access.
 *
 * @param {unknown} value raw name
 * @returns {string} name ending in `.md`
 * @throws {NoteError} `E_BAD_ARGS` for an empty/non-string name, `E_PATH` for traversal
 */
export function normalizeNoteName(value) {
  if (typeof value !== 'string') throw new NoteError(CODES.BAD_ARGS, 'name 必须是字符串')
  const raw = value.trim()
  if (raw === '') throw new NoteError(CODES.BAD_ARGS, 'name 不能为空')
  if (
    raw.includes('\0')
    || raw.includes('/')
    || raw.includes('\\')
    || raw === '.'
    || raw === '..'
    || path.isAbsolute(raw)
    || /^[A-Za-z]:/.test(raw)
  ) {
    throw new NoteError(CODES.PATH, `笔记名必须是 notes/ 下的单个文件名：${JSON.stringify(value)}`)
  }
  const name = raw.endsWith('.md') ? raw : `${raw}.md`
  if (name === '.md' || name.startsWith('.')) {
    throw new NoteError(CODES.PATH, `笔记名不能是隐藏文件或空文件名：${JSON.stringify(value)}`)
  }
  if ([...name].length > MAX_NAME_CHARS) {
    throw new NoteError(CODES.BAD_ARGS, `笔记名最多 ${MAX_NAME_CHARS} 个字符`)
  }
  return name
}

/**
 * Resolve the notes directory for one role through the store.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string} roleId safe role id
 * @returns {string} absolute notes directory
 */
export function noteDirectory(store, roleId) {
  return store.path('roles', roleId, 'notes')
}

/**
 * Resolve one note file and assert it stays inside `roles/<roleId>/notes/`.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string} roleId safe role id
 * @param {string} name validated note file name
 * @returns {string} absolute note path
 * @throws {NoteError} `E_PATH` when the resolved path escapes the directory
 */
export function noteFilePath(store, roleId, name) {
  const directory = noteDirectory(store, roleId)
  const file = path.resolve(directory, name)
  const relative = path.relative(directory, file)
  if (
    relative === ''
    || relative === '..'
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
    || relative.includes(path.sep)
  ) {
    throw new NoteError(CODES.PATH, `笔记路径越界：${JSON.stringify(name)}`)
  }
  return file
}

/**
 * Render one note document.
 *
 * @param {{ title: string, content: string, tags?: string[], created: string, updated: string }} note note fields
 * @returns {string} Markdown document
 */
export function formatNote({ title, content, tags = [], created, updated }) {
  const tagText = tags.length > 0 ? ` ${tags.join(', ')}` : ''
  return `---\ntitle: ${title}\ncreated: ${created}\nupdated: ${updated}\ntags:${tagText}\n---\n\n${content}`
}

/**
 * Parse a note document.
 *
 * Delimiters are required; a missing title or a malformed frontmatter line
 * makes the document invalid. `created`/`updated` are returned as raw strings
 * (callers fall back to the file mtime). The body is preserved exactly.
 *
 * @param {string} text file contents
 * @returns {{ ok: true, title: string, tags: string[], created: string, updated: string, content: string } | { ok: false, reason: string }} parse result
 */
export function parseNoteText(text) {
  if (typeof text !== 'string') return { ok: false, reason: '文件内容不是字符串' }
  const source = text.startsWith('\ufeff') ? text.slice(1) : text
  const opening = /^---[ \t]*\r?\n/.exec(source)
  if (opening === null) return { ok: false, reason: '缺少 frontmatter 起始分隔线' }
  const rest = source.slice(opening[0].length)
  const closing = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/.exec(rest)
  if (closing === null) return { ok: false, reason: '缺少 frontmatter 结束分隔线' }

  const fieldsText = rest.slice(0, closing.index)
  let content = rest.slice(closing.index + closing[0].length)
  // The format writes exactly one blank line between the closing delimiter and
  // the body; remove just that separator so `content` round-trips exactly.
  if (content.startsWith('\r\n')) content = content.slice(2)
  else if (content.startsWith('\n')) content = content.slice(1)

  const fields = {}
  for (const line of fieldsText.split(/\r?\n/)) {
    if (line.trim() === '') continue
    const colon = line.indexOf(':')
    if (colon < 0) return { ok: false, reason: `frontmatter 行缺少冒号：${line}` }
    const key = line.slice(0, colon).trim()
    if (key === '') return { ok: false, reason: `frontmatter 行缺少字段名：${line}` }
    fields[key] = line.slice(colon + 1).trim()
  }

  const title = normalizeTitle(fields.title)
  if (title === '') return { ok: false, reason: 'frontmatter 缺少 title' }
  const tags = (fields.tags ?? '')
    .split(',')
    .map(tag => tag.trim())
    .filter(tag => tag !== '')
  return { ok: true, title, tags, created: fields.created ?? '', updated: fields.updated ?? '', content }
}

/**
 * Coerce a frontmatter timestamp to canonical ISO, falling back to mtime.
 *
 * @param {string} value raw frontmatter value
 * @param {string} fallback fallback ISO timestamp
 * @returns {string} ISO timestamp
 */
function isoOr(value, fallback) {
  if (typeof value !== 'string' || value.trim() === '') return fallback
  const stamp = Date.parse(value)
  return Number.isFinite(stamp) ? new Date(stamp).toISOString() : fallback
}

/**
 * Read one note's raw text plus its mtime.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string} roleId safe role id
 * @param {string} name validated note name
 * @returns {{ text: string, bytes: number, mtime: string }} source
 * @throws {Error} `ENOENT` when the note disappeared
 */
export function readNoteSource(store, roleId, name) {
  const file = noteFilePath(store, roleId, name)
  const text = readFileSync(file, 'utf8')
  let mtime = new Date(0).toISOString()
  try {
    mtime = statSync(file).mtime.toISOString()
  } catch {
    // The read above succeeded; a stat race must not fail the read.
  }
  return { text, bytes: Buffer.byteLength(text, 'utf8'), mtime }
}

/**
 * Atomically write one Markdown note (temp file in the same directory + rename).
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string} roleId safe role id
 * @param {string} name validated note name
 * @param {string} text Markdown document
 * @returns {void}
 */
export function writeNoteFile(store, roleId, name, text) {
  const directory = noteDirectory(store, roleId)
  mkdirSync(directory, { recursive: true })
  const file = noteFilePath(store, roleId, name)
  const temporary = path.join(directory, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // Best-effort cleanup; the original error is more useful.
    }
    throw error
  }
}

/**
 * List `*.md` note names in one role's notes directory, sorted.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string} roleId safe role id
 * @returns {string[]} note names
 */
export function listNoteNames(store, roleId) {
  const names = store.list(`roles/${roleId}/notes`, { suffix: '.md' })
  if (!Array.isArray(names)) return []
  return names
    .filter(name => typeof name === 'string' && name.endsWith('.md') && !name.startsWith('.'))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

/**
 * Build the `note_read` success payload from a parsed source.
 *
 * @param {string} name note name
 * @param {{ text: string, mtime: string }} source raw source
 * @param {ReturnType<typeof parseNoteText>} [parsed] pre-parsed document
 * @returns {OkResult} read result
 * @throws {NoteError} `E_STORE` for bad frontmatter
 */
function readResult(name, source, parsed = parseNoteText(source.text)) {
  if (parsed.ok !== true) {
    throw new NoteError(CODES.STORE, `笔记 ${name} 的 frontmatter 无效：${parsed.reason}`)
  }
  return {
    name,
    title: parsed.title,
    tags: parsed.tags,
    created: isoOr(parsed.created, source.mtime),
    updated: isoOr(parsed.updated, source.mtime),
    content: parsed.content,
    bytes: Buffer.byteLength(parsed.content, 'utf8'),
  }
}

/**
 * Turn a note body into a single-line summary.
 *
 * The panel shows summaries by default; the full body is only read on demand
 * (`noteDetail`). Whitespace is collapsed and long bodies are cut at a word-ish
 * boundary so a snapshot stays small and never carries a whole document.
 *
 * @param {string} content note body
 * @param {number} [maxChars] summary length cap
 * @returns {string} summary
 */
export function summarizeNote(content, maxChars = 160) {
  const flat = String(content ?? '')
    .replace(/^#{1,6}[ \t]*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 160
  if ([...flat].length <= limit) return flat
  return `${[...flat].slice(0, limit).join('').trimEnd()}…`
}

/**
 * Read one role's note index: file names plus frontmatter metadata and a short
 * summary, newest first.
 *
 * Only the newest `limit` files are opened; the directory listing and `stat`
 * calls produce the ordering, so a role with many notes does not pay for
 * parsing every body on each panel refresh. The body itself is never included.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string} roleId safe role id
 * @param {{ limit?: number, summaryChars?: number }} [options] page and summary size
 * @returns {{ count: number, notes: Array<{ name: string, title: string, tags: string[], updated: string, created: string, bytes: number, summary: string }> }} index
 */
export function noteIndex(store, roleId, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : 10
  const summaryChars = Number.isInteger(options.summaryChars) && options.summaryChars > 0 ? options.summaryChars : 160
  const names = listNoteNames(store, roleId)
  const entries = []
  for (const name of names) {
    let stamp = 0
    try {
      stamp = statSync(noteFilePath(store, roleId, name)).mtimeMs
    } catch {
      // A note deleted between list() and stat() must not hide the rest.
      continue
    }
    entries.push({ name, stamp })
  }
  entries.sort((left, right) => right.stamp - left.stamp || left.name.localeCompare(right.name))
  const notes = []
  for (const entry of entries.slice(0, limit)) {
    let source
    try {
      source = readNoteSource(store, roleId, entry.name)
    } catch {
      // Deletion race: skip the unreadable note.
      continue
    }
    const parsed = parseNoteText(source.text)
    const body = parsed.ok === true ? parsed.content : source.text
    notes.push({
      name: entry.name,
      title: parsed.ok === true ? parsed.title : entry.name.slice(0, -3),
      tags: parsed.ok === true ? parsed.tags : [],
      created: parsed.ok === true ? isoOr(parsed.created, source.mtime) : source.mtime,
      updated: parsed.ok === true ? isoOr(parsed.updated, source.mtime) : source.mtime,
      bytes: Buffer.byteLength(body, 'utf8'),
      summary: summarizeNote(body, summaryChars),
    })
  }
  return { count: names.length, notes }
}

/**
 * Read one note with its full body. This is the on-demand half of the panel
 * note browser; callers must pass an explicit name.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string} roleId safe role id
 * @param {string} name note file name (`*.md` or the bare title slug)
 * @returns {{ name: string, title: string, tags: string[], created: string, updated: string, content: string, bytes: number }} note
 * @throws {NoteError} `E_NO_NOTE` when the note is missing, `E_PATH`/`E_BAD_ARGS` for an illegal name
 */
export function noteDetail(store, roleId, name) {
  let normalized
  try {
    normalized = normalizeNoteName(name)
  } catch (error) {
    if (error instanceof NoteError) throw error
    throw new NoteError(CODES.PATH, `非法笔记名：${messageOf(error)}`)
  }
  let source
  try {
    source = readNoteSource(store, roleId, normalized)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new NoteError(CODES.NO_NOTE, `笔记不存在：${normalized}`, { available: listNoteNames(store, roleId).slice(0, 10) })
    }
    throw error
  }
  return { name: normalized, ...readResult(normalized, source) }
}

/**
 * Resolve one note by explicit file name, or by a unique title.
 *
 * @param {any} store store
 * @param {string} roleId role id
 * @param {string} rawName explicit name (may be empty)
 * @param {string} rawTitle title (may be empty)
 * @returns {{ name: string, source: { text: string, mtime: string }, parsed: object }} note
 * @throws {NoteError} `E_BAD_ARGS`/`E_PATH`/`E_NO_NOTE`/`E_AMBIGUOUS`
 */
export function findNoteForWrite(store, roleId, rawName, rawTitle) {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  const title = normalizeTitle(rawTitle)
  if (name !== '') {
    const normalized = normalizeNoteName(name)
    let source
    try {
      source = readNoteSource(store, roleId, normalized)
    } catch (error) {
      if (error?.code === 'ENOENT') throw new NoteError(CODES.NO_NOTE, `笔记不存在：${normalized}`)
      throw error
    }
    const parsed = parseNoteText(source.text)
    if (parsed.ok !== true) throw new NoteError(CODES.STORE, `笔记 ${normalized} 的 frontmatter 无效：${parsed.reason}`)
    return { name: normalized, source, parsed }
  }
  if (title === '') throw new NoteError(CODES.BAD_ARGS, 'name 和 title 至少给一个')
  const wanted = title.toLowerCase()
  const matches = []
  for (const candidate of listNoteNames(store, roleId)) {
    let source
    try {
      source = readNoteSource(store, roleId, candidate)
    } catch {
      continue
    }
    const parsed = parseNoteText(source.text)
    if (parsed.ok !== true || parsed.title.toLowerCase() !== wanted) continue
    matches.push({ name: candidate, source, parsed })
  }
  if (matches.length > 1) {
    throw new NoteError(CODES.AMBIGUOUS, `标题 "${title}" 匹配到 ${matches.length} 条笔记`, {
      candidates: matches.map(match => match.name),
    })
  }
  if (matches.length === 0) throw new NoteError(CODES.NO_NOTE, `找不到标题为 "${title}" 的笔记`)
  return matches[0]
}

/**
 * Append one note audit line (best-effort; never fail the mutation).
 *
 * @param {any} store store
 * @param {string} roleId role id
 * @param {object} record audit record
 * @returns {void}
 */
function appendNoteAudit(store, roleId, record) {
  try {
    const directory = noteDirectory(store, roleId)
    mkdirSync(directory, { recursive: true })
    appendFileSync(path.join(directory, '.audit.jsonl'), `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    // Audit is best-effort; the note mutation is the source of truth.
  }
}

/**
 * Resolve the two optional services plus the caller identity, in the same
 * order as the `talk` plugin: store first, then roles.
 *
 * @param {any} env plugin environment
 * @returns {{ store?: any, roles?: any, roleId?: string, failure?: FailResult }} resolved services
 */
function resolveServices(env) {
  const get = name => {
    try {
      return env?.ctx?.get?.(name)
    } catch {
      return undefined
    }
  }
  const store = get('agentSoftwareStore')
  const roles = get('agentSoftwareRoles')
  if (store === undefined || store === null || typeof store.path !== 'function' || typeof store.list !== 'function') {
    return { failure: fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法定位笔记目录') }
  }
  if (roles === undefined || roles === null) {
    return { failure: fail(CODES.NO_ROLE, 'agentSoftwareRoles 服务不可用：无法确定调用角色') }
  }
  const roleId = callerRoleId(roles, env?.agent)
  if (roleId === undefined) {
    return { failure: fail(CODES.NO_ROLE, '当前调用方没有对应的公司角色，无法读写笔记') }
  }
  return { store, roles, roleId }
}

/**
 * Read the live config, never throwing out of a handler.
 *
 * @param {any} env plugin environment
 * @returns {{ maxNoteBytes: number, maxNotes: number, searchSnippetRadius: number }} normalized config
 */
function configOf(env) {
  try {
    return normalizeConfig(env?.getConfig?.() ?? {})
  } catch {
    return normalizeConfig({})
  }
}

/**
 * Current time, injectable through `env.now` for deterministic tests.
 *
 * @param {any} env plugin environment
 * @returns {string} ISO timestamp
 */
export function nowIso(env) {
  let value
  try {
    value = typeof env?.now === 'function' ? env.now() : new Date()
  } catch {
    value = new Date()
  }
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString()
}

/**
 * Validate one 1-based page size.
 *
 * @param {unknown} value raw limit
 * @param {number} fallback default page size
 * @param {number} max maximum page size
 * @returns {number | undefined} page size, or `undefined` when invalid
 */
export function parseLimit(value, fallback, max) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) return undefined
  return value
}

/**
 * Build a single-line snippet around a hit, preserving the original case.
 *
 * @param {string} text source text
 * @param {number} index hit index
 * @param {number} radius characters kept on each side
 * @param {number} [matchLength] length of the hit, so the whole query is kept
 * @returns {string} snippet
 */
export function makeSnippet(text, index, radius, matchLength = 0) {
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + Math.max(0, matchLength) + radius)
  let snippet = text.slice(start, end).replace(/\s+/g, ' ').trim()
  if (start > 0) snippet = `…${snippet}`
  if (end < text.length) snippet = `${snippet}…`
  return snippet
}

/**
 * `note_write({ title, content, tags? })` — create a new Markdown note.
 *
 * Always creates a new file: a colliding slug gets `-2`, `-3`, … (100
 * attempts, then a random suffix).
 *
 * @param {{ title?: unknown, content?: unknown, tags?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, now?: () => Date }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} write result
 */
export async function noteWrite(args, env) {
  const rawTitle = args?.title
  const title = normalizeTitle(rawTitle)
  if (typeof rawTitle !== 'string' || title === '') {
    return fail(CODES.BAD_ARGS, 'title 必填且不能为空')
  }
  const titleLength = [...title].length
  if (titleLength > MAX_TITLE_CHARS) {
    return fail(CODES.BAD_ARGS, `title 最多 ${MAX_TITLE_CHARS} 个字符（收到 ${titleLength}）`, {
      chars: titleLength,
      maxChars: MAX_TITLE_CHARS,
    })
  }

  const content = args?.content
  if (typeof content !== 'string' || content.trim() === '') {
    return fail(CODES.BAD_ARGS, 'content 必填且不能为空')
  }
  const tags = normalizeTags(args?.tags)
  if (tags === undefined) return fail(CODES.BAD_ARGS, 'tags 必须是字符串数组')

  const limits = configOf(env)
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > limits.maxNoteBytes) {
    return fail(CODES.TOO_LARGE, `正文 ${bytes} 字节，超过上限 ${limits.maxNoteBytes} 字节`, {
      bytes,
      max: limits.maxNoteBytes,
    })
  }

  const { store, roleId, failure } = resolveServices(env)
  if (failure !== undefined) return failure

  try {
    const names = listNoteNames(store, roleId)
    if (names.length >= limits.maxNotes) {
      return fail(CODES.NOTE_LIMIT, `每个角色最多 ${limits.maxNotes} 条笔记（当前 ${names.length} 条）`, {
        count: names.length,
        max: limits.maxNotes,
      })
    }

    const existing = new Set(names)
    const base = slugForTitle(title)
    let slug = base
    if (existing.has(`${slug}.md`)) {
      let found = false
      for (let index = 2; index <= 101; index += 1) {
        const candidate = `${base}-${index}`
        if (!existing.has(`${candidate}.md`)) {
          slug = candidate
          found = true
          break
        }
      }
      if (!found) slug = `${base}-${randomBytes(4).toString('hex')}`
    }

    const name = `${slug}.md`
    const created = nowIso(env)
    const updated = created
    writeNoteFile(store, roleId, name, formatNote({ title, content, tags, created, updated }))
    return {
      ok: true,
      name,
      title,
      path: `roles/${roleId}/notes/${name}`,
      created,
      updated,
    }
  } catch (error) {
    if (error instanceof NoteError) return fail(error.code, error.message, error.extra)
    return fail(CODES.STORE, `写入笔记失败：${messageOf(error)}`)
  }
}

/**
 * `note_read({ name?, title? })` — read one note by file name, or by a unique
 * case-insensitive title.
 *
 * @param {{ name?: unknown, title?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} read result
 */
export async function noteRead(args, env) {
  if (args?.name !== undefined && typeof args.name !== 'string') return fail(CODES.BAD_ARGS, 'name 必须是字符串')
  if (args?.title !== undefined && typeof args.title !== 'string') return fail(CODES.BAD_ARGS, 'title 必须是字符串')
  const rawName = typeof args?.name === 'string' ? args.name.trim() : ''
  const title = normalizeTitle(args?.title)
  if (rawName === '' && title === '') return fail(CODES.BAD_ARGS, 'name 和 title 至少给一个')

  let requestedName
  if (rawName !== '') {
    try {
      requestedName = normalizeNoteName(rawName)
    } catch (error) {
      if (error instanceof NoteError) return fail(error.code, error.message, error.extra)
      return fail(CODES.PATH, `非法笔记名：${messageOf(error)}`)
    }
  }

  const { store, roleId, failure } = resolveServices(env)
  if (failure !== undefined) return failure

  try {
    if (requestedName !== undefined) {
      let source
      try {
        source = readNoteSource(store, roleId, requestedName)
      } catch (error) {
        if (error?.code === 'ENOENT') {
          const available = listNoteNames(store, roleId).slice(0, 10)
          return fail(CODES.NO_NOTE, `笔记不存在：${requestedName}`, { available })
        }
        throw error
      }
      return { ok: true, ...readResult(requestedName, source) }
    }

    const names = listNoteNames(store, roleId)
    const wanted = title.toLowerCase()
    const matches = []
    for (const candidate of names) {
      let source
      try {
        source = readNoteSource(store, roleId, candidate)
      } catch {
        // An unreadable file cannot match a title; one bad file must not
        // hide the rest (same tolerance as note_search).
        continue
      }
      const parsed = parseNoteText(source.text)
      if (parsed.ok !== true) continue
      if (parsed.title.toLowerCase() !== wanted) continue
      matches.push({ name: candidate, source, parsed })
    }

    if (matches.length > 1) {
      return fail(CODES.AMBIGUOUS, `标题 "${title}" 匹配到 ${matches.length} 条笔记`, {
        candidates: matches.map(match => match.name),
      })
    }
    if (matches.length === 0) {
      return fail(CODES.NO_NOTE, `找不到标题为 "${title}" 的笔记`, { available: names.slice(0, 10) })
    }
    return { ok: true, ...readResult(matches[0].name, matches[0].source, matches[0].parsed) }
  } catch (error) {
    if (error instanceof NoteError) return fail(error.code, error.message, error.extra)
    return fail(CODES.STORE, `读取笔记失败：${messageOf(error)}`)
  }
}

/**
 * `note_list({ limit? })` — list notes, newest `updated` first.
 *
 * Files with bad frontmatter are still listed (title falls back to the file
 * base name) so one hand-edited note never hides the rest.
 *
 * @param {{ limit?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} note list
 */
export async function noteList(args, env) {
  const limit = parseLimit(args?.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT)
  if (limit === undefined) {
    return fail(CODES.BAD_ARGS, `limit 必须是 1–${MAX_LIST_LIMIT} 的整数`)
  }

  const { store, roleId, failure } = resolveServices(env)
  if (failure !== undefined) return failure

  try {
    const names = listNoteNames(store, roleId)
    const notes = []
    for (const name of names) {
      let source
      try {
        source = readNoteSource(store, roleId, name)
      } catch {
        // A note that was deleted or made unreadable after list() must not
        // fail the whole listing.
        continue
      }
      const parsed = parseNoteText(source.text)
      const body = parsed.ok === true ? parsed.content : source.text
      notes.push({
        name,
        title: parsed.ok === true ? parsed.title : name.slice(0, -3),
        tags: parsed.ok === true ? parsed.tags : [],
        updated: parsed.ok === true ? isoOr(parsed.updated, source.mtime) : source.mtime,
        bytes: Buffer.byteLength(body, 'utf8'),
      })
    }
    notes.sort((left, right) => right.updated.localeCompare(left.updated) || left.name.localeCompare(right.name))
    const page = notes.slice(0, limit)
    return { ok: true, notes: page, count: page.length }
  } catch (error) {
    return fail(CODES.STORE, `列出笔记失败：${messageOf(error)}`)
  }
}

/**
 * `note_search({ query, limit? })` — case-insensitive title + body search.
 *
 * Unreadable files are skipped (deletion race); a file with bad frontmatter is
 * matched as plain text (body only).
 *
 * @param {{ query?: unknown, limit?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} search results
 */
export async function noteSearch(args, env) {
  const query = typeof args?.query === 'string' ? args.query.trim() : ''
  if (query === '') return fail(CODES.BAD_ARGS, 'query 必填且不能为空')
  const limit = parseLimit(args?.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)
  if (limit === undefined) {
    return fail(CODES.BAD_ARGS, `limit 必须是 1–${MAX_SEARCH_LIMIT} 的整数`)
  }

  const { store, roleId, failure } = resolveServices(env)
  if (failure !== undefined) return failure

  const radius = configOf(env).searchSnippetRadius
  const needle = query.toLowerCase()

  try {
    const names = listNoteNames(store, roleId)
    const matches = []
    for (const name of names) {
      let source
      try {
        source = readNoteSource(store, roleId, name)
      } catch {
        // Deletion race or an unreadable file: skip it instead of failing
        // the whole search.
        continue
      }
      const parsed = parseNoteText(source.text)
      const title = parsed.ok === true ? parsed.title : name.slice(0, -3)
      const body = parsed.ok === true ? parsed.content : source.text
      const titleIndex = parsed.ok === true ? title.toLowerCase().indexOf(needle) : -1
      const bodyIndex = body.toLowerCase().indexOf(needle)
      if (titleIndex < 0 && bodyIndex < 0) continue
      const where = titleIndex >= 0 && bodyIndex >= 0 ? 'both' : titleIndex >= 0 ? 'title' : 'body'
      const hitIndex = titleIndex >= 0 ? titleIndex : bodyIndex
      const hitText = titleIndex >= 0 ? title : body
      matches.push({
        name,
        title,
        snippet: makeSnippet(hitText, hitIndex, radius, query.length),
        where,
        // Not part of the public shape; used for deterministic ordering.
        updated: parsed.ok === true ? isoOr(parsed.updated, source.mtime) : source.mtime,
      })
    }
    matches.sort((left, right) => right.updated.localeCompare(left.updated) || left.name.localeCompare(right.name))
    const page = matches.slice(0, limit).map(match => ({
      name: match.name,
      title: match.title,
      snippet: match.snippet,
      where: match.where,
    }))
    return { ok: true, matches: page, count: page.length }
  } catch (error) {
    return fail(CODES.STORE, `搜索笔记失败：${messageOf(error)}`)
  }
}


/**
 * `note_edit({ name?|title?, title?, content?, tags? })` — edit one note in place.
 *
 * Keeps `created`; updates `updated`; if the title changes, the file is renamed
 * to the new slug unless another note already owns it.
 *
 * @param {{ name?: unknown, title?: unknown, content?: unknown, tags?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, now?: () => Date }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} edit result
 */
export async function noteEdit(args, env) {
  if (args?.name !== undefined && typeof args.name !== 'string') return fail(CODES.BAD_ARGS, 'name 必须是字符串')
  if (args?.title !== undefined && typeof args.title !== 'string') return fail(CODES.BAD_ARGS, 'title 必须是字符串')
  if (args?.content !== undefined && typeof args.content !== 'string') return fail(CODES.BAD_ARGS, 'content 必须是字符串')
  const sourceName = typeof args?.name === 'string' ? args.name.trim() : ''
  const sourceTitle = normalizeTitle(args?.fromTitle ?? args?.title)
  if (sourceName === '' && sourceTitle === '') return fail(CODES.BAD_ARGS, 'name 和 title 至少给一个')

  const hasContent = args?.content !== undefined
  const hasTitle = args?.newTitle !== undefined
  const hasTags = args?.tags !== undefined
  if (!hasContent && !hasTitle && !hasTags) return fail(CODES.BAD_ARGS, '至少给 content / title / tags 之一')

  const { store, roleId, failure } = resolveServices(env)
  if (failure !== undefined) return failure

  try {
    const current = findNoteForWrite(store, roleId, sourceName, sourceTitle)
    const nextTitle = hasTitle ? normalizeTitle(args.newTitle) : current.parsed.title
    if (nextTitle === '') return fail(CODES.BAD_ARGS, 'title 不能为空')
    if ([...nextTitle].length > MAX_TITLE_CHARS) return fail(CODES.BAD_ARGS, `title 最多 ${MAX_TITLE_CHARS} 个字符`)
    const nextContent = hasContent ? args.content : current.parsed.content
    if (typeof nextContent !== 'string') return fail(CODES.BAD_ARGS, 'content 必须是字符串')
    const limits = configOf(env)
    const bytes = Buffer.byteLength(nextContent, 'utf8')
    if (bytes > limits.maxNoteBytes) {
      return fail(CODES.TOO_LARGE, `正文 ${bytes} 字节，超过上限 ${limits.maxNoteBytes} 字节`, { bytes, max: limits.maxNoteBytes })
    }
    let nextTags = current.parsed.tags
    if (hasTags) {
      const tags = normalizeTags(args.tags)
      if (tags === undefined) return fail(CODES.BAD_ARGS, 'tags 必须是字符串数组')
      nextTags = tags
    }
    const created = isoOr(current.parsed.created, current.source.mtime)
    const updated = nowIso(env)
    const changedTitle = nextTitle !== current.parsed.title
    const targetName = changedTitle ? `${slugForTitle(nextTitle)}.md` : current.name
    if (targetName !== current.name) {
      const directory = noteDirectory(store, roleId)
      if (existsSync(path.join(directory, targetName))) {
        return fail(CODES.NOTE_EXISTS, `目标笔记 ${targetName} 已存在，未覆盖`)
      }
    }
    writeNoteFile(store, roleId, targetName, formatNote({ title: nextTitle, content: nextContent, tags: nextTags, created, updated }))
    if (targetName !== current.name) rmSync(noteFilePath(store, roleId, current.name), { force: true })
    appendNoteAudit(store, roleId, {
      action: 'edit', from: current.name, name: targetName, by: roleId, at: updated, bytes,
    })
    return {
      ok: true,
      name: targetName,
      title: nextTitle,
      path: `roles/${roleId}/notes/${targetName}`,
      created,
      updated,
      bytes,
      renamed: targetName !== current.name,
    }
  } catch (error) {
    if (error instanceof NoteError) return fail(error.code, error.message, error.extra)
    return fail(CODES.STORE, `编辑笔记失败：${messageOf(error)}`)
  }
}

/**
 * `note_delete({ name?|title?, confirm? })` — soft-delete one note into `.trash/`.
 *
 * The note disappears from list/read/search, but the Markdown bytes remain
 * under `roles/<roleId>/notes/.trash/` for recovery. An audit line is written.
 *
 * @param {{ name?: unknown, title?: unknown, confirm?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, now?: () => Date }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} delete result
 */
export async function noteDelete(args, env) {
  if (args?.name !== undefined && typeof args.name !== 'string') return fail(CODES.BAD_ARGS, 'name 必须是字符串')
  if (args?.title !== undefined && typeof args.title !== 'string') return fail(CODES.BAD_ARGS, 'title 必须是字符串')
  const rawName = typeof args?.name === 'string' ? args.name.trim() : ''
  const title = normalizeTitle(args?.title)
  if (rawName === '' && title === '') return fail(CODES.BAD_ARGS, 'name 和 title 至少给一个')
  if (args?.confirm === false) return fail(CODES.BAD_ARGS, '删除未确认')

  const { store, roleId, failure } = resolveServices(env)
  if (failure !== undefined) return failure

  try {
    const current = findNoteForWrite(store, roleId, rawName, title)
    const directory = noteDirectory(store, roleId)
    const trash = path.join(directory, '.trash')
    mkdirSync(trash, { recursive: true })
    const stamp = nowIso(env).replace(/[-:.TZ]/g, '')
    const destination = path.join(trash, `${stamp}-${current.name}`)
    renameSync(noteFilePath(store, roleId, current.name), destination)
    appendNoteAudit(store, roleId, {
      action: 'delete', name: current.name, trash: path.relative(directory, destination), by: roleId, at: nowIso(env),
    })
    return {
      ok: true,
      name: current.name,
      title: current.parsed.title,
      trash: `roles/${roleId}/notes/${path.relative(directory, destination)}`,
      deletedAt: nowIso(env),
    }
  } catch (error) {
    if (error instanceof NoteError) return fail(error.code, error.message, error.extra)
    return fail(CODES.STORE, `删除笔记失败：${messageOf(error)}`)
  }
}
