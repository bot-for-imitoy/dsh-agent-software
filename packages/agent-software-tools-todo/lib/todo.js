/**
 * todo.js — per-role todo storage, reminder scheduling, and the four handlers.
 *
 * This module is pure Node (no DSH imports) so the unit tests can run without a
 * DSH host. Every handler reads its services from the injected `ctx.get`.
 *
 * Data file (`roles/<roleId>/todos.json`):
 * `{ roleId, updatedAt, items: TodoItem[] }`, where a todo item is
 * `{ id, title, body, tags, done, createdAt, updatedAt, dueAt, reminder }` and
 * `reminder` is `{ at, registered, timerId, firedAt, code? }`.
 *
 * A reminder is armed as `reminder.at = dueAt - remindMinutes` through
 * `companyClock.scheduleTimer`. The clock fires an already-due timer on a
 * microtask and swallows callback exceptions into its own log, so the callback
 * here is a plain synchronous function that catches everything itself. When it
 * fires it re-reads `todos.json` (never trusting an in-memory copy), stamps
 * `reminder.firedAt`, appends a `kind:'reminder'` line to
 * `roles/<roleId>/inbox.jsonl`, and best-effort wakes the role.
 *
 * @module agent-software-tools-todo/todo
 */
import { randomUUID } from 'node:crypto'

/** @typedef {{ ok: true } & Record<string, any>} OkResult */
/** @typedef {{ ok: false, code: string, error: string } & Record<string, any>} FailResult */
/** @typedef {{ at: string | null, registered: boolean, timerId: string | null, firedAt: string | null, code?: string }} Reminder */
/** @typedef {{ id: string, title: string, body: string, tags: string[], done: boolean, createdAt: string, updatedAt: string, dueAt: string | null, reminder: Reminder }} TodoItem */
/** @typedef {{ roleId: string, updatedAt: string, items: TodoItem[] }} TodosDocument */

/** Tool error codes used by this plugin. */
export const CODES = Object.freeze({
  NO_ROLE: 'E_NO_ROLE',
  NO_STORE: 'E_NO_STORE',
  NO_TODO: 'E_NO_TODO',
  BAD_ARGS: 'E_BAD_ARGS',
  TODO_LIMIT: 'E_TODO_LIMIT',
  STORE: 'E_STORE',
  NO_CLOCK: 'E_NO_CLOCK',
  CLOCK: 'E_CLOCK',
  // A reminder whose instant passed while the plugin was not running (TODO-1).
  MISSED: 'E_MISSED',
})

/** Default reminder lead time, in minutes. */
export const DEFAULT_REMIND_MINUTES = 15
/** Largest accepted reminder lead time, in minutes (one week). */
export const MAX_REMIND_MINUTES = 10_080
/** Default cap on the number of todo items per role. */
export const DEFAULT_MAX_ITEMS = 500
/** Default bound for the wake summary, in characters. */
export const DEFAULT_WAKE_MAX_CHARS = 500
/** Default `todo_list` page size. */
export const DEFAULT_LIST_LIMIT = 50
/** Largest accepted `todo_list` page size. */
export const MAX_LIST_LIMIT = 200
/** Accepted `todo_list` status filters. */
export const STATUSES = Object.freeze(['open', 'done', 'all'])
/** Upper bound for one title, in characters. */
export const MAX_TITLE_CHARS = 500
/** Upper bound for one body, in characters. */
export const MAX_BODY_CHARS = 8_000
/** Upper bound for one tag, in characters. */
export const MAX_TAG_CHARS = 50
/** Upper bound for the tag count per item. */
export const MAX_TAGS = 20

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
 * Read the caller's role id. The only supported source is the roles service;
 * session ids are never used to guess an identity.
 *
 * @param {any} roles `agentSoftwareRoles` service, or undefined
 * @param {any} agent calling agent from the tool execution context
 * @returns {string | undefined} role id, when resolvable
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
 * @param {unknown} value raw argument
 * @param {number} max maximum characters
 * @returns {string} trimmed, bounded text
 */
export function cleanText(value, max = MAX_BODY_CHARS) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Normalize a tag list: trim, drop empties, deduplicate, bound count and width.
 *
 * @param {unknown} value raw argument
 * @returns {string[] | undefined} tags, or undefined when the value is not an array
 */
export function normalizeTags(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return undefined
  const tags = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const tag = raw.trim()
    if (tag === '') continue
    const bounded = tag.length <= MAX_TAG_CHARS ? tag : tag.slice(0, MAX_TAG_CHARS)
    if (!tags.includes(bounded)) tags.push(bounded)
    if (tags.length >= MAX_TAGS) break
  }
  return tags
}

/**
 * Parse an ISO timestamp into the canonical form used on disk.
 *
 * @param {unknown} value raw timestamp
 * @returns {string | undefined} canonical ISO string, or undefined when unparsable
 */
export function parseDueAt(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '') return undefined
  const ms = Date.parse(text)
  if (!Number.isFinite(ms)) return undefined
  return new Date(ms).toISOString()
}

/**
 * Validate one `remindMinutes` argument.
 *
 * @param {unknown} value raw argument; undefined/null means "use the fallback"
 * @param {number} fallback configured default, already validated
 * @returns {number | undefined} minutes, or undefined when invalid
 */
export function normalizeRemindMinutes(value, fallback = DEFAULT_REMIND_MINUTES) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_REMIND_MINUTES) return undefined
  return value
}

/**
 * Resolve the configured default reminder lead time, falling back to 15 minutes.
 *
 * @param {any} config plugin configuration
 * @returns {number} minutes in `0..MAX_REMIND_MINUTES`
 */
export function resolveDefaultRemindMinutes(config) {
  const minutes = Number(config?.defaultRemindMinutes)
  return Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_REMIND_MINUTES ? minutes : DEFAULT_REMIND_MINUTES
}

/**
 * Resolve the configured per-role item cap.
 *
 * @param {any} config plugin configuration
 * @returns {number} positive integer
 */
export function resolveMaxItems(config) {
  const maxItems = Number(config?.maxItems)
  return Number.isInteger(maxItems) && maxItems >= 1 ? maxItems : DEFAULT_MAX_ITEMS
}

/**
 * Resolve the configured wake summary bound.
 *
 * @param {any} config plugin configuration
 * @returns {number} positive integer
 */
export function resolveWakeMaxChars(config) {
  const chars = Number(config?.wakeMaxChars)
  return Number.isInteger(chars) && chars >= 1 ? chars : DEFAULT_WAKE_MAX_CHARS
}

/**
 * Read the clock's current instant, degrading to real time.
 *
 * @param {any} clock `companyClock` service, or undefined
 * @returns {number} epoch milliseconds
 */
export function clockNowMs(clock) {
  try {
    const ms = Date.parse(clock?.now?.()?.iso)
    if (Number.isFinite(ms)) return ms
  } catch {}
  return Date.now()
}

/**
 * ISO timestamp for the clock's current instant, degrading to real time.
 *
 * @param {any} clock `companyClock` service, or undefined
 * @returns {string} ISO timestamp
 */
export function nowIso(clock) {
  return new Date(clockNowMs(clock)).toISOString()
}

/**
 * Human readable error text.
 *
 * @param {unknown} error caught value
 * @returns {string} message
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Relative path of one role's todo file.
 *
 * @param {string} roleId role id
 * @returns {string} relative path
 */
export function todosPath(roleId) {
  return `roles/${roleId}/todos.json`
}

/**
 * Relative path of one role's inbox.
 *
 * @param {string} roleId role id
 * @returns {string} relative path
 */
export function inboxPath(roleId) {
  return `roles/${roleId}/inbox.jsonl`
}

/**
 * Empty todo document.
 *
 * @param {string} roleId role id
 * @param {string} [at] timestamp
 * @returns {TodosDocument} empty document
 */
export function emptyTodos(roleId, at = new Date().toISOString()) {
  return { roleId, updatedAt: at, items: [] }
}

/**
 * Coerce one timestamp, preserving a fallback when unparsable.
 *
 * @param {unknown} value raw timestamp
 * @param {string} fallback fallback timestamp
 * @returns {string} ISO timestamp
 */
function isoOr(value, fallback) {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback
}

/**
 * Normalize one persisted todo item, tolerating hand edits.
 *
 * @param {any} raw persisted item
 * @param {string} fallbackStamp timestamp used for missing dates
 * @returns {TodoItem} normalized item
 */
export function normalizeItem(raw, fallbackStamp = new Date().toISOString()) {
  const reminderRaw = raw?.reminder !== null && typeof raw?.reminder === 'object' ? raw.reminder : {}
  const timerId = typeof reminderRaw.timerId === 'string' && reminderRaw.timerId !== '' ? reminderRaw.timerId : null
  /** @type {Reminder} */
  const reminder = {
    at: isoOr(reminderRaw.at, null),
    registered: reminderRaw.registered === true && timerId !== null,
    timerId,
    firedAt: isoOr(reminderRaw.firedAt, null),
  }
  if (typeof reminderRaw.code === 'string' && reminderRaw.code !== '') reminder.code = reminderRaw.code
  return {
    id: typeof raw?.id === 'string' && raw.id !== '' ? raw.id : `todo-${randomUUID()}`,
    title: typeof raw?.title === 'string' ? raw.title : String(raw?.title ?? ''),
    body: typeof raw?.body === 'string' ? raw.body : '',
    tags: normalizeTags(raw?.tags) ?? [],
    done: raw?.done === true,
    createdAt: isoOr(raw?.createdAt, fallbackStamp),
    updatedAt: isoOr(raw?.updatedAt, fallbackStamp),
    dueAt: isoOr(raw?.dueAt, null),
    reminder,
  }
}

/**
 * Normalize a parsed todo document.
 *
 * A valid-JSON document with an unexpected shape degrades to an empty list; a
 * broken JSON file is the store's problem and is reported as `E_STORE` by the
 * handlers (the store backs the bytes up before throwing).
 *
 * @param {unknown} parsed parsed JSON value
 * @param {string} roleId role id
 * @param {string} [at] fallback timestamp
 * @returns {TodosDocument} normalized document
 */
export function normalizeTodos(parsed, roleId, at = new Date().toISOString()) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyTodos(roleId, at)
  const items = Array.isArray(parsed.items)
    ? parsed.items.filter(raw => raw !== null && typeof raw === 'object').map(raw => normalizeItem(raw, at))
    : []
  return {
    roleId,
    updatedAt: isoOr(parsed.updatedAt, at),
    items,
  }
}

/**
 * Read one role's todo document.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string} roleId role id
 * @param {string} [at] fallback timestamp
 * @returns {TodosDocument} document
 * @throws when the store cannot read (missing file still yields an empty document)
 */
export function readTodos(store, roleId, at) {
  return normalizeTodos(store.readJson(todosPath(roleId), undefined), roleId, at)
}

/**
 * Persist one role's todo document in canonical field order.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string} roleId role id
 * @param {TodosDocument} doc document
 * @returns {void}
 */
export function writeTodos(store, roleId, doc) {
  store.writeJson(todosPath(roleId), {
    roleId,
    updatedAt: doc.updatedAt,
    items: doc.items,
  })
}

/**
 * Compare two items for `todo_list`: due date ascending, undated last, then
 * creation time ascending, then id for stability.
 *
 * @param {TodoItem} left left item
 * @param {TodoItem} right right item
 * @returns {number} sort order
 */
export function compareItems(left, right) {
  const leftDue = left.dueAt === null ? Number.POSITIVE_INFINITY : Date.parse(left.dueAt)
  const rightDue = right.dueAt === null ? Number.POSITIVE_INFINITY : Date.parse(right.dueAt)
  if (leftDue !== rightDue) return leftDue < rightDue ? -1 : 1
  const leftCreated = Date.parse(left.createdAt)
  const rightCreated = Date.parse(right.createdAt)
  if (leftCreated !== rightCreated) return leftCreated < rightCreated ? -1 : 1
  if (left.id === right.id) return 0
  return left.id < right.id ? -1 : 1
}

/**
 * Sorted copy of a todo list.
 *
 * @param {TodoItem[]} items items
 * @returns {TodoItem[]} sorted copy
 */
export function sortItems(items) {
  return [...items].sort(compareItems)
}

/**
 * Whether an item is open and past its due date.
 *
 * @param {TodoItem} item item
 * @param {number} nowMs current epoch milliseconds
 * @returns {boolean} overdue
 */
export function isOverdue(item, nowMs) {
  if (item.done) return false
  if (item.dueAt === null) return false
  return Date.parse(item.dueAt) < nowMs
}

/**
 * Count open/done/overdue items.
 *
 * @param {TodoItem[]} items items
 * @param {number} nowMs current epoch milliseconds
 * @returns {{ open: number, done: number, overdue: number }} counts
 */
export function countItems(items, nowMs) {
  const counts = { open: 0, done: 0, overdue: 0 }
  for (const item of items) {
    if (item.done) {
      counts.done += 1
      continue
    }
    counts.open += 1
    if (isOverdue(item, nowMs)) counts.overdue += 1
  }
  return counts
}

/**
 * Count open items whose reminder came due while the plugin was not running.
 *
 * Kept out of `countItems` so `todo_list`'s documented `counts` contract
 * (`open`/`done`/`overdue`) is unchanged; `panel()` reports this separately
 * (TODO-1).
 *
 * @param {TodoItem[]} items items
 * @returns {number} missed reminder count
 */
export function countMissedReminders(items) {
  let missed = 0
  for (const item of items) {
    if (item.done) continue
    if (item.reminder?.code === CODES.MISSED) missed += 1
  }
  return missed
}

/**
 * Compute the reminder instant for a due date and lead time.
 *
 * @param {string} dueAt canonical due timestamp
 * @param {number} minutes lead time
 * @returns {string} canonical reminder timestamp (may be in the past)
 */
export function reminderAtIso(dueAt, minutes) {
  return new Date(Date.parse(dueAt) - minutes * 60_000).toISOString()
}

/**
 * Compose the inbox message for one fired reminder.
 *
 * @param {TodoItem} item item
 * @returns {string} message body
 */
export function reminderMessage(item) {
  const lines = [`待办到期：${item.title}`]
  if (item.dueAt !== null) lines.push(`截止：${item.dueAt}`)
  if (item.body !== '') lines.push(item.body)
  return lines.join('\n')
}

/**
 * Compose the wake summary for one fired reminder, bounded by configuration.
 *
 * @param {TodoItem} item item
 * @param {number} maxChars bound
 * @returns {string} wake text
 */
export function reminderWakeText(item, maxChars) {
  const limit = Number.isInteger(maxChars) && maxChars >= 1 ? maxChars : DEFAULT_WAKE_MAX_CHARS
  const head = `[待办提醒] ${item.title}${item.dueAt === null ? '' : `（截止 ${item.dueAt}）`}`
  const text = item.body === '' ? head : `${head}\n${item.body}`
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/**
 * Fire-and-forget wake of one role. A missing or throwing `wake` never fails
 * the reminder: the message is already durable in the inbox.
 *
 * @param {any} roles `agentSoftwareRoles` service
 * @param {string} roleId recipient
 * @param {string} text wake summary
 * @param {(level: string, message: string, error?: unknown) => void} log logger
 * @returns {boolean} whether a wake call was issued
 */
export function wakeRole(roles, roleId, text, log = () => {}) {
  if (typeof roles?.wake !== 'function') return false
  try {
    const pending = roles.wake(roleId, text)
    if (pending !== null && typeof pending?.then === 'function') {
      pending.catch(error => log('warn', `唤醒角色 ${roleId} 失败（提醒已写入收件箱）`, error))
    }
    return true
  } catch (error) {
    log('warn', `唤醒角色 ${roleId} 抛出异常（提醒已写入收件箱）`, error)
    return false
  }
}

/**
 * Cancel an item's registered timer, if any, and clear the registration flags.
 *
 * @param {{ clock?: any, item: TodoItem, timers?: Map<string, string>, log?: (level: string, message: string, error?: unknown) => void }} options cancellation options
 * @returns {void}
 */
export function cancelReminder({ clock, item, timers, log = () => {} }) {
  if (item.reminder === undefined || item.reminder === null) {
    item.reminder = { at: null, registered: false, timerId: null, firedAt: null }
  }
  const timerId = item.reminder.timerId
  if (typeof timerId === 'string' && timerId !== '') {
    try {
      clock?.cancelTimer?.(timerId)
    } catch (error) {
      log('warn', `取消定时器 ${timerId} 失败（提醒可能仍会触发一次）`, error)
    }
  }
  timers?.delete(item.id)
  item.reminder.timerId = null
  item.reminder.registered = false
  delete item.reminder.code
}

/**
 * Register the clock timer for one item. A missing clock keeps the item and
 * records `E_NO_CLOCK` on the reminder instead of failing the whole tool call.
 *
 * @param {{ clock?: any, store: any, roles?: any, roleId: string, item: TodoItem, timers: Map<string, string>, config: any, log: (level: string, message: string, error?: unknown) => void }} options arming options
 * @returns {void}
 */
export function armReminder({ clock, store, roles, roleId, item, timers, config, log }) {
  item.reminder.registered = false
  item.reminder.timerId = null
  delete item.reminder.code
  if (item.reminder.at === null) return

  if (typeof clock?.scheduleTimer !== 'function') {
    item.reminder.code = CODES.NO_CLOCK
    log('warn', `companyClock 不可用：待办 ${item.id} 的提醒未注册（数据已保存）`)
    return
  }

  let timerId
  try {
    timerId = clock.scheduleTimer(item.reminder.at, () => {
      try {
        fireReminder({ store, roles, roleId, todoId: item.id, timers, clock, config, log })
      } catch (error) {
        log('error', `待办提醒 ${item.id} 回调失败`, error)
      }
    })
  } catch (error) {
    item.reminder.code = CODES.CLOCK
    log('warn', `注册待办 ${item.id} 的提醒失败（数据已保存）`, error)
    return
  }

  item.reminder.registered = true
  if (typeof timerId === 'string' && timerId !== '') {
    item.reminder.timerId = timerId
    timers.set(item.id, timerId)
  }
}

/**
 * Execute one fired reminder: stamp the item, write the inbox line, wake the
 * role. Every failure is caught by the caller (the clock's timer callback), so
 * this function must not leave a rejected promise behind either.
 *
 * @param {{ store: any, roles?: any, roleId: string, todoId: string, timers?: Map<string, string>, clock?: any, config: any, log: (level: string, message: string, error?: unknown) => void }} options fire options
 * @returns {boolean} whether the reminder was delivered
 */
export function fireReminder({ store, roles, roleId, todoId, timers, clock, config, log = () => {} }) {
  if (typeof store?.readJson !== 'function') {
    log('error', `提醒 ${todoId} 无法触发：agentSoftwareStore 不可用`)
    return false
  }
  let doc
  try {
    doc = readTodos(store, roleId, nowIso(clock))
  } catch (error) {
    log('error', `提醒 ${todoId} 读取 ${todosPath(roleId)} 失败`, error)
    return false
  }
  const item = doc.items.find(entry => entry.id === todoId)
  if (item === undefined) {
    timers?.delete(todoId)
    log('warn', `提醒触发时待办已不存在：${roleId}/${todoId}`)
    return false
  }

  const ts = nowIso(clock)
  item.reminder = { ...item.reminder, registered: false, timerId: null, firedAt: ts }
  delete item.reminder.code
  item.updatedAt = ts
  doc.updatedAt = ts
  try {
    writeTodos(store, roleId, doc)
  } catch (error) {
    log('error', `提醒 ${todoId} 写入 ${todosPath(roleId)} 失败`, error)
    return false
  }
  timers?.delete(todoId)

  const record = {
    id: `rem-${randomUUID()}`,
    ts,
    kind: 'reminder',
    from: 'system',
    fromName: '待办提醒',
    to: roleId,
    message: reminderMessage(item),
    todoId: item.id,
  }
  try {
    store.appendJsonl(inboxPath(roleId), record)
  } catch (error) {
    log('error', `提醒 ${todoId} 写入收件箱失败（仍会尝试唤醒）`, error)
  }
  wakeRole(roles, roleId, reminderWakeText(item, resolveWakeMaxChars(config)), log)
  log('info', `待办提醒已触发：${roleId}/${item.id}`)
  return true
}

/**
 * Shared service resolution for the handlers: `E_NO_STORE`, then `E_NO_ROLE`,
 * then the caller mapping (matching the reference implementation's order).
 *
 * @param {any} env plugin environment
 * @returns {{ ok: true, store: any, roles: any, roleId: string, clock: any, state: any, timers: Map<string, string> } | { ok: false, code: string, error: string }} services
 */
function resolveServices(env) {
  const store = env.ctx.get('agentSoftwareStore')
  if (store === undefined || store === null) {
    return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法读写待办')
  }
  const roles = env.ctx.get('agentSoftwareRoles')
  if (roles === undefined || roles === null) {
    return fail(CODES.NO_ROLE, 'agentSoftwareRoles 服务不可用：无法确定调用角色')
  }
  const roleId = callerRoleId(roles, env.agent)
  if (roleId === undefined) {
    return fail(CODES.NO_ROLE, '当前调用方没有对应的公司角色')
  }
  const clock = env.ctx.get('companyClock')
  const state = env.state ?? { timers: new Map() }
  const timers = state.timers ?? (state.timers = new Map())
  return { ok: true, store, roles, roleId, clock, state, timers }
}

/**
 * `todo_add({ title, body?, dueAt?, remindMinutes?, tags? })`.
 *
 * @param {{ title?: unknown, body?: unknown, dueAt?: unknown, remindMinutes?: unknown, tags?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, state?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} add result
 */
export async function todoAdd(args, env) {
  const log = env.log ?? (() => {})
  const config = env.getConfig?.() ?? {}
  const title = cleanText(args?.title, MAX_TITLE_CHARS)
  if (title === '') return fail(CODES.BAD_ARGS, 'title 不能为空')

  let dueAt = null
  if (args?.dueAt !== undefined && args?.dueAt !== null) {
    dueAt = parseDueAt(args.dueAt)
    if (dueAt === undefined) {
      return fail(CODES.BAD_ARGS, 'dueAt 必须是合法的 ISO 时间（例如 2026-03-02T10:00:00.000Z）')
    }
  }
  const remindMinutes = normalizeRemindMinutes(args?.remindMinutes, resolveDefaultRemindMinutes(config))
  if (remindMinutes === undefined) {
    return fail(CODES.BAD_ARGS, `remindMinutes 必须是 0–${MAX_REMIND_MINUTES} 之间的整数`)
  }
  const tags = normalizeTags(args?.tags)
  if (tags === undefined) return fail(CODES.BAD_ARGS, 'tags 必须是字符串数组')

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { store, roles, roleId, clock, timers } = services

  const now = nowIso(clock)
  let doc
  try {
    doc = readTodos(store, roleId, now)
  } catch (error) {
    log('error', `读取 ${todosPath(roleId)} 失败`, error)
    return fail(CODES.STORE, `读取待办文件失败：${messageOf(error)}`)
  }

  const maxItems = resolveMaxItems(config)
  if (doc.items.length >= maxItems) {
    return fail(CODES.TODO_LIMIT, `待办数量已达上限 ${maxItems}，请先完成或删除一些待办`, {
      limit: maxItems,
      count: doc.items.length,
    })
  }

  /** @type {TodoItem} */
  const item = {
    id: `todo-${randomUUID()}`,
    title,
    body: cleanText(args?.body, MAX_BODY_CHARS),
    tags,
    done: false,
    createdAt: now,
    updatedAt: now,
    dueAt,
    reminder: {
      at: dueAt === null ? null : reminderAtIso(dueAt, remindMinutes),
      registered: false,
      timerId: null,
      firedAt: null,
    },
  }
  doc.items.push(item)
  doc.updatedAt = now
  try {
    writeTodos(store, roleId, doc)
  } catch (error) {
    log('error', `写入 ${todosPath(roleId)} 失败`, error)
    return fail(CODES.STORE, `保存待办失败：${messageOf(error)}`)
  }

  if (dueAt !== null) {
    armReminder({ clock, store, roles, roleId, item, timers, config, log })
    try {
      // Persist the timer id (or the E_NO_CLOCK/E_CLOCK degradation marker).
      writeTodos(store, roleId, doc)
    } catch (error) {
      log('warn', `写入提醒状态失败（${roleId}/${item.id}）`, error)
    }
  }

  log('info', `${roleId} 新增待办 ${item.id}${dueAt === null ? '' : `，提醒 ${item.reminder.at}`}`)
  return { ok: true, id: item.id, item }
}

/**
 * `todo_list({ status?, dueBefore?, limit? })`.
 *
 * @param {{ status?: unknown, dueBefore?: unknown, limit?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, state?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} list result
 */
export async function todoList(args, env) {
  const log = env.log ?? (() => {})
  const status = args?.status === undefined || args?.status === null ? 'open' : args.status
  if (typeof status !== 'string' || !STATUSES.includes(status)) {
    return fail(CODES.BAD_ARGS, `status 必须是 ${STATUSES.join(' / ')} 之一`)
  }

  let dueBeforeMs
  if (args?.dueBefore !== undefined && args?.dueBefore !== null) {
    dueBeforeMs = typeof args.dueBefore === 'string' ? Date.parse(args.dueBefore) : Number.NaN
    if (!Number.isFinite(dueBeforeMs)) {
      return fail(CODES.BAD_ARGS, 'dueBefore 必须是合法的 ISO 时间字符串')
    }
  }

  let limit = DEFAULT_LIST_LIMIT
  if (args?.limit !== undefined && args?.limit !== null) {
    limit = args.limit
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      return fail(CODES.BAD_ARGS, `limit 必须是 1–${MAX_LIST_LIMIT} 之间的整数`)
    }
  }

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { store, roleId, clock } = services

  const now = nowIso(clock)
  let doc
  try {
    doc = readTodos(store, roleId, now)
  } catch (error) {
    log('error', `读取 ${todosPath(roleId)} 失败`, error)
    return fail(CODES.STORE, `读取待办文件失败：${messageOf(error)}`)
  }

  const filtered = doc.items.filter(item => {
    if (status === 'open' && item.done) return false
    if (status === 'done' && !item.done) return false
    if (dueBeforeMs !== undefined) {
      if (item.dueAt === null) return false
      if (Date.parse(item.dueAt) > dueBeforeMs) return false
    }
    return true
  })
  const sorted = sortItems(filtered)
  return {
    ok: true,
    items: sorted.slice(0, limit),
    counts: countItems(doc.items, clockNowMs(clock)),
    total: sorted.length,
  }
}

/**
 * `todo_update({ id, title?, body?, dueAt?, remindMinutes?, done?, tags? })`.
 *
 * `dueAt: null` or `dueAt: ''` clears the due date. When `dueAt` changes
 * without `remindMinutes`, the configured default lead time is used.
 *
 * @param {{ id?: unknown, title?: unknown, body?: unknown, dueAt?: unknown, remindMinutes?: unknown, done?: unknown, tags?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, state?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} update result
 */
export async function todoUpdate(args, env) {
  const log = env.log ?? (() => {})
  const config = env.getConfig?.() ?? {}
  const id = cleanText(args?.id, 200)
  if (id === '') return fail(CODES.BAD_ARGS, 'id 不能为空')

  const has = key => args?.[key] !== undefined
  const fields = ['title', 'body', 'dueAt', 'remindMinutes', 'done', 'tags'].filter(has)
  if (fields.length === 0) {
    return fail(CODES.BAD_ARGS, '至少提供一个要修改的字段（title/body/dueAt/remindMinutes/done/tags）')
  }

  let title
  if (has('title')) {
    title = cleanText(args.title, MAX_TITLE_CHARS)
    if (title === '') return fail(CODES.BAD_ARGS, 'title 不能为空')
  }
  let body
  if (has('body')) {
    if (typeof args.body !== 'string') return fail(CODES.BAD_ARGS, 'body 必须是字符串')
    body = cleanText(args.body, MAX_BODY_CHARS)
  }
  let dueAt
  if (has('dueAt')) {
    if (args.dueAt === null || args.dueAt === '') {
      dueAt = null
    } else {
      dueAt = parseDueAt(args.dueAt)
      if (dueAt === undefined) {
        return fail(CODES.BAD_ARGS, 'dueAt 必须是合法的 ISO 时间字符串，或传空字符串清除')
      }
    }
  }
  let remindMinutes
  if (has('remindMinutes')) {
    remindMinutes = normalizeRemindMinutes(args.remindMinutes, resolveDefaultRemindMinutes(config))
    if (remindMinutes === undefined) {
      return fail(CODES.BAD_ARGS, `remindMinutes 必须是 0–${MAX_REMIND_MINUTES} 之间的整数`)
    }
  }
  let done
  if (has('done')) {
    if (typeof args.done !== 'boolean') return fail(CODES.BAD_ARGS, 'done 必须是布尔值')
    done = args.done
  }
  let tags
  if (has('tags')) {
    tags = normalizeTags(args.tags)
    if (tags === undefined) return fail(CODES.BAD_ARGS, 'tags 必须是字符串数组')
  }

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { store, roleId, clock, timers } = services

  const now = nowIso(clock)
  let doc
  try {
    doc = readTodos(store, roleId, now)
  } catch (error) {
    log('error', `读取 ${todosPath(roleId)} 失败`, error)
    return fail(CODES.STORE, `读取待办文件失败：${messageOf(error)}`)
  }

  const item = doc.items.find(entry => entry.id === id)
  if (item === undefined) return fail(CODES.NO_TODO, `找不到待办 ${id}`, { id })

  const touchesReminder = has('dueAt') || has('remindMinutes') || has('done')
  if (touchesReminder) cancelReminder({ clock, item, timers, log })

  if (title !== undefined) item.title = title
  if (body !== undefined) item.body = body
  if (tags !== undefined) item.tags = tags
  if (dueAt !== undefined) item.dueAt = dueAt
  if (done !== undefined) item.done = done
  item.updatedAt = now
  doc.updatedAt = now

  if (touchesReminder) {
    // Recompute `at` when the due date or lead time changed. Changing only
    // `done` keeps the previous `at`, so reopening restores the same reminder.
    if (has('dueAt') || has('remindMinutes')) {
      item.reminder.at = item.dueAt === null
        ? null
        : reminderAtIso(item.dueAt, remindMinutes ?? resolveDefaultRemindMinutes(config))
      item.reminder.firedAt = null
    } else if (item.dueAt === null) {
      item.reminder.at = null
      item.reminder.firedAt = null
    } else if (item.reminder.at === null) {
      item.reminder.at = reminderAtIso(item.dueAt, resolveDefaultRemindMinutes(config))
    }

    if (item.done) {
      item.reminder = { ...item.reminder, registered: false, timerId: null }
      delete item.reminder.code
    } else if (item.dueAt === null) {
      item.reminder = { at: null, registered: false, timerId: null, firedAt: null }
    } else {
      armReminder({ clock, store, roles: services.roles, roleId, item, timers, config, log })
    }
  }

  try {
    writeTodos(store, roleId, doc)
  } catch (error) {
    // Nothing was persisted: do not leave a timer armed for the abandoned edit.
    if (touchesReminder) cancelReminder({ clock, item, timers, log })
    log('error', `写入 ${todosPath(roleId)} 失败`, error)
    return fail(CODES.STORE, `保存待办失败：${messageOf(error)}`)
  }

  log('info', `${roleId} 更新待办 ${item.id}`)
  return { ok: true, item }
}

/**
 * `todo_delete({ id })`.
 *
 * @param {{ id?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, state?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} delete result
 */
export async function todoDelete(args, env) {
  const log = env.log ?? (() => {})
  const id = cleanText(args?.id, 200)
  if (id === '') return fail(CODES.BAD_ARGS, 'id 不能为空')

  const services = resolveServices(env)
  if (services.ok !== true) return services
  const { store, roleId, clock, timers } = services

  const now = nowIso(clock)
  let doc
  try {
    doc = readTodos(store, roleId, now)
  } catch (error) {
    log('error', `读取 ${todosPath(roleId)} 失败`, error)
    return fail(CODES.STORE, `读取待办文件失败：${messageOf(error)}`)
  }

  const index = doc.items.findIndex(entry => entry.id === id)
  if (index < 0) return fail(CODES.NO_TODO, `找不到待办 ${id}`, { id })

  const item = doc.items[index]
  cancelReminder({ clock, item, timers, log })
  doc.items.splice(index, 1)
  doc.updatedAt = now
  try {
    writeTodos(store, roleId, doc)
  } catch (error) {
    log('error', `写入 ${todosPath(roleId)} 失败`, error)
    return fail(CODES.STORE, `保存待办失败：${messageOf(error)}`)
  }

  log('info', `${roleId} 删除待办 ${id}`)
  return { ok: true, deleted: true, id }
}

/**
 * Rebuild one role's todo reminder timers after a (re)start.
 *
 * Timers live in the clock's memory, so a reload leaves every `reminder.at`
 * recorded but unscheduled: a future reminder never fires and one that came
 * due during downtime is never delivered (TODO-1). For each item with an
 * unfired reminder:
 * - `reminder.at` in the future → re-arm it via `armReminder`;
 * - `reminder.at` in the past → stamp `reminder.code = 'E_MISSED'` and keep
 *   `firedAt: null`, so `panel()` still shows the item as a missed reminder
 *   instead of it silently looking like an unarmed one.
 *
 * @param {{ store: any, clock?: any, roles?: any, timers: Map<string, string>, config: any, log?: (level: string, message: string, error?: unknown) => void, roleId: string }} options resume options
 * @returns {{ armed: number, missed: number }} counts
 */
export function resumeReminders(options) {
  const { store, clock, roles, timers, config } = options
  const log = options.log ?? (() => {})
  const counts = { armed: 0, missed: 0 }
  let doc
  try {
    doc = readTodos(store, options.roleId, nowIso(clock))
  } catch (error) {
    log('warn', `重排待办提醒时读不到 ${todosPath(options.roleId)}`, error)
    return counts
  }
  const nowMs = clockNowMs(clock)
  let changed = false
  for (const item of doc.items) {
    if (item.done) continue
    const at = item.reminder?.at
    if (at === null || at === undefined) continue
    if (item.reminder.firedAt !== null && item.reminder.firedAt !== undefined) continue
    const atMs = Date.parse(at)
    if (!Number.isFinite(atMs)) continue
    if (Number.isFinite(nowMs) && atMs < nowMs) {
      if (item.reminder.code !== CODES.MISSED) {
        item.reminder.code = CODES.MISSED
        item.reminder.registered = false
        item.reminder.timerId = null
        item.updatedAt = nowIso(clock)
        changed = true
      }
      counts.missed += 1
      continue
    }
    const before = JSON.stringify(item.reminder)
    armReminder({ clock, store, roles, roleId: options.roleId, item, timers, config, log })
    if (JSON.stringify(item.reminder) !== before) {
      item.updatedAt = nowIso(clock)
      changed = true
    }
    if (item.reminder.registered) counts.armed += 1
  }
  if (changed) {
    try {
      store.writeJson(todosPath(options.roleId), { ...doc, items: doc.items })
    } catch (error) {
      log('warn', `回写 ${todosPath(options.roleId)} 失败（定时器已按内存状态注册）`, error)
    }
  }
  return counts
}
