/**
 * clock.js — the `companyClock` implementation.
 *
 * Simulated time advances 1:1 with real time, sampled every `tickMs`. The
 * clock derives the shift phase from the configured wall-clock window, emits
 * boundary events, and persists every event as one line in
 * `events/<YYYY-MM-DD>.jsonl` so `timeline()` can replay a day.
 *
 * On top of the 1:1 clock sits a *virtual calendar*: `date`/`dayIndex` are
 * anchored at the first simulated day, and after the shift ends (`shift-end`)
 * the clock waits until every role has left `working`/`resting`, then jumps to
 * the next day's `startHour` and emits `day-advance`, `day-change`, and
 * `shift-start`. This is a calendar transition, not time acceleration: time
 * never moves faster while a shift is running.
 *
 * The manual jump methods are deliberately direct assignments of simulated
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
  dateKey, dayDiff, dayShiftStart, isInShift, nextDayShiftStart, nextShiftEnd, nextShiftStart, timeKey, zonedParts,
} from './time.js'

/** Every event the clock emits. */
export const CLOCK_EVENTS = ['shift-start', 'shift-end', 'hour', 'day-change', 'day-advance', 'timer']

/** Persisted virtual-clock state; only the date/day index and instant matter. */
const STATE_FILE = 'clock.json'
/** Write the virtual instant to disk at most this often while ticking. */
const PERSIST_INTERVAL_MS = 30_000

/**
 * Create the clock service.
 *
 * @param {object} options clock options
 * @param {{ tickMs: number, startHour: number, endHour: number, timezone: string, autoStart: boolean,
 *   initializeAtShiftStart?: boolean, autoAdvanceDay?: boolean, idlePollMs?: number, maxWaitMs?: number }} options.settings normalized settings
 * @param {object} options.store `agentSoftwareStore`
 * @param {() => number} [options.now] real-time source (tests)
 * @param {typeof setInterval} [options.setIntervalFn] interval factory (tests)
 * @param {typeof clearInterval} [options.clearIntervalFn] interval remover (tests)
 * @param {{ info: Function, warn: Function, error: Function }} [options.logger] logger
 * @returns {object} the `companyClock` service
 */
export function createClock(options) {
  const settings = {
    initializeAtShiftStart: true,
    autoAdvanceDay: true,
    idlePollMs: 5_000,
    maxWaitMs: 1_800_000,
    ...options.settings,
  }
  const store = options.store
  const now = options.now ?? (() => Date.now())
  const setIntervalFn = options.setIntervalFn ?? setInterval
  const clearIntervalFn = options.clearIntervalFn ?? clearInterval
  const logger = options.logger ?? console

  const window = { startHour: settings.startHour, endHour: settings.endHour, timeZone: settings.timezone }

  let running = false
  let paused = false
  /** @type {number} */
  let simMs
  /** @type {string} */
  let anchorDate
  let lastRealMs = undefined
  let interval = undefined
  let timerSeq = 0
  let lastPersistRealMs = undefined
  /** @type {Map<string, { id: string, atMs: number, callback: Function }>} */
  const timers = new Map()
  /** @type {Map<string, Set<Function>>} */
  const handlers = new Map()

  // --- virtual calendar / automatic day advance ---------------------------

  /** @type {{ wait: null | { forDate: string, fromDayIndex: number, targetMs: number,
   *   startedAt: number, lastCheckAt?: number, wrappedAt?: number },
   *   completedDates: Set<string>, last: object | null, advancing: boolean }} */
  const autoAdvance = {
    wait: null,
    completedDates: new Set(),
    last: null,
    advancing: false,
  }

  /** Last `notifyShiftEndProcessed()` notification, kept so arming can see it. */
  let lastWrapNotification = null
  /** @type {null | ((() => unknown) | undefined)} */
  let occupancyProbe
  /** @type {object | null} */
  let lastProbe = null

  // Restore the virtual instant (and the day anchor) before anything reads it.
  // A first run opens at today's shift start (default 08:00) unless the profile
  // opts back into the legacy "start at the host's current instant" behavior.
  const restored = readPersistedState()
  if (restored !== undefined) {
    simMs = restored.simMs
    anchorDate = restored.anchorDate
    try {
      logger.info?.(`[agent-software-clock] 恢复虚拟时间 ${new Date(simMs).toISOString()}（第 ${dayIndexAt(simMs)} 天）`)
    } catch {}
  } else if (settings.initializeAtShiftStart) {
    simMs = dayShiftStart(now(), window)
    anchorDate = dateKey(simMs, settings.timezone)
    try {
      logger.info?.(`[agent-software-clock] 首次启动：虚拟时间设为当天 ${settings.startHour}:00（${anchorDate}，第 1 天）`)
    } catch {}
  } else {
    simMs = now()
    anchorDate = dateKey(simMs, settings.timezone)
  }

  /**
   * Current virtual day number (day 1 = the anchor date).
   *
   * @param {number} epochMs simulated instant
   * @returns {number} 1-based day index
   */
  function dayIndexAt(epochMs) {
    return dayDiff(anchorDate, dateKey(epochMs, settings.timezone)) + 1
  }

  /**
   * Current phase at one instant.
   *
   * Four values, persisted in `clock.json` so summaries never show `?`:
   * `before_work` (before `startHour`), `working`, `after_work` (from
   * `endHour`), and `off` (the clock is paused or stopped). "Paused" is no
   * longer a phase: it is reported separately as `paused: true` so callers can
   * tell "the company is between shifts" from "somebody froze the clock".
   *
   * @param {number} epochMs instant
   * @returns {'before_work' | 'working' | 'after_work' | 'off'} phase
   */
  function phaseOf(epochMs) {
    if (paused || !running) return 'off'
    if (isInShift(epochMs, window)) return 'working'
    const minutes = zonedParts(epochMs, settings.timezone).hour * 60 + zonedParts(epochMs, settings.timezone).minute
    return minutes < window.startHour * 60 ? 'before_work' : 'after_work'
  }

  /**
   * Read the persisted virtual-clock state.
   *
   * A missing `readJson` (old test doubles) means "no persistence"; a corrupt
   * file is logged and ignored so a bad state can never stop the company.
   *
   * @returns {{ simMs: number, anchorDate: string } | undefined} restored state
   */
  function readPersistedState() {
    if (store === undefined || typeof store.readJson !== 'function') return undefined
    let state
    try {
      state = store.readJson(STATE_FILE, null)
    } catch (error) {
      logger.warn?.(`[agent-software-clock] 读取 ${STATE_FILE} 失败，按首次启动处理：${messageOf(error)}`, error)
      return undefined
    }
    if (state === null || typeof state !== 'object' || Array.isArray(state)) return undefined
    const savedMs = Number(state.simMs)
    if (!Number.isFinite(savedMs)) {
      logger.warn?.(`[agent-software-clock] ${STATE_FILE} 的 simMs 非法，按首次启动处理。`)
      return undefined
    }
    const savedAnchor = typeof state.anchorDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(state.anchorDate)
      ? state.anchorDate
      : dateKey(savedMs, settings.timezone)
    // Older files had no `phase`/`paused`. Treat them as a compat upgrade: the
    // next persist (forced right after load) derives and writes both fields, so
    // a summary never has to print `?` again.
    const legacy = typeof state.phase !== 'string'
    if (legacy) logger.info?.(`[agent-software-clock] ${STATE_FILE} 没有 phase 字段：按当前时刻推导并回写（兼容旧文件）。`)
    return { simMs: savedMs, anchorDate: savedAnchor, legacy }
  }

  /**
   * Persist the virtual instant (throttled unless `force`).
   *
   * @param {boolean} [force] write even when the throttle window has not elapsed
   * @returns {void}
   */
  function persistState(force = false) {
    if (store === undefined || typeof store.writeJson !== 'function') return
    const real = now()
    if (!force && lastPersistRealMs !== undefined && real - lastPersistRealMs < PERSIST_INTERVAL_MS) return
    try {
      store.writeJson(STATE_FILE, {
        version: 1,
        simMs,
        anchorDate,
        date: dateKey(simMs, settings.timezone),
        time: timeKey(simMs, settings.timezone),
        dayIndex: dayIndexAt(simMs),
        phase: phaseOf(simMs),
        paused: paused === true,
        running: running === true,
        savedAt: new Date(real).toISOString(),
      })
      lastPersistRealMs = real
    } catch (error) {
      logger.warn?.(`[agent-software-clock] 写入 ${STATE_FILE} 失败：${messageOf(error)}`, error)
    }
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
      dayIndex: dayIndexAt(simMs),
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

  // --- occupancy probe -----------------------------------------------------

  /**
   * Register the callback the clock asks "is any role still busy?".
   *
   * The clock never imports or looks up the roles service. The roles plugin
   * installs this probe when it binds to the clock, which keeps the dependency
   * one-way (roles → clock). The probe returns a boolean or
   * `{ busy: boolean, working?: string[], resting?: string[], total?: number }`.
   *
   * @param {(() => boolean | { busy?: boolean, working?: string[], resting?: string[], total?: number }) | undefined} probe occupancy probe
   * @returns {() => void} restore the previous probe
   */
  function setOccupancyProbe(probe) {
    if (probe !== undefined && probe !== null && typeof probe !== 'function') {
      throw new AgentSoftwareError('E_CLOCK', 'setOccupancyProbe 需要函数（或 undefined 以清除）。')
    }
    const previous = occupancyProbe
    occupancyProbe = probe ?? undefined
    return () => {
      if (occupancyProbe === (probe ?? undefined)) occupancyProbe = previous
    }
  }

  /**
   * Ask the probe whether anybody is busy. A throwing probe counts as busy so
   * the clock never advances over a role it could not inspect; `maxWaitMs`
   * eventually breaks the deadlock with a warning.
   *
   * @returns {{ busy: boolean, working: string[], resting: string[], total: number | null, source: string, error?: string }} probe result
   */
  function readOccupancy() {
    const at = new Date(now()).toISOString()
    if (typeof occupancyProbe !== 'function') {
      lastProbe = { busy: false, working: [], resting: [], total: null, source: 'none', at }
      return lastProbe
    }
    try {
      const value = occupancyProbe()
      const busy = typeof value === 'boolean' ? value : value?.busy === true
      lastProbe = {
        busy,
        working: Array.isArray(value?.working) ? [...value.working] : [],
        resting: Array.isArray(value?.resting) ? [...value.resting] : [],
        total: Number.isInteger(value?.total) ? value.total : null,
        source: 'probe',
        at,
      }
    } catch (error) {
      lastProbe = {
        busy: true,
        working: [],
        resting: [],
        total: null,
        source: 'error',
        error: messageOf(error),
        at,
      }
      logger.warn?.(`[agent-software-clock] 角色占用探针抛错，按“忙碌”处理：${messageOf(error)}`, error)
    }
    return lastProbe
  }

  // --- automatic day advance ----------------------------------------------

  /**
   * Begin waiting for every role to go idle after a shift end.
   *
   * Called after `shift-end` is emitted (and therefore after roles had a
   * chance to run their daily wrap synchronously). It is idempotent per date:
   * a duplicate `shift-end` for a date that already advanced is ignored, and a
   * second call while waiting for the same date keeps the original wait.
   *
   * @returns {void}
   */
  function armAutoAdvance() {
    if (!settings.autoAdvanceDay || !running || paused || autoAdvance.advancing) return
    if (isInShift(simMs, window)) return
    const date = dateKey(simMs, settings.timezone)
    if (autoAdvance.wait !== null) {
      if (autoAdvance.wait.forDate === date) return
      autoAdvance.wait = null
    }
    if (autoAdvance.completedDates.has(date)) return
    lastProbe = null
    autoAdvance.wait = {
      forDate: date,
      fromDayIndex: dayIndexAt(simMs),
      // Compute the landing instant when the wait starts. Waiting may cross
      // midnight (a role can take hours to finish), and the calendar target
      // must still be the shift start *after* the shift-end day, not the day
      // after midnight.
      targetMs: nextDayShiftStart(simMs, window),
      startedAt: now(),
      lastCheckAt: undefined,
      wrappedAt: lastWrapNotification?.date === date ? lastWrapNotification.at : undefined,
    }
    persistState(true)
    logger.info?.(`[agent-software-clock] ${date} 已下班：等待所有角色空闲后跳到下一天 ${settings.startHour}:00（poll=${settings.idlePollMs}ms, maxWait=${settings.maxWaitMs}ms）。`)
  }

  /**
   * Tell the clock that the roles' daily wrap finished.
   *
   * Roles calls this after its `shift-end` handler completed. The clock does
   * not advance synchronously here (that would re-enter `emit`); the flag makes
   * the next tick check the probe immediately instead of waiting for
   * `idlePollMs`.
   *
   * @param {{ date?: string }} [payload] wrap payload
   * @returns {void}
   */
  function notifyShiftEndProcessed(payload = {}) {
    const date = typeof payload?.date === 'string' && payload.date !== ''
      ? payload.date
      : dateKey(simMs, settings.timezone)
    const at = now()
    lastWrapNotification = { date, at }
    if (autoAdvance.wait?.forDate === date) autoAdvance.wait.wrappedAt = at
  }

  /**
   * Check the wait once and advance when everybody is idle.
   *
   * Runs before moving simulated time on each tick. It checks (1) the timeout,
   * (2) the poll interval, and (3) the occupancy probe, in that order. A wait
   * that has already timed out advances with `reason: 'timeout'` and a warning
   * instead of blocking the company forever.
   *
   * @returns {void}
   */
  function checkAutoAdvance() {
    if (!settings.autoAdvanceDay) return
    const wait = autoAdvance.wait
    if (wait === null || !running || paused || autoAdvance.advancing) return
    // Time may legitimately cross midnight while waiting for a slow role; the
    // landing instant was captured when the wait started, so a different
    // current date is not a reason to cancel. Manual time moves cancel the
    // wait explicitly.
    const real = now()
    const elapsed = Math.max(0, real - wait.startedAt)

    if (elapsed >= settings.maxWaitMs) {
      const probe = readOccupancy()
      if (!probe.busy) {
        performAutoAdvance({ reason: 'auto', timedOut: false, waitedMs: elapsed, probe })
        return
      }
      logger.warn?.(
        `[agent-software-clock] 等待全员空闲超时（${elapsed}ms ≥ maxWaitMs=${settings.maxWaitMs}ms）；`
        + `仍在忙碌：${[...probe.working, ...probe.resting].join(', ') || '未知'}。按当前状态强制跳到下一天。`,
      )
      performAutoAdvance({ reason: 'timeout', timedOut: true, waitedMs: elapsed, probe })
      return
    }

    const wrappedDue = wait.wrappedAt !== undefined
      && (wait.lastCheckAt === undefined || wait.lastCheckAt < wait.wrappedAt)
    if (!wrappedDue && wait.lastCheckAt !== undefined && real - wait.lastCheckAt < settings.idlePollMs) return
    wait.lastCheckAt = real
    const probe = readOccupancy()
    if (probe.busy) return
    performAutoAdvance({ reason: 'auto', timedOut: false, waitedMs: elapsed, probe })
  }

  /**
   * Consume the wait and run the calendar jump.
   *
   * @param {{ reason: 'auto' | 'timeout', timedOut: boolean, waitedMs: number, probe: object }} input advance input
   * @returns {boolean} whether the jump succeeded
   */
  function performAutoAdvance({ reason, timedOut, waitedMs, probe }) {
    const wait = autoAdvance.wait
    if (wait === null || autoAdvance.advancing) return false
    autoAdvance.wait = null
    autoAdvance.advancing = true
    try {
      const summary = jumpToNextDay({
        reason,
        timedOut,
        waitedMs,
        targetMs: wait.targetMs,
        fromDate: wait.forDate,
        fromDayIndex: wait.fromDayIndex,
      })
      autoAdvance.completedDates.add(wait.forDate)
      logger.info?.(
        `[agent-software-clock] 自动跳到下一天：${summary.from} → ${summary.to}（第 ${summary.dayIndex} 天，`
        + `reason=${reason}${timedOut ? '，超时强制' : ''}，等待 ${Math.round(waitedMs / 1000)}s`
        + `${probe?.working?.length > 0 ? `，仍未空闲 ${probe.working.join(',')}` : ''}）。`,
      )
      return true
    } catch (error) {
      logger.error?.(`[agent-software-clock] 自动跳天失败：${messageOf(error)}`, error)
      return false
    } finally {
      autoAdvance.advancing = false
    }
  }

  /**
   * Move to the next calendar day's shift start and emit the calendar events.
   *
   * Event order is `shift-end` (only when the jump starts inside a shift, so
   * roles still get their day-end wrap), `day-advance`, `day-change`, `hour`,
   * `shift-start`. The automatic path starts after `shift-end` was already
   * emitted, so it produces `day-advance → day-change → hour → shift-start`.
   *
   * @param {{ reason: string, timedOut?: boolean, waitedMs?: number, targetMs?: number,
   *   fromDate?: string, fromDayIndex?: number }} input jump input
   * @returns {object} advance summary
   */
  function jumpToNextDay({ reason, timedOut = false, waitedMs = 0, targetMs, fromDate, fromDayIndex }) {
    const beforeMs = simMs
    const currentDate = dateKey(beforeMs, settings.timezone)
    const beforeTime = timeKey(beforeMs, settings.timezone)
    const beforeParts = zonedParts(beforeMs, settings.timezone)
    const beforeInShift = isInShift(beforeMs, window)
    // The automatic path supplies the landing instant computed at shift-end:
    // waiting across midnight must not shift the target a whole day forward.
    // If that instant already passed, land on the next future start instead of
    // moving backwards.
    const landingMs = Number.isFinite(targetMs) && targetMs > beforeMs
      ? targetMs
      : nextDayShiftStart(beforeMs, window)
    if (!Number.isFinite(landingMs) || landingMs <= beforeMs) {
      throw new AgentSoftwareError('E_CLOCK', `无法计算下一天 ${settings.startHour}:00 的目标时间（当前 ${new Date(beforeMs).toISOString()}）。`)
    }
    const targetDate = dateKey(landingMs, settings.timezone)
    const targetTime = timeKey(landingMs, settings.timezone)
    const targetParts = zonedParts(landingMs, settings.timezone)
    const advanceFromDate = typeof fromDate === 'string' && fromDate !== '' ? fromDate : currentDate

    if (beforeInShift) {
      const endAt = nextShiftEnd(beforeMs, window)
      emit('shift-end', { from: beforeTime, to: timeKey(endAt, settings.timezone), reason, manual: reason !== 'auto' })
    }

    simMs = landingMs
    const summary = {
      from: advanceFromDate,
      to: targetDate,
      at: new Date(landingMs).toISOString(),
      dayIndex: dayIndexAt(landingMs),
      fromDayIndex: Number.isInteger(fromDayIndex) ? fromDayIndex : dayIndexAt(beforeMs),
      reason,
      waitedMs: Number.isFinite(waitedMs) ? waitedMs : null,
      timedOut: timedOut === true,
    }
    emit('day-advance', { ...summary, fromTime: beforeTime, toTime: targetTime })
    if (targetDate !== currentDate) emit('day-change', { from: currentDate, to: targetDate })
    const hourDelta = dayDiff(currentDate, targetDate) * 24 + (targetParts.hour - beforeParts.hour)
    if (targetParts.hour !== beforeParts.hour) {
      emit('hour', { hour: targetParts.hour, crossedHours: Math.abs(hourDelta) })
    }
    emit('shift-start', { from: beforeTime, to: targetTime })
    fireDueTimers()
    autoAdvance.last = { ...summary }
    persistState(true)
    return summary
  }

  /**
   * Cancel a pending automatic day advance (manual time move, pause, stop).
   *
   * @returns {void}
   */
  function cancelAutoAdvance() {
    if (autoAdvance.wait === null) return
    autoAdvance.wait = null
    persistState(true)
  }

  /**
   * Predicted next automatic advance, for the panel.
   *
   * @returns {object | null} `{ at, date, dayIndex, reason }` or null when disabled/not running
   */
  function computeNextAdvance() {
    if (!settings.autoAdvanceDay) return null
    if (autoAdvance.wait !== null) {
      const target = autoAdvance.wait.targetMs > simMs
        ? autoAdvance.wait.targetMs
        : nextDayShiftStart(simMs, window)
      return {
        at: new Date(target).toISOString(),
        date: dateKey(target, settings.timezone),
        dayIndex: dayIndexAt(target),
        reason: 'waiting-for-idle',
      }
    }
    if (!running || paused) return null
    const target = nextDayShiftStart(nextShiftEnd(simMs, window), window)
    return {
      at: new Date(target).toISOString(),
      date: dateKey(target, settings.timezone),
      dayIndex: dayIndexAt(target),
      reason: 'after-shift-end',
    }
  }

  // --- movement / internals ------------------------------------------------

  /**
   * Move simulated time and detect boundaries.
   *
   * Only one event per boundary kind is emitted per jump; a multi-hour skip
   * records a single `hour` event with the final hour instead of flooding the
   * timeline. Crossing `endHour` also arms the automatic day advance.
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
    let boundary = false

    if (moveOptions.emitEvents !== false) {
      if (afterDate !== beforeDate) {
        emit('day-change', { from: beforeDate, to: afterDate })
        boundary = true
      }
      const hourDelta = dayDiff(beforeDate, afterDate) * 24 + (after.hour - beforeHour)
      if (after.hour !== beforeHour) {
        emit('hour', { hour: after.hour, crossedHours: Math.abs(hourDelta) })
        boundary = true
      }
      if (afterInShift !== beforeInShift) {
        const event = afterInShift ? 'shift-start' : 'shift-end'
        emit(event, { from: timeKey(beforeMs, settings.timezone), to: timeKey(simMs, settings.timezone) })
        boundary = true
        if (event === 'shift-end') armAutoAdvance()
      }
    }
    fireDueTimers()
    persistState(boundary)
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
     * Current simulated date/time plus the virtual calendar fields.
     *
     * @returns {{
     *   date: string, time: string, iso: string, dayIndex: number,
     *   phase: 'before_work' | 'working' | 'after_work' | 'off',
     *   paused: boolean, running: boolean, nextShiftStart: string, nextShiftEnd: string,
     * }} snapshot
     */
    now() {
      return {
        date: dateKey(simMs, settings.timezone),
        time: timeKey(simMs, settings.timezone),
        iso: new Date(simMs).toISOString(),
        dayIndex: dayIndexAt(simMs),
        phase: phaseOf(simMs),
        paused: paused === true,
        running: running === true,
        nextShiftStart: new Date(nextShiftStart(simMs, window)).toISOString(),
        nextShiftEnd: new Date(nextShiftEnd(simMs, window)).toISOString(),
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
      // Starting changes `running`/`phase`, so the on-disk snapshot must follow
      // immediately: a summary read right after boot would otherwise show the
      // pre-start value (including the legacy-upgrade write).
      persistState(true)
    },

    /**
     * Freeze simulated time without leaving the shift concept; `now().phase`
     * becomes `paused` while paused. Pausing also cancels a pending automatic
     * day advance (a paused company must not move its calendar).
     *
     * @returns {void}
     */
    pause() {
      if (!running || paused) return
      paused = true
      cancelAutoAdvance()
      stopInterval()
      lastRealMs = undefined
      persistState(true)
    },

    /**
     * Resume a paused clock. A day advance cancelled by `pause()` is not
     * re-armed: only a new `shift-end` starts a new wait.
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
      persistState(true)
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
      cancelAutoAdvance()
      stopInterval()
      persistState(true)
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
      cancelAutoAdvance()
      moveTo(target)
      return service.now()
    },

    /**
     * Jump to the next shift end (P1 manual skip).
     *
     * @returns {object} the new `now()` snapshot
     */
    skipToShiftEnd() {
      cancelAutoAdvance()
      moveTo(nextShiftEnd(simMs, window))
      return service.now()
    },

    /**
     * Jump to the next shift start, crossing a day when needed.
     *
     * @returns {object} the new `now()` snapshot
     */
    skipToNextShift() {
      cancelAutoAdvance()
      moveTo(nextShiftStart(simMs, window))
      return service.now()
    },

    /**
     * Force the calendar to the next day's `startHour:00` (manual override).
     *
     * Works while waiting for idle roles and while paused. If called during a
     * shift it first emits `shift-end` so roles still get their daily wrap.
     *
     * @returns {object} the new `now()` snapshot
     */
    advanceToNextDay() {
      if (autoAdvance.advancing) return service.now()
      cancelAutoAdvance()
      autoAdvance.advancing = true
      try {
        const summary = jumpToNextDay({ reason: 'manual', timedOut: false, waitedMs: 0 })
        autoAdvance.completedDates.add(summary.from)
      } catch (error) {
        logger.error?.(`[agent-software-clock] 手动跳天下班失败：${messageOf(error)}`, error)
        throw error instanceof AgentSoftwareError
          ? error
          : new AgentSoftwareError('E_CLOCK', `手动跳到下一天失败：${messageOf(error)}`, { cause: error })
      } finally {
        autoAdvance.advancing = false
      }
      return service.now()
    },

    /**
     * Register the occupancy probe used by the automatic day advance.
     *
     * @param {(() => boolean | { busy?: boolean, working?: string[], resting?: string[], total?: number }) | undefined} probe probe
     * @returns {() => void} disposer
     */
    setOccupancyProbe,

    /**
     * Notify the clock that roles finished their `shift-end` wrap.
     *
     * @param {{ date?: string }} [payload] wrap payload
     * @returns {void}
     */
    notifyShiftEndProcessed,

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
     * `day-change`, `day-advance`, `timer`.
     *
     * @param {string} event event name
     * @param {(payload: object) => void} handler callback
     * @returns {() => void} unsubscribe
     */
    on,

    /**
     * Advance simulated time by the real time elapsed since the last tick and
     * run the automatic day advance check. Called by the interval; exposed so
     * tests and hosts can drive it.
     *
     * The check runs *before* moving time: a `shift-end` emitted during this
     * tick therefore starts its wait immediately but advances on a later tick,
     * which gives roles a chance to settle and keeps the event order readable.
     *
     * @returns {void}
     */
    tick() {
      if (!running || paused) return
      const real = now()
      const delta = lastRealMs === undefined ? 0 : real - lastRealMs
      lastRealMs = real
      checkAutoAdvance()
      if (delta > 0) moveTo(simMs + delta)
    },

    /**
     * Panel/settings snapshot for the plugin page.
     *
     * @returns {object} current date, virtual day, auto-advance state, timers, and next boundaries
     */
    panel() {
      const snapshot = service.now()
      const wait = autoAdvance.wait
      return {
        now: snapshot,
        date: snapshot.date,
        time: snapshot.time,
        dayIndex: snapshot.dayIndex,
        running,
        paused,
        tickMs: settings.tickMs,
        startHour: settings.startHour,
        endHour: settings.endHour,
        timezone: settings.timezone,
        timers: [...timers.values()].map(timer => ({ id: timer.id, at: new Date(timer.atMs).toISOString() })),
        nextShiftStart: snapshot.nextShiftStart,
        nextShiftEnd: snapshot.nextShiftEnd,
        initializeAtShiftStart: settings.initializeAtShiftStart,
        autoAdvance: {
          enabled: settings.autoAdvanceDay,
          waiting: wait !== null,
          forDate: wait?.forDate ?? null,
          since: wait === null ? null : new Date(wait.startedAt).toISOString(),
          idlePollMs: settings.idlePollMs,
          maxWaitMs: settings.maxWaitMs,
          lastProbe: lastProbe === null ? null : { ...lastProbe },
          last: autoAdvance.last,
        },
        nextAdvance: computeNextAdvance(),
      }
    },

    /**
     * Stop the interval, persist the virtual instant, and drop subscribers
     * (plugin unload).
     *
     * @returns {void}
     */
    dispose() {
      service.stop()
      persistState(true)
      timers.clear()
      handlers.clear()
      occupancyProbe = undefined
    },
  }

  // A legacy `clock.json` (no `phase`) is upgraded once here, after the
  // auto-start decision, so the file on disk always carries the current phase.
  if (restored !== undefined && restored.legacy === true) persistState(true)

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
