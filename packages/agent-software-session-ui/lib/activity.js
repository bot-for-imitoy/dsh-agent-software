/**
 * activity.js — merge an employee's existing event records into one
 * chronological bubble stream (pure logic, no IO).
 *
 * The page shows three bubble categories, and every record maps to exactly one
 * of them:
 *
 * | category  | session log records                        | company store records                                   |
 * | --------- | ------------------------------------------ | ------------------------------------------------------- |
 * | `dialogue`| `user/message` text, assistant `text` blocks| `inbox.jsonl` messages, `client/*` channel records       |
 * |           | `talk`/`assign_task`/… tool calls (out)    |                                                          |
 * | `thinking`| assistant `reasoning` blocks, `remember`   | `memory.jsonl` entries                                   |
 * | `tool`    | every other `tool-call` (+ folded result)  | `tasks.json` task lifecycle (fallback/enrichment)        |
 *
 * Both sources already exist (`session.v4.jsonl.zstd` under the DSH home and
 * `tasks.json` / `inbox.jsonl` etc. under the company store); nothing here
 * writes a new store.
 *
 * Cross-source dedup keeps one bubble per act (rules in `mergeEntries`):
 * dialogue-in prefers the store record (it carries from/to), actions prefer the
 * session call (it carries args + result). The `task` store record enriches the
 * matching `assign_task`/`complete_task` call instead of duplicating it.
 *
 * @module agent-software-session-ui/activity
 */

/** Bubble categories, in toolbar order. */
export const CATEGORIES = Object.freeze(['dialogue', 'thinking', 'tool'])

/** Tool calls that are speech acts (the call itself is the message sent). */
export const DIALOGUE_TOOLS = Object.freeze(new Set([
  'talk', 'talk_group', 'talk_to_client', 'assign_task', 'send_email',
  'reply', 'deliver_reply', 'reply_to', 'ask_reply',
]))

/** Tool calls that record the employee's own thinking. */
export const THINKING_TOOLS = Object.freeze(new Set(['remember']))

/** Maximum characters of a result kept in a bubble body. */
const RESULT_SUMMARY_CHARS = 600

/** Default dedup matching window (milliseconds either side). */
const DEDUP_WINDOW_MS = 300_000

/** Minimum overlap (normalized characters) to call two texts the same message. */
const OVERLAP_MIN_CHARS = 40

/**
 * Categorize one tool call by name.
 *
 * @param {string} name tool name
 * @returns {'dialogue'|'thinking'|'tool'} bubble category
 */
export function categoryOfTool(name) {
  const key = typeof name === 'string' ? name : ''
  if (DIALOGUE_TOOLS.has(key)) return 'dialogue'
  if (THINKING_TOOLS.has(key)) return 'thinking'
  return 'tool'
}

/**
 * Truncate a body to `maxChars`, counting code points.
 *
 * @param {string|null|undefined} body raw body
 * @param {number} maxChars maximum characters to keep
 * @returns {{ body: string|null, bodyChars: number }} truncated body and original length
 */
export function truncateBody(body, maxChars) {
  const text = typeof body === 'string' ? body : null
  if (text === null) return { body: null, bodyChars: 0 }
  const chars = [...text]
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 2000
  if (chars.length <= limit) return { body: text, bodyChars: chars.length }
  return { body: `${chars.slice(0, limit).join('').trimEnd()}…`, bodyChars: chars.length }
}

/**
 * Normalize a text for dedup comparisons: collapse whitespace.
 *
 * @param {string|null|undefined} text raw text
 * @returns {string} normalized text
 */
export function normalizeText(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
}

/**
 * True when two normalized texts describe the same message: one contains the
 * other, or both are short and equal.
 *
 * @param {string} a normalized text
 * @param {string} b normalized text
 * @returns {boolean} whether they overlap enough to be the same message
 */
export function sameMessage(a, b) {
  if (a === '' || b === '') return false
  if (a === b) return true
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  if (short.length < OVERLAP_MIN_CHARS) return false
  return long.includes(short)
}

/**
 * Parse a tool-call argument string into a plain object (best effort).
 *
 * @param {string|null|undefined} raw JSON argument string
 * @returns {Record<string, unknown>} parsed object or `{}` 
 */
export function parseToolArgs(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const value = JSON.parse(raw)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/**
 * Join the text blocks of a message content list.
 *
 * @param {readonly any[]} content message content blocks
 * @returns {string} concatenated `text` blocks
 */
function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * ISO timestamp for one session event (epoch milliseconds in `time`).
 *
 * @param {any} event session log event
 * @returns {string} ISO time, or the epoch start when unreadable
 */
function isoOfEvent(event) {
  const ms = Number(event?.time)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date(0).toISOString()
}

/**
 * Best virtual-clock label from a store record.
 *
 * @param {any} record store record
 * @returns {string|null} `YYYY-MM-DD HH:MM` when the record carries one
 */
function virtualOf(record) {
  const direct = record?.atVirtual ?? record?.startedVirtual ?? record?.completedVirtual
  if (typeof direct === 'string' && direct !== '') return direct.slice(0, 16).replace('T', ' ')
  if (typeof record?.date === 'string' && typeof record?.time === 'string') return `${record.date} ${record.time}`
  return null
}

/**
 * Build one event entry skeleton.
 *
 * @param {object} fields entry fields
 * @returns {object} entry with truncation applied
 */
function entry(fields) {
  const { body, bodyChars } = truncateBody(fields.body ?? null, fields.maxBodyChars ?? 2000)
  return {
    id: fields.id,
    at: fields.at,
    atVirtual: fields.atVirtual ?? null,
    category: fields.category,
    source: fields.source,
    kind: fields.kind,
    direction: fields.direction ?? null,
    from: fields.from ?? null,
    to: fields.to ?? null,
    title: fields.title ?? null,
    body,
    bodyChars,
    tool: fields.tool ?? null,
    meta: fields.meta ?? {},
  }
}

/**
 * Convert one session log's events into bubble entries.
 *
 * Sources inside the log:
 * - `user/message` → dialogue-in (what the employee was told);
 * - `assistant/message` `reasoning` blocks → thinking;
 * - `assistant/message` `text` blocks → dialogue-out (what the employee said);
 * - `assistant/message` `tool-call` blocks → one entry each, categorized by
 *   tool name, with the matching `tool/result` folded in (status + summary);
 * - a `tool/call` event without a matching block still yields an entry.
 *
 * Infrastructure events (steps, turns, jobs, inbox splices, titles, sandbox
 * and approval records) are deliberately skipped: they are not employee acts.
 *
 * @param {readonly any[]} events session log events
 * @param {object} options conversion options
 * @param {string} options.roleId employee id (used as `from` on outgoing entries)
 * @param {number} [options.maxBodyChars] body truncation limit
 * @returns {object[]} entries
 */
export function sessionEventsToEntries(events, { roleId, maxBodyChars = 2000 }) {
  const out = []
  /** callId → entry, for folding results. */
  const calls = new Map()
  for (const event of events ?? []) {
    const type = event?.type
    const at = isoOfEvent(event)
    if (type === 'user/message') {
      out.push(entry({
        id: `s:${event.seq ?? out.length}:user`,
        at,
        category: 'dialogue',
        source: 'session',
        kind: 'user-message',
        direction: 'in',
        from: 'human',
        to: roleId,
        body: textOf(event?.data?.content),
        maxBodyChars,
      }))
      continue
    }
    if (type === 'assistant/message') {
      const content = event?.data?.message?.content
      if (!Array.isArray(content)) continue
      content.forEach((block, index) => {
        if (block === null || typeof block !== 'object') return
        if (block.type === 'reasoning') {
          out.push(entry({
            id: `s:${event.seq ?? out.length}:${index}`,
            at,
            category: 'thinking',
            source: 'session',
            kind: 'reasoning',
            direction: 'out',
            from: roleId,
            body: block.text,
            maxBodyChars,
          }))
          return
        }
        if (block.type === 'text') {
          out.push(entry({
            id: `s:${event.seq ?? out.length}:${index}`,
            at,
            category: 'dialogue',
            source: 'session',
            kind: 'speech',
            direction: 'out',
            from: roleId,
            body: block.text,
            maxBodyChars,
          }))
          return
        }
        if (block.type === 'tool-call') {
          const name = typeof block.name === 'string' ? block.name : ''
          const argsRaw = typeof block.arguments === 'string' ? block.arguments : ''
          const category = categoryOfTool(name)
          const id = `s:call:${block.id ?? `${event.seq ?? 0}-${index}`}`
          const built = entry(buildToolFields({ id, at, roleId, name, argsRaw, category, maxBodyChars }))
          out.push(built)
          if (typeof block.id === 'string' && block.id !== '') calls.set(block.id, built)
        }
      })
      continue
    }
    if (type === 'tool/call') {
      const callId = event?.data?.callId
      if (typeof callId === 'string' && calls.has(callId)) continue
      const name = typeof event?.data?.name === 'string' ? event?.data.name : ''
      const argsRaw = typeof event?.data?.arguments === 'string' ? event.data.arguments : ''
      const category = categoryOfTool(name)
      const id = `s:call:${callId ?? `${event.seq ?? out.length}`}`
      const built = entry(buildToolFields({ id, at, roleId, name, argsRaw, category, maxBodyChars }))
      out.push(built)
      if (typeof callId === 'string' && callId !== '') calls.set(callId, built)
      continue
    }
    if (type === 'tool/result') {
      const callId = event?.data?.message?.toolCallId
      const target = typeof callId === 'string' ? calls.get(callId) : undefined
      if (target === undefined) continue
      const summary = truncateBody(textOf(event?.data?.message?.content), RESULT_SUMMARY_CHARS).body
      target.tool = {
        ...target.tool,
        result: summary,
        ok: event?.data?.message?.isError !== true,
      }
    }
  }
  return out
}

/**
 * Build the entry fields for one tool call, parsing arguments for display.
 *
 * @param {object} input tool call input
 * @returns {object} entry fields for `entry()`
 */
function buildToolFields({ id, at, roleId, name, argsRaw, category, maxBodyChars }) {
  const args = parseToolArgs(argsRaw)
  const message = typeof args.message === 'string' ? args.message
    : (typeof args.body === 'string' ? args.body : (typeof args.text === 'string' ? args.text : null))
  const target = typeof args.to === 'string' ? args.to
    : (typeof args.roleId === 'string' ? args.roleId : (typeof args.recipient === 'string' ? args.recipient : null))
  const taskId = typeof args.taskId === 'string' ? args.taskId : null
  const preview = argsRaw.length <= 1200 ? argsRaw : `${argsRaw.slice(0, 1200)}…`
  return {
    id,
    at,
    category,
    source: 'session',
    kind: 'tool-call',
    direction: category === 'dialogue' ? 'out' : null,
    from: category === 'dialogue' ? roleId : null,
    to: category === 'dialogue' ? target : null,
    title: name,
    body: category === 'tool' ? null : message,
    tool: { name, args: preview, argsChars: argsRaw.length, result: null, ok: null },
    meta: { taskId },
    maxBodyChars,
  }
}

/**
 * Convert existing company-store records into bubble entries.
 *
 * @param {object} records store records by file
 * @param {readonly any[]} [records.inbox] `roles/<id>/inbox.jsonl`
 * @param {readonly any[]} [records.client] `client/inbox.jsonl` + `client/replies.jsonl`
 * @param {readonly any[]} [records.memory] `roles/<id>/memory.jsonl`
 * @param {readonly any[]} [records.tasks] `roles/<id>/tasks.json`
 * @param {object} options conversion options
 * @param {string} options.roleId employee id
 * @param {number} [options.maxBodyChars] body truncation limit
 * @returns {object[]} entries
 */
export function storeRecordsToEntries(records, { roleId, maxBodyChars = 2000 }) {
  const out = []
  const at = record => {
    const stamp = record?.at ?? record?.ts ?? record?.createdAt
    return typeof stamp === 'string' && stamp !== '' ? new Date(stamp).toISOString() : new Date(0).toISOString()
  }
  for (const [index, record] of (records.inbox ?? []).entries()) {
    if (record === null || typeof record !== 'object') continue
    const kind = typeof record.kind === 'string' ? record.kind : 'message'
    out.push(entry({
      id: `store:inbox:${record.id ?? index}`,
      at: at(record),
      atVirtual: virtualOf(record),
      category: 'dialogue',
      source: 'store',
      kind: 'inbox',
      direction: 'in',
      from: typeof record.from === 'string' && record.from !== '' ? record.from : (kind === 'task' ? 'human' : 'system'),
      to: typeof record.to === 'string' ? record.to : roleId,
      title: typeof record.title === 'string' ? record.title : null,
      body: record.body ?? record.message ?? null,
      meta: { recordKind: kind, fromName: typeof record.fromName === 'string' ? record.fromName : null },
      maxBodyChars,
    }))
  }
  for (const [index, record] of (records.client ?? []).entries()) {
    if (record === null || typeof record !== 'object') continue
    const outgoing = record.from === roleId
    const incoming = record.to === roleId
    if (!outgoing && !incoming) continue
    out.push(entry({
      id: `store:client:${record.id ?? index}`,
      at: at(record),
      atVirtual: virtualOf(record),
      category: 'dialogue',
      source: 'store',
      kind: 'client',
      direction: outgoing ? 'out' : 'in',
      from: outgoing ? roleId : (typeof record.from === 'string' ? record.from : 'client'),
      to: outgoing ? (typeof record.to === 'string' ? record.to : 'client') : roleId,
      title: typeof record.title === 'string' ? record.title : null,
      body: record.body ?? record.message ?? null,
      meta: { recordKind: typeof record.kind === 'string' ? record.kind : 'client' },
      maxBodyChars,
    }))
  }
  for (const [index, record] of (records.memory ?? []).entries()) {
    if (record === null || typeof record !== 'object') continue
    out.push(entry({
      id: `store:memory:${record.id ?? index}`,
      at: at(record),
      atVirtual: virtualOf(record),
      category: 'thinking',
      source: 'store',
      kind: 'memory',
      direction: 'out',
      from: roleId,
      body: record.text ?? record.body ?? null,
      meta: {
        tags: Array.isArray(record.tags) ? record.tags : [],
        keys: Array.isArray(record.keys) ? record.keys : [],
      },
      maxBodyChars,
    }))
  }
  for (const [index, record] of (records.tasks ?? []).entries()) {
    if (record === null || typeof record !== 'object') continue
    out.push(entry({
      id: `store:task:${record.id ?? index}`,
      at: at(record),
      atVirtual: virtualOf(record),
      category: 'tool',
      source: 'store',
      kind: 'task',
      direction: null,
      from: null,
      to: null,
      title: typeof record.title === 'string' ? record.title : (typeof record.id === 'string' ? record.id : null),
      body: typeof record.result === 'string' ? record.result : null,
      tool: { name: 'task', args: '', argsChars: 0, result: typeof record.status === 'string' ? record.status : null, ok: record.status === 'done' },
      meta: { taskId: typeof record.id === 'string' ? record.id : null, status: record.status ?? null, artifacts: record.artifacts ?? [] },
      maxBodyChars,
    }))
  }
  return out
}

/**
 * Merge session and store entries into one stream, dropping cross-source
 * duplicates and enriching task facts:
 *
 * 1. A session `user-message` that carries the same text as a store inbox
 *    record (±5 min) is dropped — the store record wins because it knows the
 *    sender.
 * 2. A store `memory` record that a session `remember` call already records
 *    (±5 min, overlapping text) is dropped — the call wins because it knows
 *    the exact act.
 * 3. A store `task` record whose id appears in a session `assign_task` /
 *    `complete_task` call is folded into that call as `meta.task` facts and
 *    dropped as a separate bubble. A task with no matching call stays.
 *
 * @param {readonly object[]} sessionEntries session-derived entries
 * @param {readonly object[]} storeEntries store-derived entries
 * @returns {object[]} merged entries, newest first
 */
export function mergeEntries(sessionEntries, storeEntries) {
  const session = [...(sessionEntries ?? [])]
  const store = [...(storeEntries ?? [])]
  const dropSession = new Set()
  const dropStore = new Set()

  for (const s of session) {
    if (s.kind !== 'user-message') continue
    const sText = normalizeText(s.body)
    for (const r of store) {
      if (r.kind !== 'inbox') continue
      if (Math.abs(Date.parse(s.at) - Date.parse(r.at)) > DEDUP_WINDOW_MS) continue
      if (sameMessage(sText, normalizeText(r.body))) {
        dropSession.add(s.id)
        break
      }
    }
  }
  for (const r of store) {
    if (r.kind !== 'memory') continue
    const rText = normalizeText(r.body)
    for (const s of session) {
      if (s.kind !== 'tool-call' || s.tool?.name !== 'remember') continue
      if (Math.abs(Date.parse(s.at) - Date.parse(r.at)) > DEDUP_WINDOW_MS) continue
      const sText = normalizeText(s.body ?? '')
      const argsText = normalizeText(s.tool?.args ?? '')
      if (rText !== '' && (sameMessage(rText, sText) || argsText.includes(rText.slice(0, 60)))) {
        dropStore.add(r.id)
        break
      }
    }
  }
  for (const r of store) {
    if (r.kind !== 'task') continue
    const taskId = r.meta?.taskId
    if (typeof taskId !== 'string' || taskId === '') continue
    for (const s of session) {
      if (s.kind !== 'tool-call') continue
      const name = s.tool?.name
      if (name !== 'assign_task' && name !== 'complete_task') continue
      if (normalizeText(s.tool?.args ?? '').includes(taskId)) {
        s.meta = { ...s.meta, task: { taskId, title: r.title, status: r.meta?.status ?? null, artifacts: r.meta?.artifacts ?? [], result: r.body } }
        dropStore.add(r.id)
        break
      }
    }
  }

  const merged = [
    ...session.filter(item => !dropSession.has(item.id)),
    ...store.filter(item => !dropStore.has(item.id)),
  ]
  merged.sort((a, b) => {
    const at = Date.parse(b.at) - Date.parse(a.at)
    if (at !== 0) return at
    return a.id < b.id ? 1 : (a.id > b.id ? -1 : 0)
  })
  return merged
}

/**
 * Count merged entries per category.
 *
 * @param {readonly object[]} events merged entries
 * @returns {{ dialogue: number, thinking: number, tool: number, total: number }} counts
 */
export function countsOf(events) {
  const counts = { dialogue: 0, thinking: 0, tool: 0, total: 0 }
  for (const item of events ?? []) {
    if (counts[item.category] !== undefined) counts[item.category] += 1
    counts.total += 1
  }
  return counts
}

/**
 * Encode a paging cursor for one entry.
 *
 * @param {object} item entry
 * @returns {string} opaque cursor (`<at>|<id>`)
 */
export function cursorOf(item) {
  return `${item.at}|${item.id}`
}

/**
 * One page of merged entries, newest first, strictly older than `cursor`.
 *
 * Offset paging would shift when new events arrive at the live end; a cursor
 * of the last shown `(at, id)` keeps every later page stable.
 *
 * @param {readonly object[]} events merged entries (newest first)
 * @param {string|null} cursor cursor from a previous page, or null for the first page
 * @param {number} limit page size
 * @returns {{ page: object[], nextCursor: string|null }} page and cursor for the next page
 */
export function pageEvents(events, cursor, limit) {
  const size = Number.isInteger(limit) && limit > 0 ? limit : 50
  let start = 0
  if (typeof cursor === 'string' && cursor !== '') {
    const separator = cursor.indexOf('|')
    const at = separator === -1 ? cursor : cursor.slice(0, separator)
    const id = separator === -1 ? '' : cursor.slice(separator + 1)
    const atMs = Date.parse(at)
    start = events.findIndex(item => {
      const itemMs = Date.parse(item.at)
      if (Number.isFinite(atMs) && itemMs < atMs) return true
      return itemMs === atMs && item.id < id
    })
    if (start === -1) return { page: [], nextCursor: null }
  }
  const page = events.slice(start, start + size)
  const last = page[page.length - 1]
  const nextCursor = page.length === size && last !== undefined ? cursorOf(last) : null
  return { page, nextCursor }
}
