/**
 * time.js — the behaviour behind `get_time`, `take_rest`, and `set_reminder`.
 *
 * This module is pure Node (no DSH imports) so the unit tests can run without a
 * DSH host. Every handler reads its services from the injected `ctx.get`, and
 * every optional service degrades to a stable error code instead of throwing.
 *
 * Three data files are involved:
 *
 * - `roles/<roleId>/reminders.json`:
 *   `{ roleId, updatedAt, items: [{ id, at, text, createdAt, timerId, firedAt }] }`
 * - `roles/<roleId>/rest.json`:
 *   `{ roleId, rests: [{ from, to, minutes, at, stateApplied, stateCode? }] }`
 * - `roles/<roleId>/inbox.jsonl`: reminder delivery records
 *   `{ id, ts, kind: 'reminder', from: 'system', fromName: '提醒', to, message, reminderId }`
 *
 * `get_time` deliberately does not require a role: the clock is the only hard
 * dependency. A caller without a role gets `roleId: null` and no reminders
 * rather than `E_NO_ROLE`, so an unbound/main session can still ask what time
 * it is. `take_rest` and `set_reminder` do require a role.
 *
 * @module agent-software-tools-time/time
 */
import { randomUUID } from 'node:crypto'

/** @typedef {{ ok: true } & Record<string, any>} OkResult */
/** @typedef {{ ok: false, code: string, error: string } & Record<string, any>} FailResult */

/** Tool error codes used by this plugin. */
export const CODES = Object.freeze({
  NO_CLOCK: 'E_NO_CLOCK',
  NO_STORE: 'E_NO_STORE',
  NO_ROLE: 'E_NO_ROLE',
  // set_clock is a human-session control: a role moving global time would make
  // every other role's shift/reminders jump without their knowing (CLOCK-1).
  ROLE_CALLER: 'E_ROLE_CALLER',
  BAD_ARGS: 'E_BAD_ARGS',
  STORE: 'E_STORE',
  REMINDER_LIMIT: 'E_REMINDER_LIMIT',
  // A reminder whose instant passed while the plugin was not running (TIME-2).
  MISSED: 'E_MISSED',
  // Internal state-application codes, surfaced in rest.json / the tool result.
  NO_ROLES: 'E_NO_ROLES',
  NO_STATE_SETTER: 'E_NO_STATE_SETTER',
  STATE_FAILED: 'E_STATE_FAILED',
})

/** Actions accepted by the human-only `set_clock` tool. */
export const CLOCK_ACTIONS = Object.freeze(['set', 'skipToShiftEnd', 'skipToNextShift', 'pause', 'resume'])

/** Default plugin limits; also the fallbacks when config is missing/invalid. */
export const DEFAULT_LIMITS = Object.freeze({
  maxReminders: 100,
  maxTextChars: 500,
  maxRestMinutes: 480,
})

/** Pending reminders `get_time` reports in one call. */
export const MAX_PENDING_REMINDERS = 20

/** Rest records kept per role; older entries are dropped. */
export const MAX_RESTS = 50

/** Chinese labels for the clock phases. */
export const PHASE_LABELS = Object.freeze({
  before_work: '未上班',
  working: '班内',
  after_work: '已下班',
  off: '停表',
  // Legacy values, kept so an older clock (or a paused clock snapshot) still
  // renders a label instead of a raw enum.
  paused: '已暂停',
})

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
 * Message of an unknown thrown value.
 *
 * @param {unknown} error thrown value
 * @returns {string} message
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Look a service up without letting a disposed/absent context throw.
 *
 * @param {any} ctx plugin context
 * @param {string} name service name
 * @returns {any} the service, or undefined
 */
export function serviceOf(ctx, name) {
  try {
    return ctx?.get?.(name)
  } catch {
    return undefined
  }
}

/**
 * Whether a value can act as `agentSoftwareStore` for this plugin.
 *
 * @param {any} store candidate
 * @returns {boolean} true when JSON reads and writes are available
 */
export function isStoreUsable(store) {
  return store !== undefined && store !== null
    && typeof store.readJson === 'function'
    && typeof store.writeJson === 'function'
}

/**
 * Whether a value can act as `companyClock` for `get_time`/`set_reminder`.
 *
 * @param {any} clock candidate
 * @returns {boolean} true when `now()` is available
 */
export function isClockUsable(clock) {
  return clock !== undefined && clock !== null && typeof clock.now === 'function'
}

/**
 * Normalize the three config limits.
 *
 * @param {Record<string, unknown>} [config] raw plugin config
 * @returns {{ maxReminders: number, maxTextChars: number, maxRestMinutes: number }} limits
 */
export function limitsOf(config = {}) {
  const positiveInteger = (value, fallback) => {
    const number = Number(value)
    return Number.isInteger(number) && number > 0 ? number : fallback
  }
  return {
    maxReminders: positiveInteger(config?.maxReminders, DEFAULT_LIMITS.maxReminders),
    maxTextChars: positiveInteger(config?.maxTextChars, DEFAULT_LIMITS.maxTextChars),
    maxRestMinutes: positiveInteger(config?.maxRestMinutes, DEFAULT_LIMITS.maxRestMinutes),
  }
}

/**
 * Resolve the caller's role id. Only `agentSoftwareRoles.resolveCaller` is
 * trusted; session ids are never used to guess an identity.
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
 * Build the human line for one clock snapshot.
 *
 * @param {{ date: string, time: string, phase?: string }} now clock snapshot
 * @returns {string} e.g. `2026-11-27 14:05（班内）`
 */
export function humanStamp(now) {
  const phase = typeof now?.phase === 'string' && now.phase !== '' ? now.phase : ''
  const label = phase === '' ? '未知' : (PHASE_LABELS[phase] ?? phase)
  return `${now?.date ?? ''} ${now?.time ?? ''}（${label}）`
}

/**
 * Relative path of one role's reminder document.
 *
 * @param {string} roleId role id
 * @returns {string} relative path
 */
export function remindersPath(roleId) {
  return `roles/${roleId}/reminders.json`
}

/**
 * Relative path of one role's rest log.
 *
 * @param {string} roleId role id
 * @returns {string} relative path
 */
export function restPath(roleId) {
  return `roles/${roleId}/rest.json`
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
 * Read and normalize one role's reminder document.
 *
 * A broken file (the core store backs it up and throws) or a document that is
 * not an object is reported as `E_STORE`; callers decide whether to degrade
 * (`get_time`) or fail (`set_reminder`).
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {string} roleId role id
 * @returns {{ ok: true, doc: { roleId: string, updatedAt: string, items: object[] } }
 *   | { ok: false, code: string, error: string }} read result
 */
export function readReminderDoc(store, roleId) {
  if (!isStoreUsable(store)) {
    return { ok: false, code: CODES.NO_STORE, error: 'agentSoftwareStore 服务不可用：无法读取提醒' }
  }
  const rel = remindersPath(roleId)
  let raw
  try {
    raw = store.readJson(rel, null)
  } catch (error) {
    return { ok: false, code: CODES.STORE, error: `读取 ${rel} 失败：${messageOf(error)}` }
  }
  if (raw === undefined || raw === null) {
    return { ok: true, doc: { roleId, updatedAt: new Date().toISOString(), items: [] } }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: CODES.STORE, error: `${rel} 不是 JSON 对象` }
  }
  const items = Array.isArray(raw.items)
    ? raw.items.filter(item => item !== null && typeof item === 'object' && typeof item.id === 'string')
    : []
  return {
    ok: true,
    doc: {
      roleId,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
      items,
    },
  }
}

/**
 * Split a role's unfired reminders into `pending` (due now or later) and
 * `missed` (due strictly before `nowIso`, i.e. they came due while the plugin
 * was not running).
 *
 * `pendingReminders` used to `continue` past those missed items, which is how a
 * reminder could disappear without a trace: nothing fired, nothing was listed,
 * and the document still claimed it was pending (TIME-2). Callers now get both
 * groups, and `missed` items carry `code: 'E_MISSED'` so a client can tell
 * "never delivered" apart from "scheduled".
 *
 * @param {object[]} items stored reminder items
 * @param {string} nowIso current simulated instant
 * @param {number} [limit] cap applied to each group
 * @returns {{ pending: { id: string, at: string, text: string }[], missed: { id: string, at: string, text: string, code: string }[] }} groups
 */
export function groupReminders(items, nowIso, limit = MAX_PENDING_REMINDERS) {
  const nowMs = Date.parse(nowIso)
  const pending = []
  const missed = []
  for (const item of Array.isArray(items) ? items : []) {
    if (item === null || typeof item !== 'object') continue
    if (item.firedAt !== null && item.firedAt !== undefined) continue
    const atMs = Date.parse(item.at)
    if (!Number.isFinite(atMs)) continue
    const entry = {
      id: typeof item.id === 'string' ? item.id : '',
      at: typeof item.at === 'string' ? item.at : new Date(atMs).toISOString(),
      text: typeof item.text === 'string' ? item.text : '',
      atMs,
    }
    if (Number.isFinite(nowMs) && atMs < nowMs) missed.push(entry)
    else pending.push(entry)
  }
  pending.sort((left, right) => left.atMs - right.atMs)
  missed.sort((left, right) => left.atMs - right.atMs)
  const cap = Math.max(0, limit)
  return {
    pending: pending.slice(0, cap).map(({ id, at, text }) => ({ id, at, text })),
    missed: missed.slice(0, cap).map(({ id, at, text }) => ({ id, at, text, code: CODES.MISSED })),
  }
}

/**
 * Pending reminders for one clock snapshot: `firedAt == null`, not in the
 * past, sorted by `at` ascending, capped.
 *
 * @param {object[]} items stored reminder items
 * @param {string} nowIso current simulated instant
 * @param {number} [limit] cap
 * @returns {{ id: string, at: string, text: string }[]} pending reminders
 */
export function pendingReminders(items, nowIso, limit = MAX_PENDING_REMINDERS) {
  return groupReminders(items, nowIso, limit).pending
}

/**
 * Drop the oldest fired reminders until the document fits `limit`.
 *
 * Pending reminders are never dropped: when only pending items remain and
 * there are still too many, the caller must report `E_REMINDER_LIMIT`.
 *
 * @param {object[]} items reminder items
 * @param {number} limit maximum number of items
 * @returns {object[]} pruned copy
 */
export function pruneFiredReminders(items, limit) {
  const max = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_LIMITS.maxReminders
  const list = Array.isArray(items) ? [...items] : []
  if (list.length <= max) return list
  const fired = list
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item !== null && typeof item === 'object' && item.firedAt !== null && item.firedAt !== undefined)
    .sort((left, right) => {
      const leftAt = Date.parse(left.item.firedAt)
      const rightAt = Date.parse(right.item.firedAt)
      if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) return leftAt - rightAt
      return left.index - right.index
    })
  const drop = new Set()
  let remaining = list.length
  for (const { index } of fired) {
    if (remaining <= max) break
    drop.add(index)
    remaining -= 1
  }
  return list.filter((_item, index) => !drop.has(index))
}

/**
 * Normalize a parsed rest document.
 *
 * @param {any} raw parsed value
 * @param {string} roleId role id
 * @returns {{ roleId: string, rests: object[] }} rest document
 */
export function normalizeRestDoc(raw, roleId) {
  const rests = Array.isArray(raw?.rests)
    ? raw.rests.filter(item => item !== null && typeof item === 'object')
    : []
  return { roleId, rests }
}

/**
 * Read a role's current state, tolerating a missing/throwing service.
 *
 * @param {any} roles `agentSoftwareRoles` service
 * @param {string} roleId role id
 * @returns {string} state, defaulting to `idle`
 */
export function roleStateOf(roles, roleId) {
  try {
    const role = roles?.get?.(roleId)
    return typeof role?.state === 'string' && role.state !== '' ? role.state : 'idle'
  } catch {
    return 'idle'
  }
}

/**
 * Set one role state through whichever optional helper the roles service
 * exposes: `setState(roleId, state)` first, then `markResting(roleId)` for
 * `resting`, then the roles lifecycle pair `suspend(roleId)` (resting) /
 * `resume(roleId)` (idle). Sync throws and async rejections are both contained.
 *
 * @param {any} roles `agentSoftwareRoles` service
 * @param {string} roleId role id
 * @param {string} state target state
 * @returns {Promise<{ applied: boolean, code: string | null }>} outcome
 */
export async function applyRoleState(roles, roleId, state) {
  if (roles === undefined || roles === null) {
    return { applied: false, code: CODES.NO_ROLES }
  }
  let call
  if (typeof roles.setState === 'function') call = () => roles.setState(roleId, state)
  else if (state === 'resting' && typeof roles.markResting === 'function') call = () => roles.markResting(roleId)
  else if (state === 'resting' && typeof roles.suspend === 'function') call = () => roles.suspend(roleId)
  else if (state === 'idle' && typeof roles.resume === 'function') call = () => roles.resume(roleId)
  if (call === undefined) {
    return { applied: false, code: CODES.NO_STATE_SETTER }
  }
  try {
    await call()
    return { applied: true, code: null }
  } catch {
    return { applied: false, code: CODES.STATE_FAILED }
  }
}

/**
 * The shift block of `get_time`, read from `clock.panel()`.
 *
 * A clock without `panel()` (or a throwing one) yields `null`; each field is
 * independently optional and becomes `null` when absent.
 *
 * @param {any} clock `companyClock` service
 * @param {(level: string, message: string, error?: unknown) => void} [log] logger
 * @returns {{ startHour: number | null, endHour: number | null, nextShiftStart: string | null, nextShiftEnd: string | null } | null} shift
 */
export function shiftOf(clock, log = () => {}) {
  if (typeof clock?.panel !== 'function') return null
  let panel
  try {
    panel = clock.panel()
  } catch (error) {
    log('warn', 'companyClock.panel() 失败，get_time 不返回班次信息', error)
    return null
  }
  if (panel === null || typeof panel !== 'object') return null
  const numberOrNull = value => (typeof value === 'number' && Number.isFinite(value) ? value : null)
  const stringOrNull = value => (typeof value === 'string' && value !== '' ? value : null)
  return {
    startHour: numberOrNull(panel.startHour),
    endHour: numberOrNull(panel.endHour),
    nextShiftStart: stringOrNull(panel.nextShiftStart),
    nextShiftEnd: stringOrNull(panel.nextShiftEnd),
  }
}

/**
 * The clock's IANA time zone, when `panel()` exposes one.
 *
 * @param {any} clock `companyClock` service
 * @returns {string} zone or `''` for the host zone
 */
export function clockTimeZone(clock) {
  if (typeof clock?.panel !== 'function') return ''
  try {
    const zone = clock.panel()?.timezone
    return typeof zone === 'string' ? zone : ''
  } catch {
    return ''
  }
}

/**
 * Render one instant as `HH:mm` in a zone (host zone when empty).
 *
 * @param {string | number} iso instant
 * @param {string} [timeZone] IANA zone
 * @returns {string} `HH:mm`, or `''` when unparseable
 */
export function clockTimeOf(iso, timeZone = '') {
  const ms = typeof iso === 'number' ? iso : Date.parse(String(iso ?? ''))
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  if (typeof timeZone === 'string' && timeZone !== '') {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(date)
      const hour = parts.find(part => part.type === 'hour')?.value
      const minute = parts.find(part => part.type === 'minute')?.value
      if (hour !== undefined && minute !== undefined) return `${hour}:${minute}`
    } catch {}
  }
  const pad = value => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * `get_time({})` — current simulated time, shift block, and pending reminders.
 *
 * Requires only `companyClock`. `agentSoftwareStore` and
 * `agentSoftwareRoles` are optional: without a role the result carries
 * `roleId: null` and `reminders: []` (never `E_NO_ROLE`).
 *
 * @param {Record<string, never>} args tool arguments (unused)
 * @param {{ ctx: any, agent?: any, log?: any }} env plugin environment
 * @returns {OkResult | FailResult} time snapshot
 */
export function getTime(args, env) {
  const log = env.log ?? (() => {})
  const clock = serviceOf(env.ctx, 'companyClock')
  if (!isClockUsable(clock)) {
    return fail(CODES.NO_CLOCK, 'companyClock 服务不可用：无法读取模拟时间')
  }
  let now
  try {
    now = clock.now()
  } catch (error) {
    return fail(CODES.NO_CLOCK, `companyClock.now() 失败：${messageOf(error)}`)
  }
  if (now === null || typeof now !== 'object'
    || typeof now.iso !== 'string' || typeof now.date !== 'string' || typeof now.time !== 'string') {
    return fail(CODES.NO_CLOCK, 'companyClock.now() 返回的时间快照不完整')
  }

  const roles = serviceOf(env.ctx, 'agentSoftwareRoles')
  const roleId = callerRoleId(roles, env.agent) ?? null
  const store = serviceOf(env.ctx, 'agentSoftwareStore')
  let reminders = []
  let missed = []
  let remindersError
  if (roleId !== null && isStoreUsable(store)) {
    const read = readReminderDoc(store, roleId)
    if (read.ok) {
      const groups = groupReminders(read.doc.items, now.iso, MAX_PENDING_REMINDERS)
      reminders = groups.pending
      missed = groups.missed
    } else if (read.code === CODES.STORE) {
      remindersError = { code: read.code, error: read.error }
      log('warn', `reminders.json 读取失败，get_time 按空提醒返回：${read.error}`)
    }
  }

  const result = {
    ok: true,
    now: { date: now.date, time: now.time, iso: now.iso, dayIndex: now.dayIndex, phase: now.phase },
    human: humanStamp(now),
    shift: shiftOf(clock, log),
    reminders,
    missed,
    roleId,
  }
  if (remindersError !== undefined) result.remindersError = remindersError
  return result
}

/**
 * `take_rest({ minutes })` — mark the role resting, jump the simulated clock to
 * the end of the rest, then restore the previous role state.
 *
 * Simulated time runs 1:1, so "resting N minutes" is implemented as a direct
 * jump to `now + N minutes`, not as waiting. Timers that become due inside the
 * jump fire synchronously during `clock.setTime()`.
 *
 * @param {{ minutes?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} rest result
 */
export async function takeRest(args, env) {
  const log = env.log ?? (() => {})
  const limits = limitsOf(env.getConfig?.() ?? {})
  const minutes = args?.minutes
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > limits.maxRestMinutes) {
    return fail(CODES.BAD_ARGS, `minutes 必须是 1–${limits.maxRestMinutes} 的整数`)
  }

  const store = serviceOf(env.ctx, 'agentSoftwareStore')
  if (!isStoreUsable(store)) {
    return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法记录休息')
  }
  const clock = serviceOf(env.ctx, 'companyClock')
  if (!isClockUsable(clock) || typeof clock.setTime !== 'function') {
    return fail(CODES.NO_CLOCK, 'companyClock 服务不可用：无法读取或推进模拟时间')
  }
  const roles = serviceOf(env.ctx, 'agentSoftwareRoles')
  const roleId = callerRoleId(roles, env.agent)
  if (roleId === undefined) {
    return fail(CODES.NO_ROLE, '当前调用方没有对应的公司角色，无法休息')
  }

  let from
  try {
    from = clock.now()
  } catch (error) {
    return fail(CODES.NO_CLOCK, `companyClock.now() 失败：${messageOf(error)}`)
  }
  const fromMs = Date.parse(from?.iso)
  if (!Number.isFinite(fromMs)) {
    return fail(CODES.NO_CLOCK, 'companyClock.now().iso 不是可解析的时间')
  }
  const restEnd = new Date(fromMs + minutes * 60_000).toISOString()

  const previousState = roleStateOf(roles, roleId)
  const applied = await applyRoleState(roles, roleId, 'resting')

  const rel = restPath(roleId)
  let doc
  try {
    doc = normalizeRestDoc(store.readJson(rel, null), roleId)
  } catch (error) {
    log('warn', `${rel} 读取失败，按空休息记录继续`, error)
    doc = { roleId, rests: [] }
  }
  const record = {
    from: from.iso,
    to: restEnd,
    minutes,
    at: new Date().toISOString(),
    stateApplied: applied.applied,
  }
  if (!applied.applied) record.stateCode = applied.code
  doc.rests.push(record)
  doc.rests = doc.rests.slice(-MAX_RESTS)
  try {
    store.writeJson(rel, doc)
  } catch (error) {
    // Do not leave the role resting when its rest log cannot be persisted.
    await applyRoleState(roles, roleId, previousState)
    return fail(CODES.STORE, `写入 ${rel} 失败：${messageOf(error)}`)
  }

  let warning
  try {
    clock.setTime(restEnd)
  } catch (error) {
    warning = { code: CODES.NO_CLOCK, error: `推进模拟时间失败：${messageOf(error)}` }
    log('warn', `take_rest 推进模拟时间失败（休息记录已写入）`, error)
  }

  const restored = await applyRoleState(roles, roleId, previousState)

  const result = {
    ok: true,
    from: typeof from.time === 'string' ? from.time : clockTimeOf(from.iso, clockTimeZone(clock)),
    to: clockTimeOf(restEnd, clockTimeZone(clock)),
    restedFrom: from.iso,
    restedTo: restEnd,
    minutes,
    state: 'resting',
    stateRestored: restored.applied,
    restCount: doc.rests.length,
    stateApplied: applied.applied,
  }
  if (!applied.applied) result.stateCode = applied.code
  if (warning !== undefined) result.warning = warning
  return result
}

/**
 * Mark one fired reminder and deliver it: update `reminders.json`, append the
 * inbox record, then wake the role. Every step is best-effort and isolated, so
 * a broken wake or store never rejects (the clock calls this synchronously).
 *
 * @param {object} options delivery options
 * @param {any} options.store `agentSoftwareStore`
 * @param {any} options.roles `agentSoftwareRoles`
 * @param {{ timers?: Set<string> }} [options.state] plugin state (for timer bookkeeping)
 * @param {(level: string, message: string, error?: unknown) => void} [options.log] logger
 * @param {string} options.roleId role id
 * @param {string} options.id reminder id
 * @param {string} options.text reminder text
 * @param {string | null} [options.timerId] clock timer id, for the unload set
 * @returns {void}
 */
export function fireReminder(options) {
  const { store, roles, roleId, id, text } = options
  const log = options.log ?? (() => {})
  try {
    if (typeof options.timerId === 'string' && options.timerId !== '') {
      options.state?.timers?.delete(options.timerId)
    }
  } catch {}

  const firedAt = new Date().toISOString()

  try {
    const read = readReminderDoc(store, roleId)
    if (read.ok) {
      const target = read.doc.items.find(item => item.id === id)
      if (target !== undefined) {
        target.firedAt = firedAt
        store.writeJson(remindersPath(roleId), { ...read.doc, updatedAt: firedAt, items: read.doc.items })
      }
    } else {
      log('warn', `提醒 ${id} 触发时读不到 reminders.json：${read.error}`)
    }
  } catch (error) {
    log('warn', `提醒 ${id} 标记 firedAt 失败`, error)
  }

  try {
    store.appendJsonl?.(inboxPath(roleId), {
      id: `msg-${randomUUID()}`,
      ts: firedAt,
      kind: 'reminder',
      from: 'system',
      fromName: '提醒',
      to: roleId,
      message: text,
      reminderId: id,
    })
  } catch (error) {
    log('warn', `提醒 ${id} 写入收件箱失败`, error)
  }

  try {
    if (typeof roles?.wake === 'function') {
      const pending = roles.wake(roleId, text)
      if (pending !== null && typeof pending?.then === 'function') {
        pending.catch(error => log('warn', `提醒 ${id} 唤醒角色 ${roleId} 失败（已写入收件箱）`, error))
      }
    }
  } catch (error) {
    log('warn', `提醒 ${id} 唤醒角色 ${roleId} 抛出异常（已写入收件箱）`, error)
  }
}

/**
 * Remove one reminder again after `scheduleTimer()` failed, best-effort.
 *
 * @param {any} store `agentSoftwareStore`
 * @param {string} roleId role id
 * @param {string} id reminder id
 * @param {(level: string, message: string, error?: unknown) => void} log logger
 * @returns {void}
 */
function rollbackReminder(store, roleId, id, log) {
  try {
    const raw = store.readJson(remindersPath(roleId), null)
    const items = Array.isArray(raw?.items) ? raw.items.filter(item => item?.id !== id) : []
    store.writeJson(remindersPath(roleId), { roleId, updatedAt: new Date().toISOString(), items })
  } catch (error) {
    log('warn', `回滚提醒 ${id} 的记录失败`, error)
  }
}

/**
 * `set_reminder({ at, text })` — persist a reminder and register a clock timer.
 *
 * The item is written before `scheduleTimer()` is called, so an already-past
 * instant (which the clock fires on a microtask) still finds its record. All
 * work up to that point is synchronous, which keeps the ordering safe.
 *
 * @param {{ at?: unknown, text?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, state?: any }} env plugin environment
 * @returns {OkResult | FailResult} reminder result
 */
export function setReminder(args, env) {
  const log = env.log ?? (() => {})
  const limits = limitsOf(env.getConfig?.() ?? {})

  const rawAt = args?.at
  if (typeof rawAt !== 'string' || rawAt.trim() === '') {
    return fail(CODES.BAD_ARGS, 'at 必须是非空的 ISO 时间字符串')
  }
  const atMs = Date.parse(rawAt)
  if (!Number.isFinite(atMs)) {
    return fail(CODES.BAD_ARGS, `at 无法解析为时间：${JSON.stringify(rawAt)}`)
  }
  const rawText = args?.text
  const text = typeof rawText === 'string' ? rawText.trim() : ''
  if (text === '') {
    return fail(CODES.BAD_ARGS, 'text 不能为空')
  }
  if (text.length > limits.maxTextChars) {
    return fail(CODES.BAD_ARGS, `text 超过上限 ${limits.maxTextChars} 字（实际 ${text.length} 字）`)
  }

  const store = serviceOf(env.ctx, 'agentSoftwareStore')
  if (!isStoreUsable(store)) {
    return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法保存提醒')
  }
  const clock = serviceOf(env.ctx, 'companyClock')
  if (!isClockUsable(clock) || typeof clock.scheduleTimer !== 'function') {
    return fail(CODES.NO_CLOCK, 'companyClock 服务不可用：无法安排提醒')
  }
  const roles = serviceOf(env.ctx, 'agentSoftwareRoles')
  const roleId = callerRoleId(roles, env.agent)
  if (roleId === undefined) {
    return fail(CODES.NO_ROLE, '当前调用方没有对应的公司角色，无法设置提醒')
  }

  let now
  try {
    now = clock.now()
  } catch (error) {
    return fail(CODES.NO_CLOCK, `companyClock.now() 失败：${messageOf(error)}`)
  }
  const nowMs = Date.parse(now?.iso)
  if (!Number.isFinite(nowMs)) {
    return fail(CODES.NO_CLOCK, 'companyClock.now().iso 不是可解析的时间')
  }
  const immediate = atMs <= nowMs

  const read = readReminderDoc(store, roleId)
  if (!read.ok) {
    return fail(read.code, read.error)
  }
  const doc = read.doc
  const pending = doc.items.filter(item => item.firedAt === null || item.firedAt === undefined).length
  if (pending >= limits.maxReminders) {
    return fail(
      CODES.REMINDER_LIMIT,
      `角色 ${roleId} 的未触发提醒已达上限 ${limits.maxReminders} 条；等它们触发或清理 ${remindersPath(roleId)} 后再试。`,
    )
  }

  const atIso = new Date(atMs).toISOString()
  const id = `rem-${randomUUID()}`
  const item = {
    id,
    at: atIso,
    text,
    createdAt: new Date().toISOString(),
    timerId: null,
    firedAt: null,
  }
  const items = pruneFiredReminders([...doc.items, item], limits.maxReminders)
  if (items.length > limits.maxReminders) {
    return fail(
      CODES.REMINDER_LIMIT,
      `角色 ${roleId} 的提醒总数超过上限 ${limits.maxReminders} 条，且没有可清理的已触发项。`,
    )
  }
  const rel = remindersPath(roleId)
  try {
    store.writeJson(rel, { roleId, updatedAt: new Date().toISOString(), items })
  } catch (error) {
    return fail(CODES.STORE, `写入 ${rel} 失败：${messageOf(error)}`)
  }

  let timerId
  const timerRef = { id: null }
  try {
    timerId = clock.scheduleTimer(atIso, () => fireReminder({
      store,
      roles,
      log,
      state: env.state,
      roleId,
      id,
      text,
      timerId: timerRef.id,
    }))
  } catch (error) {
    rollbackReminder(store, roleId, id, log)
    return fail(CODES.NO_CLOCK, `companyClock.scheduleTimer 失败：${messageOf(error)}`)
  }
  // The callback only runs after this synchronous block (future timers) or on
  // a microtask queued by an already-past instant, so it always sees the id.
  timerRef.id = timerId

  item.timerId = timerId
  try {
    store.writeJson(rel, { roleId, updatedAt: new Date().toISOString(), items })
  } catch (error) {
    // The reminder is already persisted and the timer is live; a failed
    // timerId update only costs the id in the document.
    log('warn', `提醒 ${id} 的 timerId 回写失败（提醒仍会触发）`, error)
  }
  try {
    env.state?.timers?.add(timerId)
  } catch {}

  return { ok: true, id, at: atIso, text, immediate }
}

/**
 * Rebuild one role's reminder timers after a (re)start.
 *
 * Timers live in the clock's memory, so a plugin reload or a Host restart
 * leaves every reminder in `reminders.json` unfired but unscheduled. Without
 * this pass a future reminder silently never fires, and one that came due
 * during downtime stays invisible forever (TIME-2).
 *
 * For each unfired item:
 * - `at` in the future → arm a fresh clock timer, exactly like `set_reminder`;
 * - `at` in the past → stamp `code: 'E_MISSED'`, keep `firedAt: null`, and
 *   leave the item in the document so `get_time`/`panel()` still list it. It is
 *   *not* re-delivered: the message text may be days stale, and a burst of
 *   inbox lines on every restart would be worse than a visible marker.
 *
 * @param {{ store: any, clock?: any, roles?: any, state?: any, log?: (level: string, message: string, error?: unknown) => void, roleId: string }} options resume options
 * @returns {{ armed: number, missed: number, failed: number }} counts
 */
export function resumeReminders(options) {
  const { store, roleId } = options
  const log = options.log ?? (() => {})
  const clock = options.clock
  const counts = { armed: 0, missed: 0, failed: 0 }
  const read = readReminderDoc(store, roleId)
  if (!read.ok) {
    log('warn', `重排提醒时读不到 ${remindersPath(roleId)}：${read.error}`)
    return counts
  }
  const doc = read.doc
  const unfired = doc.items.filter(item => item.firedAt === null || item.firedAt === undefined)
  if (unfired.length === 0) return counts

  let nowIso
  try {
    const now = clock?.now?.()
    nowIso = typeof now?.iso === 'string' ? now.iso : new Date().toISOString()
  } catch (error) {
    log('warn', `重排提醒时读不到时钟，按宿主时间比较：${messageOf(error)}`)
    nowIso = new Date().toISOString()
  }
  const nowMs = Date.parse(nowIso)
  const schedule = typeof clock?.scheduleTimer === 'function'
  let changed = false

  for (const item of unfired) {
    const atMs = Date.parse(item.at)
    if (!Number.isFinite(atMs)) continue
    if (Number.isFinite(nowMs) && atMs < nowMs) {
      if (item.code !== CODES.MISSED) {
        item.code = CODES.MISSED
        changed = true
      }
      counts.missed += 1
      continue
    }
    if (!schedule) {
      if (item.code !== CODES.NO_CLOCK) {
        item.code = CODES.NO_CLOCK
        changed = true
      }
      counts.failed += 1
      continue
    }
    const timerRef = { id: null }
    try {
      const timerId = clock.scheduleTimer(item.at, () => fireReminder({
        store,
        roles: options.roles,
        log,
        state: options.state,
        roleId,
        id: item.id,
        text: item.text,
        timerId: timerRef.id,
      }))
      timerRef.id = timerId
      if (item.code !== undefined) {
        delete item.code
        changed = true
      }
      if (item.timerId !== timerId) {
        item.timerId = timerId
        changed = true
      }
      try {
        options.state?.timers?.add(timerId)
      } catch {}
      counts.armed += 1
    } catch (error) {
      item.code = CODES.NO_CLOCK
      changed = true
      counts.failed += 1
      log('warn', `重排提醒 ${item.id} 失败（记录保留）`, error)
    }
  }

  if (changed) {
    try {
      store.writeJson(remindersPath(roleId), { ...doc, updatedAt: new Date().toISOString(), items: doc.items })
    } catch (error) {
      log('warn', `回写 ${remindersPath(roleId)} 失败（定时器已按内存状态注册）`, error)
    }
  }
  return counts
}

/**
 * Validate and normalize one `set_clock` request.
 *
 * `set_clock` is the only way for a human session to move the virtual calendar:
 * simulated time is 1:1 with real time, so a "one virtual day" run needs a
 * deterministic start instant plus a way to close the shift. It is refused for
 * role sessions (`E_ROLE_CALLER`) because moving global time drags every other
 * role's shift, reminders and day-end wrap with it.
 *
 * @param {{ action?: unknown, at?: unknown }} args tool arguments
 * @returns {{ ok: true, action: string, target?: string } | { ok: false, code: string, error: string }} normalized request
 */
export function normalizeClockRequest(args = {}) {
  const action = args?.action === undefined ? 'set' : String(args.action).trim()
  if (!CLOCK_ACTIONS.includes(action)) {
    return fail(CODES.BAD_ARGS, `action 必须是 ${CLOCK_ACTIONS.join('/')} 之一，收到 ${JSON.stringify(args?.action)}`)
  }
  if (action !== 'set') return { ok: true, action }
  const raw = args?.at
  const ms = raw instanceof Date ? raw.getTime() : typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''))
  if (!Number.isFinite(ms)) {
    return fail(CODES.BAD_ARGS, `action=set 需要可解析的 at（ISO 8601 或 epoch 毫秒），收到 ${JSON.stringify(raw)}`)
  }
  return { ok: true, action, target: new Date(ms).toISOString() }
}

/**
 * Run one `set_clock` call.
 *
 * @param {{ action?: unknown, at?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: object, log?: (level: string, message: string, error?: unknown) => void }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} `{ ok:true, action, before, after }` or a failure value
 */
export async function setClock(args, env = {}) {
  const request = normalizeClockRequest(args)
  if (request.ok !== true) return request

  const clock = serviceOf(env.ctx, 'companyClock')
  if (!isClockUsable(clock)) {
    return fail(CODES.NO_CLOCK, 'companyClock 服务不可用：无法设置模拟时间')
  }

  const roles = serviceOf(env.ctx, 'agentSoftwareRoles')
  const roleId = callerRoleId(roles, env.agent)
  if (roleId !== undefined) {
    return fail(CODES.ROLE_CALLER, `角色 ${roleId} 不能改公司时钟；只有人类主会话可以（或让人类用面板/设置）。`)
  }

  let before
  try {
    before = clock.now()
  } catch (error) {
    return fail(CODES.NO_CLOCK, `companyClock.now() 失败：${messageOf(error)}`)
  }

  let after
  try {
    switch (request.action) {
      case 'set':
        after = clock.setTime(request.target)
        break
      case 'skipToShiftEnd':
        after = clock.skipToShiftEnd()
        break
      case 'skipToNextShift':
        after = clock.skipToNextShift()
        break
      case 'pause':
        clock.pause()
        after = clock.now()
        break
      case 'resume':
        clock.resume()
        after = clock.now()
        break
      default:
        return fail(CODES.BAD_ARGS, `未知 action：${request.action}`)
    }
  } catch (error) {
    return fail(CODES.NO_CLOCK, `设置模拟时间失败（${request.action}）：${messageOf(error)}`)
  }

  return { ok: true, action: request.action, target: request.target ?? null, before, after }
}
