/**
 * talk.js — role-to-role messaging: identity, recipient resolution, inbox
 * delivery, short-window deduplication, and group fan-out.
 *
 * This module is pure Node (no DSH imports) so the unit tests can run without a
 * DSH host. Every handler reads its services from the injected `ctx.get`.
 *
 * Inbox records (`roles/<roleId>/inbox.jsonl`) have this shape:
 * `{ id, ts, kind: 'talk'|'group', from, fromName, to, message, group? }`.
 *
 * Group definitions live in `<root>/groups.json`:
 * `{ groups: { [name]: { members: string[], description?: string } } }`.
 *
 * @module agent-software-tools-talk/talk
 */
import { createHash, randomUUID } from 'node:crypto'

/** @typedef {{ ok: true } & Record<string, any>} OkResult */
/** @typedef {{ ok: false, code: string, error: string } & Record<string, any>} FailResult */

/** Tool error codes used by this plugin. */
export const CODES = Object.freeze({
  NO_ROLE: 'E_NO_ROLE',
  NO_STORE: 'E_NO_STORE',
  NO_TARGET: 'E_NO_TARGET',
  NO_GROUP: 'E_NO_GROUP',
  BAD_ARGS: 'E_BAD_ARGS',
  SELF_TALK: 'E_SELF_TALK',
  CROSS_GROUP: 'E_CROSS_GROUP',
  // Role-to-role acknowledgement loops: observed in the first real trial, where
  // 产品经理/测试/前端 kept confirming each other ("收到您的确认") and every
  // message woke the other side, so the company never went idle.
  TALK_LIMIT: 'E_TALK_LIMIT',
})

/** Upper bound for one message body, in characters. */
export const MAX_MESSAGE_CHARS = 8_000

/** Sliding window for the per-sender/per-recipient message budget. */
export const PAIR_WINDOW_MS = 3_600_000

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
 * Short stable fingerprint of a message body, used for deduplication keys.
 *
 * @param {string} text message body
 * @returns {string} 16 hex characters
 */
export function fingerprint(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Trim and bound one text argument.
 *
 * @param {unknown} value raw argument
 * @param {number} max maximum characters
 * @returns {string} trimmed, bounded text
 */
export function cleanText(value, max = MAX_MESSAGE_CHARS) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Pick a display name from a role object, tolerating shape differences.
 *
 * @param {any} role role record
 * @returns {string} display name
 */
export function roleName(role) {
  return String(role?.name ?? role?.profile?.name ?? role?.id ?? '')
}

/**
 * Pick a job title from a role object, tolerating shape differences.
 *
 * @param {any} role role record
 * @returns {string} job title
 */
export function roleTitle(role) {
  return String(role?.title ?? role?.profile?.title ?? role?.templateId ?? role?.profile?.templateId ?? '')
}

/**
 * Pick a lifecycle state from a role object, tolerating shape differences.
 *
 * @param {any} role role record
 * @returns {string} one of idle/working/resting/offline, or 'unknown'
 */
export function roleState(role) {
  const state = role?.state ?? role?.profile?.state
  return typeof state === 'string' && state !== '' ? state : 'unknown'
}

/**
 * Resolve a recipient by role id first, then by display name (unique match).
 *
 * @param {any} roles `agentSoftwareRoles` service
 * @param {string} to role id or display name
 * @returns {any | undefined} matching role
 */
export function findRole(roles, to) {
  let list = []
  try {
    list = roles?.list?.() ?? []
  } catch {
    list = []
  }
  const admitted = role => role?.membership !== 'out' && role?.disabled !== true && role?.retired !== true
  const visible = list.filter(admitted)
  const exact = visible.find(role => role?.id === to)
  if (exact !== undefined) return exact
  const byName = visible.filter(role => roleName(role) === to)
  return byName.length === 1 ? byName[0] : undefined
}

/**
 * Normalize a parsed groups document. Both `{ groups: {...} }` and a bare
 * `{ name: { members } }` map are accepted, so a hand-written file works.
 *
 * @param {any} parsed parsed JSON document
 * @returns {Record<string, { members: string[], description: string }>} normalized groups
 */
export function normalizeGroups(parsed) {
  const source = parsed?.groups !== null && typeof parsed?.groups === 'object' ? parsed.groups : parsed
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return {}
  /** @type {Record<string, { members: string[], description: string }>} */
  const groups = {}
  for (const [name, raw] of Object.entries(source)) {
    if (raw === null || typeof raw !== 'object') continue
    const members = Array.isArray(raw.members) ? raw.members.filter(id => typeof id === 'string' && id !== '') : []
    const description = typeof raw.description === 'string' ? raw.description : ''
    groups[name] = { members: [...new Set(members)], description }
  }
  return groups
}

/**
 * Load the group table, seeding `groups.json` from plugin defaults on first
 * use. A broken or unreadable document degrades to the defaults.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {{ defaultGroups?: Record<string, { members?: string[] }> }} config plugin config
 * @param {(level: string, message: string, error?: unknown) => void} [log] logger
 * @returns {Record<string, { members: string[], description: string }>} groups
 */
export function loadGroups(store, config = {}, log = () => {}) {
  let parsed
  try {
    parsed = store?.readJson?.('groups.json', undefined)
  } catch (error) {
    log('warn', 'groups.json 读取失败，回退到配置里的 defaultGroups', error)
    parsed = undefined
  }
  if (parsed === undefined || parsed === null) {
    const defaults = normalizeGroups({ groups: config.defaultGroups ?? {} })
    if (Object.keys(defaults).length > 0) {
      try {
        writeGroups(store, defaults)
      } catch (error) {
        log('warn', 'groups.json 初始化失败（群组仍按配置生效）', error)
      }
    }
    return defaults
  }
  return normalizeGroups(parsed)
}

/**
 * Persist the group table.
 *
 * @param {any} store `agentSoftwareStore` service
 * @param {Record<string, { members: string[], description?: string }>} groups groups
 * @returns {void}
 */
export function writeGroups(store, groups) {
  store.writeJson('groups.json', { groups })
}

/**
 * Count one message against the sender→recipient hourly budget.
 *
 * The dedupe window only stops byte-identical repeats; two roles can still
 * volley *different* acknowledgements forever, and each one wakes the peer
 * (`talk` → `wake`). The first real trial ended in exactly that loop (~17 inbox
 * entries, no idle state, company process never exiting). A per-pair budget in
 * real time is the smallest guard that stops it without blocking normal
 * coordination.
 *
 * @param {any} state plugin state (`pairCounts` map is created on demand)
 * @param {string} from sender role id
 * @param {string} to recipient role id
 * @param {number} limit messages allowed per window; 0/negative disables the guard
 * @param {number} nowMs current epoch milliseconds
 * @param {number} [windowMs] window length in milliseconds
 * @returns {{ allowed: boolean, count: number, limit: number }} budget verdict
 */
export function spendTalkBudget(state, from, to, limit, nowMs, windowMs = PAIR_WINDOW_MS) {
  const target = state ?? {}
  const counts = target.pairCounts ?? (target.pairCounts = new Map())
  const key = `${from}|${to}`
  const recent = (counts.get(key) ?? []).filter(at => Number.isFinite(at) && nowMs - at < windowMs)
  if (!(limit > 0)) return { allowed: true, count: recent.length, limit: 0 }
  if (recent.length >= limit) {
    counts.set(key, recent)
    return { allowed: false, count: recent.length, limit }
  }
  recent.push(nowMs)
  counts.set(key, recent)
  return { allowed: true, count: recent.length, limit }
}

/**
 * Whether the same sender already sent the same body to the same recipient
 * inside the dedupe window — in memory, or in the recipient's recent inbox
 * (which survives a Host restart).
 *
 * @param {Map<string, number>} seen in-memory fingerprints (key → epoch ms)
 * @param {any} store `agentSoftwareStore` service
 * @param {{ to: string, from: string, message: string }} delivery the candidate delivery
 * @param {string} key dedupe key
 * @param {number} windowMs dedupe window
 * @param {number} nowMs current epoch ms
 * @returns {boolean} true when this delivery is a duplicate
 */
export function isDuplicate(seen, store, delivery, key, windowMs, nowMs) {
  const at = seen.get(key)
  if (typeof at === 'number' && nowMs - at < windowMs) return true
  if (typeof store?.readJsonl !== 'function') return false
  let tail = []
  try {
    tail = store.readJsonl(`roles/${delivery.to}/inbox.jsonl`, { limit: 20 })
  } catch {
    return false
  }
  for (const record of tail) {
    const stamp = Date.parse(record?.ts ?? '')
    if (!Number.isFinite(stamp) || nowMs - stamp >= windowMs) continue
    if (record?.kind !== 'talk' && record?.kind !== 'group') continue
    if (record?.from !== delivery.from) continue
    if (record?.message !== delivery.message && record?.body !== delivery.message) continue
    return true
  }
  return false
}

/**
 * Bound the in-memory dedupe map.
 *
 * @param {Map<string, number>} seen fingerprints
 * @param {number} windowMs dedupe window
 * @param {number} nowMs current epoch ms
 * @returns {void}
 */
export function pruneSeen(seen, windowMs, nowMs) {
  for (const [key, at] of seen) {
    if (nowMs - at >= windowMs) seen.delete(key)
  }
  while (seen.size > 2_000) {
    const oldest = seen.keys().next()
    if (oldest.done === true) break
    seen.delete(oldest.value)
  }
}

/**
 * Wake one role. The message is already durable in the inbox, so a missing,
 * throwing, or rejecting `wake` never fails the delivery: it is reported in
 * the tool result instead. `roles.wake()` resolves after inbox acceptance, not
 * after the role's turn, so this stays a short call.
 *
 * @param {any} roles `agentSoftwareRoles` service
 * @param {string} roleId recipient
 * @param {string | { title: string, body: string }} payload wake summary
 * @param {(level: string, message: string, error?: unknown) => void} log logger
 * @returns {Promise<{ woken: boolean, error?: { code: string, error: string } }>} wake outcome
 */
export async function wakeRole(roles, roleId, payload, log, options = {}) {
  if (typeof roles?.wake !== 'function') {
    return { woken: false, error: { code: 'E_NO_WAKE', error: 'agentSoftwareRoles.wake() 不可用' } }
  }
  try {
    await roles.wake(roleId, payload, options)
    return { woken: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log('warn', `唤醒角色 ${roleId} 失败（消息已写入收件箱）：${message}`, error)
    return { woken: false, error: { code: String(error?.code ?? 'E_WAKE'), error: message } }
  }
}

/**
 * Compose the wake payload for one delivered message. `agentSoftwareRoles`
 * accepts `{ title, body }`, so the recipient's prompt is labelled and the
 * message stays readable; the full body is always in the inbox.
 *
 * @param {{ fromName: string, from: string, message: string }} record inbox record
 * @param {number} maxChars bound for the body sent to the wake prompt
 * @returns {{ title: string, body: string }} wake payload
 */
export function wakeText(record, maxChars) {
  const body = record.message.length <= maxChars
    ? record.message
    : `${record.message.slice(0, maxChars)}…（完整内容见收件箱）`
  return { title: `来自 ${record.fromName} 的消息`, body }
}

/**
 * Read the company clock's date/time when available, else the Host clock.
 *
 * @param {any} ctx plugin context
 * @returns {{ at: string, date: string, time: string }} timestamp fields
 */
export function stampOf(ctx) {
  try {
    const now = ctx.get('companyClock')?.now?.()
    if (now !== null && typeof now === 'object' && typeof now.date === 'string' && typeof now.time === 'string') {
      const at = typeof now.iso === 'string' ? now.iso : new Date().toISOString()
      return { at, date: now.date, time: now.time }
    }
  } catch {}
  const iso = new Date().toISOString()
  return { at: iso, date: iso.slice(0, 10), time: iso.slice(11, 16) }
}

/**
 * `talk({ to, message })` — deliver one message and return immediately.
 *
 * @param {{ to?: unknown, message?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, state?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} delivery result
 */
export async function talk(args, env) {
  const config = env.getConfig?.() ?? {}
  const log = env.log ?? (() => {})
  const message = cleanText(args?.message)
  const to = cleanText(args?.to, 200)
  if (message === '') return fail(CODES.BAD_ARGS, 'message 不能为空')
  if (to === '') return fail(CODES.BAD_ARGS, 'to 不能为空')

  const store = env.ctx.get('agentSoftwareStore')
  const roles = env.ctx.get('agentSoftwareRoles')
  if (store === undefined || store === null) return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法写入收件箱')
  if (roles === undefined || roles === null) return fail(CODES.NO_ROLE, 'agentSoftwareRoles 服务不可用：无法确定调用角色')

  const from = callerRoleId(roles, env.agent)
  if (from === undefined) return fail(CODES.NO_ROLE, '当前调用方没有对应的公司角色，无法以角色身份说话')

  const target = findRole(roles, to)
  if (target === undefined) {
    let available = []
    try {
      available = (roles.list?.() ?? []).map(role => role?.id).filter(Boolean)
    } catch {}
    return fail(CODES.NO_TARGET, `找不到角色 "${to}"`, { available })
  }
  const toId = String(target.id)
  if (toId === from) return fail(CODES.SELF_TALK, '不能给自己发消息；要记录请用 todo/note')

  const state = env.state ?? { dedupe: new Map() }
  const seen = state.dedupe ?? (state.dedupe = new Map())
  const windowMs = Number(config.dedupeWindowMs ?? 60_000)
  const now = Date.now()
  pruneSeen(seen, windowMs, now)

  const key = `${from}|${toId}|${message}`
  if (isDuplicate(seen, store, { to: toId, from, message }, key, windowMs, now)) {
    return { ok: true, duplicate: true, to: toId, toName: roleName(target) }
  }

  const budget = spendTalkBudget(state, from, toId, Number(config.maxPerPairPerHour ?? 12), now)
  if (budget.allowed !== true) {
    return fail(
      CODES.TALK_LIMIT,
      `${from} → ${toId} 在 1 小时内已发 ${budget.count} 条（上限 ${budget.limit}）：请把结论落盘（todo/note/文件）或直接开始做，不要再互相确认。`,
      { to: toId, count: budget.count, limit: budget.limit },
    )
  }

  const stamp = stampOf(env.ctx)
  const fromName = roleName((() => { try { return roles.get?.(from) } catch { return undefined } })()) || from
  const fromRole = (() => { try { return roles.get?.(from) } catch { return undefined } })()
  const fromGroup = typeof fromRole?.group === 'string' ? fromRole.group : ''
  const toGroup = typeof target?.group === 'string' ? target.group : ''
  if (fromGroup !== '' && toGroup !== '' && fromGroup !== toGroup && !/^leadership/i.test(fromGroup)) {
    return fail(CODES.CROSS_GROUP, `talk 只允许同组（你在 ${fromGroup}，对方在 ${toGroup}）；跨组请用邮件 send_email。`, {
      fromGroup,
      toGroup,
    })
  }
  const record = {
    id: `msg-${randomUUID()}`,
    fromGroup,
    toGroup,
    // Upstream `/api/state` treats group as a real dimension; here the record
    // carries it so rosters/trace can tell in-group from cross-group talk.
    sameGroup: fromGroup !== '' && fromGroup === toGroup,
    ts: new Date().toISOString(),
    at: new Date().toISOString(),
    atVirtual: `${stamp.date}T${stamp.time}:00`,
    date: stamp.date,
    time: stamp.time,
    kind: 'talk',
    from,
    fromName,
    to: toId,
    title: `来自 ${fromName} 的消息`,
    body: message,
    message,
  }
  store.appendJsonl(`roles/${toId}/inbox.jsonl`, record)
  seen.set(key, now)
  // A1: the inbox line above *is* the delivery record; the wake must not append
  // a second `kind=task` copy (it used to, and the copy looked like a human task).
  const wake = await wakeRole(roles, toId, wakeText(record, Number(config.wakeMaxChars ?? 2_000)), log, { skipInbox: true })
  log('info', `${from} → ${toId} 已投递（${message.length} 字${wake.woken ? '' : '，未唤醒'}）`)
  return {
    ok: true,
    delivered: true,
    id: record.id,
    to: toId,
    toName: roleName(target),
    at: record.ts,
    woken: wake.woken,
    ...(wake.error === undefined ? {} : { wakeError: wake.error }),
  }
}

/**
 * `talk_group({ group, message })` — fan a message out to every member but the
 * sender, deduplicating per recipient.
 *
 * @param {{ group?: unknown, message?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, state?: any }} env plugin environment
 * @returns {OkResult | FailResult} fan-out result
 */
export async function talkGroup(args, env) {
  const config = env.getConfig?.() ?? {}
  const log = env.log ?? (() => {})
  const message = cleanText(args?.message)
  const groupName = cleanText(args?.group, 200)
  if (message === '') return fail(CODES.BAD_ARGS, 'message 不能为空')
  if (groupName === '') return fail(CODES.BAD_ARGS, 'group 不能为空')

  const store = env.ctx.get('agentSoftwareStore')
  const roles = env.ctx.get('agentSoftwareRoles')
  if (store === undefined || store === null) return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法写入收件箱')
  if (roles === undefined || roles === null) return fail(CODES.NO_ROLE, 'agentSoftwareRoles 服务不可用：无法确定调用角色')

  const from = callerRoleId(roles, env.agent)
  if (from === undefined) return fail(CODES.NO_ROLE, '当前调用方没有对应的公司角色，无法以角色身份说话')

  const groups = loadGroups(store, config, log)
  const group = groups[groupName]
  if (group === undefined) {
    return fail(CODES.NO_GROUP, `群组 "${groupName}" 不存在`, { available: Object.keys(groups) })
  }

  const state = env.state ?? { dedupe: new Map() }
  const seen = state.dedupe ?? (state.dedupe = new Map())
  const windowMs = Number(config.dedupeWindowMs ?? 60_000)
  const wakeMax = Number(config.wakeMaxChars ?? 2_000)
  const now = Date.now()
  pruneSeen(seen, windowMs, now)

  const stamp = stampOf(env.ctx)
  const fromRole = (() => { try { return roles.get?.(from) } catch { return undefined } })()
  const fromName = roleName(fromRole) || from
  const delivered = []
  const duplicates = []
  const missing = []
  const wakeErrors = []
  for (const memberId of group.members) {
    if (memberId === from) continue
    let member
    try {
      member = roles.get?.(memberId)
    } catch {
      member = undefined
    }
    if (member === undefined || member === null || member.membership === 'out' || member.disabled === true || member.retired === true) {
      missing.push(memberId)
      continue
    }
    const key = `${from}|${memberId}|${message}`
    if (isDuplicate(seen, store, { to: memberId, from, message }, key, windowMs, now)) {
      duplicates.push(memberId)
      continue
    }
    const record = {
      id: `msg-${randomUUID()}`,
      ts: stamp.at,
      at: stamp.at,
      date: stamp.date,
      time: stamp.time,
      kind: 'group',
      group: groupName,
      from,
      fromName,
      to: memberId,
      title: `群组 ${groupName}：来自 ${fromName} 的消息`,
      body: message,
      message,
    }
    store.appendJsonl(`roles/${memberId}/inbox.jsonl`, record)
    seen.set(key, now)
    const wake = await wakeRole(roles, memberId, wakeText(record, wakeMax), log)
    if (wake.woken !== true) wakeErrors.push({ roleId: memberId, ...wake.error })
    delivered.push(memberId)
  }
  log('info', `群组 ${groupName}：投递 ${delivered.length} 人，去重 ${duplicates.length}，缺失 ${missing.length}`)
  return {
    ok: true,
    group: groupName,
    delivered,
    duplicates,
    missing,
    at: new Date(now).toISOString(),
    ...(wakeErrors.length === 0 ? {} : { wakeErrors }),
  }
}

/**
 * `list_roles({})` — roster with the caller marked.
 *
 * @param {Record<string, never>} args tool arguments (unused)
 * @param {{ ctx: any, agent?: any }} env plugin environment
 * @returns {OkResult | FailResult} roster
 */
export function listRoles(args, env) {
  const roles = env.ctx.get('agentSoftwareRoles')
  if (roles === undefined || roles === null) return fail(CODES.NO_ROLE, 'agentSoftwareRoles 服务不可用：无法列出角色')
  const me = callerRoleId(roles, env.agent)
  if (me === undefined) return fail(CODES.NO_ROLE, '当前调用方没有对应的公司角色')
  let list = []
  try {
    list = roles.list?.() ?? []
  } catch (error) {
    return fail(CODES.NO_ROLE, `列出角色失败：${error instanceof Error ? error.message : String(error)}`)
  }
  const roster = list
    .filter(role => role !== null && typeof role === 'object' && role.id !== undefined)
    .filter(role => role.membership !== 'out' && role.disabled !== true && role.retired !== true)
    .map(role => ({
      id: String(role.id),
      name: roleName(role) || String(role.id),
      title: roleTitle(role),
      group: String(role.group ?? ''),
      state: roleState(role),
    }))
  return { ok: true, me, roles: roster, count: roster.length }
}
