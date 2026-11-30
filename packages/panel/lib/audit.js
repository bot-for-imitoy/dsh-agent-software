/**
 * audit.js — a bounded in-memory audit trail plus a durable JSONL copy.
 *
 * Every panel action that changes Host state (safe or dangerous) appends one
 * record. Records never contain configuration values, secret material, or full
 * imported payloads: only an action name, a target, an outcome, and a byte
 * count or hash where a payload matters.
 *
 * The durable copy lives at `<data root>/panel/audit.jsonl` next to the company
 * data, so an operator can `tail` it after the page is closed. When core is not
 * installed, the in-memory ring is the only copy.
 *
 * @module agent-software-panel/audit
 */

/** Maximum records kept in memory for the developer page. */
export const AUDIT_LIMIT = 200

/**
 * Create one audit trail.
 *
 * @param {{ getStore?: () => any, now?: () => Date }} [options] store resolver and clock
 * @returns {{ record: (entry: object) => object, list: (limit?: number) => object[] }} audit API
 */
export function createAudit(options = {}) {
  const getStore = options.getStore ?? (() => undefined)
  const now = options.now ?? (() => new Date())
  /** @type {object[]} */
  const memory = []
  let seq = 0

  /**
   * Append one record to memory and (when possible) to disk.
   *
   * @param {{ action: string, target?: string, outcome?: string, detail?: object }} entry audit entry
   * @returns {object} the stored record
   */
  function record(entry) {
    seq += 1
    const stored = Object.freeze({
      id: seq,
      at: now().toISOString(),
      action: String(entry.action ?? 'unknown'),
      target: entry.target === undefined ? null : String(entry.target),
      outcome: entry.outcome === undefined ? 'ok' : String(entry.outcome),
      detail: entry.detail === undefined ? undefined : entry.detail,
    })
    memory.push(stored)
    while (memory.length > AUDIT_LIMIT) memory.shift()
    try {
      const store = getStore()
      if (store !== undefined && store !== null && typeof store.appendJsonl === 'function') {
        store.appendJsonl('panel/audit.jsonl', stored)
      }
    } catch {
      // A read-only or missing data root must not turn an audit write into a
      // failed user action; the in-memory ring still carries the record.
    }
    return stored
  }

  /**
   * Read the newest records.
   *
   * @param {number} [limit] maximum count
   * @returns {object[]} records, oldest first
   */
  function list(limit = 100) {
    const count = Number.isInteger(limit) && limit > 0 ? limit : 100
    const durable = []
    try {
      const store = getStore()
      if (store !== undefined && store !== null && typeof store.readJsonl === 'function') {
        durable.push(...store.readJsonl('panel/audit.jsonl', { limit: count }))
      }
    } catch {
      // ignore a missing/corrupt audit file: the memory ring remains readable
    }
    const merged = [...durable]
    for (const item of memory) {
      if (!merged.some(existing => existing?.id === item.id && existing?.at === item.at)) merged.push(item)
    }
    merged.sort((left, right) => String(left?.at ?? '').localeCompare(String(right?.at ?? '')) || (left?.id ?? 0) - (right?.id ?? 0))
    return merged.slice(-count)
  }

  return { record, list }
}
