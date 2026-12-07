/**
 * customer.js — the single human window data adapter (v1).
 *
 * Reads the existing `client/inbox.jsonl` + `client/replies.jsonl` through the
 * `agentSoftwareClientInbox` service. No new store, no channel lock, no
 * client-initiated target picker: the window only shows employee→human calls
 * and human replies.
 *
 * @module agent-software-panel/customer
 */

/**
 * Create the customer window reader.
 *
 * @param {{ ctx: any }} options panel context
 * @returns {{ threads: Function, thread: Function, reply: Function }} adapter
 */
export function createCustomer(options) {
  const ctx = options.ctx

  /**
   * Resolve the client inbox service.
   *
   * @returns {any | undefined} service
   */
  function inbox() {
    return ctx.get?.('agentSoftwareClientInbox') ?? ctx.get?.('agentSoftwareClient')
  }

  /**
   * Resolve the roles service.
   *
   * @returns {any | undefined} service
   */
  function roles() {
    return ctx.get?.('agentSoftwareRoles')
  }

  /**
   * All inbox records (newest first), tolerant of a missing service.
   *
   * @returns {object[]} records
   */
  function records() {
    const service = inbox()
    if (service === undefined || typeof service.list !== 'function') return []
    try {
      const result = service.list({ status: 'all', limit: 500 })
      return result?.ok === true && Array.isArray(result.items) ? result.items : []
    } catch {
      return []
    }
  }

  /**
   * Reply records, newest last.
   *
   * @returns {object[]} replies
   */
  function replies() {
    const service = inbox()
    if (service === undefined || typeof service.list !== 'function') return []
    try {
      const result = service.list({ status: 'all', limit: 500 })
      return Array.isArray(result?.replies) ? result.replies : []
    } catch {
      return []
    }
  }

  /**
   * Thread list grouped by employee.
   *
   * @returns {{ ok: true, threads: object[] }} threads
   */
  function threads() {
    const all = records()
    const replyRows = replies()
    const byRole = new Map()
    for (const record of all) {
      const roleId = String(record?.roleId ?? '')
      if (roleId === '') continue
      if (!byRole.has(roleId)) byRole.set(roleId, { roleId, roleName: String(record?.roleName ?? roleId), records: [], replies: [] })
      byRole.get(roleId).records.push(record)
      byRole.get(roleId).roleName = String(record?.roleName ?? byRole.get(roleId).roleName)
    }
    for (const reply of replyRows) {
      const roleId = String(reply?.roleId ?? '')
      if (roleId === '' || !byRole.has(roleId)) continue
      byRole.get(roleId).replies.push(reply)
    }
    const rows = [...byRole.values()].map(thread => {
      const latest = thread.records.reduce((max, record) => Math.max(max, Date.parse(record?.at ?? record?.ts ?? '') || 0), 0)
      const answered = new Set(thread.replies.map(reply => String(reply?.requestId ?? '')))
      return {
        roleId: thread.roleId,
        roleName: thread.roleName,
        lastAt: latest === 0 ? null : new Date(latest).toISOString(),
        unread: thread.records.filter(record => record?.read !== true).length,
        awaiting: thread.records.some(record => record?.askReply === true && answered.has(String(record?.id ?? '')) === false),
        count: thread.records.length,
        lastMessage: String(thread.records.at(-1)?.message ?? ''),
      }
    }).sort((left, right) => String(right.lastAt ?? '').localeCompare(String(left.lastAt ?? '')) || left.roleId.localeCompare(right.roleId))
    return { ok: true, threads: rows }
  }

  /**
   * One employee thread.
   *
   * @param {string} roleId employee id
   * @returns {{ ok: true, roleId: string, messages: object[] } | { ok: false, code: string, error: string }} thread
   */
  function thread(roleId) {
    const wanted = String(roleId ?? '')
    const all = records().filter(record => String(record?.roleId ?? '') === wanted)
    if (wanted === '' || all.length === 0) return { ok: false, code: 'E_NO_REQUEST', error: `没有 ${wanted} 的客户消息` }
    const ids = new Set(all.map(record => String(record?.id ?? '')))
    const replyRows = replies().filter(reply => ids.has(String(reply?.requestId ?? '')))
    const messages = []
    for (const record of all) {
      const fromClient = record?.direction === 'to_role'
      messages.push({
        id: String(record?.id ?? ''),
        direction: fromClient ? 'from_client' : 'to_client',
        mode: String(record?.mode ?? ''),
        body: String(record?.message ?? record?.body ?? ''),
        at: record?.at ?? record?.ts ?? null,
        atVirtual: record?.atVirtual ?? null,
        requestId: String(record?.id ?? ''),
        status: fromClient ? 'sent' : record?.status === 'answered' ? 'answered' : record?.askReply === true ? 'open' : 'sent',
      })
    }
    for (const reply of replyRows) {
      messages.push({
        id: `reply-${reply?.requestId ?? ''}-${reply?.ts ?? ''}`,
        direction: 'from_client',
        body: String(reply?.message ?? ''),
        at: reply?.at ?? reply?.ts ?? null,
        atVirtual: reply?.atVirtual ?? null,
        requestId: String(reply?.requestId ?? ''),
        status: 'answered',
      })
    }
    messages.sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? '')))
    return { ok: true, roleId: wanted, messages }
  }

  /**
   * Reply to one request from the human window.
   *
   * @param {{ requestId?: unknown, text?: unknown }} input request id + text
   * @returns {Promise<{ ok: true, requestId: string, roleId: string } | { ok: false, code: string, error: string }>} result
   */
  async function reply(input) {
    const requestId = String(input?.requestId ?? '')
    const text = String(input?.text ?? '').trim()
    if (requestId === '' || text === '') return { ok: false, code: 'E_BAD_ARGS', error: 'requestId 和 text 不能为空' }
    const record = records().find(item => String(item?.id ?? '') === requestId && item?.direction !== 'to_role')
    if (record === undefined) return { ok: false, code: 'E_NO_REQUEST', error: `没有客户请求 ${requestId}` }
    const roleId = String(record?.roleId ?? '')
    const service = roles()
    if (service === undefined || typeof service.reply !== 'function') {
      return { ok: false, code: 'E_NO_ROLE', error: 'agentSoftwareRoles 不可用，无法回复员工' }
    }
    try {
      await service.reply(roleId, text, { repliedTo: requestId, wake: true })
      return { ok: true, requestId, roleId }
    } catch (error) {
      return { ok: false, code: String(error?.code ?? 'E_REPLY'), error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Client-initiated targets (admitted only; readiness hook left true).
   *
   * @returns {{ ok: true, targets: object[] }} targets
   */
  function targets() {
    const service = inbox()
    if (service === undefined || typeof service.targets !== 'function') return { ok: true, targets: [] }
    try { return { ok: true, targets: service.targets() } } catch { return { ok: true, targets: [] } }
  }

  /** Live-talk lock state. */
  function state() {
    const service = inbox()
    if (service === undefined || typeof service.state !== 'function') return { ok: true, lock: { active: false }, targets: [] }
    try { return service.state() } catch { return { ok: true, lock: { active: false }, targets: [] } }
  }

  /**
   * Send a client-initiated talk/email.
   *
   * @param {{ roleId?: unknown, mode?: unknown, text?: unknown }} input fields
   * @returns {Promise<object>} result
   */
  async function send(input) {
    const service = inbox()
    if (service === undefined || typeof service.sendToRole !== 'function') return { ok: false, code: 'E_NO_CLIENT', error: '客户服务不可用' }
    try { return await service.sendToRole(input) } catch (error) {
      return { ok: false, code: String(error?.code ?? 'E_CLIENT'), error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** End the current live talk. */
  function end() {
    const service = inbox()
    if (service === undefined || typeof service.endChat !== 'function') return { ok: false, code: 'E_NO_CLIENT', error: '客户服务不可用' }
    try { return service.endChat({ reason: 'client' }) } catch (error) {
      return { ok: false, code: String(error?.code ?? 'E_CLIENT'), error: error instanceof Error ? error.message : String(error) }
    }
  }

  return { threads, thread, reply, targets, state, send, end }
}
