/**
 * skill.js — the company skill library (`skills/<id>/SKILL.md`).
 *
 * This module is pure Node (no DSH imports) so the unit tests can run without a
 * DSH host. Files are written through `node:fs` because the store contract only
 * writes JSON/JSONL, but the data root comes from `agentSoftwareStore.path()`
 * and every resolved path is re-checked with `path.relative` and `realpath`, so
 * a skill id, a symlink, or a hand-edited directory cannot escape
 * `<root>/skills/`.
 *
 * ## SKILL.md
 *
 * ```markdown
 * ---
 * name: 发布检查
 * description: 上线前必须跑的检查清单
 * tags: release, checklist
 * created: 2026-11-27T00:00:00.000Z
 * updated: 2026-11-27T00:00:00.000Z
 * ---
 *
 * 正文（原样保存）
 * ```
 *
 * The id is the directory name (`skill_write` derives it from the name when not
 * given) and is restricted to `[a-z0-9][a-z0-9._-]{0,63}`. Attaching a skill
 * writes its id into the role's `profile.json` `skills` array — the field the
 * `Role` contract already exposes — and detaching removes it. The rest of the
 * profile is preserved.
 *
 * @module agent-software-tools-skill/skill
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync,
} from 'node:fs'
import path from 'node:path'

/** @typedef {{ ok: true } & Record<string, any>} OkResult */
/** @typedef {{ ok: false, code: string, error: string } & Record<string, any>} FailResult */

/** Tool error codes used by this plugin. */
export const CODES = Object.freeze({
  NO_ROLE: 'E_NO_ROLE',
  NO_STORE: 'E_NO_STORE',
  BAD_ARGS: 'E_BAD_ARGS',
  SKILL_EXISTS: 'E_SKILL_EXISTS',
  NO_SKILL: 'E_NO_SKILL',
  SKILL_LIMIT: 'E_SKILL_LIMIT',
  TOO_LARGE: 'E_TOO_LARGE',
  CORRUPT: 'E_CORRUPT_SKILL',
  FORBIDDEN: 'E_FORBIDDEN',
  PATH: 'E_PATH',
  ROLE_NOT_FOUND: 'E_ROLE_NOT_FOUND',
  ROLE_RETIRED: 'E_ROLE_RETIRED',
  STORE: 'E_STORE',
})

/** Skill id shape (also the directory name). */
export const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** Role ids become path segments. */
export const ROLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Default skill body bound (UTF-8 bytes). */
export const DEFAULT_MAX_SKILL_BYTES = 65_536
/** Default number of skills in the library. */
export const DEFAULT_MAX_SKILLS = 500
/** Default search snippet radius. */
export const DEFAULT_SNIPPET_RADIUS = 60
/** Default description bound. */
export const MAX_DESCRIPTION_CHARS = 500
/** Default name bound. */
export const MAX_NAME_CHARS = 200
/** Default tag bound. */
export const MAX_TAGS = 20
/** Default listing page size. */
export const DEFAULT_LIST_LIMIT = 100
/** Largest listing page size. */
export const MAX_LIST_LIMIT = 500
/** Default search page size. */
export const DEFAULT_SEARCH_LIMIT = 20
/** Largest search page size. */
export const MAX_SEARCH_LIMIT = 100
/** Largest number of skills attached to one role. */
export const MAX_ATTACHED = 50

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
 * @param {unknown} value raw value
 * @param {number} max maximum characters
 * @returns {string} text
 */
export function cleanText(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Collapse a text value to one line.
 *
 * @param {unknown} value raw value
 * @returns {string} one-line text
 */
export function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * Normalize a tag list.
 *
 * @param {unknown} value raw tags
 * @param {number} [max] maximum tags
 * @returns {string[] | undefined} tags, or undefined for a non-array
 */
export function normalizeTags(value, max = MAX_TAGS) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return undefined
  const tags = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const tag = oneLine(raw)
    if (tag === '' || tags.includes(tag)) continue
    tags.push(tag.slice(0, 50))
    if (tags.length >= max) break
  }
  return tags
}

/**
 * Resolve one positive integer setting.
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
 * @returns {object} normalized config
 */
export function normalizeConfig(config = {}) {
  const setting = value => (value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value)
  const managers = setting(config.managerTemplates)
  return {
    maxSkillBytes: intIn(setting(config.maxSkillBytes), DEFAULT_MAX_SKILL_BYTES, 1, 1_048_576),
    maxSkills: intIn(setting(config.maxSkills), DEFAULT_MAX_SKILLS, 1, 10_000),
    searchSnippetRadius: intIn(setting(config.searchSnippetRadius), DEFAULT_SNIPPET_RADIUS, 20, 200),
    maxIdChars: intIn(setting(config.maxIdChars), 64, 8, 64),
    managerTemplates: Array.isArray(managers) ? managers.filter(item => typeof item === 'string') : [],
    allowSelfAttach: setting(config.allowSelfAttach) === true,
  }
}

/**
 * Current ISO timestamp, injectable for deterministic tests.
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
 * Resolve the store service.
 *
 * @param {any} env plugin environment
 * @returns {{ ok: true, store: any } | FailResult} services
 */
export function resolveStore(env) {
  const store = env?.ctx?.get?.('agentSoftwareStore')
  if (store === undefined || store === null) {
    return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法读写技能库')
  }
  return { ok: true, store }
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
 * Read one role (roles service first, then profile.json on disk).
 *
 * @param {any} store store service
 * @param {any} roles roles service or undefined
 * @param {string} roleId role id
 * @returns {any | undefined} role
 */
export function readRole(store, roles, roleId) {
  if (!ROLE_ID_PATTERN.test(String(roleId ?? ''))) return undefined
  if (typeof roles?.get === 'function') {
    try {
      const role = roles.get(roleId)
      if (role !== undefined && role !== null) return role
    } catch {}
  }
  try {
    const profile = store.readJson(`roles/${roleId}/profile.json`, null)
    return profile !== null && typeof profile === 'object' && !Array.isArray(profile) ? profile : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the caller's role; null for the human main session.
 *
 * @param {{ store: any, roles: any, agent: any, config: object }} input input
 * @returns {{ ok: true, roleId: string | null, role: any | null, human: boolean } | FailResult} caller
 */
export function resolveCallerRole(input) {
  const roleId = callerRoleId(input.roles, input.agent)
  if (roleId === undefined) return { ok: true, roleId: null, role: null, human: true }
  const role = readRole(input.store, input.roles, roleId)
  if (role === undefined) return fail(CODES.NO_ROLE, `调用方角色 ${roleId} 不存在`)
  return { ok: true, roleId, role, human: false }
}

/**
 * Convert a name to a skill id.
 *
 * @param {string} name skill name
 * @param {number} [maxChars] id length cap
 * @returns {string} id
 */
export function slugForName(name, maxChars = 64) {
  const folded = String(name)
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fa5-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  // Ids are restricted to ASCII; a Chinese-only name falls back to a hash.
  const ascii = folded.replace(/[^a-z0-9-]/g, '').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '')
  if (ascii !== '') return ascii.slice(0, maxChars)
  return `skill-${createHash('sha256').update(String(name)).digest('hex').slice(0, 8)}`
}

/**
 * Validate one skill id.
 *
 * @param {unknown} value raw id
 * @returns {{ ok: true, id: string } | FailResult} validation
 */
export function normalizeSkillId(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    return fail(CODES.BAD_ARGS, 'id 不能为空')
  }
  const id = value.trim()
  if (!SKILL_ID_PATTERN.test(id) || id.includes('..')) {
    return fail(CODES.BAD_ARGS, `技能 id 必须是小写字母/数字开头，只含 a-z 0-9 . _ -，最长 64：${JSON.stringify(value)}`)
  }
  return { ok: true, id }
}

/**
 * Read the configured skill byte limit.
 *
 * @param {object} config normalized config
 * @returns {number} bytes
 */
export function maxSkillBytesOf(config) {
  return config.maxSkillBytes
}

/**
 * Parse SKILL.md.
 *
 * @param {string} text file contents
 * @returns {{ ok: true, name: string, description: string, tags: string[], created: string, updated: string, content: string } | { ok: false, reason: string }} parsed
 */
export function parseSkill(text) {
  if (typeof text !== 'string') return { ok: false, reason: '内容不是字符串' }
  const source = text.startsWith('\ufeff') ? text.slice(1) : text
  const opening = /^---[ \t]*\r?\n/.exec(source)
  if (opening === null) return { ok: false, reason: '缺少 frontmatter 起始分隔线' }
  const rest = source.slice(opening[0].length)
  const closing = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/.exec(rest)
  if (closing === null) return { ok: false, reason: '缺少 frontmatter 结束分隔线' }
  const fieldsText = rest.slice(0, closing.index)
  let content = rest.slice(closing.index + closing[0].length)
  if (content.startsWith('\r\n')) content = content.slice(2)
  else if (content.startsWith('\n')) content = content.slice(1)
  const fields = {}
  for (const line of fieldsText.split(/\r?\n/)) {
    if (line.trim() === '') continue
    const colon = line.indexOf(':')
    if (colon <= 0) return { ok: false, reason: `frontmatter 行缺少键：${line}` }
    fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim()
  }
  const name = oneLine(fields.name)
  if (name === '') return { ok: false, reason: 'frontmatter 缺少 name' }
  const tags = (fields.tags ?? '').split(',').map(tag => tag.trim()).filter(tag => tag !== '')
  return {
    ok: true,
    name,
    description: fields.description ?? '',
    tags,
    created: fields.created ?? '',
    updated: fields.updated ?? '',
    content,
  }
}

/**
 * Render SKILL.md.
 *
 * @param {{ name: string, description: string, tags: string[], created: string, updated: string, content: string }} skill fields
 * @returns {string} file contents
 */
export function formatSkill(skill) {
  const tags = skill.tags.length > 0 ? ` ${skill.tags.join(', ')}` : ''
  return `---\nname: ${oneLine(skill.name)}\ndescription: ${oneLine(skill.description)}\ntags:${tags}\ncreated: ${skill.created}\nupdated: ${skill.updated}\n---\n\n${skill.content}`
}

/**
 * Assert one path stays inside a directory (including through symlinks).
 *
 * @param {string} root directory that must contain the path
 * @param {string} target candidate path
 * @param {{ allowMissing?: boolean }} [options] whether a missing target is fine
 * @returns {void}
 * @throws {Error} `E_PATH` when the path escapes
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
  const realRoot = exists(resolvedRoot) ? realpathSync(resolvedRoot) : resolvedRoot
  const checkReal = (real, allowRoot = false) => {
    const realRelative = path.relative(realRoot, real)
    if ((allowRoot !== true && realRelative === '') || realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
      const error = new Error(`路径经符号链接越界：${target}`)
      error.code = CODES.PATH
      throw error
    }
  }
  if (exists(resolved)) {
    checkReal(realpathSync(resolved))
    return
  }
  // The target does not exist yet: verify its nearest existing ancestor
  // instead, but never walk above the library root.
  let cursor = path.dirname(resolved)
  while (cursor.length >= resolvedRoot.length) {
    if (exists(cursor)) {
      checkReal(realpathSync(cursor), true)
      return
    }
    if (cursor === resolvedRoot) return
    const next = path.dirname(cursor)
    if (next === cursor) return
    cursor = next
  }
}

/**
 * Skills root for one store.
 *
 * @param {any} store store service
 * @returns {string} absolute directory
 */
export function skillsRoot(store) {
  return store.path('skills')
}

/**
 * Directory and file for one skill, contained in the library root.
 *
 * @param {any} store store service
 * @param {string} id safe skill id
 * @returns {{ root: string, directory: string, file: string }} paths
 */
export function skillPaths(store, id) {
  const root = skillsRoot(store)
  const directory = path.join(root, id)
  const file = path.join(directory, 'SKILL.md')
  assertInside(root, directory)
  assertInside(root, file)
  return { root, directory, file }
}

/**
 * Atomically write one SKILL.md (temp file in the same directory + fsync + rename).
 *
 * @param {string} directory skill directory
 * @param {string} file target file
 * @param {string} text contents
 * @returns {void}
 */
export function atomicWrite(directory, file, text) {
  mkdirSync(directory, { recursive: true })
  const temporary = path.join(directory, `.SKILL.md.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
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
  } catch {
    // Some filesystems refuse directory fsync; the rename still happened.
  }
}

/**
 * List skill directory names.
 *
 * @param {any} store store service
 * @returns {string[]} candidate ids, sorted
 */
export function listSkillIds(store) {
  const names = store.list('skills')
  if (!Array.isArray(names)) return []
  return names
    .filter(name => typeof name === 'string' && SKILL_ID_PATTERN.test(name) && !name.startsWith('.'))
    .sort()
}

/**
 * Read one skill.
 *
 * @param {any} store store service
 * @param {string} id skill id
 * @returns {{ ok: true, id: string, skill: object, bytes: number } | FailResult} skill
 */
export function readSkill(store, id) {
  let paths
  try {
    paths = skillPaths(store, id)
  } catch (error) {
    return fail(error?.code ?? CODES.PATH, messageOf(error))
  }
  let text
  try {
    const stats = lstatSync(paths.file)
    if (stats.isSymbolicLink()) return fail(CODES.PATH, `SKILL.md 是符号链接，拒绝读取：${id}`)
    text = readFileSync(paths.file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return fail(CODES.NO_SKILL, `没有技能 ${id}`)
    return fail(CODES.STORE, `读取技能 ${id} 失败：${messageOf(error)}`)
  }
  const parsed = parseSkill(text)
  if (parsed.ok !== true) return fail(CODES.CORRUPT, `技能 ${id} 的 SKILL.md 无效：${parsed.reason}`)
  return { ok: true, id, skill: parsed, bytes: Buffer.byteLength(parsed.content, 'utf8') }
}

/**
 * Read every readable skill, skipping broken entries for listings/searches.
 *
 * @param {any} store store service
 * @param {(message: string, error?: unknown) => void} [log] logger
 * @returns {{ id: string, skill: object }[]} skills
 */
export function readAllSkills(store, log = () => {}) {
  const rows = []
  for (const id of listSkillIds(store)) {
    const result = readSkill(store, id)
    if (result.ok === true) rows.push({ id, skill: result.skill })
    else log(`跳过不可读技能 ${id}：${result.code} ${result.error}`)
  }
  return rows
}

/**
 * Build a snippet around one hit.
 *
 * @param {string} text source
 * @param {number} index hit index
 * @param {number} radius characters on each side
 * @param {number} [matchLength] hit length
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
 * Skills attached to a role's profile.
 *
 * @param {any} role role record
 * @returns {string[]} skill ids/names
 */
export function attachedSkills(role) {
  return Array.isArray(role?.skills) ? role.skills.filter(item => typeof item === 'string') : []
}

/**
 * `skill_write({ id?, name, description, content, tags?, overwrite? })`.
 *
 * @param {{ id?: unknown, name?: unknown, description?: unknown, content?: unknown, tags?: unknown, overwrite?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, now?: () => Date }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} write result
 */
export async function skillWrite(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const name = oneLine(args?.name)
  if (name === '') return fail(CODES.BAD_ARGS, 'name 必填且不能为空')
  if (name.length > MAX_NAME_CHARS) return fail(CODES.BAD_ARGS, `name 最多 ${MAX_NAME_CHARS} 个字符`)
  const description = oneLine(args?.description)
  if (description === '') return fail(CODES.BAD_ARGS, 'description 必填且不能为空（给其他角色看的一句话用途）')
  if (description.length > MAX_DESCRIPTION_CHARS) {
    return fail(CODES.BAD_ARGS, `description 最多 ${MAX_DESCRIPTION_CHARS} 个字符`)
  }
  const content = args?.content
  if (typeof content !== 'string' || content.trim() === '') {
    return fail(CODES.BAD_ARGS, 'content 必填且不能为空（SKILL.md 的正文）')
  }
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > config.maxSkillBytes) {
    return fail(CODES.TOO_LARGE, `正文 ${bytes} 字节，超过上限 ${config.maxSkillBytes}`, { bytes, max: config.maxSkillBytes })
  }
  const tags = normalizeTags(args?.tags)
  if (tags === undefined) return fail(CODES.BAD_ARGS, 'tags 必须是字符串数组')

  const services = resolveStore(env)
  if (services.ok !== true) return services
  const { store } = services

  let id
  if (args?.id !== undefined && args?.id !== null && String(args.id).trim() !== '') {
    const normalized = normalizeSkillId(args.id)
    if (normalized.ok !== true) return normalized
    id = normalized.id
  } else {
    id = slugForName(name, config.maxIdChars)
    const normalized = normalizeSkillId(id)
    if (normalized.ok !== true) return normalized
    id = normalized.id
  }

  let previous
  try {
    previous = readSkill(store, id)
  } catch (error) {
    return fail(CODES.STORE, `检查技能 ${id} 失败：${messageOf(error)}`)
  }
  if (previous.ok === true && args?.overwrite !== true) {
    return fail(CODES.SKILL_EXISTS, `技能 ${id} 已存在（${previous.skill.name}）；传 overwrite: true 覆盖`, { id })
  }
  if (previous.ok === false && previous.code !== CODES.NO_SKILL && args?.overwrite !== true) return previous

  if (previous.ok === false) {
    const count = listSkillIds(store).length
    if (count >= config.maxSkills) {
      return fail(CODES.SKILL_LIMIT, `技能库已满（${config.maxSkills} 条）`, { count, max: config.maxSkills })
    }
  }

  const at = nowIso(env)
  const created = previous.ok === true && previous.skill.created !== '' ? previous.skill.created : at
  const document = formatSkill({ name, description, tags, created, updated: at, content })
  try {
    const paths = skillPaths(store, id)
    assertInside(paths.root, paths.file)
    atomicWrite(paths.directory, paths.file, document)
  } catch (error) {
    return fail(error?.code ?? CODES.STORE, `写入技能 ${id} 失败：${messageOf(error)}`)
  }
  env.log?.('info', `技能 ${id} 已${previous.ok === true ? '更新' : '创建'}（${bytes} 字节）`)
  return {
    ok: true,
    id,
    name,
    description,
    tags,
    created,
    updated: at,
    bytes,
    path: `skills/${id}/SKILL.md`,
    replaced: previous.ok === true,
  }
}

/**
 * `skill_read({ id })`.
 *
 * @param {{ id?: unknown }} args tool arguments
 * @param {any} env plugin environment
 * @returns {Promise<OkResult | FailResult>} skill
 */
export async function skillRead(args, env) {
  const normalized = normalizeSkillId(args?.id)
  if (normalized.ok !== true) return normalized
  const services = resolveStore(env)
  if (services.ok !== true) return services
  const result = readSkill(services.store, normalized.id)
  if (result.ok !== true) return result
  return {
    ok: true,
    id: result.id,
    name: result.skill.name,
    description: result.skill.description,
    tags: result.skill.tags,
    created: result.skill.created,
    updated: result.skill.updated,
    content: result.skill.content,
    bytes: result.bytes,
    path: `skills/${result.id}/SKILL.md`,
  }
}

/**
 * `skill_list({ tag?, prefix?, attachedOnly?, limit? })`.
 *
 * @param {{ tag?: unknown, prefix?: unknown, attachedOnly?: unknown, limit?: unknown }} args tool arguments
 * @param {any} env plugin environment
 * @returns {Promise<OkResult | FailResult>} list
 */
export async function skillList(args, env) {
  let limit = DEFAULT_LIST_LIMIT
  if (args?.limit !== undefined && args?.limit !== null) {
    const number = Number(args.limit)
    if (!Number.isInteger(number) || number < 1 || number > MAX_LIST_LIMIT) {
      return fail(CODES.BAD_ARGS, `limit 必须是 1–${MAX_LIST_LIMIT} 的整数`)
    }
    limit = number
  }
  const services = resolveStore(env)
  if (services.ok !== true) return services
  const { store } = services
  const roles = env.ctx?.get?.('agentSoftwareRoles')
  const caller = resolveCallerRole({ store, roles, agent: env.agent, config: normalizeConfig(env.getConfig?.() ?? {}) })
  if (caller.ok !== true) return caller
  if (args?.attachedOnly === true && caller.roleId === null) {
    return fail(CODES.NO_ROLE, 'attachedOnly 需要角色身份：人类主会话请用 roleId 读取指定角色（P2 暂未开放）')
  }
  const where = caller.role === null ? [] : attachedSkills(caller.role)
  const tag = oneLine(args?.tag).toLowerCase()
  const prefix = oneLine(args?.prefix).toLowerCase()

  const rows = []
  for (const { id, skill } of readAllSkills(store, () => {})) {
    if (prefix !== '' && !id.startsWith(prefix)) continue
    if (tag !== '' && !skill.tags.some(item => item.toLowerCase() === tag)) continue
    const attached = where.includes(id) || where.includes(skill.name)
    if (args?.attachedOnly === true && !attached) continue
    rows.push({
      id,
      name: skill.name,
      description: skill.description,
      tags: skill.tags,
      updated: skill.updated,
      bytes: Buffer.byteLength(skill.content, 'utf8'),
      attached,
    })
    if (rows.length >= limit) break
  }
  return { ok: true, count: rows.length, total: listSkillIds(store).length, skills: rows }
}

/**
 * `skill_search({ query, limit? })`.
 *
 * @param {{ query?: unknown, limit?: unknown }} args tool arguments
 * @param {any} env plugin environment
 * @returns {Promise<OkResult | FailResult>} search result
 */
export async function skillSearch(args, env) {
  const query = oneLine(args?.query)
  if (query === '') return fail(CODES.BAD_ARGS, 'query 必填且不能为空')
  let limit = DEFAULT_SEARCH_LIMIT
  if (args?.limit !== undefined && args?.limit !== null) {
    const number = Number(args.limit)
    if (!Number.isInteger(number) || number < 1 || number > MAX_SEARCH_LIMIT) {
      return fail(CODES.BAD_ARGS, `limit 必须是 1–${MAX_SEARCH_LIMIT} 的整数`)
    }
    limit = number
  }
  const services = resolveStore(env)
  if (services.ok !== true) return services
  const { store } = services
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const needle = query.toLowerCase()
  const matches = []
  for (const { id, skill } of readAllSkills(store, () => {})) {
    const haystack = [skill.name, skill.description, ...skill.tags, skill.content].join('\n')
    const index = haystack.toLowerCase().indexOf(needle)
    if (index < 0) continue
    const occurrences = haystack.toLowerCase().split(needle).length - 1
    matches.push({
      id,
      name: skill.name,
      description: skill.description,
      tags: skill.tags,
      where: skill.name.toLowerCase().includes(needle) ? 'name'
        : skill.tags.some(tag => tag.toLowerCase().includes(needle)) ? 'tags'
          : skill.description.toLowerCase().includes(needle) ? 'description' : 'content',
      snippet: makeSnippet(haystack, index, config.searchSnippetRadius, query.length),
      score: occurrences + (skill.name.toLowerCase().includes(needle) ? 3 : 0),
    })
  }
  matches.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
  const page = matches.slice(0, limit).map(({ score, ...rest }) => rest)
  return { ok: true, count: page.length, total: matches.length, matches: page }
}

/**
 * Merge one skill id into a role profile's `skills` array.
 *
 * @param {{ store: any, roles: any, roleId: string, skillId: string, skillName: string, attach: boolean }} input attach input
 * @returns {{ ok: true, roleId: string, skills: string[], changed: boolean } | FailResult} result
 */
export function updateRoleSkills({ store, roles, roleId, skillId, skillName, attach }) {
  const role = readRole(store, roles, roleId)
  if (role === undefined) return fail(CODES.ROLE_NOT_FOUND, `没有角色 ${roleId}`)
  if (role.retired === true) return fail(CODES.ROLE_RETIRED, `角色 ${roleId} 已离职`)
  const current = attachedSkills(role)
  const matches = value => value === skillId || value === skillName
  const exists = current.some(matches)
  if (attach && exists) return { ok: true, roleId, skills: current, changed: false }
  if (!attach && !exists) return { ok: true, roleId, skills: current, changed: false }
  const next = attach
    ? [...current, skillId].slice(0, MAX_ATTACHED)
    : current.filter(value => !matches(value))
  try {
    const profile = store.readJson(`roles/${roleId}/profile.json`, null)
    if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) {
      return fail(CODES.ROLE_NOT_FOUND, `角色 ${roleId} 的 profile.json 不存在`)
    }
    store.writeJson(`roles/${roleId}/profile.json`, {
      ...profile,
      skills: next,
      updatedAt: new Date().toISOString(),
    })
  } catch (error) {
    return fail(CODES.STORE, `更新角色 ${roleId} 的技能失败：${messageOf(error)}`)
  }
  return { ok: true, roleId, skills: next, changed: true }
}

/**
 * `skill_attach({ skillId, roleId? })`.
 *
 * Attaching to another role requires the human main session or a manager
 * template (`managerTemplates`). Attaching to yourself requires
 * `allowSelfAttach: true`.
 *
 * @param {{ skillId?: unknown, roleId?: unknown }} args tool arguments
 * @param {any} env plugin environment
 * @returns {Promise<OkResult | FailResult>} attach result
 */
export async function skillAttach(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const normalizedSkill = normalizeSkillId(args?.skillId)
  if (normalizedSkill.ok !== true) return normalizedSkill
  const services = resolveStore(env)
  if (services.ok !== true) return services
  const { store } = services
  const roles = env.ctx?.get?.('agentSoftwareRoles')
  const caller = resolveCallerRole({ store, roles, agent: env.agent, config })
  if (caller.ok !== true) return caller

  const targetRaw = args?.roleId === undefined || args?.roleId === null || String(args.roleId).trim() === ''
    ? caller.roleId
    : String(args.roleId).trim()
  if (targetRaw === null) return fail(CODES.BAD_ARGS, 'roleId 必填：人类主会话需要指定要把技能挂给哪个角色')
  if (!ROLE_ID_PATTERN.test(targetRaw)) return fail(CODES.BAD_ARGS, `roleId 不合法：${JSON.stringify(targetRaw)}`)
  const skill = readSkill(store, normalizedSkill.id)
  if (skill.ok !== true) return skill

  if (caller.human !== true) {
    if (targetRaw !== caller.roleId && !config.managerTemplates.includes(String(caller.role?.templateId ?? ''))) {
      return fail(CODES.FORBIDDEN, `角色 ${caller.roleId} 不能给其他角色挂技能（managerTemplates 可配置）`)
    }
    if (targetRaw === caller.roleId && config.allowSelfAttach !== true) {
      return fail(CODES.FORBIDDEN, `角色 ${caller.roleId} 不能给自己挂技能（allowSelfAttach=true 可开放）`)
    }
  }

  const result = updateRoleSkills({
    store,
    roles,
    roleId: targetRaw,
    skillId: normalizedSkill.id,
    skillName: skill.skill.name,
    attach: true,
  })
  if (result.ok !== true) return result
  env.log?.('info', `技能 ${normalizedSkill.id} ${result.changed ? '挂到' : '已在'}角色 ${targetRaw}`)
  return {
    ok: true,
    roleId: targetRaw,
    skillId: normalizedSkill.id,
    name: skill.skill.name,
    skills: result.skills,
    changed: result.changed,
  }
}

/**
 * `skill_detach({ skillId, roleId? })`.
 *
 * @param {{ skillId?: unknown, roleId?: unknown }} args tool arguments
 * @param {any} env plugin environment
 * @returns {Promise<OkResult | FailResult>} detach result
 */
export async function skillDetach(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const normalizedSkill = normalizeSkillId(args?.skillId)
  if (normalizedSkill.ok !== true) return normalizedSkill
  const services = resolveStore(env)
  if (services.ok !== true) return services
  const { store } = services
  const roles = env.ctx?.get?.('agentSoftwareRoles')
  const caller = resolveCallerRole({ store, roles, agent: env.agent, config })
  if (caller.ok !== true) return caller

  const targetRaw = args?.roleId === undefined || args?.roleId === null || String(args.roleId).trim() === ''
    ? caller.roleId
    : String(args.roleId).trim()
  if (targetRaw === null) return fail(CODES.BAD_ARGS, 'roleId 必填：人类主会话需要指定要摘掉哪个角色的技能')
  if (!ROLE_ID_PATTERN.test(targetRaw)) return fail(CODES.BAD_ARGS, `roleId 不合法：${JSON.stringify(targetRaw)}`)

  if (caller.human !== true) {
    if (targetRaw !== caller.roleId && !config.managerTemplates.includes(String(caller.role?.templateId ?? ''))) {
      return fail(CODES.FORBIDDEN, `角色 ${caller.roleId} 不能修改其他角色的技能（managerTemplates 可配置）`)
    }
    if (targetRaw === caller.roleId && config.allowSelfAttach !== true) {
      return fail(CODES.FORBIDDEN, `角色 ${caller.roleId} 不能修改自己的技能（allowSelfAttach=true 可开放）`)
    }
  }

  const skill = readSkill(store, normalizedSkill.id)
  if (skill.ok !== true && skill.code !== CODES.NO_SKILL) return skill
  const result = updateRoleSkills({
    store,
    roles,
    roleId: targetRaw,
    skillId: normalizedSkill.id,
    skillName: skill.ok === true ? skill.skill.name : normalizedSkill.id,
    attach: false,
  })
  if (result.ok !== true) return result
  return {
    ok: true,
    roleId: targetRaw,
    skillId: normalizedSkill.id,
    skills: result.skills,
    changed: result.changed,
  }
}

/**
 * Skills attached to one role, as full records (best effort).
 *
 * @param {any} store store service
 * @param {any} roles roles service or undefined
 * @param {string} roleId role id
 * @returns {object} result
 */
export function skillsForRole(store, roles, roleId) {
  if (!ROLE_ID_PATTERN.test(String(roleId ?? ''))) {
    return { ok: false, code: CODES.BAD_ARGS, error: 'roleId 不合法', skills: [] }
  }
  const role = readRole(store, roles, roleId)
  if (role === undefined) return { ok: false, code: CODES.ROLE_NOT_FOUND, error: `没有角色 ${roleId}`, skills: [] }
  const attached = attachedSkills(role)
  const skills = []
  for (const value of attached) {
    const candidate = readSkill(store, value)
    if (candidate.ok === true) {
      skills.push({ id: candidate.id, name: candidate.skill.name, description: candidate.skill.description })
    } else {
      skills.push({ id: value, name: value, description: '', missing: true })
    }
  }
  return { ok: true, roleId, count: skills.length, skills }
}
