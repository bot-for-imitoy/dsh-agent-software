/**
 * clock.js — the `companyClock` implementation.
 *
 * Simulated time advances 1:1 with real time, sampled every `tickMs`. The
 * clock derives the shift phase from the configured wall-clock window, emits
 * boundary events, and persists every event as one line in
 * `events/<YYYY-MM-DD>.jsonl` so `timeline()` can replay a day.
 *
 * The two manual jump methods are deliberately direct assignments of simulated
 * time — P1 ships a "skip to shift end / next shift" button, and a button that
 * merely waits would be useless. They run the same boundary detection as a
 * tick, so a jump still produces the shift-end/start and day-change events.
 *
 * Events are delivered only to handlers registered through `.on()`; there is
 * no token filter or capability layer in the clock.
 *
 * @module agent-software-clock/clock
 */
import { AgentSoftwareError, messageOf } from './errors.js'
import {
  dateKey, dayDiff, isInShift, nextShiftEnd, nextShiftStart, timeKey, zonedParts,
} from './time.js'

/** Every event the clock emits. */
export const CLOCK_EVENTS = ['shift-start', 'shift-end', 'hour', 'day-change', 'timer']

/**
 * Create the clock service.
 *
 * @param {object} options clock options
 * @param {{ tickMs: number, startHour: number, endHour: number, timezone: string, autoStart: boolean }} options.settings normalized settings
 * @param {object} options.store `agentSoftwareStore`
 * @param {() => number} [options.now] real-time source (tests)
 * @param {typeof setInterval} [options.setIntervalFn] interval factory (tests)
 * @param {typeof clearInterval} [options.clearIntervalFn] interval remover (tests)
 * @param {{ info: Function, warn: Function, error: Function }} [options.logger] logger
 * @returns {object} the `companyClock` service
 */
export function createClock(options) {
  const settings = options.settings
  const store = options.store
  const now = options.now ?? (() => Date.now())
  const setIntervalFn = options.setIntervalFn ?? setInterval
  const clearIntervalFn = options.clearIntervalFn ?? clearInterval
  const logger = options.logger ?? console

  const window = { startHour: settings.startHour, endHour: settings.endHour, timeZone: settings.timezone }

  let running = false
  let paused = false
  let simMs = now()
  let lastRealMs = undefined
  let interval = undefined
  let timerSeq = 0
  /** @type {Map<string, { id: string, atMs: number, callback: Function }>} */
  const timers = new Map()
  /** @type {Map<string, Set<Function>>} */
  const handlers = new Map()
  const anchorDate = dateKey(simMs, settings.timezone)

  /**
   * Current phase at one instant.
   *
   * @param {number} epochMs instant
   * @returns {'working' | 'off' | 'paused'} phase
   */
  function phaseOf(epochMs) {
    if (paused) return 'paused'
    if (!running) return 'off'
    return isInShift(epochMs, window) ? 'working' : 'off'
  }

  /**
   * Subscribe one handler.
   *
   * @param {string} event event name
   * @param {(payload: object) => void} handler callback
   * @returns {() => void} unsubscribe
   */
  function on(event, handler) {
    if (typeof handler !== 'function') throw new AgentSoftwareError('E_CLOCK', `on(${JSON.stringify(event)}) 需要函数。`)
    if (!handlers.has(event)) handlers.set(event, new Set())
    handlers.get(event).add(handler)
    return () => handlers.get(event)?.delete(handler)
  }

  /**
   * Persist one event line.
   *
   * @param {object} record event record
   * @returns {void}
   */
  function persist(record) {
    try {
      store?.appendJsonl?.(`events/${record.date}.jsonl`, record)
    } catch (error) {
      logger.warn?.(`[agent-software-clock] 事件写盘失败（${record.event}）：${messageOf(error)}`, error)
    }
  }

  /**
   * Emit one event: notify handlers, then persist.
   *
   * @param {string} event event name
   * @param {Record<string, unknown>} detail extra payload fields
   * @returns {object} the record that was emitted
   */
  function emit(event, detail = {}) {
    const record = {
      event,
      ts: new Date(simMs).toISOString(),
      at: new Date(now()).toISOString(),
      date: dateKey(simMs, settings.timezone),
      time: timeKey(simMs, settings.timezone),
      phase: phaseOf(simMs),
      ...detail,
    }
    persist(record)
    for (const handler of [...(handlers.get(event) ?? [])]) {
      try {
        handler(record)
      } catch (error) {
        logger.error?.(`[agent-software-clock] ${event} 处理器抛错：${messageOf(error)}`, error)
      }
    }
    return record
  }

  /**
   * Run every timer already due.
   *
   * @returns {void}
   */
  function fireDueTimers() {
    const due = [...timers.values()].filter(timer => timer.atMs <= simMs).sort((left, right) => left.atMs - right.atMs)
    for (const timer of due) {
      timers.delete(timer.id)
      emit('timer', { id: timer.id, scheduledAt: new Date(timer.atMs).toISOString() })
      try {
        timer.callback()
      } catch (error) {
        logger.error?.(`[agent-software-clock] 定时器 ${timer.id} 回调抛错：${messageOf(error)}`, error)
      }
    }
  }

  /**
   * Move simulated time and detect boundaries.
   *
   * Only one event per boundary kind is emitted per jump; a multi-hour skip
   * records a single `hour` event with the final hour instead of flooding the
   * timeline.
   *
   * @param {number} targetMs new simulated instant
   * @param {{ emitEvents?: boolean }} [moveOptions] set `emitEvents: false` for initialization
   * @returns {void}
   */
  function moveTo(targetMs, moveOptions = {}) {
    const beforeMs = simMs
    const before = zonedParts(beforeMs, settings.timezone)
    const beforeDate = dateKey(beforeMs, settings.timezone)
    const beforeHour = before.hour
    const beforeInShift = isInShift(beforeMs, window)
    simMs = targetMs
    const after = zonedParts(simMs, settings.timezone)
    const afterDate = dateKey(simMs, settings.timezone)
    const afterInShift = isInShift(simMs, window)

    if (moveOptions.emitEvents !== false) {
      if (afterDate !== beforeDate) emit('day-change', { from: beforeDate, to: afterDate })
      const hourDelta = dayDiff(beforeDate, afterDate) * 24 + (after.hour - beforeHour)
      if (after.hour !== beforeHour) emit('hour', { hour: after.hour, crossedHours: Math.abs(hourDelta) })
      if (afterInShift !== beforeInShift) {
        emit(afterInShift ? 'shift-start' : 'shift-end', { from: timeKey(beforeMs, settings.timezone), to: timeKey(simMs, settings.timezone) })
      }
    }
    fireDueTimers()
  }

  /**
   * Start the tick interval.
   *
   * @returns {void}
   */
  function startInterval() {
    stopInterval()
    interval = setIntervalFn(() => service.tick(), settings.tickMs)
    interval?.unref?.()
  }

  /**
   * Stop the tick interval.
   *
   * @returns {void}
   */
  function stopInterval() {
    if (interval !== undefined) {
      clearIntervalFn(interval)
      interval = undefined
    }
  }

  const service = {
    /**
     * Current simulated date/time.
     *
     * @returns {{ date: string, time: string, iso: string, dayIndex: number, phase: 'working' | 'off' | 'paused' }} snapshot
     */
    now() {
      return {
        date: dateKey(simMs, settings.timezone),
        time: timeKey(simMs, settings.timezone),
        iso: new Date(simMs).toISOString(),
        dayIndex: dayDiff(anchorDate, dateKey(simMs, settings.timezone)) + 1,
        phase: phaseOf(simMs),
      }
    },

    /**
     * Start advancing simulated time (idempotent).
     *
     * @returns {void}
     */
    start() {
      if (running) return
      running = true
      paused = false
      lastRealMs = now()
      startInterval()
    },

    /**
     * Freeze simulated time without leaving the shift concept; `now().phase`
     * becomes `paused` while paused.
     *
     * @returns {void}
     */
    pause() {
      if (!running || paused) return
      paused = true
      stopInterval()
      lastRealMs = undefined
    },

    /**
     * Resume a paused clock.
     *
     * @returns {void}
     */
    resume() {
      if (!running) {
        service.start()
        return
      }
      if (!paused) return
      paused = false
      lastRealMs = now()
      startInterval()
    },

    /**
     * Stop the clock and freeze simulated time; `now().phase` becomes `off`.
     *
     * @returns {void}
     */
    stop() {
      running = false
      paused = false
      lastRealMs = undefined
      stopInterval()
    },

    /**
     * Set simulated time explicitly (debugging/replay).
     *
     * @param {string | number | Date} iso ISO string, epoch milliseconds, or Date
     * @returns {object} the new `now()` snapshot
     */
    setTime(iso) {
      const target = iso instanceof Date ? iso.getTime() : typeof iso === 'number' ? iso : Date.parse(String(iso))
      if (!Number.isFinite(target)) {
        throw new AgentSoftwareError('E_CLOCK', `setTime 收到无法解析的时间：${JSON.stringify(iso)}`)
      }
      moveTo(target)
      return service.now()
    },

    /**
     * Jump to the next shift end (P1 manual skip).
     *
     * @returns {object} the new `now()` snapshot
     */
    skipToShiftEnd() {
      moveTo(nextShiftEnd(simMs, window))
      return service.now()
    },

    /**
     * Jump to the next shift start, crossing a day when needed.
     *
     * @returns {object} the new `now()` snapshot
     */
    skipToNextShift() {
      moveTo(nextShiftStart(simMs, window))
      return service.now()
    },

    /**
     * Schedule a callback at a simulated instant.
     *
     * A time already in the past fires immediately (on a microtask) instead of
     * hanging; the returned id is still unique.
     *
     * @param {string | number | Date} atIso target time
     * @param {() => void} callback callback
     * @returns {string} timer id
     */
    scheduleTimer(atIso, callback) {
      if (typeof callback !== 'function') throw new AgentSoftwareError('E_CLOCK', 'scheduleTimer 需要回调函数。')
      const atMs = atIso instanceof Date ? atIso.getTime() : typeof atIso === 'number' ? atIso : Date.parse(String(atIso))
      if (!Number.isFinite(atMs)) {
        throw new AgentSoftwareError('E_CLOCK', `scheduleTimer 收到无法解析的时间：${JSON.stringify(atIso)}`)
      }
      timerSeq += 1
      const id = `timer-${timerSeq}`
      if (atMs <= simMs) {
        queueMicrotask(() => {
          emit('timer', { id, scheduledAt: new Date(atMs).toISOString(), immediate: true })
          try {
            callback()
          } catch (error) {
            logger.error?.(`[agent-software-clock] 定时器 ${id} 回调抛错：${messageOf(error)}`, error)
          }
        })
        return id
      }
      timers.set(id, { id, atMs, callback })
      return id
    },

    /**
     * Cancel one timer.
     *
     * @param {string} id timer id
     * @returns {boolean} whether a pending timer was removed
     */
    cancelTimer(id) {
      return timers.delete(id)
    },

    /**
     * Read the persisted event timeline.
     *
     * @param {{ from?: string, to?: string, limit?: number }} [query] range and cap
     * @returns {object[]} records in chronological order
     */
    timeline(query = {}) {
      if (store === undefined || typeof store.list !== 'function') {
        throw new AgentSoftwareError('E_CLOCK', 'timeline 需要 agentSoftwareStore（事件写在 events/ 下）。')
      }
      const from = normalizeBound(query.from)
      const to = normalizeBound(query.to)
      const files = store.list('events', { suffix: '.jsonl' })
      const records = []
      for (const file of files) {
        const date = file.slice(0, -'.jsonl'.length)
        if (from?.date !== undefined && date < from.date) continue
        if (to?.date !== undefined && date > to.date) continue
        for (const record of store.readJsonl(`events/${file}`)) {
          if (from !== undefined && compareRecord(record, from) < 0) continue
          if (to !== undefined && compareRecord(record, to) > 0) continue
          records.push(record)
        }
      }
      records.sort((left, right) => Date.parse(left.ts) - Date.parse(right.ts))
      const limit = Number(query.limit)
      if (Number.isInteger(limit) && limit >= 0 && records.length > limit) {
        return records.slice(records.length - limit)
      }
      return records
    },

    /**
     * Subscribe to clock events: `shift-start`, `shift-end`, `hour`,
     * `day-change`, `timer`.
     *
     * @param {string} event event name
     * @param {(payload: object) => void} handler callback
     * @returns {() => void} unsubscribe
     */
    on,

    /**
     * Advance simulated time by the real time elapsed since the last tick.
     * Called by the interval; exposed so tests and hosts can drive it.
     *
     * @returns {void}
     */
    tick() {
      if (!running || paused) return
      const real = now()
      if (lastRealMs === undefined) {
        lastRealMs = real
        return
      }
      const delta = real - lastRealMs
      lastRealMs = real
      if (delta <= 0) return
      moveTo(simMs + delta)
    },

    /**
     * Panel/settings snapshot for the plugin page.
     *
     * @returns {object} current time, window, timers, and next boundaries
     */
    panel() {
      return {
        now: service.now(),
        running,
        paused,
        tickMs: settings.tickMs,
        startHour: settings.startHour,
        endHour: settings.endHour,
        timezone: settings.timezone,
        timers: [...timers.values()].map(timer => ({ id: timer.id, at: new Date(timer.atMs).toISOString() })),
        nextShiftStart: new Date(nextShiftStart(simMs, window)).toISOString(),
        nextShiftEnd: new Date(nextShiftEnd(simMs, window)).toISOString(),
      }
    },

    /**
     * Stop the interval and drop subscribers (plugin unload).
     *
     * @returns {void}
     */
    dispose() {
      service.stop()
      timers.clear()
      handlers.clear()
    },
  }

  return service
}

/**
 * Normalize one timeline bound.
 *
 * @param {unknown} value date (`YYYY-MM-DD`) or ISO instant
 * @returns {{ date?: string, ms?: number } | undefined} bound
 */
function normalizeBound(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const text = value.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return { date: text }
  const ms = Date.parse(text)
  if (!Number.isFinite(ms)) {
    throw new AgentSoftwareError('E_CLOCK', `timeline 的时间边界无法解析：${JSON.stringify(value)}`)
  }
  return { ms }
}

/**
 * Compare a record against a bound.
 *
 * @param {object} record event record
 * @param {{ date?: string, ms?: number }} bound bound
 * @returns {number} negative when the record is before the bound
 */
function compareRecord(record, bound) {
  if (bound.ms !== undefined) return Date.parse(record.ts) - bound.ms
  const date = typeof record.date === 'string' ? record.date : String(record.ts).slice(0, 10)
  return date < bound.date ? -1 : date > bound.date ? 1 : 0
}
