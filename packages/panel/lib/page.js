/**
 * page.js — cursor pagination for list-shaped panel data (PANEL-7).
 *
 * The panel renders lists that can grow to thousands of rows (mail, activity,
 * notes). Sending them whole makes every poll expensive and every render slow,
 * so list views ask for a bounded page and follow an opaque cursor.
 *
 * The cursor is a positional token, not an offset into a mutable array: it
 * names the *last item seen* rather than "skip N", so a list that grows at the
 * head between polls does not shift rows across pages. It is deliberately
 * opaque to the client — `encodeCursor`/`decodeCursor` own the format, and an
 * unreadable cursor degrades to "start from the beginning" rather than throwing
 * at the user.
 *
 * @module agent-software-panel/page
 */

/** Rows per page when the caller names no limit. */
export const DEFAULT_PAGE_SIZE = 25

/** Largest page a caller may request. */
export const MAX_PAGE_SIZE = 200

/**
 * Clamp a requested page size.
 *
 * @param {unknown} value requested size
 * @param {number} [fallback] default size
 * @returns {number} size within `[1, MAX_PAGE_SIZE]`
 */
export function pageSize(value, fallback = DEFAULT_PAGE_SIZE) {
  const number = Number(value)
  if (!Number.isFinite(number)) return Math.min(fallback, MAX_PAGE_SIZE)
  return Math.max(1, Math.min(Math.trunc(number), MAX_PAGE_SIZE))
}

/**
 * Build the opaque cursor for one item.
 *
 * The key is a stable identity for the row (a note name, a message id, a
 * timestamp), and it is what the next request resumes *after*.
 *
 * @param {string} key row identity
 * @returns {string} cursor
 */
export function encodeCursor(key) {
  if (typeof key !== 'string' || key === '') return ''
  return Buffer.from(key, 'utf8').toString('base64url')
}

/**
 * Decode a cursor back to the key it names.
 *
 * @param {unknown} cursor cursor
 * @returns {string|null} key, or null when the cursor is missing/unreadable
 */
export function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || cursor === '') return null
  // `Buffer.from(..., 'base64url')` silently skips invalid characters instead
  // of throwing, so a junk cursor would decode to garbage and be treated as a
  // real key. Validate the alphabet first.
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null
  try {
    const text = Buffer.from(cursor, 'base64url').toString('utf8')
    // Round-trip check: a cursor we did not produce is not a cursor.
    if (text === '' || encodeCursor(text) !== cursor) return null
    return text
  } catch {
    return null
  }
}

/**
 * Slice one page out of an already-ordered list.
 *
 * Ordering is the caller's contract: this function never sorts, because only
 * the caller knows what "newest first" means for its rows.
 *
 * @param {object[]} items ordered rows
 * @param {{ keyOf: (item: any) => string, limit?: number, cursor?: string }} options paging options
 * @returns {{ items: object[], nextCursor: string|null, total: number, hasMore: boolean }} page
 */
export function paginate(items, options) {
  const list = Array.isArray(items) ? items : []
  const keyOf = typeof options?.keyOf === 'function' ? options.keyOf : item => String(item?.id ?? '')
  const limit = pageSize(options?.limit)
  const after = decodeCursor(options?.cursor)
  let start = 0
  if (after !== null) {
    const index = list.findIndex(item => keyOf(item) === after)
    // An unknown cursor (the row was deleted between polls) restarts the list
    // instead of returning an empty page the user cannot escape.
    start = index === -1 ? 0 : index + 1
  }
  const slice = list.slice(start, start + limit)
  const hasMore = start + slice.length < list.length
  const last = slice[slice.length - 1]
  return {
    items: slice,
    nextCursor: hasMore && last !== undefined ? encodeCursor(keyOf(last)) : null,
    total: list.length,
    hasMore,
  }
}
