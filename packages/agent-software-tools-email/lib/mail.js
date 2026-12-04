/**
 * mail.js — company mailbox storage and the four model-facing handlers.
 *
 * This module is pure Node (no DSH imports) so the unit tests can run without a
 * DSH host. It uses `agentSoftwareStore` for every data file and
 * `agentSoftwareRoles` for identity and recruitment-style recipient lookup.
 *
 * ## Local-first storage
 *
 * Every message is durable locally before any network attempt:
 *
 * ```
 * mail/outbox.jsonl               one line per sent message (with delivery result)
 * mail/inbox/<mailbox-key>.jsonl  one line per delivered message, per mailbox
 * mail/read.json                  read flags per mailbox (capped ids)
 * mail/inbound.jsonl              audit of messages imported by fetch_email (IMAP)
 * roles/<roleId>/inbox.jsonl      a copy for the recipient role + best-effort wake
 * ```
 *
 * `<mailbox-key>` is derived from the address by `keyForAddress()` (lowercase,
 * unsafe characters replaced, plus an 8-hex hash) — never from caller text, so
 * a crafted address cannot escape `mail/inbox/`.
 *
 * ## Modes
 *
 * `send_email` always writes the local outbox and every internal recipient's
 * mailbox. SMTP is an optional adapter: unconfigured → `remote.code =
 * 'E_NO_SMTP'` and an explicit notice; configured but failing → the message is
 * still local and the result carries a warning. Credentials come only from this
 * plugin's own `smtpPasswordEnv` / `imapPasswordEnv`, never from the DSH mail
 * plugin.
 *
 * @module agent-software-tools-email/mail
 */
import { createHash, randomUUID } from 'node:crypto'
import { fetchUnread } from './imap.js'
import { sendSmtp } from './smtp.js'

/** @typedef {{ ok: true } & Record<string, any>} OkResult */
/** @typedef {{ ok: false, code: string, error: string } & Record<string, any>} FailResult */

/** Tool error codes used by this plugin. */
export const CODES = Object.freeze({
  NO_ROLE: 'E_NO_ROLE',
  NO_STORE: 'E_NO_STORE',
  BAD_ARGS: 'E_BAD_ARGS',
  BAD_ADDRESS: 'E_BAD_ADDRESS',
  UNKNOWN_RECIPIENT: 'E_UNKNOWN_RECIPIENT',
  EXTERNAL: 'E_EXTERNAL',
  RECIPIENT_LIMIT: 'E_RECIPIENT_LIMIT',
  TOO_LARGE: 'E_TOO_LARGE',
  NO_EMAIL: 'E_NO_EMAIL',
  ROLE_RETIRED: 'E_ROLE_RETIRED',
  STORE: 'E_STORE',
  NO_SMTP: 'E_NO_SMTP',
  NO_IMAP: 'E_NO_IMAP',
  IMAP: 'E_IMAP',
})

/** Default company mail domain. */
export const DEFAULT_COMPANY_DOMAIN = 'agent-software.local'
/** Default body bound in characters. */
export const DEFAULT_MAX_BODY_CHARS = 20_000
/** Default recipient bound (to + cc). */
export const DEFAULT_MAX_RECIPIENTS = 20
/** Default subject bound in characters. */
export const MAX_SUBJECT_CHARS = 200
/** Default listing page size. */
export const DEFAULT_LIST_LIMIT = 20
/** Largest listing page size. */
export const MAX_LIST_LIMIT = 200
/** Largest SMTP/IMAP timeout accepted, in milliseconds. */
export const MAX_TIMEOUT_MS = 120_000
/** Largest IMAP fetch batch. */
export const MAX_IMAP_BATCH = 100
/** Role ids become path segments; keep them to one safe segment. */
export const ROLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/** Pragmatic mailbox address pattern (no whitespace, separators, or quotes). */
export const ADDRESS_PATTERN = /^[^\s@,;<>"\\]+@[^\s@,;<>"\\]+\.[^\s@,;<>"\\]+$/

/** Defaults for every setting (also used by the schema defaults). */
export const DEFAULTS = Object.freeze({
  companyDomain: DEFAULT_COMPANY_DOMAIN,
  allowExternal: false,
  wakeRecipients: true,
  maxBodyChars: DEFAULT_MAX_BODY_CHARS,
  maxRecipients: DEFAULT_MAX_RECIPIENTS,
  smtpHost: '',
  smtpPort: 587,
  smtpSecure: false,
  smtpStartTls: true,
  smtpUser: '',
  smtpPasswordEnv: 'AGENT_SOFTWARE_SMTP_PASSWORD',
  smtpFrom: '',
  smtpTimeoutMs: 15_000,
  smtpRelayInternal: false,
  imapHost: '',
  imapPort: 993,
  imapSecure: true,
  imapUser: '',
  imapPasswordEnv: 'AGENT_SOFTWARE_IMAP_PASSWORD',
  imapMailbox: 'INBOX',
  imapTimeoutMs: 15_000,
  imapMaxMessages: 20,
  imapMarkSeen: true,
  wakeMaxChars: 800,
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
 * @returns {string} trimmed, bounded text
 */
export function cleanText(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Resolve one setting with a fallback, unwrapping reactive `.get()` wrappers.
 *
 * @param {unknown} value raw setting
 * @param {number} fallback fallback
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
 * @param {object} [config] raw configuration
 * @returns {typeof DEFAULTS} normalized settings
 */
export function normalizeConfig(config = {}) {
  const setting = value => (value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value)
  const domain = String(setting(config.companyDomain) ?? DEFAULT_COMPANY_DOMAIN).trim().toLowerCase()
  return {
    companyDomain: /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(domain) ? domain : DEFAULT_COMPANY_DOMAIN,
    allowExternal: setting(config.allowExternal) === true,
    wakeRecipients: setting(config.wakeRecipients) !== false,
    maxBodyChars: intIn(setting(config.maxBodyChars), DEFAULT_MAX_BODY_CHARS, 1, 200_000),
    maxRecipients: intIn(setting(config.maxRecipients), DEFAULT_MAX_RECIPIENTS, 1, 100),
    smtpHost: String(setting(config.smtpHost) ?? '').trim(),
    smtpPort: intIn(setting(config.smtpPort), 587, 1, 65_535),
    smtpSecure: setting(config.smtpSecure) === true,
    smtpStartTls: setting(config.smtpStartTls) !== false,
    smtpUser: String(setting(config.smtpUser) ?? '').trim(),
    smtpPasswordEnv: String(setting(config.smtpPasswordEnv) ?? DEFAULTS.smtpPasswordEnv).trim(),
    smtpFrom: String(setting(config.smtpFrom) ?? '').trim().toLowerCase(),
    smtpTimeoutMs: intIn(setting(config.smtpTimeoutMs), 15_000, 1_000, MAX_TIMEOUT_MS),
    smtpRelayInternal: setting(config.smtpRelayInternal) === true,
    imapHost: String(setting(config.imapHost) ?? '').trim(),
    imapPort: intIn(setting(config.imapPort), 993, 1, 65_535),
    imapSecure: setting(config.imapSecure) !== false,
    imapUser: String(setting(config.imapUser) ?? '').trim(),
    imapPasswordEnv: String(setting(config.imapPasswordEnv) ?? DEFAULTS.imapPasswordEnv).trim(),
    imapMailbox: String(setting(config.imapMailbox) ?? 'INBOX').trim() || 'INBOX',
    imapTimeoutMs: intIn(setting(config.imapTimeoutMs), 15_000, 1_000, MAX_TIMEOUT_MS),
    imapMaxMessages: intIn(setting(config.imapMaxMessages), 20, 1, MAX_IMAP_BATCH),
    imapMarkSeen: setting(config.imapMarkSeen) !== false,
    wakeMaxChars: intIn(setting(config.wakeMaxChars), 800, 50, 10_000),
  }
}

/**
 * Current simulated stamp, falling back to wall-clock time.
 *
 * @param {any} clock `companyClock` service, or undefined
 * @returns {{ date: string, time: string, at: string }} stamp
 */
export function stamp(clock) {
  let live
  try {
    live = clock?.now?.()
  } catch {
    live = undefined
  }
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  return {
    date: typeof live?.date === 'string' ? live.date : `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: typeof live?.time === 'string' ? live.time : `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    at: now.toISOString(),
  }
}

/**
 * Relative path of the outbox.
 *
 * @returns {string} path
 */
export function outboxPath() {
  return 'mail/outbox.jsonl'
}

/**
 * Relative path of the inbound audit log.
 *
 * @returns {string} path
 */
export function inboundPath() {
  return 'mail/inbound.jsonl'
}

/**
 * Relative path of the read-flag document.
 *
 * @returns {string} path
 */
export function readStatePath() {
  return 'mail/read.json'
}

/**
 * Relative path of one role's inbox (owned by roles/talk).
 *
 * @param {string} roleId safe role id
 * @returns {string} path
 */
export function roleInboxPath(roleId) {
  return `roles/${roleId}/inbox.jsonl`
}

/**
 * Derive a safe mailbox directory key from one address.
 *
 * @param {string} address mailbox address
 * @returns {string} key
 */
export function keyForAddress(address) {
  const lower = String(address ?? '').toLowerCase()
  const safe = lower.replace(/[^a-z0-9._-]+/g, '_').replace(/^[._-]+/, '').slice(0, 48)
  const hash = createHash('sha256').update(lower).digest('hex').slice(0, 8)
  return `${safe === '' ? 'box' : safe}-${hash}`
}

/**
 * Relative path of one mailbox's inbox.
 *
 * @param {string} address mailbox address
 * @returns {string} path
 */
export function inboxPath(address) {
  return `mail/inbox/${keyForAddress(address)}.jsonl`
}

/**
 * Whether SMTP is configured.
 *
 * @param {object} config normalized config
 * @returns {boolean} configured
 */
export function smtpConfigured(config) {
  return typeof config.smtpHost === 'string' && config.smtpHost !== ''
}

/**
 * Whether IMAP is configured.
 *
 * @param {object} config normalized config
 * @returns {boolean} configured
 */
export function imapConfigured(config) {
  return typeof config.imapHost === 'string' && config.imapHost !== ''
}

/**
 * Normalize one address token.
 *
 * @param {unknown} value raw address
 * @returns {string} lowercase address
 */
export function normalizeAddress(value) {
  return String(value ?? '').trim().toLowerCase()
}

/**
 * Split a recipient argument into tokens.
 *
 * @param {unknown} value string (`a@b, c@d`) or array
 * @returns {string[]} tokens in input order, de-duplicated
 */
export function parseRecipientTokens(value) {
  if (value === undefined || value === null) return []
  const raw = Array.isArray(value) ? value : [value]
  const tokens = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    for (const part of item.split(/[,;]/)) {
      const token = part.trim()
      if (token !== '' && !tokens.some(existing => existing.toLowerCase() === token.toLowerCase())) tokens.push(token)
    }
  }
  return tokens
}

/**
 * Read the address of one role.
 *
 * @param {any} role role record
 * @param {object} config normalized config
 * @returns {string} address
 */
export function roleAddress(role, config) {
  const declared = normalizeAddress(role?.email)
  if (ADDRESS_PATTERN.test(declared)) return declared
  return `${String(role?.id ?? 'role')}@${config.companyDomain}`.toLowerCase()
}

/**
 * Look up one role by address, id, or display name.
 *
 * @param {any[]} roles all roles
 * @param {string} token recipient token
 * @param {object} config normalized config
 * @returns {any | undefined} role
 */
export function findRoleByToken(roles, token, config) {
  const lower = token.toLowerCase()
  const byAddress = roles.find(role => roleAddress(role, config) === lower)
  if (byAddress !== undefined) return byAddress
  if (lower.includes('@')) return undefined
  return roles.find(role => String(role.id ?? '').toLowerCase() === lower)
    ?? roles.find(role => String(role.name ?? '').toLowerCase() === lower)
    ?? roles.find(role => String(role.titleZh ?? '').toLowerCase() === lower)
}

/**
 * Resolve recipient tokens into internal roles and external addresses.
 *
 * @param {string[]} tokens raw tokens
 * @param {any[]} roles company roles
 * @param {object} config normalized config
 * @returns {{ ok: true, recipients: { address: string, internal: boolean, roleId: string | null, name: string }[] } | FailResult} result
 */
export function resolveRecipients(tokens, roles, config) {
  const recipients = []
  for (const token of tokens) {
    if (/[\r\n]/.test(token)) return fail(CODES.BAD_ADDRESS, `地址包含换行：${JSON.stringify(token)}`)
    if (token.includes('@')) {
      const address = normalizeAddress(token)
      if (!ADDRESS_PATTERN.test(address) || address.length > 320 || address.includes('/') || address.includes('\\') || address.includes('..') || address.startsWith('.') || address.includes('.@')) {
        return fail(CODES.BAD_ADDRESS, `邮箱地址格式无效：${JSON.stringify(token)}`)
      }
      const role = findRoleByToken(roles, address, config)
      if (role !== undefined) {
        recipients.push({ address, internal: true, roleId: role.id, name: role.name ?? role.id })
        continue
      }
      if (address.endsWith(`@${config.companyDomain}`)) {
        return fail(CODES.UNKNOWN_RECIPIENT, `公司内没有邮箱 ${address} 对应的角色；先用 list_roster 查角色 id/名字`)
      }
      if (!config.allowExternal) {
        return fail(CODES.EXTERNAL, `不允许外发邮件：${address}（allowExternal=false）`)
      }
      recipients.push({ address, internal: false, roleId: null, name: address })
      continue
    }
    const role = findRoleByToken(roles, token, config)
    if (role === undefined) {
      return fail(CODES.UNKNOWN_RECIPIENT, `找不到收件人 ${JSON.stringify(token)}；可用角色 id/名字或完整邮箱地址`)
    }
    recipients.push({ address: roleAddress(role, config), internal: true, roleId: role.id, name: role.name ?? role.id })
  }
  return { ok: true, recipients }
}

/**
 * Resolve the store, roles, and clock services.
 *
 * @param {any} env plugin environment
 * @param {{ requireRoles?: boolean }} [options] whether roles are mandatory
 * @returns {{ ok: true, store: any, roles: any, clock: any } | FailResult} services
 */
export function resolveServices(env, options = {}) {
  const get = name => {
    try {
      return env?.ctx?.get?.(name)
    } catch {
      return undefined
    }
  }
  const store = get('agentSoftwareStore')
  if (store === undefined || store === null) {
    return fail(CODES.NO_STORE, 'agentSoftwareStore 服务不可用：无法读写公司邮箱')
  }
  const roles = get('agentSoftwareRoles')
  if (options.requireRoles !== false && (roles === undefined || roles === null)) {
    return fail(CODES.NO_ROLE, 'agentSoftwareRoles 服务不可用：无法确定调用角色/收件人')
  }
  return { ok: true, store, roles, clock: get('companyClock') }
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
 * Read the caller's role, refusing retired roles.
 *
 * @param {any} roles roles service
 * @param {any} agent calling agent
 * @returns {{ ok: true, roleId: string, role: any } | FailResult} identity
 */
export function callerIdentity(roles, agent) {
  const roleId = callerRoleId(roles, agent)
  if (roleId === undefined) return fail(CODES.NO_ROLE, '当前调用方没有对应的公司角色，不能使用公司邮箱')
  let role
  try {
    role = roles.get?.(roleId)
  } catch {
    role = undefined
  }
  if (role === undefined || role === null) return fail(CODES.NO_ROLE, `角色 ${roleId} 不存在，不能使用公司邮箱`)
  if (role.retired === true) return fail(CODES.ROLE_RETIRED, `角色 ${roleId} 已离职，不能使用公司邮箱`)
  return { ok: true, roleId, role }
}

/**
 * Read one mailbox's records.
 *
 * @param {any} store store service
 * @param {string} address mailbox address
 * @returns {object[]} records
 */
export function readMailbox(store, address) {
  return store.readJsonl(inboxPath(address), {})
}

/**
 * Read the read-flag document.
 *
 * @param {any} store store service
 * @returns {{ updatedAt: string | null, read: Record<string, string[]> }} state
 */
export function readReadState(store) {
  const parsed = store.readJson(readStatePath(), {})
  const state = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  const read = state.read !== null && typeof state.read === 'object' && !Array.isArray(state.read) ? state.read : {}
  const normalized = {}
  for (const [key, ids] of Object.entries(read)) {
    if (Array.isArray(ids)) normalized[key] = ids.filter(id => typeof id === 'string')
  }
  return { updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : null, read: normalized }
}

/**
 * Mark one message read.
 *
 * @param {any} store store service
 * @param {string} address mailbox address
 * @param {string} id message id
 * @returns {boolean} whether the flag changed
 */
export function markRead(store, address, id) {
  const key = keyForAddress(address)
  const state = readReadState(store)
  const ids = state.read[key] ?? []
  if (ids.includes(id)) return false
  ids.push(id)
  state.read[key] = ids.slice(-2000)
  store.writeJson(readStatePath(), { updatedAt: new Date().toISOString(), read: state.read })
  return true
}

/**
 * Whether one message is marked read.
 *
 * @param {{ read: Record<string, string[]> }} state read state
 * @param {string} address mailbox address
 * @param {string} id message id
 * @returns {boolean} read flag
 */
export function isRead(state, address, id) {
  return (state.read[keyForAddress(address)] ?? []).includes(id)
}

/**
 * Wake a recipient role with a short mail notice. Delivery is best-effort: the
 * message is already durable in the mailbox.
 *
 * @param {any} roles roles service
 * @param {string} roleId recipient role id
 * @param {{ from: string, subject: string, body: string, id: string }} mail mail fields
 * @param {number} maxChars wake bound
 * @param {(level: string, message: string, error?: unknown) => void} log logger
 * @returns {{ woken: boolean, code?: string, error?: string }} outcome
 */
export function wakeRecipient(roles, roleId, mail, maxChars, log) {
  if (typeof roles?.wake !== 'function') return { woken: false, code: 'E_NO_SESSION', error: 'roles.wake 不可用' }
  const head = `[邮件] ${mail.from}：${mail.subject}`
  const text = mail.body === '' ? head : `${head}\n${mail.body}`
  const bounded = text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`
  try {
    const pending = roles.wake(roleId, bounded)
    if (pending !== null && typeof pending?.then === 'function') {
      pending.catch(error => log('warn', `唤醒 ${roleId} 失败（邮件已在邮箱里）`, error))
    }
    return { woken: true }
  } catch (error) {
    log('warn', `唤醒 ${roleId} 失败（邮件已在邮箱里）`, error)
    return { woken: false, code: error?.code ?? 'E_WAKE', error: messageOf(error) }
  }
}

/**
 * Append one record to a mailbox.
 *
 * @param {any} store store service
 * @param {string} address mailbox address
 * @param {object} record record
 * @returns {void}
 */
export function appendToMailbox(store, address, record) {
  store.appendJsonl(inboxPath(address), record)
}

/**
 * Build one inbound record for a local mailbox.
 *
 * @param {object} input record fields
 * @returns {object} record
 */
export function inboxRecord(input) {
  return {
    id: input.id,
    at: input.at,
    date: input.date,
    time: input.time,
    from: input.from,
    to: input.address,
    roleId: input.roleId ?? null,
    subject: input.subject,
    body: input.body,
    messageId: input.messageId ?? null,
    read: false,
  }
}

/**
 * Send one message: local delivery first, optional SMTP for external recipients.
 *
 * @param {{
 *   to?: unknown, cc?: unknown, subject?: unknown, body?: unknown,
 *   sender: { address: string, roleId: string | null, name: string },
 *   env: any, config: object, requireCallerRole?: boolean,
 * }} options send options
 * @returns {Promise<OkResult | FailResult>} send result
 */
export async function sendMail(options) {
  const { env, config, sender } = options
  const log = env.log ?? (() => {})
  const services = resolveServices(env, { requireRoles: options.requireCallerRole === true })
  if (services.ok !== true) return services
  const { store, roles, clock } = services

  const subject = cleanText(options.subject, MAX_SUBJECT_CHARS)
  if (subject === '') return fail(CODES.BAD_ARGS, 'subject 必填且不能为空')
  if (/[\r\n]/.test(subject)) return fail(CODES.BAD_ARGS, 'subject 不能包含换行')

  const rawBody = options.body
  if (typeof rawBody !== 'string' || rawBody.trim() === '') return fail(CODES.BAD_ARGS, 'body 必填且不能为空')
  if (rawBody.length > config.maxBodyChars) {
    return fail(CODES.TOO_LARGE, `正文 ${rawBody.length} 字符，超过上限 ${config.maxBodyChars}`, {
      chars: rawBody.length,
      max: config.maxBodyChars,
    })
  }
  const body = rawBody.replace(/\0/g, '')

  const toTokens = parseRecipientTokens(options.to)
  const ccTokens = parseRecipientTokens(options.cc)
  if (toTokens.length === 0) return fail(CODES.BAD_ARGS, 'to 至少需要一个收件人')
  if (toTokens.length + ccTokens.length > config.maxRecipients) {
    return fail(CODES.RECIPIENT_LIMIT, `收件人总数 ${toTokens.length + ccTokens.length} 超过上限 ${config.maxRecipients}`, {
      count: toTokens.length + ccTokens.length,
      max: config.maxRecipients,
    })
  }

  let allRoles = []
  if (roles !== undefined && roles !== null) {
    try {
      allRoles = roles.list().filter(role => role?.membership !== 'out' && role?.disabled !== true && role?.retired !== true)
    } catch (error) {
      return fail(CODES.STORE, `读取角色列表失败：${messageOf(error)}`)
    }
  }
  const toResolved = resolveRecipients(toTokens, allRoles, config)
  if (toResolved.ok !== true) return toResolved
  const ccResolved = resolveRecipients(ccTokens, allRoles, config)
  if (ccResolved.ok !== true) return ccResolved
  const to = toResolved.recipients
  const cc = ccResolved.recipients

  const at = stamp(clock)
  const id = `mail-${randomUUID()}`
  const messageId = `<${id}@${config.companyDomain}>`
  const from = { address: sender.address, roleId: sender.roleId, name: sender.name }

  const delivered = []
  const skipped = []
  for (const recipient of [...to, ...cc]) {
    if (!recipient.internal) continue
    const role = allRoles.find(item => item.id === recipient.roleId)
    const record = inboxRecord({
      id, ...at, from, address: recipient.address, roleId: recipient.roleId, subject, body, messageId,
    })
    try {
      appendToMailbox(store, recipient.address, record)
    } catch (error) {
      return fail(CODES.STORE, `写入 ${recipient.address} 的邮箱失败：${messageOf(error)}`)
    }
    let woken = false
    let wake
    if (role !== undefined && role.retired !== true) {
      try {
        store.appendJsonl(roleInboxPath(recipient.roleId), {
          ...at,
          kind: 'email',
          from: sender.roleId ?? 'system',
          fromName: sender.name,
          to: recipient.roleId,
          title: subject,
          subject,
          body,
          message: body,
          mailId: id,
        })
      } catch (error) {
        log('warn', `写入角色 ${recipient.roleId} 的收件箱失败（邮箱副本已保存）`, error)
      }
      if (config.wakeRecipients) {
        wake = wakeRecipient(roles, recipient.roleId, { from: sender.name, subject, body, id }, config.wakeMaxChars, log)
        woken = wake.woken === true
      }
    } else {
      skipped.push({ address: recipient.address, reason: 'retired-or-missing' })
    }
    delivered.push({ address: recipient.address, roleId: recipient.roleId, woken })
  }

  const external = [...to, ...cc].filter(recipient => !recipient.internal)
  const relayRecipients = config.smtpRelayInternal ? [...to, ...cc] : external
  let remote = { mode: 'local', attempted: false, sent: false, skipped: true }
  let notice
  let warning
  if (relayRecipients.length === 0) {
    notice = '本地模式：邮件只写入公司内部邮箱。'
  } else if (!smtpConfigured(config)) {
    remote = {
      mode: 'local',
      attempted: false,
      sent: false,
      skipped: true,
      code: CODES.NO_SMTP,
      error: '未配置 SMTP（smtpHost 为空）：外部邮件只保存在本地 outbox，没有真正发出',
    }
    notice = '未配置 SMTP：外部收件人只记录在本地 outbox，没有真正发出；配置 smtpHost 后才走 SMTP。'
  } else {
    const transport = typeof env.sendSmtp === 'function' ? env.sendSmtp : sendSmtp
    const externalHeaderTo = config.smtpRelayInternal ? to : external
    const externalHeaderCc = config.smtpRelayInternal ? cc : []
    const fromAddress = config.smtpFrom !== '' ? { address: config.smtpFrom, name: sender.name } : { address: sender.address, name: sender.name }
    try {
      const outcome = await transport({
        config,
        message: {
          from: fromAddress,
          to: externalHeaderTo.map(recipient => ({ address: recipient.address, name: recipient.name })),
          cc: externalHeaderCc.map(recipient => ({ address: recipient.address, name: recipient.name })),
          subject,
          text: body,
          messageId,
        },
        log,
      })
      remote = { mode: 'smtp', attempted: true, sent: true, accepted: outcome?.accepted ?? [] }
    } catch (error) {
      remote = {
        mode: 'smtp',
        attempted: true,
        sent: false,
        code: error?.code ?? 'E_SMTP',
        error: messageOf(error),
      }
      warning = `SMTP 发送失败：${messageOf(error)}；本地 outbox/内部收件箱已保存。`
    }
  }

  const localOnly = external.length > 0 && remote.sent !== true
  const status = remote.sent === true ? 'sent' : localOnly ? 'local-only' : 'local'
  const record = {
    id,
    ...at,
    from,
    to,
    cc,
    subject,
    body,
    messageId,
    status,
    remote,
    ...(warning === undefined ? {} : { warning }),
  }
  try {
    store.appendJsonl(outboxPath(), record)
  } catch (error) {
    return fail(CODES.STORE, `本地投递完成，但写入 outbox 失败：${messageOf(error)}`, {
      id,
      warning: '内部收件箱可能已经收到这封邮件',
    })
  }
  log('info', `${sender.address} → ${[...to, ...cc].map(item => item.address).join(', ')}（${status}）`)

  const result = {
    ok: true,
    id,
    at: at.at,
    from,
    to: to.map(recipient => recipient.address),
    cc: cc.map(recipient => recipient.address),
    subject,
    local: { delivered, skipped },
    remote,
    status,
  }
  if (notice !== undefined) result.notice = notice
  if (warning !== undefined) result.warning = warning
  return result
}

/**
 * `send_email({ to, cc?, subject, body })`.
 *
 * @param {{ to?: unknown, cc?: unknown, subject?: unknown, body?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, sendSmtp?: Function }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} send result
 */
export async function sendEmail(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const services = resolveServices(env, { requireRoles: true })
  if (services.ok !== true) return services
  const identity = callerIdentity(services.roles, env.agent)
  if (identity.ok !== true) return identity
  const sender = {
    address: roleAddress(identity.role, config),
    roleId: identity.roleId,
    name: identity.role.name ?? identity.roleId,
  }
  return sendMail({ ...args, sender, env, config, requireCallerRole: true })
}

/**
 * `list_email({ box?, unreadOnly?, limit?, since? })`.
 *
 * @param {{ box?: unknown, unreadOnly?: unknown, limit?: unknown, since?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} listing
 */
export async function listEmail(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const box = args?.box === undefined || args?.box === null ? 'inbox' : args.box
  if (box !== 'inbox' && box !== 'outbox') return fail(CODES.BAD_ARGS, 'box 必须是 inbox 或 outbox')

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

  const services = resolveServices(env, { requireRoles: true })
  if (services.ok !== true) return services
  const identity = callerIdentity(services.roles, env.agent)
  if (identity.ok !== true) return identity
  const address = roleAddress(identity.role, config)

  try {
    if (box === 'inbox') {
      const state = readReadState(services.store)
      const records = readMailbox(services.store, address)
        .filter(record => record !== null && typeof record === 'object')
        .map(record => ({ ...record, read: record.read === true || isRead(state, address, record.id) }))
        .filter(record => args?.unreadOnly !== true || record.read !== true)
        .filter(record => sinceMs === undefined || (typeof record.at === 'string' && Date.parse(record.at) >= sinceMs))
        .sort((left, right) => String(right.at).localeCompare(String(left.at)))
      const unread = records.filter(record => record.read !== true).length
      const items = records.slice(0, limit).map(record => ({
        id: record.id,
        at: record.at,
        from: record.from,
        subject: record.subject,
        preview: String(record.body ?? '').replace(/\s+/g, ' ').slice(0, 160),
        read: record.read === true,
        roleId: record.roleId ?? null,
      }))
      return { ok: true, box, address, count: items.length, total: records.length, unread, items }
    }

    const outbox = services.store.readJsonl(outboxPath(), {})
    const items = outbox
      .filter(record => record !== null && typeof record === 'object' && record.from?.address === address)
      .filter(record => sinceMs === undefined || (typeof record.at === 'string' && Date.parse(record.at) >= sinceMs))
      .sort((left, right) => String(right.at).localeCompare(String(left.at)))
      .slice(0, limit)
      .map(record => ({
        id: record.id,
        at: record.at,
        to: (record.to ?? []).map(recipient => recipient.address),
        cc: (record.cc ?? []).map(recipient => recipient.address),
        subject: record.subject,
        status: record.status,
        remote: record.remote,
      }))
    return { ok: true, box, address, count: items.length, total: outbox.length, unread: 0, items }
  } catch (error) {
    return fail(CODES.STORE, `读取邮箱失败：${messageOf(error)}`)
  }
}

/**
 * `read_email({ id, box? })`.
 *
 * @param {{ id?: unknown, box?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} message
 */
export async function readEmail(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  const id = cleanText(args?.id, 200)
  if (id === '') return fail(CODES.BAD_ARGS, 'id 不能为空')
  const box = args?.box === undefined || args?.box === null ? 'inbox' : args.box
  if (box !== 'inbox' && box !== 'outbox') return fail(CODES.BAD_ARGS, 'box 必须是 inbox 或 outbox')

  const services = resolveServices(env, { requireRoles: true })
  if (services.ok !== true) return services
  const identity = callerIdentity(services.roles, env.agent)
  if (identity.ok !== true) return identity
  const address = roleAddress(identity.role, config)

  try {
    if (box === 'inbox') {
      const records = readMailbox(services.store, address)
      const record = records.find(item => item?.id === id)
      if (record === undefined) return fail(CODES.NO_EMAIL, `收件箱里没有邮件 ${id}`)
      const already = record.read === true || isRead(readReadState(services.store), address, id)
      if (!already) markRead(services.store, address, id)
      return { ok: true, box, address, mail: { ...record, read: true } }
    }
    const outbox = services.store.readJsonl(outboxPath(), {})
    const record = outbox.find(item => item?.id === id && item?.from?.address === address)
    if (record === undefined) return fail(CODES.NO_EMAIL, `发件箱里没有邮件 ${id}`)
    return { ok: true, box, address, mail: record }
  } catch (error) {
    return fail(CODES.STORE, `读取邮件失败：${messageOf(error)}`)
  }
}

/**
 * `fetch_email({ limit? })` — import unseen messages from the configured IMAP
 * mailbox into the caller's company mailbox.
 *
 * @param {{ limit?: unknown }} args tool arguments
 * @param {{ ctx: any, agent?: any, getConfig?: () => any, log?: any, fetchImap?: Function }} env plugin environment
 * @returns {Promise<OkResult | FailResult>} fetch result
 */
export async function fetchEmail(args, env) {
  const config = normalizeConfig(env.getConfig?.() ?? {})
  let limit = config.imapMaxMessages
  if (args?.limit !== undefined && args?.limit !== null) {
    const number = Number(args.limit)
    if (!Number.isInteger(number) || number < 1 || number > MAX_IMAP_BATCH) {
      return fail(CODES.BAD_ARGS, `limit 必须是 1–${MAX_IMAP_BATCH} 的整数`)
    }
    limit = number
  }

  const services = resolveServices(env, { requireRoles: true })
  if (services.ok !== true) return services
  const identity = callerIdentity(services.roles, env.agent)
  if (identity.ok !== true) return identity
  const address = roleAddress(identity.role, config)
  const log = env.log ?? (() => {})

  if (!imapConfigured(config)) {
    return {
      ok: true,
      mode: 'local',
      address,
      mailbox: config.imapMailbox,
      fetched: 0,
      imported: 0,
      notice: '未配置 IMAP（imapHost 为空）：只使用本地邮箱；配置 imapHost/imapUser 后再同步外部邮件。',
    }
  }

  const reader = typeof env.fetchImap === 'function' ? env.fetchImap : fetchUnread
  let outcome
  try {
    outcome = await reader({ config, limit, log })
  } catch (error) {
    return fail(
      error?.code === 'E_NO_IMAP_PASSWORD' ? 'E_NO_IMAP_PASSWORD' : error?.code === 'E_IMAP_CONNECT' ? 'E_IMAP_CONNECT' : CODES.IMAP,
      `IMAP 同步失败：${messageOf(error)}（本地邮箱不受影响）`,
      { notice: '本地邮箱仍可用；修复 IMAP 配置/凭据后重试。' },
    )
  }

  const fetched = Array.isArray(outcome?.fetched) ? outcome.fetched : []
  let imported = 0
  let duplicates = 0
  const messages = []
  for (const item of fetched) {
    const message = item?.message ?? {}
    const remoteKey = `imap:${outcome?.mailbox ?? config.imapMailbox}:${item?.uid ?? ''}`
    let seen = false
    try {
      const existing = services.store.readJsonl(inboundPath(), { limit: 2000 })
      seen = existing.some(record => record?.remoteKey === remoteKey)
    } catch (error) {
      log('warn', '读取入站审计失败（继续导入）', error)
    }
    if (seen) {
      duplicates += 1
      continue
    }
    const at = stamp(services.clock)
    const id = `mail-${randomUUID()}`
    const record = inboxRecord({
      id,
      ...at,
      from: { address: message.from?.address ?? 'unknown@unknown', roleId: null, name: message.from?.name ?? '' },
      address,
      roleId: identity.roleId,
      subject: message.subject ?? '(无主题)',
      body: message.body ?? '',
      messageId: message.messageId ?? null,
    })
    try {
      appendToMailbox(services.store, address, record)
      services.store.appendJsonl(inboundPath(), {
        id,
        at: at.at,
        address,
        roleId: identity.roleId,
        remoteKey,
        uid: item.uid,
        mailbox: outcome?.mailbox ?? config.imapMailbox,
        from: record.from,
        subject: record.subject,
        date: message.date ?? null,
      })
      imported += 1
      messages.push({
        id,
        uid: item.uid,
        from: record.from,
        subject: record.subject,
        date: message.date ?? null,
        bytes: Buffer.byteLength(record.body, 'utf8'),
      })
    } catch (error) {
      return fail(CODES.STORE, `导入 IMAP 邮件失败：${messageOf(error)}`, { imported })
    }
  }

  return {
    ok: true,
    mode: 'imap',
    address,
    mailbox: outcome?.mailbox ?? config.imapMailbox,
    fetched: fetched.length,
    imported,
    duplicates,
    markedSeen: outcome?.markedSeen === true,
    messages,
  }
}

/**
 * Create the optional `agentSoftwareEmail` service.
 *
 * The human-side client plugin calls `service.send({ to, subject, body })`; the
 * sender is the company system address (or `smtpFrom`), not a role.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any }} options service options
 * @returns {object} service
 */
export function createEmailService(options) {
  const { ctx, getConfig, log } = options
  const send = async input => {
    const config = normalizeConfig(getConfig() ?? {})
    const sender = {
      address: config.smtpFrom !== '' ? config.smtpFrom : `noreply@${config.companyDomain}`,
      roleId: null,
      name: 'AgentSoftware',
    }
    const result = await sendMail({
      to: input?.to,
      cc: input?.cc,
      subject: input?.subject,
      body: input?.body,
      sender,
      env: { ctx, getConfig, log },
      config,
      requireCallerRole: false,
    })
    if (result.ok !== true) {
      const error = new Error(result.error)
      error.code = result.code
      error.details = result
      throw error
    }
    return result
  }

  const status = () => {
    const config = normalizeConfig(getConfig() ?? {})
    return {
      ok: true,
      companyDomain: config.companyDomain,
      mode: smtpConfigured(config) ? 'smtp' : 'local',
      smtp: {
        configured: smtpConfigured(config),
        host: config.smtpHost,
        port: config.smtpPort,
        secure: config.smtpSecure,
        userConfigured: config.smtpUser !== '',
        passwordEnv: config.smtpPasswordEnv,
        passwordConfigured: config.smtpUser !== '' && typeof process.env[config.smtpPasswordEnv] === 'string' && process.env[config.smtpPasswordEnv] !== '',
        from: config.smtpFrom,
        relayInternal: config.smtpRelayInternal,
      },
      imap: {
        configured: imapConfigured(config),
        host: config.imapHost,
        port: config.imapPort,
        secure: config.imapSecure,
        mailbox: config.imapMailbox,
        userConfigured: config.imapUser !== '',
        passwordEnv: config.imapPasswordEnv,
      },
      note: smtpConfigured(config)
        ? 'SMTP 已配置；外部邮件会尝试真实发送，失败时保留本地副本。'
        : '本地模式：外部邮件只写 outbox/内部邮箱，不会真正发出。',
    }
  }

  return {
    plugin: 'agent-software-tools-email',
    tools: ['send_email', 'list_email', 'read_email', 'fetch_email'],
    send,
    status,
    panel() {
      const store = ctx.get('agentSoftwareStore')
      if (store === undefined || store === null) {
        return { ...status(), ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用' }
      }
      try {
        const outbox = store.readJsonl(outboxPath(), { limit: 1000 })
        const boxes = store.list('mail/inbox', { suffix: '.jsonl' })
        return {
          ...status(),
          counts: {
            outbox: outbox.length,
            boxes: boxes.length,
            inbound: store.readJsonl(inboundPath(), { limit: 1000 }).length,
          },
          recent: outbox.slice(-10).reverse().map(record => ({
            id: record.id,
            at: record.at,
            from: record.from?.address,
            to: (record.to ?? []).map(recipient => recipient.address),
            subject: record.subject,
            status: record.status,
          })),
        }
      } catch (error) {
        return { ...status(), ok: false, code: 'E_STORE', error: messageOf(error) }
      }
    },
  }
}
