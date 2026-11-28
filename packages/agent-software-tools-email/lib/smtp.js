/**
 * smtp.js — a dependency-free SMTP submission client.
 *
 * The connector is injectable (`connect`), so unit tests drive a scripted fake
 * wire and never open a socket. Credentials come only from this plugin's own
 * configuration (`smtpUser` + the environment variable named by
 * `smtpPasswordEnv`); the DSH mail plugin's credentials are never read or
 * reused.
 *
 * Supported flow: greeting → EHLO → optional STARTTLS → AUTH PLAIN/LOGIN →
 * MAIL FROM → RCPT TO (one per recipient) → DATA → QUIT. Attachments and
 * pipelining are deliberately not implemented.
 *
 * @module agent-software-tools-email/smtp
 */
import { randomUUID } from 'node:crypto'
import { connectSocket } from './socket.js'

/** SMTP failure with a stable code. */
export class SmtpError extends Error {
  /**
   * @param {string} code stable code
   * @param {string} message human readable reason
   * @param {{ cause?: unknown, details?: Record<string, unknown> }} [options] extra context
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'SmtpError'
    this.code = code
    this.details = options.details ?? {}
  }
}

/**
 * Encode a header value as one or more RFC 2047 encoded words when it is not
 * plain ASCII.
 *
 * @param {string} value header value
 * @returns {string} safe header value
 */
export function encodeHeaderWord(value) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ')
  if (/^[\x20-\x7e]*$/.test(text)) return text
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`
}

/**
 * Format one address for a header.
 *
 * @param {{ name?: string, address: string }} address address
 * @returns {string} header value
 */
export function formatAddress(address) {
  const email = String(address?.address ?? '').replace(/[\r\n<>]/g, '').trim()
  const name = String(address?.name ?? '').replace(/[\r\n"]/g, '').trim()
  if (name === '') return email
  return `${encodeHeaderWord(name)} <${email}>`
}

/**
 * Build one RFC 822 message with a base64 UTF-8 body.
 *
 * @param {{ from: { name?: string, address: string }, to: { name?: string, address: string }[], cc?: { name?: string, address: string }[], subject: string, text: string, date?: string, messageId?: string }} message message fields
 * @returns {string} raw message with CRLF line endings
 */
export function buildRawMessage(message) {
  const headers = []
  headers.push(`Date: ${new Date(message.date ?? Date.now()).toUTCString()}`)
  headers.push(`Message-ID: ${message.messageId ?? `<${randomUUID()}@agent-software.local>`}`)
  headers.push(`From: ${formatAddress(message.from)}`)
  if (message.to.length > 0) headers.push(`To: ${message.to.map(formatAddress).join(', ')}`)
  if (Array.isArray(message.cc) && message.cc.length > 0) headers.push(`Cc: ${message.cc.map(formatAddress).join(', ')}`)
  headers.push(`Subject: ${encodeHeaderWord(message.subject)}`)
  headers.push('MIME-Version: 1.0')
  headers.push('Content-Type: text/plain; charset=utf-8')
  headers.push('Content-Transfer-Encoding: base64')
  const body = Buffer.from(String(message.text ?? ''), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n')
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n`
}

/**
 * Read one complete (possibly multi-line) SMTP response.
 *
 * @param {import('./socket.js').Wire} wire connection
 * @returns {Promise<{ code: number, lines: string[] }>} response
 */
export async function readResponse(wire) {
  const lines = []
  for (;;) {
    const line = await wire.readLine()
    if (line === '') continue
    const match = /^(\d{3})([ -])(.*)$/.exec(line)
    if (match === null) throw new SmtpError('E_SMTP_PROTOCOL', `SMTP 响应格式无效：${JSON.stringify(line)}`)
    lines.push(match[3])
    if (match[2] === ' ') return { code: Number(match[1]), lines }
  }
}

/**
 * Assert one SMTP response code.
 *
 * @param {{ code: number, lines: string[] }} response response
 * @param {number[]} expected accepted codes
 * @param {string} stage protocol stage
 * @returns {void}
 * @throws {SmtpError} `E_SMTP_REJECTED`
 */
export function expectCode(response, expected, stage) {
  if (!expected.includes(response.code)) {
    throw new SmtpError(
      'E_SMTP_REJECTED',
      `${stage} 被服务器拒绝：${response.code} ${response.lines.join(' ')}`.trim(),
      { details: { stage, code: response.code } },
    )
  }
}

/**
 * Dot-stuff a message body for the DATA phase.
 *
 * @param {string} raw raw message
 * @returns {string} DATA payload ending with the terminator
 */
export function dataPayload(raw) {
  const normalized = String(raw).replace(/\r?\n/g, '\r\n')
  const stuffed = normalized.split('\r\n').map(line => (line.startsWith('.') ? `.${line}` : line)).join('\r\n')
  return `${stuffed}\r\n.\r\n`
}

/**
 * Send one message through SMTP.
 *
 * @param {{
 *   config: object, message: { from: { address: string, name?: string }, to: { address: string, name?: string }[], cc?: any[], subject: string, text: string },
 *   connect?: Function, log?: Function, env?: Record<string, string | undefined>,
 * }} options send options
 * @returns {Promise<{ accepted: string[], response: string }>} delivery summary
 * @throws {SmtpError} `E_NO_SMTP_PASSWORD`, `E_SMTP_CONNECT`, `E_SMTP_AUTH`, `E_SMTP_PROTOCOL`, `E_SMTP_REJECTED`, `E_SMTP`
 */
export async function sendSmtp(options) {
  const { config, message } = options
  const log = options.log ?? (() => {})
  const env = options.env ?? process.env
  const connect = options.connect ?? connectSocket
  const recipients = [...message.to, ...(message.cc ?? [])].map(address => address.address)
  if (recipients.length === 0) throw new SmtpError('E_SMTP', '没有收件人')

  let password = ''
  if (typeof config.smtpUser === 'string' && config.smtpUser !== '') {
    const variable = typeof config.smtpPasswordEnv === 'string' ? config.smtpPasswordEnv : ''
    if (variable === '') throw new SmtpError('E_NO_SMTP_PASSWORD', '配置了 smtpUser 但没有 smtpPasswordEnv')
    password = env[variable] ?? ''
    if (password === '') {
      throw new SmtpError(
        'E_NO_SMTP_PASSWORD',
        `环境变量 ${variable} 为空：请为本插件单独设置 SMTP 密码（不会读取 DSH 邮件插件的凭据）`,
      )
    }
  }

  let wire
  try {
    wire = await connect({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpSecure === true,
      timeoutMs: config.smtpTimeoutMs,
      servername: config.smtpHost,
    })
  } catch (error) {
    throw new SmtpError('E_SMTP_CONNECT', `连接 ${config.smtpHost}:${config.smtpPort} 失败：${error?.message ?? error}`, { cause: error })
  }

  const hostname = 'agent-software.local'
  try {
    expectCode(await readResponse(wire), [220], 'greeting')
    wire.write(`EHLO ${hostname}\r\n`)
    let response = await readResponse(wire)
    expectCode(response, [250], 'EHLO')
    let capabilities = response.lines.join(' ').toUpperCase()

    if (config.smtpSecure !== true && config.smtpStartTls !== false && capabilities.includes('STARTTLS')) {
      wire.write('STARTTLS\r\n')
      expectCode(await readResponse(wire), [220], 'STARTTLS')
      if (typeof wire.upgrade !== 'function') throw new SmtpError('E_SMTP', '连接不支持 STARTTLS 升级')
      wire = await wire.upgrade()
      wire.write(`EHLO ${hostname}\r\n`)
      response = await readResponse(wire)
      expectCode(response, [250], 'EHLO (TLS)')
      capabilities = response.lines.join(' ').toUpperCase()
    }

    if (password !== '') {
      if (capabilities.includes('PLAIN') || capabilities.includes('AUTH') === false) {
        const token = Buffer.from(`\0${config.smtpUser}\0${password}`, 'utf8').toString('base64')
        wire.write(`AUTH PLAIN ${token}\r\n`)
        expectCode(await readResponse(wire), [235], 'AUTH PLAIN')
      } else {
        wire.write('AUTH LOGIN\r\n')
        expectCode(await readResponse(wire), [334], 'AUTH LOGIN')
        wire.write(`${Buffer.from(config.smtpUser, 'utf8').toString('base64')}\r\n`)
        expectCode(await readResponse(wire), [334], 'AUTH LOGIN user')
        wire.write(`${Buffer.from(password, 'utf8').toString('base64')}\r\n`)
        expectCode(await readResponse(wire), [235], 'AUTH LOGIN password')
      }
    }

    const envelopeFrom = String(config.smtpFrom || message.from.address).replace(/[\r\n<>]/g, '')
    wire.write(`MAIL FROM:<${envelopeFrom}>\r\n`)
    expectCode(await readResponse(wire), [250], 'MAIL FROM')
    for (const recipient of recipients) {
      wire.write(`RCPT TO:<${recipient.replace(/[\r\n<>]/g, '')}>\r\n`)
      expectCode(await readResponse(wire), [250, 251], 'RCPT TO')
    }
    wire.write('DATA\r\n')
    expectCode(await readResponse(wire), [354], 'DATA')
    wire.write(dataPayload(buildRawMessage(message)))
    const accepted = await readResponse(wire)
    expectCode(accepted, [250], 'DATA body')
    wire.write('QUIT\r\n')
    try {
      await readResponse(wire)
    } catch {
      // A closed connection after the accepted DATA response is not a failure.
    }
    return { accepted: recipients, response: accepted.lines.join(' ') }
  } catch (error) {
    if (error instanceof SmtpError) throw error
    throw new SmtpError('E_SMTP', `SMTP 会话失败：${error?.message ?? error}`, { cause: error })
  } finally {
    try {
      wire?.close()
    } catch {}
    log('info', `SMTP 会话结束（${config.smtpHost}:${config.smtpPort}）`)
  }
}
