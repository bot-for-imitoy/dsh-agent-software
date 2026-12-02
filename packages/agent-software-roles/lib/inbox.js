/**
 * inbox.js — reading a role inbox without double-counting history.
 *
 * Between 2026-12-01 and the fix, `talk` wrote two records per message (its own
 * `kind=talk` line plus a `kind=task` copy produced by the wake path). Those
 * copies are still on disk, so every reader that counts "how many messages did
 * this role receive" must tolerate them. New writes are single-record; this
 * module only exists for the historical data.
 *
 * Dedupe rule (per the audit): same title, same body prefix, within 2 seconds.
 *
 * @module agent-software-roles/inbox
 */

/** Records closer than this to an earlier copy are considered the same message. */
export const INBOX_DUPLICATE_WINDOW_MS = 2_000

/** How many leading body characters must match to be the same message. */
export const INBOX_BODY_PREFIX = 40

/**
 * Normalize one timestamp to epoch ms.
 *
 * @param {unknown} value ISO string or number
 * @returns {number} epoch ms (`NaN` when unparsable)
 */
function msOf(value) {
  if (typeof value === 'number') return value
  const parsed = Date.parse(String(value ?? ''))
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

/**
 * Drop historical duplicate inbox records.
 *
 * @param {object[]} records inbox records in file order
 * @param {{ windowMs?: number, bodyPrefix?: number }} [options] dedupe window
 * @returns {{ kept: object[], dropped: object[] }} deduped records + the dropped copies
 */
export function dedupeInbox(records, options = {}) {
  const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : INBOX_DUPLICATE_WINDOW_MS
  const prefixLength = Number.isFinite(options.bodyPrefix) ? options.bodyPrefix : INBOX_BODY_PREFIX
  const kept = []
  const dropped = []
  for (const record of Array.isArray(records) ? records : []) {
    if (record === null || typeof record !== 'object') continue
    const at = msOf(record.at) || msOf(record.atVirtual) || msOf(record.ts)
    const title = String(record.title ?? '')
    const body = String(record.body ?? record.message ?? '').slice(0, prefixLength)
    const duplicate = kept.some(previous => {
      if (String(previous.title ?? '') !== title) return false
      if (String(previous.body ?? previous.message ?? '').slice(0, prefixLength) !== body) return false
      const previousAt = msOf(previous.at) || msOf(previous.atVirtual) || msOf(previous.ts)
      return Number.isFinite(at) && Number.isFinite(previousAt) && Math.abs(at - previousAt) <= windowMs
    }) || dropped.some(previous => {
      if (String(previous.title ?? '') !== title) return false
      if (String(previous.body ?? previous.message ?? '').slice(0, prefixLength) !== body) return false
      const previousAt = msOf(previous.at) || msOf(previous.atVirtual) || msOf(previous.ts)
      return Number.isFinite(at) && Number.isFinite(previousAt) && Math.abs(at - previousAt) <= windowMs
    })
    if (duplicate) dropped.push(record)
    else kept.push(record)
  }
  return { kept, dropped }
}
