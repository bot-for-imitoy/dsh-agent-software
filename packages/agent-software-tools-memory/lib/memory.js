/**
 * memory.js — per-role long-term memory with a keyword inverted index.
 *
 * Storage is the SPEC's `roles/<roleId>/memory.jsonl`: one JSON record per line,
 * appended through `agentSoftwareStore.appendJsonl` (durable, one line per
 * memory). Deletion rewrites the whole file through an atomic temp+fsync+rename
 * helper, and exports are written the same way.
 *
 * Retrieval builds an in-memory inverted index on demand (there is no stale
 * cached index to invalidate). Tokens are ASCII words plus CJK bigrams, so a
 * Chinese query such as `部署` matches `部署流程` without a tokenizer
 * dependency. Scoring is deliberately simple: term frequency + explicit
 * keywords + tags + importance + recency.
 *
 * @module agent-software-tools-memory/memory
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, fsyncSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, statSync, writeSync,
} from 'node:fs'
import path from 'node:path'

/** @typedef {{ ok: true } & Record<string, any>} OkResult */
/** @typedef {{ ok: false, code: string, error: string } & Record<string, any>} FailResult */

/** Tool error codes used by this plugin. */
export const CODES = Object.freeze({
  NO_ROLE: 'E_NO_ROLE',
  NO_STORE: 'E_NO_STORE',
  BAD_ARGS: 'E_BAD_ARGS',
  TOO_LARGE: 'E_TOO_LARGE',
  MEMORY_LIMIT: 'E_MEMORY_LIMIT',
  NO_MEMORY: 'E_NO_MEMORY',
  ROLE_RETIRED: 'E_ROLE_RETIRED',
  STORE: 'E_STORE',
  PATH: 'E_PATH',
})

/** Role ids become path segments. */
export const ROLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Default number of memories per role. */
export const DEFAULT_MAX_ENTRIES = 2_000
/** Default text bound in characters. */
export const DEFAULT_MAX_TEXT_CHARS = 4_000
/** Default recall page size. */
export const DEFAULT_RECALL_LIMIT = 10
/** Largest recall page size. */
export const MAX_RECALL_LIMIT = 50
/** Default list page size. */
export const DEFAULT_LIST_LIMIT = 20
/** Largest list page size. */
export const MAX_LIST_LIMIT = 200
/** Largest number of records one export may contain. */
export const DEFAULT_MAX_EXPORT_ENTRIES = 5_000
/** Default dedupe window. */
export const DEFAULT_DEDUPE_WINDOW_MS = 60_000
/** Accepted export formats. */
export const EXPORT_FORMATS = Object.freeze(['json', 'jsonl', 'markdown'])
/** Default export directory, relative to the data root. */
export const DEFAULT_EXPORT_DIR = 'exports/memory'

/**
 * Build one failure result.
 *
 * @param {string} code stable error code
 * @param {string} error human readable reason
 * @param {Record<string, any>} [extra] additive fields
 * @returns {FailResult} failure
 */
export function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra }
}

/**
 * Render one thrown value as a message.
 *
 * @param {unknown} error thrown value
 * @returns {string} message
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Trim and bound one text argument.
 *
 * @param {unknown} value raw argument
 * @param {number} max maximum characters
 * @returns {string} text
 */
export function cleanText(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Resolve one integer setting.
 *
 * @param {unknown} value raw value
 * @param {number} fallback default
 * @param {number} min lower bound
 * @param {number} max upper bound
 * @returns {number} bounded integer
 */
function intIn(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) return fallback
  return number
}

/**
 * Normalize the plugin configuration.
 *
 * @param {object} [config] raw config
 * @returns {object} settings
 */
export function normalizeConfig(config = {}) {
  const setting = value => (value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value)
  const exportDir = String(setting(config.exportDir) ?? DEFAULT_EXPORT_DIR).trim().replace(/^\/+|\/+$/g, '')
  return {
    maxEntries: intIn(setting(config.maxEntries), DEFAULT_MAX_ENTRIES, 1, 100_000),
    maxTextChars: intIn(setting(config.maxTextChars), DEFAULT_MAX_TEXT_CHARS, 1, 200_000),
    maxTags: intIn(setting(config.maxTags), 20, 1, 100),
    maxKeys: intIn(setting(config.maxKeys), 32, 1, 256),
    defaultRecallLimit: intIn(setting(config.defaultRecallLimit), DEFAULT_RECALL_LIMIT, 1, MAX_RECALL_LIMIT),
    maxRecallLimit: intIn(setting(config.maxRecallLimit), MAX_RECALL_LIMIT, 1, MAX_RECALL_LIMIT),
    maxExportEntries: intIn(setting(config.maxExportEntries), DEFAULT_MAX_EXPORT_ENTRIES, 1, 100_000),
    exportDir: exportDir === '' ? DEFAULT_EXPORT_DIR : exportDir,
    dedupeWindowMs: intIn(setting(config.dedupeWindowMs), DEFAULT_DEDUPE_WINDOW_MS, 0, 86_400_000),
  }
}

/**
 * Current ISO timestamp, injectable for tests.
 *
 * @param {any} env plugin environment
 * @returns {string} ISO timestamp
 */
export function nowIso(env) {
  try {
    if (typeof env?.now === 'function') {
      const value = env.now()
      const date = value instanceof Date ? value : new Date(value)
      if (Number.isFinite(date.getTime())) return date.toISOString()
    }
  } catch {}
  return new Date().toISOString()
}

/**
 * Simulated date/time for one entry.
 *
 * @param {any} clock clock service or undefined
 * @returns {{ date: string, time: string }} stamp
 */
export function stamp(clock) {
  let live
  try {
    live = clock?.now?.()
  } catch {
    live = undefined
  }
  if (typeof live?.date === 'string' && typeof live?.time === 'string') {
    return { date: live.date, time: live.time }
  }
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  return {
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
  }
}

/**
 * Resolve the store service.
 *
 * @param {any} env plugin environment
 * @returns {{ ok: true, store: any, roles: any, clock: any } | FailResult} services
 */
export function resolveServices(env) {
  const get = name => {
    try {
      return env?.ctx?.get?.(name)
    } catch {
      return undefined
    }
  }
  const store = get('agentSoftwareStore')
  if (store === undefined || store === null) {
    return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法读写记忆')
  }
  return { ok: true, store, roles: get('agentSoftwareRoles'), clock: get('companyClock') }
}

/**
 * Read the caller's role id.
 *
 * @param {any} roles roles service
 * @param {any} agent calling agent
 * @returns {string | undefined} role id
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
 * Resolve and verify the caller's role.
 *
 * @param {{ roles: any, agent: any }} input input
 * @returns {{ ok: true, roleId: string, role: any } | FailResult} identity
 */
export function callerIdentity({ roles, agent }) {
  const roleId = callerRoleId(roles, agent)
  if (roleId === undefined) return fail(CODES.NO_ROLE, '当前调用方没有对应的公司角色，不能访问长期记忆')
  let role
  try {
    role = roles.get?.(roleId)
  } catch {
    role = undefined
  }
  if (role === undefined || role === null) return fail(CODES.NO_ROLE, `角色 ${roleId} 不存在`)
  if (role.retired === true) return fail(CODES.ROLE_RETIRED, `角色 ${roleId} 已离职`)
  return { ok: true, roleId, role }
}

/**
 * Resolve the acting role from `env.roleId` (service call) or the caller agent
 * (model tool). The service uses the explicit roleId; tools never set it.
 *
 * @param {{ roles: any, agent: any, roleId?: string }} input input
 * @returns {{ ok: true, roleId: string, role: any } | FailResult} identity
 */
export function actorIdentity({ roles, agent, roleId }) {
  if (typeof roleId === 'string' && roleId !== '') {
    if (!ROLE_ID_PATTERN.test(roleId)) return fail(CODES.BAD_ARGS, `roleId 不合法：${JSON.stringify(roleId)}`)
    let role
    try {
      role = roles.get?.(roleId)
    } catch {
      role = undefined
    }
    if (role === undefined || role === null) return fail(CODES.NO_ROLE, `角色 ${roleId} 不存在`)
    if (role.retired === true) return fail(CODES.ROLE_RETIRED, `角色 ${roleId} 已离职`)
    return { ok: true, roleId, role }
  }
  return callerIdentity({ roles, agent })
}

/**
 * Relative path of one role's memory file.
 *
 * @param {string} roleId safe role id
 * @returns {string} relative path
 */
export function memoryPath(roleId) {
  return `roles/${roleId}/memory.jsonl`
}

/**
 * Normalize a tag list.
 *
 * @param {unknown} value raw tags
 * @param {number} max maximum tags
 * @returns {string[] | undefined} tags, or undefined for a non-array
 */
export function normalizeTags(value, max = 20) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return undefined
  const tags = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const tag = raw.replace(/\s+/g, ' ').trim()
    if (tag === '' || tags.includes(tag)) continue
    tags.push(tag.slice(0, 50))
    if (tags.length >= max) break
  }
  return tags
}

/**
 * Normalize explicit keywords.
 *
 * @param {unknown} value raw keys
 * @param {number} max maximum keys
 * @returns {string[] | undefined} keys, or undefined for a non-array
 */
export function normalizeKeys(value, max = 32) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return undefined
  const keys = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const key = raw.trim().toLowerCase()
    if (key === '' || keys.includes(key)) continue
    keys.push(key.slice(0, 80))
    if (keys.length >= max) break
  }
  return keys
}

/**
 * Tokenize text into ASCII words and CJK bigrams.
 *
 * @param {string} text source text
 * @param {number} [max] maximum tokens
 * @returns {string[]} unique lowercase tokens
 */
export function tokenize(text, max = 32) {
  const source = String(text ?? '').toLowerCase()
  const tokens = []
  const add = token => {
    if (token === '' || tokens.includes(token)) return
    tokens.push(token)
  }
  for (const word of source.match(/[a-z0-9_]{2,}/g) ?? []) add(word)
  for (const run of source.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) add(run)
    else for (let index = 0; index + 1 < run.length; index += 1) add(run.slice(index, index + 2))
  }
  return tokens.slice(0, max)
}

/**
 * Normalize one stored memory record, tolerating hand edits.
 *
 * @param {any} raw record
 * @param {string} roleId role id
 * @param {string} [fallbackAt] timestamp for missing dates
 * @returns {object | null} record, or null for a non-object
 */
export function normalizeEntry(raw, roleId, fallbackAt = new Date().toISOString()) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const text = typeof raw.text === 'string' ? raw.text : ''
  if (text.trim() === '') return null
  const importance = Number(raw.importance)
  return {
    id: typeof raw.id === 'string' && raw.id !== '' ? raw.id : `mem-${createHash('sha256').update(`${fallbackAt}:${text}`).digest('hex').slice(0, 12)}`,
    roleId,
    at: typeof raw.at === 'string' && Number.isFinite(Date.parse(raw.at)) ? new Date(Date.parse(raw.at)).toISOString() : fallbackAt,
    date: typeof raw.date === 'string' ? raw.date : '',
    time: typeof raw.time === 'string' ? raw.time : '',
    text,
    tags: normalizeTags(raw.tags, 100) ?? [],
    keys: normalizeKeys(raw.keys, 256) ?? [],
    importance: Number.isInteger(importance) && importance >= 1 && importance <= 5 ? importance : 3,
    source: typeof raw.source === 'string' ? raw.source : '',
  }
}

/**
 * Read every memory of one role.
 *
 * @param {any} store store service
 * @param {string} roleId safe role id
 * @returns {object[]} entries
 * @throws when the store cannot read the file
 */
export function readMemory(store, roleId) {
  const raw = store.readJsonl(memoryPath(roleId), {})
  const rows = []
  for (const record of Array.isArray(raw) ? raw : []) {
    const entry = normalizeEntry(record, roleId)
    if (entry !== null) rows.push(entry)
  }
  return rows
}

/**
 * Build the inverted index for one role's memories.
 *
 * @param {object[]} entries entries
 * @returns {{ index: Map<string, Map<string, number>>, byId: Map<string, object> }} index
 */
export function buildIndex(entries) {
  const index = new Map()
  const byId = new Map()
  for (const entry of entries) {
    byId.set(entry.id, entry)
    const counts = new Map()
    for (const token of [...entry.keys, ...tokenize(entry.text, 256)]) {
      counts.set(token, (counts.get(token) ?? 0) + 1)
    }
    for (const [token, count] of counts) {
      if (!index.has(token)) index.set(token, new Map())
      index.get(token).set(entry.id, count)
    }
  }
  return { index, byId }
}

/**
 * Build a one-line snippet around the first query hit.
 *
 * @param {string} text entry text
 * @param {string[]} tokens query tokens
 * @param {number} radius characters on each side
 * @returns {string} snippet
 */
export function snippetOf(text, tokens, radius = 80) {
  const lower = text.toLowerCase()
  let index = -1
  let length = 0
  for (const token of tokens) {
    const found = lower.indexOf(token)
    if (found >= 0 && (index < 0 || found < index)) {
      index = found
      length = token.length
    }
  }
  if (index < 0) {
    const flat = text.replace(/\s+/g, ' ').trim()
    return flat.length <= radius * 2 ? flat : `${flat.slice(0, radius * 2)}…`
  }
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + length + radius)
  let snippet = text.slice(start, end).replace(/\s+/g, ' ').trim()
  if (start > 0) snippet = `…${snippet}`
  if (end < text.length) snippet = `${snippet}…`
  return snippet
}

/**
 * Assert one path stays inside a directory (symlink-aware).
 *
 * @param {string} root directory
 * @param {string} target candidate
 * @returns {void}
 * @throws {Error} `E_PATH` when it escapes
 */
export function assertInside(root, target) {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(target)
  const relative = path.relative(resolvedRoot, resolved)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    const error = new Error(`路径越界：${target}`)
    error.code = CODES.PATH
    throw error
  }
  const exists = candidate => {
    try {
      statSync(candidate)
      return true
    } catch {
      return false
    }
  }
  if (exists(resolved)) {
    const realRoot = exists(resolvedRoot) ? realpathSync(resolvedRoot) : resolvedRoot
    const real = realpathSync(resolved)
    const realRelative = path.relative(realRoot, real)
    if (realRelative === '' || realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
      const error = new Error(`路径经符号链接越界：${target}`)
      error.code = CODES.PATH
      throw error
    }
  }
}

/**
 * Data-root subtrees that hold runtime state rather than user output.
 *
 * An export may never land in one of these, whatever the extension: writing
 * `roles/<id>/memory.jsonl` would rewrite the memory log the export is meant to
 * describe, and the rest are the company's live records.
 */
export const PROTECTED_EXPORT_TREES = Object.freeze([
  'roles', 'mail', 'hr', 'client', 'panel', 'journals', 'events', 'skills',
])

/**
 * Assert one export destination stays inside the export area.
 *
 * `assertInside(store.root, …)` alone is not enough: it happily accepts
 * `company.json` or `roles/ada/memory.jsonl`, so `memory_export` could
 * overwrite the company state or a role's memory log (MEM-1). An export is
 * output, so it belongs under the export area — the top-level segment of
 * `config.exportDir`, i.e. `exports/` by default. The area is the whole
 * `exports/` tree rather than `exportDir` itself so that
 * `exports/custom/ada.jsonl` keeps working (it is an existing, deliberate
 * destination); `exportDir` only decides where the *default* path goes.
 *
 * `format: 'jsonl'` is a real export format whose default destination is
 * `exports/memory/<role>-<ts>.jsonl`, so `.jsonl` is refused **outside** the
 * area only, never inside it.
 *
 * @param {string} root absolute data root
 * @param {string} exportDir configured export directory, relative to `root`
 * @param {string} target absolute candidate path
 * @returns {void}
 * @throws {Error} `E_PATH` when the destination is outside the export area
 */
export function assertExportDestination(root, exportDir, target) {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(target)
  const relative = path.relative(resolvedRoot, resolved)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    const error = new Error(`路径越界：${target}`)
    error.code = CODES.PATH
    throw error
  }
  const segments = relative.split(path.sep).filter(segment => segment !== '')
  const top = segments[0] ?? ''
  if (PROTECTED_EXPORT_TREES.includes(top)) {
    const error = new Error(`导出不能写入运行时数据目录 ${top}/：${target}`)
    error.code = CODES.PATH
    throw error
  }
  const areaName = String(exportDir ?? DEFAULT_EXPORT_DIR)
    .split('/')
    .filter(segment => segment !== '' && segment !== '.')[0] ?? ''
  const area = path.resolve(resolvedRoot, areaName)
  const inArea = path.relative(area, resolved)
  if (areaName === '' || inArea === '' || inArea.startsWith('..') || path.isAbsolute(inArea)) {
    const error = new Error(`导出只能写到 ${areaName || DEFAULT_EXPORT_DIR}/ 下：${target}`)
    error.code = CODES.PATH
    throw error
  }
}

/**
 * Atomically replace one file.
 *
 * @param {string} file absolute path
 * @param {string} text contents
 * @returns {void}
 */
export function atomicWrite(file, text) {
  const directory = path.dirname(file)
  mkdirSync(directory, { recursive: true })
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
  let fd
  try {
    fd = openSync(temporary, 'wx', 0o600)
    writeSync(fd, text, null, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temporary, file)
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
    try { rmSync(temporary, { force: true }) } catch {}
    throw error
  }
  try {
    const dirFd = openSync(directory, 'r')
    try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
  } catch {}
}

/**
 * Rewrite one role's memory file atomically.
 *
 * @param {any} store store service
 * @param {string} roleId safe role id
 * @param {object[]} entries entries
 * @returns {void}
 */
export function writeMemory(store, roleId, entries) {
  const file = store.path(memoryPath(roleId))
  assertInside(store.root, file)
  atomicWrite(file, entries.map(entry => `${JSON.stringify(entry)}\n`).join(''))
}

/**
 * `remember({ text, tags?, keys?, importance?, source? })`.
 *
 * @param {{ text?: unknown, tags?: unknown, keys?: unknown, importance?: unknown, source?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, now?: () => Date }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} remember result
 */
export async function remember(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const text = cleanText(args?.text, config.maxTextChars + 1)
  if (text === '') return fail(CODES.BAD_ARGS, 'text 必填且不能为空')
  if (text.length > config.maxTextChars) {
    return fail(CODES.TOO_LARGE, `text ${text.length} 字符，超过上限 ${config.maxTextChars}`, {
      chars: text.length,
      max: config.maxTextChars,
    })
  }
  const tags = normalizeTags(args?.tags, config.maxTags)
  if (tags === undefined) return fail(CODES.BAD_ARGS, 'tags 必须是字符串数组')
  const keys = normalizeKeys(args?.keys, config.maxKeys)
  if (keys === undefined) return fail(CODES.BAD_ARGS, 'keys 必须是字符串数组')
  let importance = 3
  if (args?.importance !== undefined && args?.importance !== null) {
    const number = Number(args.importance)
    if (!Number.isInteger(number) || number < 1 || number > 5) return fail(CODES.BAD_ARGS, 'importance 必须是 1–5 的整数')
    importance = number
  }
  const source = cleanText(args?.source, 200)

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const identity = actorIdentity({ roles: services.roles, agent: env.agent, roleId: env.roleId })
  if (identity.ok !== true) return identity
  const { roleId } = identity

  let entries
  try {
    entries = readMemory(services.store, roleId)
  } catch (error) {
    return fail(CODES.STORE, `读取记忆失败：${messageOf(error)}`)
  }

  const at = nowIso(env)
  if (config.dedupeWindowMs > 0) {
    const duplicate = entries.find(entry => entry.text === text && Math.abs(Date.parse(at) - Date.parse(entry.at)) <= config.dedupeWindowMs)
    if (duplicate !== undefined) {
      return {
        ok: true,
        id: duplicate.id,
        duplicate: true,
        at: duplicate.at,
        tags: duplicate.tags,
        keys: duplicate.keys,
        count: entries.length,
      }
    }
  }
  if (entries.length >= config.maxEntries) {
    return fail(CODES.MEMORY_LIMIT, `角色 ${roleId} 的记忆已达上限 ${config.maxEntries} 条`, {
      count: entries.length,
      max: config.maxEntries,
    })
  }

  const tokens = tokenize(text, config.maxKeys)
  const mergedKeys = [...new Set([...keys, ...tokens])].slice(0, Math.max(config.maxKeys, keys.length))
  const current = stamp(services.clock)
  const entry = {
    id: `mem-${randomUUID()}`,
    roleId,
    at,
    date: current.date,
    time: current.time,
    text,
    tags,
    keys: mergedKeys,
    importance,
    source,
  }
  try {
    services.store.appendJsonl(memoryPath(roleId), entry)
  } catch (error) {
    return fail(CODES.STORE, `写入记忆失败：${messageOf(error)}`)
  }
  env.log?.('info', `角色 ${roleId} 记住 ${entry.id}（${tokens.length} 个关键词）`)
  return { ok: true, id: entry.id, at, tags, keys: mergedKeys, importance, count: entries.length + 1 }
}

/**
 * `recall({ query, tags?, mode?, limit? })`.
 *
 * @param {{ query?: unknown, tags?: unknown, mode?: unknown, limit?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} recall result
 */
export async function recall(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const query = cleanText(args?.query, 500)
  if (query === '') return fail(CODES.BAD_ARGS, 'query 必填且不能为空')
  const tokens = tokenize(query, config.maxKeys)
  if (tokens.length === 0) return fail(CODES.BAD_ARGS, 'query 里没有可检索的关键词（至少 2 个 ASCII 字符或 1 个汉字）')
  const mode = args?.mode === undefined || args?.mode === null ? 'or' : args.mode
  if (mode !== 'or' && mode !== 'and') return fail(CODES.BAD_ARGS, 'mode 必须是 or 或 and')
  let limit = config.defaultRecallLimit
  if (args?.limit !== undefined && args?.limit !== null) {
    const number = Number(args.limit)
    if (!Number.isInteger(number) || number < 1 || number > config.maxRecallLimit) {
      return fail(CODES.BAD_ARGS, `limit 必须是 1–${config.maxRecallLimit} 的整数`)
    }
    limit = number
  }
  const filters = normalizeTags(args?.tags, config.maxTags)
  if (filters === undefined) return fail(CODES.BAD_ARGS, 'tags 必须是字符串数组')

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const identity = actorIdentity({ roles: services.roles, agent: env.agent, roleId: env.roleId })
  if (identity.ok !== true) return identity
  const { roleId } = identity

  let entries
  try {
    entries = readMemory(services.store, roleId)
  } catch (error) {
    return fail(CODES.STORE, `读取记忆失败：${messageOf(error)}`)
  }
  const { index } = buildIndex(entries)
  const wanted = new Set(tokens)
  const now = Date.parse(nowIso(env))
  const matches = []
  for (const entry of entries) {
    if (filters.length > 0 && !filters.some(tag => entry.tags.includes(tag))) continue
    const hitTokens = []
    let frequency = 0
    for (const token of wanted) {
      const postings = index.get(token)
      const count = postings?.get(entry.id) ?? 0
      if (count > 0) {
        hitTokens.push(token)
        frequency += count
      }
    }
    if (hitTokens.length === 0) continue
    if (mode === 'and' && hitTokens.length < wanted.size) continue
    const keyBoost = hitTokens.filter(token => entry.keys.includes(token)).length * 2
    const tagBoost = hitTokens.filter(token => entry.tags.includes(token)).length
    const ageDays = Number.isFinite(now) ? Math.max(0, (now - Date.parse(entry.at)) / 86_400_000) : 0
    const recency = 1 / (1 + ageDays / 30)
    matches.push({
      entry,
      score: (1 + Math.log1p(frequency)) + keyBoost + tagBoost + entry.importance * 0.5 + recency,
      hitTokens,
    })
  }
  matches.sort((left, right) => right.score - left.score || right.entry.at.localeCompare(left.entry.at))
  const results = matches.slice(0, limit).map(match => ({
    id: match.entry.id,
    at: match.entry.at,
    text: match.entry.text,
    snippet: snippetOf(match.entry.text, tokens),
    tags: match.entry.tags,
    importance: match.entry.importance,
    score: Math.round(match.score * 1000) / 1000,
    matched: match.hitTokens,
  }))
  return { ok: true, query, mode, count: results.length, total: matches.length, results }
}

/**
 * `memory_list({ tag?, since?, limit? })`.
 *
 * @param {{ tag?: unknown, since?: unknown, limit?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} list
 */
export async function memoryList(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  let limit = DEFAULT_LIST_LIMIT
  if (args?.limit !== undefined && args?.limit !== null) {
    const number = Number(args.limit)
    if (!Number.isInteger(number) || number < 1 || number > MAX_LIST_LIMIT) {
      return fail(CODES.BAD_ARGS, `limit 必须是 1–${MAX_LIST_LIMIT} 的整数`)
    }
    limit = number
  }
  let sinceMs
  if (args?.since !== undefined && args?.since !== null) {
    sinceMs = typeof args.since === 'string' ? Date.parse(args.since) : Number.NaN
    if (!Number.isFinite(sinceMs)) return fail(CODES.BAD_ARGS, 'since 必须是合法的 ISO 时间')
  }
  const tag = typeof args?.tag === 'string' ? args.tag.trim() : ''

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const identity = actorIdentity({ roles: services.roles, agent: env.agent, roleId: env.roleId })
  if (identity.ok !== true) return identity
  const { roleId } = identity

  let entries
  try {
    entries = readMemory(services.store, roleId)
  } catch (error) {
    return fail(CODES.STORE, `读取记忆失败：${messageOf(error)}`)
  }
  const filtered = entries
    .filter(entry => tag === '' || entry.tags.includes(tag))
    .filter(entry => sinceMs === undefined || Date.parse(entry.at) >= sinceMs)
    .sort((left, right) => right.at.localeCompare(left.at))
  const items = filtered.slice(0, limit).map(entry => ({
    id: entry.id,
    at: entry.at,
    text: entry.text,
    tags: entry.tags,
    importance: entry.importance,
    source: entry.source,
  }))
  return { ok: true, roleId, count: items.length, total: filtered.length, items }
}

/**
 * `memory_export({ format?, destPath?, limit? })`.
 *
 * @param {{ format?: unknown, destPath?: unknown, limit?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, now?: () => Date }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} export result
 */
export async function memoryExport(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const format = args?.format === undefined || args?.format === null ? 'json' : args.format
  if (!EXPORT_FORMATS.includes(format)) return fail(CODES.BAD_ARGS, `format 必须是 ${EXPORT_FORMATS.join(' / ')} 之一`)
  let limit = config.maxExportEntries
  if (args?.limit !== undefined && args?.limit !== null) {
    const number = Number(args.limit)
    if (!Number.isInteger(number) || number < 1 || number > config.maxExportEntries) {
      return fail(CODES.BAD_ARGS, `limit 必须是 1–${config.maxExportEntries} 的整数`)
    }
    limit = number
  }

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const identity = actorIdentity({ roles: services.roles, agent: env.agent, roleId: env.roleId })
  if (identity.ok !== true) return identity
  const { roleId } = identity

  let entries
  try {
    entries = readMemory(services.store, roleId)
  } catch (error) {
    return fail(CODES.STORE, `读取记忆失败：${messageOf(error)}`)
  }
  entries.sort((left, right) => left.at.localeCompare(right.at))
  const page = entries.slice(-limit)
  const content = renderExport(page, format)
  const extension = format === 'markdown' ? 'md' : format
  const stampText = nowIso(env).replace(/[:.]/g, '-')
  const destination = args?.destPath === undefined || args?.destPath === null || String(args.destPath).trim() === ''
    ? `${config.exportDir}/${roleId}-${stampText}.${extension}`
    : String(args.destPath).trim()
  if (path.isAbsolute(destination)) {
    return fail(CODES.BAD_ARGS, 'destPath 必须是数据目录内的相对路径（例如 exports/memory/ada.json）')
  }
  let file
  try {
    file = services.store.path(destination)
    assertInside(services.store.root, file)
    assertExportDestination(services.store.root, config.exportDir, file)
  } catch (error) {
    return fail(CODES.PATH, `导出路径不合法：${messageOf(error)}`)
  }
  try {
    atomicWrite(file, content)
  } catch (error) {
    return fail(CODES.STORE, `写入导出文件失败：${messageOf(error)}`)
  }
  env.log?.('info', `角色 ${roleId} 导出 ${page.length} 条记忆到 ${destination}`)
  return {
    ok: true,
    roleId,
    format,
    path: destination,
    entries: page.length,
    bytes: Buffer.byteLength(content, 'utf8'),
    content,
  }
}

/**
 * Render entries in one export format.
 *
 * @param {object[]} entries entries
 * @param {'json'|'jsonl'|'markdown'} format format
 * @returns {string} export text
 */
export function renderExport(entries, format) {
  if (format === 'jsonl') return entries.map(entry => `${JSON.stringify(entry)}\n`).join('')
  if (format === 'markdown') {
    const lines = ['# 长期记忆', '']
    for (const entry of entries) {
      lines.push(`## ${entry.at}${entry.tags.length > 0 ? ` · ${entry.tags.join(', ')}` : ''}`)
      lines.push('')
      lines.push(entry.text)
      lines.push('')
    }
    return lines.join('\n')
  }
  return `${JSON.stringify({ exportedAt: new Date().toISOString(), count: entries.length, entries }, null, 2)}\n`
}

/**
 * `forget({ id })` — atomically rewrite the role's memory file without one entry.
 *
 * @param {{ id?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} forget result
 */
export async function forget(args, env) {
  const id = cleanText(args?.id, 200)
  if (id === '') return fail(CODES.BAD_ARGS, 'id 不能为空')

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const identity = actorIdentity({ roles: services.roles, agent: env.agent, roleId: env.roleId })
  if (identity.ok !== true) return identity
  const { roleId } = identity

  let entries
  try {
    entries = readMemory(services.store, roleId)
  } catch (error) {
    return fail(CODES.STORE, `读取记忆失败：${messageOf(error)}`)
  }
  const next = entries.filter(entry => entry.id !== id)
  if (next.length === entries.length) return fail(CODES.NO_MEMORY, `没有记忆 ${id}`)
  try {
    writeMemory(services.store, roleId, next)
  } catch (error) {
    return fail(CODES.STORE, `删除记忆失败：${messageOf(error)}`)
  }
  env.log?.('info', `角色 ${roleId} 删除记忆 ${id}`)
  return { ok: true, roleId, id, deleted: true, count: next.length }
}

/**
 * Memories for one role (service/panel helper).
 *
 * @param {any} store store service
 * @param {string} roleId role id
 * @param {number} [limit] page size
 * @returns {object} result
 */
export function memoryForRole(store, roleId, limit = 20) {
  if (!ROLE_ID_PATTERN.test(String(roleId ?? ''))) {
    return { ok: false, code: CODES.BAD_ARGS, error: 'roleId 不合法', entries: [] }
  }
  try {
    const entries = readMemory(store, roleId).sort((left, right) => right.at.localeCompare(left.at))
    const page = entries.slice(0, Math.max(1, Math.min(Number(limit) || 20, MAX_LIST_LIMIT)))
    return { ok: true, roleId, count: page.length, total: entries.length, entries: page }
  } catch (error) {
    return { ok: false, code: CODES.STORE, error: messageOf(error), entries: [] }
  }
}

/**
 * Export content without writing a file (used by the service).
 *
 * @param {any} store store service
 * @param {string} roleId role id
 * @param {{ format?: string, limit?: number }} [options] options
 * @returns {object} result
 */
export function exportForRole(store, roleId, options = {}) {
  if (!ROLE_ID_PATTERN.test(String(roleId ?? ''))) {
    return { ok: false, code: CODES.BAD_ARGS, error: 'roleId 不合法' }
  }
  const format = EXPORT_FORMATS.includes(options.format) ? options.format : 'json'
  try {
    const entries = readMemory(store, roleId).sort((left, right) => left.at.localeCompare(right.at))
    const limit = Math.max(1, Math.min(Number(options.limit) || DEFAULT_MAX_EXPORT_ENTRIES, DEFAULT_MAX_EXPORT_ENTRIES))
    const page = entries.slice(-limit)
    return { ok: true, roleId, format, entries: page.length, content: renderExport(page, format) }
  } catch (error) {
    return { ok: false, code: CODES.STORE, error: messageOf(error) }
  }
}

/**
 * Read one raw line count for the panel (never throws).
 *
 * @param {any} store store service
 * @param {string} roleId role id
 * @returns {number} count
 */
export function memoryCount(store, roleId) {
  try {
    return readMemory(store, roleId).length
  } catch {
    return 0
  }
}

