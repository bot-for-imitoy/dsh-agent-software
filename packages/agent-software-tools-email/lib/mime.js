/**
 * mime.js — the small RFC 822/2047/2045 subset the IMAP adapter needs.
 *
 * Company mail is plain text in practice, but a mailbox still contains encoded
 * words, base64/quoted-printable bodies, and multipart/alternative messages.
 * This module decodes those without a dependency: it intentionally does not
 * implement attachments, S/MIME, or nested multipart trees beyond a safe depth.
 *
 * @module agent-software-tools-email/mime
 */

/** Largest raw message this parser accepts (bytes). */
export const MAX_RAW_BYTES = 5 * 1024 * 1024

/**
 * Decode one RFC 2047 encoded word sequence in a header value.
 *
 * @param {string} value raw header value
 * @returns {string} decoded value
 */
export function decodeWords(value) {
  if (typeof value !== 'string' || !value.includes('=?')) return String(value ?? '')
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_match, charset, encoding, text) => {
    try {
      let bytes
      if (encoding.toUpperCase() === 'B') {
        bytes = Buffer.from(text, 'base64')
      } else {
        const bytesList = []
        const normalized = text.replace(/_/g, ' ')
        for (let index = 0; index < normalized.length; index += 1) {
          const char = normalized[index]
          if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(normalized.slice(index + 1, index + 3))) {
            bytesList.push(Number.parseInt(normalized.slice(index + 1, index + 3), 16))
            index += 2
          } else {
            bytesList.push(...Buffer.from(char, 'utf8'))
          }
        }
        bytes = Buffer.from(bytesList)
      }
      return decodeBytes(bytes, charset)
    } catch {
      return text
    }
  })
}

/**
 * Decode bytes with a declared charset, falling back to UTF-8.
 *
 * @param {Buffer} bytes raw bytes
 * @param {string} [charset] declared charset
 * @returns {string} text
 */
export function decodeBytes(bytes, charset = 'utf-8') {
  const name = String(charset || 'utf-8').trim().toLowerCase()
  const normalized = name === 'utf8' ? 'utf-8' : name === 'latin1' ? 'iso-8859-1' : name
  try {
    return new TextDecoder(normalized).decode(bytes)
  } catch {
    return bytes.toString('utf8')
  }
}

/**
 * Decode quoted-printable content.
 *
 * @param {string} text quoted-printable text
 * @returns {string} decoded text (UTF-8)
 */
export function decodeQuotedPrintable(text) {
  const bytes = []
  const source = String(text ?? '').replace(/=\r?\n/g, '')
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(source.slice(index + 1, index + 3))) {
      bytes.push(Number.parseInt(source.slice(index + 1, index + 3), 16))
      index += 2
    } else {
      bytes.push(...Buffer.from(char, 'utf8'))
    }
  }
  return decodeBytes(Buffer.from(bytes))
}

/**
 * Split a raw message into header fields and body.
 *
 * @param {string} raw raw message
 * @returns {{ headers: Record<string, string>, body: string }} parsed pieces
 */
export function splitMessage(raw) {
  const text = String(raw ?? '').replace(/^\ufeff/, '')
  const match = /\r?\n\r?\n/.exec(text)
  const headerText = match === null ? text : text.slice(0, match.index)
  const body = match === null ? '' : text.slice(match.index + match[0].length)
  /** @type {Record<string, string>} */
  const headers = {}
  let current = null
  for (const line of headerText.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && current !== null) {
      headers[current] = `${headers[current]} ${line.trim()}`
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    current = line.slice(0, colon).trim().toLowerCase()
    headers[current] = line.slice(colon + 1).trim()
  }
  return { headers, body }
}

/**
 * Decode one body part according to `Content-Transfer-Encoding`.
 *
 * @param {string} body raw body
 * @param {string} encoding transfer encoding
 * @returns {string} decoded text
 */
export function decodeTransfer(body, encoding) {
  const kind = String(encoding ?? '').trim().toLowerCase()
  if (kind === 'base64') {
    try {
      return Buffer.from(String(body).replace(/[^A-Za-z0-9+/=]/g, ''), 'base64').toString('utf8')
    } catch {
      return String(body)
    }
  }
  if (kind === 'quoted-printable') return decodeQuotedPrintable(body)
  return String(body)
}

/**
 * Read the `charset` parameter of a content type.
 *
 * @param {string} contentType header value
 * @returns {string} charset, defaulting to UTF-8
 */
export function charsetOf(contentType) {
  const match = /charset\s*=\s*"?([^";\s]+)"?/i.exec(String(contentType ?? ''))
  return match === null ? 'utf-8' : match[1]
}

/**
 * Read the `boundary` parameter of a multipart content type.
 *
 * @param {string} contentType header value
 * @returns {string | null} boundary
 */
export function boundaryOf(contentType) {
  const match = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(String(contentType ?? ''))
  if (match === null) return null
  return match[1] ?? match[2] ?? null
}

/**
 * Remove HTML markup, keeping readable text.
 *
 * @param {string} html HTML source
 * @returns {string} plain text
 */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Pick and decode the readable body of one MIME entity.
 *
 * @param {Record<string, string>} headers entity headers
 * @param {string} body raw body
 * @param {number} [depth] recursion depth
 * @returns {string} decoded text
 */
export function decodeEntity(headers, body, depth = 0) {
  const contentType = headers['content-type'] ?? 'text/plain'
  if (depth < 5 && /^multipart\//i.test(contentType)) {
    const boundary = boundaryOf(contentType)
    if (boundary !== null && boundary !== '') {
      const parts = body.split(`--${boundary}`)
      let plain = ''
      let fallback = ''
      for (const part of parts) {
        if (part === '' || part.startsWith('--')) continue
        const trimmed = part.replace(/^\r?\n/, '')
        const { headers: partHeaders, body: partBody } = splitMessage(trimmed)
        const text = decodeEntity(partHeaders, partBody, depth + 1)
        if (partHeaders['content-type'] === undefined && text.trim() !== '' && fallback === '') fallback = text
        if (/^text\/plain/i.test(partHeaders['content-type'] ?? '') && text.trim() !== '') {
          plain = text
          break
        }
        if (fallback === '' && text.trim() !== '') fallback = text
      }
      return plain !== '' ? plain : fallback
    }
  }

  const decoded = decodeTransfer(body, headers['content-transfer-encoding'])
  const charset = charsetOf(contentType)
  const text = /^text\/html/i.test(contentType) ? htmlToText(decoded) : decoded
  // A base64 body has already been decoded as UTF-8; re-decode only when the
  // declared charset is not UTF-8 and the bytes are still recoverable.
  if (/^text\//i.test(contentType) && !/^utf-?8$/i.test(charset)) {
    const kind = String(headers['content-transfer-encoding'] ?? '').toLowerCase()
    if (kind === 'base64') {
      try {
        const bytes = Buffer.from(String(body).replace(/[^A-Za-z0-9+/=]/g, ''), 'base64')
        const textDecoded = decodeBytes(bytes, charset)
        return /^text\/html/i.test(contentType) ? htmlToText(textDecoded) : textDecoded
      } catch {
        return text
      }
    }
  }
  return text
}

/**
 * Parse one mailbox address such as `"Ada" <ada@example.com>`.
 *
 * @param {string} value header value
 * @returns {{ name: string, address: string }} address
 */
export function parseAddress(value) {
  const text = decodeWords(String(value ?? '')).trim()
  const angled = /^(.*?)<([^>]+)>/.exec(text)
  if (angled !== null) {
    return { name: angled[1].trim().replace(/^"|"$/g, ''), address: angled[2].trim().toLowerCase() }
  }
  return { name: '', address: text.replace(/^"|"$/g, '').trim().toLowerCase() }
}

/**
 * Parse a comma-separated address list.
 *
 * @param {string} value header value
 * @returns {{ name: string, address: string }[]} addresses
 */
export function parseAddressList(value) {
  const text = String(value ?? '')
  const parts = []
  let current = ''
  let quoted = false
  for (const char of text) {
    if (char === '"') quoted = !quoted
    if (char === ',' && !quoted) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.trim() !== '') parts.push(current)
  return parts
    .map(part => parseAddress(part))
    .filter(entry => entry.address.includes('@'))
}

/**
 * Parse one raw RFC 822 message into the fields the mailbox needs.
 *
 * @param {string} raw raw message
 * @returns {{ subject: string, from: { name: string, address: string }, to: { name: string, address: string }[], cc: { name: string, address: string }[], date: string | null, messageId: string | null, body: string }} parsed message
 */
export function parseMessage(raw) {
  const source = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '')
  if (Buffer.byteLength(source, 'utf8') > MAX_RAW_BYTES) {
    throw new Error(`邮件超过 ${MAX_RAW_BYTES} 字节上限`)
  }
  const { headers, body } = splitMessage(source)
  const dateMs = Date.parse(headers.date ?? '')
  return {
    subject: decodeWords(headers.subject ?? '(无主题)').replace(/\s+/g, ' ').trim() || '(无主题)',
    from: parseAddress(headers.from ?? ''),
    to: parseAddressList(headers.to ?? ''),
    cc: parseAddressList(headers.cc ?? ''),
    date: Number.isFinite(dateMs) ? new Date(dateMs).toISOString() : null,
    messageId: headers['message-id']?.trim() ?? null,
    body: decodeEntity(headers, body).replace(/\r\n/g, '\n').trim(),
  }
}
