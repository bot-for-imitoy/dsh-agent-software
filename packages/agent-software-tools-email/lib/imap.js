/**
 * imap.js — the optional inbound side of the company mailbox.
 *
 * This is a deliberately small IMAP4rev1 subset: LOGIN → SELECT → UID SEARCH
 * UNSEEN → UID FETCH BODY.PEEK[] → UID STORE +FLAGS (\Seen) → LOGOUT. It reads
 * raw messages and lets `mime.js` decode them. No IDLE, no folders beyond the
 * configured mailbox, no attachments.
 *
 * Like `smtp.js`, the connector is injectable and credentials come only from
 * this plugin's configuration and its own environment variable.
 *
 * @module agent-software-tools-email/imap
 */
import { connectSocket } from './socket.js'
import { parseMessage } from './mime.js'

/** IMAP failure with a stable code. */
export class ImapError extends Error {
  /**
   * @param {string} code stable code
   * @param {string} message human readable reason
   * @param {{ cause?: unknown, details?: Record<string, unknown> }} [options] extra context
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ImapError'
    this.code = code
    this.details = options.details ?? {}
  }
}

/**
 * Quote one IMAP string.
 *
 * @param {string} value value
 * @returns {string} quoted value
 */
export function imapQuote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Read one tagged IMAP response, collecting literals.
 *
 * @param {import('./socket.js').Wire} wire connection
 * @param {string} tag command tag
 * @returns {Promise<{ status: string, entries: { line: string, literal: Buffer | null }[] }>} response
 */
export async function readImapResponse(wire, tag) {
  const entries = []
  for (;;) {
    const line = await wire.readLine()
    if (line === '') continue
    if (line.startsWith(`${tag} `)) {
      return { status: line, entries }
    }
    const literal = /\{(\d+)\}$/.exec(line)
    if (literal !== null) {
      const bytes = await wire.readBytes(Number(literal[1]))
      entries.push({ line, literal: bytes })
      continue
    }
    entries.push({ line, literal: null })
  }
}

/**
 * Run one tagged command and require an OK status.
 *
 * @param {import('./socket.js').Wire} wire connection
 * @param {{ next: () => string }} tagger tag generator
 * @param {string} command command text
 * @param {string} stage protocol stage
 * @returns {Promise<{ status: string, entries: { line: string, literal: Buffer | null }[] }>} response
 * @throws {ImapError} `E_IMAP_REJECTED`
 */
export async function imapCommand(wire, tagger, command, stage) {
  const tag = tagger.next()
  wire.write(`${tag} ${command}\r\n`)
  const response = await readImapResponse(wire, tag)
  if (!/^\S+ OK(?:\s|$)/i.test(response.status)) {
    throw new ImapError('E_IMAP_REJECTED', `${stage} 失败：${response.status}`, { details: { stage, status: response.status } })
  }
  return response
}

/**
 * Parse UIDs from a `* SEARCH` response.
 *
 * @param {{ line: string }[]} entries response entries
 * @returns {string[]} UIDs, ascending
 */
export function searchUids(entries) {
  for (const entry of entries) {
    const match = /^\* SEARCH\b(.*)$/i.exec(entry.line)
    if (match !== null) {
      return match[1].trim().split(/\s+/).filter(value => /^\d+$/.test(value))
    }
  }
  return []
}

/**
 * Pair FETCH literals with their UID.
 *
 * @param {{ line: string, literal: Buffer | null }[]} entries response entries
 * @returns {{ uid: string, raw: Buffer }[]} fetched messages
 */
export function fetchedMessages(entries) {
  const messages = []
  for (const entry of entries) {
    if (entry.literal === null) continue
    const uid = /\bUID\s+(\d+)/i.exec(entry.line)
    if (uid === null) continue
    messages.push({ uid: uid[1], raw: entry.literal })
  }
  return messages
}

/**
 * Fetch unseen messages from the configured mailbox.
 *
 * @param {{
 *   config: object, connect?: Function, env?: Record<string, string | undefined>, log?: Function, limit?: number,
 * }} options fetch options
 * @returns {Promise<{ mailbox: string, fetched: { uid: string, message: object }[], markedSeen: boolean }>} fetched mail
 * @throws {ImapError} `E_NO_IMAP_PASSWORD`, `E_IMAP_CONNECT`, `E_IMAP_AUTH`, `E_IMAP_REJECTED`, `E_IMAP`
 */
export async function fetchUnread(options) {
  const { config } = options
  const log = options.log ?? (() => {})
  const env = options.env ?? process.env
  const connect = options.connect ?? connectSocket
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20

  let password = ''
  if (typeof config.imapUser === 'string' && config.imapUser !== '') {
    const variable = typeof config.imapPasswordEnv === 'string' ? config.imapPasswordEnv : ''
    if (variable === '') throw new ImapError('E_NO_IMAP_PASSWORD', '配置了 imapUser 但没有 imapPasswordEnv')
    password = env[variable] ?? ''
    if (password === '') {
      throw new ImapError(
        'E_NO_IMAP_PASSWORD',
        `环境变量 ${variable} 为空：请为本插件单独设置 IMAP 密码（不会读取 DSH 邮件插件的凭据）`,
      )
    }
  }

  let wire
  try {
    wire = await connect({
      host: config.imapHost,
      port: config.imapPort,
      secure: config.imapSecure !== false,
      timeoutMs: config.imapTimeoutMs,
      servername: config.imapHost,
    })
  } catch (error) {
    throw new ImapError('E_IMAP_CONNECT', `连接 ${config.imapHost}:${config.imapPort} 失败：${error?.message ?? error}`, { cause: error })
  }

  let sequence = 0
  const tagger = { next: () => `a${++sequence}` }
  try {
    const greeting = await wire.readLine()
    if (!/^\* (OK|PREAUTH)\b/i.test(greeting)) {
      throw new ImapError('E_IMAP', `IMAP 服务器拒绝连接：${greeting}`)
    }
    // LOGIN
    try {
      if (password !== '') {
        await imapCommand(wire, tagger, `LOGIN ${imapQuote(config.imapUser)} ${imapQuote(password)}`, 'LOGIN')
      }
    } catch (error) {
      if (error instanceof ImapError && error.code === 'E_IMAP_REJECTED') {
        throw new ImapError('E_IMAP_AUTH', `IMAP 登录失败：${error.message}`, { cause: error })
      }
      throw error
    }
    const mailbox = typeof config.imapMailbox === 'string' && config.imapMailbox !== '' ? config.imapMailbox : 'INBOX'
    await imapCommand(wire, tagger, `SELECT ${imapQuote(mailbox)}`, 'SELECT')
    const search = await imapCommand(wire, tagger, 'UID SEARCH UNSEEN', 'UID SEARCH')
    const uids = searchUids(search.entries).slice(0, limit)
    if (uids.length === 0) {
      await imapCommand(wire, tagger, 'LOGOUT', 'LOGOUT').catch(() => {})
      return { mailbox, fetched: [], markedSeen: false }
    }
    const fetch = await imapCommand(wire, tagger, `UID FETCH ${uids.join(',')} (UID BODY.PEEK[])`, 'UID FETCH')
    const fetched = []
    for (const item of fetchedMessages(fetch.entries)) {
      try {
        fetched.push({ uid: item.uid, message: parseMessage(item.raw) })
      } catch (error) {
        log('warn', `解析邮件 UID ${item.uid} 失败（跳过）`, error)
      }
    }
    let markedSeen = false
    if (config.imapMarkSeen !== false && fetched.length > 0) {
      const seenUids = fetched.map(item => item.uid)
      await imapCommand(wire, tagger, `UID STORE ${seenUids.join(',')} +FLAGS (\\Seen)`, 'UID STORE')
      markedSeen = true
    }
    await imapCommand(wire, tagger, 'LOGOUT', 'LOGOUT').catch(() => {})
    return { mailbox, fetched, markedSeen }
  } catch (error) {
    if (error instanceof ImapError) throw error
    throw new ImapError('E_IMAP', `IMAP 会话失败：${error?.message ?? error}`, { cause: error })
  } finally {
    try {
      wire?.close()
    } catch {}
    log('info', `IMAP 会话结束（${config.imapHost}:${config.imapPort}）`)
  }
}

/**
 * Read the server greeting. Exported for the fake-wire tests.
 *
 * @param {import('./socket.js').Wire} wire connection
 * @returns {Promise<string>} greeting line
 */
export async function readGreeting(wire) {
  return wire.readLine()
}
