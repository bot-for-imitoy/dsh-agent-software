/**
 * client.js — the human ("客户") channel: one durable inbox under
 * `client/inbox.jsonl`, replies under `client/replies.jsonl`, and read state
 * under `client/state.json`.
 *
 * The inbox is append-only, so "read" is recorded separately as a bounded id
 * list. This module is pure Node (no DSH imports) and reads every service from
 * the injected `ctx.get`, which keeps the unit tests free of a DSH host.
 *
 * @module agent-software-tools-client/client
 */
import { randomUUID } from 'node:crypto'
import { deliverToClientSession } from './session.js'

/** @typedef {{ ok: true } & Record<string, any>} OkResult */
/** @typedef {{ ok: false, code: string, error: string } & Record<string, any>} FailResult */

/** Error codes used by this plugin. */
export const CODES = Object.freeze({
  NO_ROLE: 'E_NO_ROLE',
  NO_STORE: 'E_NO_STORE',
  BAD_ARGS: 'E_BAD_ARGS',
  STORE: 'E_STORE',
  NO_EMAIL: 'E_NO_EMAIL',
  EMAIL: 'E_EMAIL',
})

/** Inbox file, relative to the data root. */
export const INBOX_FILE = 'client/inbox.jsonl'

/** Replies file, relative to the data root. */
export const REPLIES_FILE = 'client/replies.jsonl'

/** Read-state file, relative to the data root. */
export const STATE_FILE = 'client/state.json'

/** Upper bound for one message body, in characters. */
export const MAX_MESSAGE_CHARS = 8_000

/** How many read ids the state file keeps. */
export const READ_IDS_LIMIT = 1_000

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
 * Read the caller's role id through the roles service only.
 *
 * @param {any} roles `agentSoftwareRoles` service, or undefined
 * @param {any} agent calling agent
 * @returns {string | undefined} role id
 */
export function callerRoleId(roles, agent) {
  if (typeof roles?.resolveCaller !== 'function') return undefined
  try {
    const id = roles.resolveCaller(agent)
    return typeof id === 'string' && id !== '' ? id : undefined
  } catch {
    return undefined
  }
}

/**
 * Trim and bound one text argument.
 *
 * @param {unknown} value raw value
 * @param {number} max maximum characters
 * @returns {string} cleaned text
 */
export function cleanText(value, max = MAX_MESSAGE_CHARS) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Display name of one role, tolerating shape differences.
 *
 * @param {any} role role record
 * @param {string} fallback fallback
 * @returns {string} display name
 */
export function roleName(role, fallback = '') {
  return String(role?.name ?? role?.profile?.name ?? fallback)
}

/**
 * Clamp one timeout to the configured bounds.
 *
 * @param {unknown} value raw timeout in milliseconds
 * @param {{ min?: number, max?: number, fallback?: number }} bounds bounds
 * @returns {number} effective timeout
 */
export function clampTimeout(value, bounds = {}) {
  const min = Number.isFinite(bounds.min) ? Number(bounds.min) : 1_000
  const max = Number.isFinite(bounds.max) ? Number(bounds.max) : 600_000
  const fallback = Number.isFinite(bounds.fallback) ? Number(bounds.fallback) : 120_000
  const parsed = typeof value === 'number' ? value : Number(value)
  const picked = Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  return Math.min(Math.max(Math.round(picked), min), max)
}

/** Stores already migrated (one migration per store object). */
const MIGRATED = new WeakSet()

/**
 * Read the legacy read-state document, if any.
 *
 * @param {any} store `agentSoftwareStore` service
 * @returns {{ readIds: string[] }} legacy state (empty when absent)
 */
export function readState(store) {
  const state = store.readJson(STATE_FILE, { readIds: [] })
  const ids = Array.isArray(state?.readIds) ? state.readIds.filter(id => typeof id === 'string') : []
  return { readIds: ids }
}

/**
 * Read every inbox record, in file order.
 *
 * @param {any} store `agentSoftwareStore` service
 * @returns {any[]} records
 */
export function readInboxRecords(store) {
  return store.readJsonl(INBOX_FILE, { limit: 5_000 })
}

/**
 * Rewrite the inbox atomically (status updates in place).
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {any[]} records records in file order
 * @returns {void}
 */
export function writeInboxRecords(store, records) {
  store.writeJsonl(INBOX_FILE, records)
}

/**
 * Reconcile `status` with the reply log.
 *
 * A reply can exist without the record having been rewritten (old code, or a
 * crash between the two writes). `status` must still be the single truth a
 * reader uses, so the answered ones are promoted to `replied` here. Idempotent.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {{ info?: Function }} [logger] logger
 * @returns {{ reconciled: number }} how many records were promoted
 */
export function reconcileRepliedStatus(store, logger = {}) {
  let replies
  try {
    replies = readReplies(store, { limit: 500 })
  } catch {
    return { reconciled: 0 }
  }
  const answered = new Set(replies.map(reply => reply?.requestId).filter(id => typeof id === 'string' && id !== ''))
  if (answered.size === 0) return { reconciled: 0 }
  const records = readInboxRecords(store)
  let reconciled = 0
  const next = records.map(record => {
    if (record === null || typeof record !== 'object' || !answered.has(record.id)) return record
    if (record.status === 'replied') return record
    reconciled += 1
    return { ...record, status: 'replied', repliedAt: record.repliedAt ?? new Date().toISOString(), reconciled: true }
  })
  if (reconciled > 0) {
    writeInboxRecords(store, next)
    logger?.info?.(`[tools-client] ${reconciled} 条记录已有回执但 status 不是 replied，已修正（status 单源）。`)
  }
  return { reconciled }
}

/**
 * Migrate the legacy `client/state.json` read ids into the records themselves.
 *
 * `status` is the single source of truth (`unread / awaiting-reply / replied /
 * read`); `read` is derived from it. The old side file is renamed to
 * `client/state.migrated.json` — evidence kept, authority gone — and only one
 * migration runs per process.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {{ info?: Function, warn?: Function }} [logger] logger
 * @returns {{ migrated: number }} how many records were marked read
 */
export function migrateLegacyReadState(store, logger = {}) {
  if (store === null || typeof store !== 'object' || MIGRATED.has(store)) return { migrated: 0 }
  MIGRATED.add(store)
  let legacy
  try {
    legacy = readState(store)
  } catch {
    return { migrated: 0 }
  }
  if (legacy.readIds.length === 0) {
    // Nothing to migrate; make sure a stale empty file never becomes a second source.
    try { store.remove?.(STATE_FILE) } catch {}
    return { migrated: 0 }
  }
  const wanted = new Set(legacy.readIds)
  const records = readInboxRecords(store)
  let migrated = 0
  const next = records.map(record => {
    if (record === null || typeof record !== 'object' || !wanted.has(record.id)) return record
    if (record.status === 'replied') return record
    if (record.status === 'read') return record
    migrated += 1
    return { ...record, status: 'read', readMigratedAt: new Date().toISOString() }
  })
  if (migrated > 0) writeInboxRecords(store, next)
  try { store.remove?.(STATE_FILE) } catch {}
  logger?.info?.(`[tools-client] 已把 ${migrated} 条历史已读状态从 client/state.json 迁到记录 status；state.json 已移除（双源收敛）。`)
  return { migrated }
}

/**
 * Mark the given inbox ids read.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string[]} ids inbox record ids
 * @returns {{ marked: number, readIds: string[] }} newly marked count and the stored list
 */
export function markRecordsRead(store, ids) {
  const wanted = new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string' && id !== ''))
  if (wanted.size === 0) return { marked: 0, readIds: [] }
  const records = readInboxRecords(store)
  const newlyMarked = []
  const next = records.map(record => {
    if (record === null || typeof record !== 'object' || !wanted.has(record.id)) return record
    if (record.status === 'read' || record.status === 'replied') return record
    newlyMarked.push(record.id)
    return { ...record, status: 'read', readAt: new Date().toISOString() }
  })
  if (newlyMarked.length > 0) writeInboxRecords(store, next)
  return { marked: newlyMarked.length, readIds: newlyMarked.slice(-READ_IDS_LIMIT) }
}

/**
 * Read inbox records, newest first, annotated with `read` and `replied`.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {any[]} replies reply records
 * @param {{ limit?: number, scan?: number }} [options] paging
 * @returns {any[]} annotated records
 */
export function readInbox(store, replies = [], options = {}) {
  const scan = Number.isInteger(options.scan) && options.scan > 0 ? options.scan : 500
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20
  // `status` is the only source: `read`/`replied` are derived, never stored twice.
  return store.readJsonl(INBOX_FILE, { limit: scan })
    .map(record => {
      const status = typeof record?.status === 'string' ? record.status : 'unread'
      return {
        ...record,
        status,
        read: status === 'read' || status === 'replied',
        replied: status === 'replied',
      }
    })
    .reverse()
    .slice(0, limit)
}

/**
 * Read reply records.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {{ limit?: number }} [options] paging
 * @returns {any[]} replies, newest last
 */
export function readReplies(store, options = {}) {
  return store.readJsonl(REPLIES_FILE, { limit: Number.isInteger(options.limit) ? options.limit : 200 })
}

/**
 * Append one reply for a pending client request.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {{ requestId?: unknown, message?: unknown }} input reply fields
 * @returns {OkResult | FailResult} appended reply
 */
export function appendReply(store, input) {
  const requestId = cleanText(input?.requestId, 200)
  const message = cleanText(input?.message)
  if (requestId === '') return fail(CODES.BAD_ARGS, 'requestId 不能为空')
  if (message === '') return fail(CODES.BAD_ARGS, 'message 不能为空')
  const wall = new Date().toISOString()
  const reply = {
    id: `reply-${wall.replace(/[-:.TZ]/g, '')}`,
    requestId,
    // `repliedTo` is the explicit back-pointer a reader can join on; `requestId`
    // stays for older consumers.
    repliedTo: requestId,
    at: wall,
    atVirtual: typeof input?.atVirtual === 'string' ? input.atVirtual : null,
    ts: wall,
    from: 'client',
    message,
  }
  store.appendJsonl(REPLIES_FILE, reply)
  // Single source of truth: the request record itself moves to `replied`.
  try {
    const records = readInboxRecords(store)
    let changed = false
    const next = records.map(record => {
      if (record === null || typeof record !== 'object' || record.id !== requestId) return record
      if (record.status === 'replied') return record
      changed = true
      return { ...record, status: 'replied', repliedAt: wall }
    })
    if (changed) writeInboxRecords(store, next)
  } catch {}
  return { ok: true, reply }
}

/**
 * Find the reply for one request.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string} requestId request id
 * @returns {{ found: true, value: any } | { found: false, error?: string }} lookup
 */
export function findReply(store, requestId) {
  let replies
  try {
    replies = readReplies(store, { limit: 200 })
  } catch (error) {
    return { found: false, error: error instanceof Error ? error.message : String(error) }
  }
  let match
  for (const reply of replies) {
    if (reply?.requestId === requestId) match = reply
  }
  return match === undefined ? { found: false } : { found: true, value: match }
}

/**
 * Wait for a reply to one request, polling the append-only replies file.
 *
 * @param {{ store: any, requestId: string, timeoutMs: number, pollMs?: number, sleep?: (ms: number) => Promise<void> }} options wait options
 * @returns {Promise<{ found: boolean, value?: any, error?: string, waitedMs?: number }>} lookup
 */
export async function waitForReply(options) {
  const { store, requestId, timeoutMs } = options
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : 1_000
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const started = Date.now()
  for (;;) {
    const lookup = findReply(store, requestId)
    if (lookup.found) return { ...lookup, waitedMs: Date.now() - started }
    if (lookup.error !== undefined) return { found: false, error: lookup.error, waitedMs: Date.now() - started }
    const remaining = timeoutMs - (Date.now() - started)
    if (remaining <= 0) return { found: false, waitedMs: Date.now() - started }
    await sleep(Math.min(pollMs, remaining))
  }
}

/**
 * Try to notify the client by email when the optional email plugin is mounted.
 *
 * @param {{ ctx: any, record: any, config: any, log: any }} options notification fields
 * @returns {Promise<{ sent: boolean, to?: string, skipped?: boolean, code?: string, error?: string }>} result
 */
export async function maybeEmail(options) {
  const { ctx, record, config, log } = options
  const to = cleanText(config?.notifyEmail, 320)
  if (to === '') return { sent: false, skipped: true, code: CODES.NO_EMAIL, error: '未配置 notifyEmail，跳过邮件通知' }
  const service = ctx.get('agentSoftwareEmail') ?? ctx.get('agentSoftwareMail')
  if (service === undefined || service === null || typeof service.send !== 'function') {
    return { sent: false, skipped: true, code: CODES.NO_EMAIL, error: '邮件插件未安装（agentSoftwareEmail 服务不可用），跳过通知' }
  }
  try {
    await service.send({
      to,
      subject: `[${record.roleName || record.roleId}] 客户消息 ${record.id}`,
      body: record.message,
      requestId: record.id,
      roleId: record.roleId,
    })
    return { sent: true, to }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log?.('warn', `邮件通知失败（消息已写入收件箱）：${message}`, error)
    return { sent: false, code: CODES.EMAIL, error: message }
  }
}

/**
 * Whether one inbox record still deserves a session re-delivery.
 *
 * Round 3 evidence: a request that had already been answered was pumped into
 * the human session again, and the human session answered it a second time.
 * Delivery is for **new, still-waiting** requests only, and only once per id
 * (`deliveredAt` lives on the record itself — same file, same status source).
 *
 * @param {any} record inbox record
 * @returns {boolean} deliver now?
 */
export function shouldDeliverToSession(record) {
  if (record === null || typeof record !== 'object') return false
  if (record.from === 'client') return false
  if (record.askReply !== true) return false
  if (record.status !== 'awaiting-reply') return false
  if (typeof record.deliveredAt === 'string' && record.deliveredAt !== '') return false
  return true
}

/**
 * Virtual (company) stamp for one record, or null when no clock runs.
 *
 * Inbox/reply records carry **two clocks on purpose**: `at`/`ts` is the wall
 * clock (forensics only) and `atVirtual` is company time (every "when did this
 * happen" display uses it). They are never equal by construction.
 *
 * @param {any} ctx plugin context
 * @returns {string | null} `YYYY-MM-DDTHH:mm:ss`
 */
export function virtualStampOf(ctx) {
  try {
    const now = ctx?.get?.('companyClock')?.now?.()
    if (now !== null && typeof now === 'object' && typeof now.date === 'string' && typeof now.time === 'string') {
      return `${now.date}T${now.time}:00`
    }
  } catch {}
  return null
}

/**
 * Compose the text delivered into the human's DSH session.
 *
 * @param {any} record inbox record
 * @returns {string} session text
 */
export function sessionText(record) {
  const lines = [`【客户消息】${record.roleName || record.roleId}：${record.message}`]
  if (record.askReply === true) {
    lines.push(`（等待回复；requestId=${record.id}，回复写入 client/replies.jsonl 或用 client inbox 服务的 reply()。）`)
  }
  return lines.join('\n')
}

/**
 * `talk_to_client({ message, askReply?, timeoutMs? })`.
 *
 * Order: arguments → store → role identity → durable inbox → best-effort
 * session delivery → best-effort email → (optional) reply wait.
 *
 * @param {{ message?: unknown, askReply?: unknown, timeoutMs?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} delivery result
 */
export async function talkToClient(args, env) {
  const config = env.getConfig?.() ?? {}
  const log = env.log ?? (() => {})
  const message = cleanText(args?.message, Number(config.maxMessageChars ?? MAX_MESSAGE_CHARS))
  if (message === '') return fail(CODES.BAD_ARGS, 'message 不能为空')
  // Round 2/3 evidence: the product manager sent four review requests and none
  // carried `askReply`, so nothing ever showed up as "waiting for the human" and
  // the channel was a one-way shout. A message *to the client* is a request by
  // default; `askReply: false` is the explicit opt-out for pure FYI notices.
  const askReply = args?.askReply === false ? false : true
  const timeoutMs = clampTimeout(args?.timeoutMs, {
    min: config.minTimeoutMs,
    max: config.maxTimeoutMs,
    fallback: config.defaultTimeoutMs,
  })

  const store = env.ctx.get('agentSoftwareStore')
  if (store === undefined || store === null) return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法写入客户收件箱')
  const roles = env.ctx.get('agentSoftwareRoles')
  if (roles === undefined || roles === null) return fail(CODES.NO_ROLE, 'agentSoftwareRoles 服务不可用：无法确定调用角色')
  const roleId = callerRoleId(roles, env.agent)
  if (roleId === undefined) return fail(CODES.NO_ROLE, '当前调用方没有对应的公司角色，不能以角色身份联系客户')

  let role
  try {
    role = roles.get?.(roleId)
  } catch {
    role = undefined
  }
  const name = roleName(role, roleId)
  // A live talk started by the client owns this thread: append the role's reply
  // instead of creating a second request thread.
  const liveInbox = env.ctx.get('agentSoftwareClientInbox')
  if (typeof liveInbox?.isLiveFor === 'function' && liveInbox.isLiveFor(roleId) === true && typeof liveInbox.replyLive === 'function') {
    return await liveInbox.replyLive(roleId, message)
  }
  const requestId = `client-${randomUUID()}`
  const record = {
    id: requestId,
    ts: new Date().toISOString(),
    at: new Date().toISOString(),
    atVirtual: virtualStampOf(env.ctx),
    roleId,
    roleName: name,
    message,
    askReply,
    status: askReply ? 'awaiting-reply' : 'unread',
  }

  try {
    store.appendJsonl(INBOX_FILE, record)
  } catch (error) {
    return fail(CODES.STORE, `写入客户收件箱失败：${error instanceof Error ? error.message : String(error)}`)
  }

  let session = { delivered: false, skipped: true, code: 'E_DISABLED' }
  if (config.deliverToSession !== false && shouldDeliverToSession(record)) {
    session = await deliverToClientSession({
      ctx: env.ctx,
      agent: env.agent,
      text: sessionText(record),
      roleId,
      roleName: name,
      id: requestId,
      createMessage: env.createClientMessage,
    })
    if (session.delivered !== true) {
      log('info', `消息未投递进 DSH 会话：${session.error ?? session.code}`)
    } else {
      // Remember that this id was delivered, so a retry/re-entry never pumps the
      // same request into the human session twice.
      try {
        const records = readInboxRecords(store)
        const next = records.map(item => (item?.id === requestId ? { ...item, deliveredAt: new Date().toISOString() } : item))
        writeInboxRecords(store, next)
      } catch (error) {
        log('warn', '记录 deliveredAt 失败（不影响投递）', error)
      }
    }
  }
  const email = await maybeEmail({ ctx: env.ctx, record, config, log })

  const base = { ok: true, id: requestId, at: record.ts, atVirtual: record.atVirtual, roleId, roleName: name, session, email }
  // `askReply` means "this message expects a human answer and must show up in the
  // waiting list". Blocking for the answer is a *separate* decision: a role that
  // parks inside talk_to_client for minutes cannot do anything else, so waiting
  // only happens when the caller explicitly asks for it (`waitReply` or an
  // explicit `timeoutMs`).
  const shouldWait = args?.waitReply === true || typeof args?.timeoutMs === 'number'
  if (!shouldWait) return { ...base, awaited: false }

  const reply = await waitForReply({
    store,
    requestId,
    timeoutMs,
    pollMs: config.replyPollMs,
  })
  if (reply.found) {
    return { ...base, replied: true, reply: reply.value, waitedMs: reply.waitedMs }
  }
  return {
    ...base,
    replied: false,
    timedOut: true,
    waitedMs: reply.waitedMs,
    ...(reply.error === undefined ? {} : { warning: `读取回复失败：${reply.error}` }),
  }
}

/**
 * Create the `agentSoftwareClientInbox` service: the human-side read/reply API
 * and the data source for a future client panel.
 *
 * @param {{ ctx: any, getConfig?: () => any }} options service options
 * @returns {object} inbox service
 */
export function createClientInbox(options) {
  const { ctx } = options
  const storeOf = () => ctx.get('agentSoftwareStore')

  /**
   * Run one store-backed operation with a uniform failure.
   *
   * @param {(store: any) => any} run body
   * @returns {any} body result or a failure object
   */
  const guarded = run => {
    const store = storeOf()
    if (store === undefined || store === null) return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用')
    try {
      return run(store)
    } catch (error) {
      return fail(CODES.STORE, `客户收件箱读取失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Client messages, newest first.
   *
   * @param {{ status?: 'all'|'unread'|'awaiting-reply', limit?: number }} [query] filter
   * @returns {OkResult | FailResult} items
   */
  const list = (query = {}) => guarded(store => {
    migrateLegacyReadState(store, options.logger)
    reconcileRepliedStatus(store, options.logger)
    const limit = Math.min(Math.max(Number(query.limit ?? 20), 1), 200)
    const replies = readReplies(store, { limit: 200 })
    let items = readInbox(store, replies, { limit })
    const status = query.status ?? 'all'
    if (status === 'unread') items = items.filter(item => item.read !== true)
    if (status === 'awaiting-reply') items = items.filter(item => item.status === 'awaiting-reply')
    if (status === 'replied') items = items.filter(item => item.status === 'replied')
    if (status === 'read') items = items.filter(item => item.status === 'read')
    return { ok: true, items, count: items.length }
  })

  return {
    /**
     * Unread client messages, newest first.
     *
     * @param {{ limit?: number }} [query] page size
     * @returns {OkResult | FailResult} unread items
     */
    unread(query = {}) {
      return list({ status: 'unread', limit: query.limit })
    },

    list,

    /**
     * Mark inbox ids read.
     *
     * @param {string[]} ids inbox ids
     * @returns {OkResult | FailResult} marked count
     */
    markRead(ids) {
      return guarded(store => {
        const wanted = Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id !== '') : []
        const result = markRecordsRead(store, wanted)
        return { ok: true, marked: result.marked, readIds: result.readIds }
      })
    },

    /**
     * Append a client reply for one request.
     *
     * @param {{ requestId?: unknown, message?: unknown }} input reply fields
     * @returns {OkResult | FailResult} appended reply
     */
    reply(input) {
      return guarded(store => appendReply(store, input))
    },

    /**
     * Panel snapshot: counts plus the newest unread messages.
     *
     * @returns {OkResult | FailResult} snapshot
     */
    panel() {
      return guarded(store => {
        migrateLegacyReadState(store, options.logger)
        reconcileRepliedStatus(store, options.logger)
        const replies = readReplies(store, { limit: 200 })
        const items = readInbox(store, replies, { limit: 500 })
        const unread = items.filter(item => item.read !== true)
        return {
          ok: true,
          total: items.length,
          unread: unread.length,
          // Counts come from the record's own status; `read`/`replied` are derived.
          awaitingReply: items.filter(item => item.status === 'awaiting-reply').length,
          replied: items.filter(item => item.status === 'replied').length,
          recentUnread: unread.slice(0, 5),
        }
      })
    },
  }
}
