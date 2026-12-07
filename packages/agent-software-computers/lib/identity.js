/**
 * identity.js — B1: stable per-role OS identity (uid/gid/username/home/drive).
 *
 * The identity is company data, not container-local state: it survives
 * draftOut/draftIn, backend changes and restarts. It is created only for
 * admitted employees; the membership gate is re-checked on every call.
 *
 * @module agent-software-computers/identity
 */

/** Identity document relative to the company data root. */
export const IDENTITY_FILE = 'company-identity.json'
/** Append-only identity audit log. */
export const IDENTITY_LOG = 'identity-log.jsonl'

/** First stable uid (refactor3 used 1101+roster index). */
export const UID_BASE = 1101

/**
 * Stable username from a role id: lower-case, safe path segment.
 *
 * @param {string} roleId role id
 * @returns {string} username
 */
export function usernameFor(roleId) {
  const base = String(roleId ?? '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '')
  return base === '' ? 'employee' : base.slice(0, 32)
}

/**
 * Create the per-context identity service.
 *
 * @param {{ getStore: Function, getRoles: Function, logger?: any }} options services
 * @returns {object} identity service
 */
export function createIdentityService(options) {
  const getStore = options.getStore
  const getRoles = options.getRoles
  const logger = options.logger ?? console

  /**
   * @returns {any} store
   * @throws {Error} `E_NO_STORE`
   */
  function storeOrThrow() {
    const store = getStore?.()
    if (store === undefined || store === null || typeof store.readJson !== 'function') {
      const error = new Error('agentSoftwareStore 不可用：无法读写员工身份')
      error.code = 'E_NO_STORE'
      throw error
    }
    return store
  }

  /**
   * @returns {any | undefined} roles service
   */
  function roles() {
    return getRoles?.()
  }

  /**
   * Read the identity document.
   *
   * @param {any} store store
   * @returns {{ version: number, roles: Record<string, object> }} doc
   */
  function readDoc(store) {
    const doc = store.readJson(IDENTITY_FILE, { version: 1, roles: {} })
    const rows = doc?.roles
    return {
      version: 1,
      roles: rows !== null && typeof rows === 'object' && !Array.isArray(rows) ? rows : {},
    }
  }

  /**
   * Whether the role is admitted. Unknown roles service = allow (unit tests /
   * partial profiles); a present roles service is authoritative.
   *
   * @param {string} roleId role id
   * @returns {boolean} admitted
   */
  function isAdmitted(roleId) {
    const service = roles()
    if (service === undefined || typeof service.isAdmitted !== 'function') return true
    return service.isAdmitted(roleId) === true
  }

  /**
   * Resolve the stable roster index for uid allocation.
   *
   * @param {string} roleId role id
   * @returns {number} index, or -1
   */
  function rosterIndex(roleId) {
    const service = roles()
    if (service === undefined || typeof service.roster !== 'function') return -1
    try {
      const roster = service.roster({ includeOut: true, includeRetired: true })
      const employees = Array.isArray(roster?.employees) ? roster.employees : []
      return employees.findIndex(entry => String(entry.roleId ?? entry.templateId ?? '') === roleId)
    } catch {
      return -1
    }
  }

  /**
   * Allocate a unique username/uid for one role.
   *
   * @param {{ roles: Record<string, object> }} doc identity document
   * @param {string} roleId role id
   * @returns {{ username: string, uid: number }} allocation
   */
  function allocate(doc, roleId) {
    const usedUsers = new Set(Object.values(doc.roles).map(row => String(row?.username ?? '')))
    const usedUids = new Set(Object.values(doc.roles).map(row => Number(row?.uid)).filter(Number.isInteger))
    let username = usernameFor(roleId)
    let suffix = 2
    while (usedUsers.has(username)) {
      username = `${usernameFor(roleId)}-${suffix++}`.slice(0, 40)
    }
    const index = rosterIndex(roleId)
    let uid = index >= 0 ? UID_BASE + index : 2000 + (hash32(roleId) % 50000)
    while (usedUids.has(uid)) uid += 1
    return { username, uid }
  }

  /**
   * Ensure one admitted employee has a stable identity.
   *
   * @param {string} roleId role id
   * @returns {{ ok: true, roleId: string, identity: object } | { ok: false, code: string, error: string }} result
   */
  function ensure(roleId) {
    const id = String(roleId ?? '').trim()
    if (id === '') return { ok: false, code: 'E_BAD_ARGS', error: 'roleId 不能为空' }
    if (!isAdmitted(id)) return { ok: false, code: 'E_NOT_ADMITTED', error: `角色 ${id} 未进组（或已禁用）` }
    let store
    try {
      store = storeOrThrow()
    } catch (error) {
      return { ok: false, code: error.code ?? 'E_NO_STORE', error: error.message }
    }
    try {
      const doc = readDoc(store)
      const existing = doc.roles[id]
      if (existing !== undefined) return { ok: true, roleId: id, identity: { ...existing } }
      const { username, uid } = allocate(doc, id)
      const now = new Date().toISOString()
      const identity = {
        username,
        uid,
        gid: uid,
        home: `/home/${username}`,
        driveDir: `/mnt/drive/${username}`,
        createdAt: now,
        updatedAt: now,
        revision: 1,
      }
      doc.roles[id] = identity
      store.writeJson(IDENTITY_FILE, doc)
      try {
        store.appendJsonl(IDENTITY_LOG, { seq: nextSeq(store), at: now, roleId: id, action: 'create', ...identity })
      } catch (error) {
        logger.warn?.(`[computers] 写身份审计失败：${error?.message ?? error}`, error)
      }
      return { ok: true, roleId: id, identity: { ...identity } }
    } catch (error) {
      return { ok: false, code: error.code ?? 'E_STORE', error: error.message ?? String(error) }
    }
  }

  /**
   * Read one identity without creating it.
   *
   * @param {string} roleId role id
   * @returns {object | null} identity
   */
  function get(roleId) {
    try {
      const doc = readDoc(storeOrThrow())
      const row = doc.roles[String(roleId ?? '')]
      return row === undefined ? null : { ...row }
    } catch {
      return null
    }
  }

  /**
   * All identities, deterministic by uid.
   *
   * @returns {object[]} identities
   */
  function list() {
    try {
      const doc = readDoc(storeOrThrow())
      return Object.entries(doc.roles)
        .map(([roleId, row]) => ({ roleId, ...row }))
        .sort((left, right) => Number(left.uid) - Number(right.uid))
    } catch {
      return []
    }
  }

  /**
   * Ensure every currently admitted employee has an identity (idempotent).
   *
   * @returns {{ created: string[], skipped: string[] }} outcome
   */
  function reconcile() {
    const service = roles()
    const created = []
    const skipped = []
    if (service === undefined || typeof service.listAdmitted !== 'function') return { created, skipped }
    let admitted
    try {
      admitted = service.listAdmitted()
    } catch {
      return { created, skipped }
    }
    for (const role of Array.isArray(admitted) ? admitted : []) {
      const id = String(role?.id ?? role?.roleId ?? '')
      if (id === '') continue
      const result = ensure(id)
      if (result.ok === true) {
        if (result.identity.createdAt === result.identity.updatedAt) created.push(id)
        else skipped.push(id)
      } else skipped.push(id)
    }
    return { created, skipped }
  }

  /**
   * Panel data.
   *
   * @returns {{ ok: true, count: number, identities: object[] }} panel
   */
  function panel() {
    const identities = list()
    return { ok: true, count: identities.length, identities }
  }

  return { ensure, get, list, reconcile, panel }
}

/**
 * Small deterministic hash for roles outside the roster.
 *
 * @param {string} value text
 * @returns {number} unsigned 32-bit
 */
function hash32(value) {
  let hash = 2166136261
  for (const ch of String(value)) {
    hash ^= ch.codePointAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/**
 * Next audit sequence.
 *
 * @param {any} store store
 * @returns {number} seq
 */
function nextSeq(store) {
  try {
    return store.readJsonl(IDENTITY_LOG, { limit: 1 }).length === 0
      ? 1
      : Number(store.readJsonl(IDENTITY_LOG, { limit: 1 })[0]?.seq ?? 0) + 1
  } catch {
    return 1
  }
}
