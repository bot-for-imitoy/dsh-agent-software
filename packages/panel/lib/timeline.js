/**
 * timeline.js — a bounded, in-memory event timeline for the developer page.
 *
 * Clock events are delivered only through the service's own `.on()`, so the
 * panel subscribes while `companyClock` exists and drops the subscription when
 * it disappears. Records keep the event name and a handful of scalar fields —
 * never the full payload — so a timer callback or a large journal cannot grow
 * the buffer without bound.
 *
 * @module agent-software-panel/timeline
 */

/** Clock events the timeline mirrors. */
export const CLOCK_EVENTS = Object.freeze(['shift-start', 'shift-end', 'hour', 'day-change', 'day-advance', 'timer'])

/** Maximum retained records. */
export const TIMELINE_LIMIT = 300

/** Scalar payload fields worth keeping for each event. */
const KEEP_FIELDS = Object.freeze([
  'date', 'time', 'phase', 'crossedHours', 'from', 'to', 'dayIndex', 'fromDayIndex',
  'reason', 'timedOut', 'waitedMs', 'id', 'timerId', 'at', 'ts',
])

/**
 * Create the timeline buffer.
 *
 * @param {{ limit?: number, now?: () => Date }} [options] overrides
 * @returns {{ push: (kind: string, event: string, payload?: object) => object, list: (limit?: number) => object[], bind: (clock: object) => () => void, clear: () => void }} timeline
 */
export function createTimeline(options = {}) {
  const limit = options.limit ?? TIMELINE_LIMIT
  const now = options.now ?? (() => new Date())
  /** @type {object[]} */
  const records = []
  let seq = 0

  /**
   * Reduce one event payload to JSON-safe scalar facts.
   *
   * @param {unknown} payload event payload
   * @returns {Record<string, unknown>} picked fields
   */
  function pick(payload) {
    if (payload === null || typeof payload !== 'object') return {}
    const picked = {}
    for (const key of KEEP_FIELDS) {
      const value = Reflect.get(payload, key)
      if (value === undefined) continue
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') picked[key] = value
    }
    return picked
  }

  /**
   * Append one record.
   *
   * @param {string} kind `clock` or `panel`
   * @param {string} event event name
   * @param {unknown} [payload] event payload
   * @returns {object} stored record
   */
  function push(kind, event, payload) {
    seq += 1
    const record = {
      id: seq,
      at: now().toISOString(),
      kind,
      event: String(event),
      data: pick(payload),
    }
    records.push(record)
    while (records.length > limit) records.shift()
    return record
  }

  /**
   * Subscribe to a clock's events.
   *
   * @param {object} clock `companyClock` service
   * @returns {() => void} unsubscribe
   */
  function bind(clock) {
    if (clock === null || typeof clock !== 'object' || typeof clock.on !== 'function') return () => {}
    const disposers = []
    for (const event of CLOCK_EVENTS) {
      try {
        const off = clock.on(event, payload => { push('clock', event, payload) })
        if (typeof off === 'function') disposers.push(off)
      } catch {
        // A clock from another generation may refuse a late subscription; the
        // developer page simply loses that event kind.
      }
    }
    return () => {
      for (const off of disposers.splice(0)) {
        try { off() } catch {}
      }
    }
  }

  /**
   * Read the newest records.
   *
   * @param {number} [count] maximum count
   * @returns {object[]} records, oldest first
   */
  function list(count = 100) {
    const wanted = Number.isInteger(count) && count > 0 ? count : 100
    return records.slice(-wanted)
  }

  /** @returns {void} */
  function clear() {
    records.length = 0
  }

  return { push, list, bind, clear }
}
