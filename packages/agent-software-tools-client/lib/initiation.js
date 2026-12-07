/**
 * initiation.js — A: client-initiated talk/email, live-talk lock, End chat.
 *
 * The customer remains a single panel window. Only `talk` takes the company
 * live-talk lock; email and employee→client requests are asynchronous.
 *
 * @module agent-software-tools-client/initiation
 */
import { randomUUID } from 'node:crypto'
import { INBOX_FILE, fail } from './client.js'

/** Live talk lock file. */
export const LOCK_FILE = 'client/lock.json'
/** Customer-initiated action audit. */
export const AUDIT_FILE = 'client/audit.jsonl'

/** Read the current lock (defensive). */
export function readLock(store) {
  const raw = store.readJson(LOCK_FILE, { active: false, roleId: null })
  if (raw === null || typeof raw !== 'object' || raw.active !== true || typeof raw.roleId !== 'string') {
    return { active: false, roleId: null, threadId: null, mode: null, startedAt: null, atVirtual: null }
  }
  return raw
}

/** Write the lock atomically. */
export function writeLock(store, lock) {
  store.writeJson(LOCK_FILE, lock)
}

/** Append an audit record (best effort, no message body). */
export function appendAudit(store, record) {
  try { store.appendJsonl(AUDIT_FILE, record) } catch {}
}

/**
 * Create the client-initiated service methods.
 *
 * @param {{ ctx: any, getConfig?: Function, logger?: any }} options services
 * @returns {object} methods
 */
export function createClientInitiation(options) {
  const { ctx } = options
  const storeOf = () => ctx.get('agentSoftwareStore')
  const rolesOf = () => ctx.get('agentSoftwareRoles')
  const clockIso = () => {
    try {
      const now = ctx.get('companyClock')?.now?.()
      return now && typeof now.date === 'string' && typeof now.time === 'string' ? `${now.date}T${now.time}:00` : null
    } catch { return null }
  }

  /** @returns {object[]} admitted targets */
  function targets() {
    const roles = rolesOf()
    if (roles === undefined || typeof roles.listAdmitted !== 'function') return []
    let rows = []
    try { rows = roles.listAdmitted() } catch { rows = [] }
    return (Array.isArray(rows) ? rows : []).map(role => ({
      roleId: String(role.id ?? role.roleId ?? ''),
      name: String(role.name ?? role.id ?? ''),
      title: String(role.title ?? ''),
      group: String(role.group ?? ''),
      state: String(role.state ?? 'offline'),
      // Future employee-mode readiness hook; today admitted is the only gate.
      ready: true,
    })).filter(row => row.roleId !== '').sort((left, right) => {
      const lead = (row) => /^leadership/i.test(row.group) ? 0 : 1
      return lead(left) - lead(right) || left.group.localeCompare(right.group) || left.roleId.localeCompare(right.roleId)
    })
  }

  /**
   * Send one client-initiated message.
   *
   * @param {{ roleId?: unknown, mode?: unknown, text?: unknown }} input fields
   * @returns {Promise<object>} result
   */
  async function sendToRole(input) {
    const store = storeOf()
    if (store === undefined) return fail('E_NO_STORE', 'agentSoftwareStore 不可用')
    const roles = rolesOf()
    const roleId = String(input?.roleId ?? '').trim()
    const mode = String(input?.mode ?? 'talk') === 'email' ? 'email' : 'talk'
    const text = String(input?.text ?? '').trim()
    if (roleId === '') return fail('E_BAD_ARGS', 'roleId 不能为空')
    if (text === '') return fail('E_BAD_ARGS', '消息不能为空')
    if (roles === undefined || typeof roles.get !== 'function' || roles.get(roleId) === undefined) return fail('E_ROLE_NOT_FOUND', `没有角色 ${roleId}`)
    if (typeof roles.isAdmitted === 'function' && roles.isAdmitted(roleId) !== true) return fail('E_NOT_ADMITTED', `角色 ${roleId} 未进组`)
    const role = roles.get(roleId)
    if (role.disabled === true) return fail('E_DISABLED', `角色 ${roleId} 已禁用`)

    const now = new Date().toISOString()
    const atVirtual = clockIso()
    let lock = readLock(store)
    if (mode === 'talk') {
      if (lock.active && lock.roleId !== roleId) {
        return fail('E_CLIENT_BUSY', `客户正在和 ${lock.roleId} 进行 live talk；先 End chat`)
      }
      if (!lock.active) {
        lock = { active: true, roleId, threadId: roleId, mode: 'talk', startedAt: now, atVirtual }
        writeLock(store, lock)
      }
    }
    const record = {
      id: randomUUID(),
      roleId,
      roleName: String(role.name ?? roleId),
      direction: 'to_role',
      mode,
      threadId: roleId,
      message: text,
      body: text,
      status: 'sent',
      by: 'client',
      at: now,
      atVirtual,
    }
    try { store.appendJsonl(INBOX_FILE, record) } catch (error) {
      if (mode === 'talk') writeLock(store, { active: false, roleId: null, threadId: null, mode: null, startedAt: null, atVirtual: null, closedAt: now })
      return fail('E_STORE', `写客户消息失败：${error?.message ?? error}`)
    }
    let delivery = { mode, delivered: false }
    try {
      if (mode === 'talk') {
        await roles.wake(roleId, text, { kind: 'reply' })
        delivery = { mode, delivered: true }
      } else {
        const email = ctx.get('agentSoftwareEmail')
        if (email && typeof email.send === 'function') {
          await email.send({ to: roleId, subject: 'Message from the client', body: text })
          delivery = { mode, delivered: true, channel: 'email' }
        } else {
          delivery = { mode, delivered: false, channel: 'thread-only', warning: 'email service unavailable; message kept in the client thread' }
        }
      }
    } catch (error) {
      if (mode === 'talk') writeLock(store, { active: false, roleId: null, threadId: null, mode: null, startedAt: null, atVirtual: null, closedAt: now })
      appendAudit(store, { at: now, action: 'client_send_failed', roleId, mode, code: String(error?.code ?? 'E_DELIVERY') })
      return fail(String(error?.code ?? 'E_DELIVERY'), `客户消息投递失败：${error?.message ?? error}`)
    }
    appendAudit(store, { at: now, action: 'client_send', roleId, mode, chars: text.length, delivered: delivery.delivered })
    return { ok: true, record: { ...record, status: delivery.delivered ? 'delivered' : 'sent' }, lock: readLock(store), delivery }
  }

  /**
   * End the current live talk.
   *
   * @param {{ reason?: unknown }} [input] reason
   * @returns {object} result
   */
  function endChat(input = {}) {
    const store = storeOf()
    if (store === undefined) return fail('E_NO_STORE', 'agentSoftwareStore 不可用')
    const current = readLock(store)
    if (typeof input?.roleId === 'string' && input.roleId !== '' && current.roleId !== input.roleId) {
      return { ok: true, previous: current, skipped: true }
    }
    const now = new Date().toISOString()
    writeLock(store, { active: false, roleId: null, threadId: null, mode: null, startedAt: null, atVirtual: null, closedAt: now })
    appendAudit(store, { at: now, action: 'client_end', roleId: current.roleId, reason: String(input?.reason ?? 'client') })
    return { ok: true, previous: current }
  }

  /**
   * Whether the current live talk belongs to this role.
   *
   * @param {string} roleId role id
   * @returns {boolean} live
   */
  function isLiveFor(roleId) {
    const store = storeOf()
    if (store === undefined) return false
    const lock = readLock(store)
    return lock.active === true && lock.roleId === String(roleId ?? '')
  }

  /**
   * Append a role reply inside the current live-talk thread.
   *
   * @param {string} roleId role id
   * @param {string} text reply body
   * @returns {Promise<object>} result
   */
  async function replyLive(roleId, text) {
    if (!isLiveFor(roleId)) return fail('E_NOT_LIVE', `角色 ${roleId} 没有 live talk`)
    const store = storeOf()
    const body = String(text ?? '').trim()
    if (body === '') return fail('E_BAD_ARGS', '回复不能为空')
    const role = rolesOf()?.get?.(roleId)
    const record = {
      id: randomUUID(), roleId, roleName: String(role?.name ?? roleId), direction: 'to_client',
      mode: 'talk', threadId: roleId, message: body, body, status: 'sent', by: 'role',
      at: new Date().toISOString(), atVirtual: clockIso(),
    }
    try { store.appendJsonl(INBOX_FILE, record) } catch (error) { return fail('E_STORE', `写回复失败：${error?.message ?? error}`) }
    appendAudit(store, { at: record.at, action: 'role_reply', roleId, chars: body.length })
    return { ok: true, live: true, record, roleId, roleName: String(role?.name ?? roleId), at: record.at, atVirtual: record.atVirtual, session: { delivered: true }, email: { sent: false, code: 'E_LIVE' } }
  }

  /**
   * End the live talk only if it belongs to this role (admission-out hook).
   *
   * @param {string} roleId role id
   * @param {string} reason reason
   * @returns {object} result
   */
  function endFor(roleId, reason = 'membership-out') {
    return endChat({ roleId, reason })
  }

  /** Lock/state payload for the customer page. */
  function state() {
    const store = storeOf()
    const lock = store === undefined ? { active: false } : readLock(store)
    return { ok: true, lock, targets: targets() }
  }

  try {
    const clock = ctx.get('companyClock')
    if (clock && typeof clock.on === 'function') clock.on('shift-end', () => endChat({ reason: 'shift-end' }))
  } catch {}
  return { targets, sendToRole, endChat, endFor, state, isLiveFor, replyLive }
}
