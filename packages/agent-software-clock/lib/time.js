/**
 * time.js — time-zone aware wall-clock math without dependencies.
 *
 * The simulated clock works with an epoch millisecond value and derives the
 * local calendar fields in the configured IANA time zone with `Intl`. Shift
 * boundaries are wall-clock times ("08:00"), so converting them back to an
 * instant needs the inverse operation; this module implements that with the
 * standard two-pass offset correction.
 *
 * @module agent-software-clock/time
 */

/**
 * Read the wall-clock fields of one instant in a time zone.
 *
 * @param {number} epochMs instant
 * @param {string} timeZone IANA zone, e.g. `Asia/Shanghai`
 * @returns {{ year: number, month: number, day: number, hour: number, minute: number, second: number }} fields
 */
export function zonedParts(epochMs, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const fields = {}
  for (const part of formatter.formatToParts(new Date(epochMs))) {
    if (part.type !== 'literal') fields[part.type] = part.value
  }
  return {
    year: Number(fields.year),
    month: Number(fields.month),
    day: Number(fields.day),
    hour: Number(fields.hour),
    minute: Number(fields.minute),
    second: Number(fields.second),
  }
}

/**
 * `YYYY-MM-DD` for one instant in a zone.
 *
 * @param {number} epochMs instant
 * @param {string} timeZone IANA zone
 * @returns {string} date key
 */
export function dateKey(epochMs, timeZone) {
  const parts = zonedParts(epochMs, timeZone)
  const pad = value => String(value).padStart(2, '0')
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`
}

/**
 * `HH:mm` for one instant in a zone.
 *
 * @param {number} epochMs instant
 * @param {string} timeZone IANA zone
 * @returns {string} time key
 */
export function timeKey(epochMs, timeZone) {
  const parts = zonedParts(epochMs, timeZone)
  return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`
}

/**
 * Offset (wall clock minus UTC) in milliseconds at one instant.
 *
 * @param {number} epochMs instant
 * @param {string} timeZone IANA zone
 * @returns {number} offset in milliseconds
 */
function offsetAt(epochMs, timeZone) {
  const parts = zonedParts(epochMs, timeZone)
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - epochMs
}

/**
 * Convert wall-clock fields in a zone to an instant.
 *
 * @param {{ year: number, month: number, day: number, hour: number, minute: number, second?: number }} fields wall clock
 * @param {string} timeZone IANA zone
 * @returns {number} epoch milliseconds
 */
export function zonedToUtc(fields, timeZone) {
  const guess = Date.UTC(
    fields.year,
    fields.month - 1,
    fields.day,
    fields.hour,
    fields.minute,
    fields.second ?? 0,
  )
  const first = offsetAt(guess, timeZone)
  let result = guess - first
  const second = offsetAt(result, timeZone)
  if (second !== first) result = guess - second
  return result
}

/**
 * Shift one calendar day, preserving the wall clock time.
 *
 * @param {{ year: number, month: number, day: number, hour: number, minute: number, second?: number }} fields wall clock
 * @param {number} days day delta
 * @returns {{ year: number, month: number, day: number, hour: number, minute: number, second?: number }} shifted fields
 */
export function addDays(fields, days) {
  const shifted = new Date(Date.UTC(fields.year, fields.month - 1, fields.day + days, fields.hour, fields.minute, fields.second ?? 0))
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
  }
}

/**
 * Whether one instant is inside the shift window.
 *
 * @param {number} epochMs instant
 * @param {{ startHour: number, endHour: number, timeZone: string }} window shift window
 * @returns {boolean} true inside `[startHour, endHour)`
 */
export function isInShift(epochMs, window) {
  const parts = zonedParts(epochMs, window.timeZone)
  const minutes = parts.hour * 60 + parts.minute
  return minutes >= window.startHour * 60 && minutes < window.endHour * 60
}

/**
 * The next shift end strictly after an instant.
 *
 * @param {number} epochMs instant
 * @param {{ startHour: number, endHour: number, timeZone: string }} window shift window
 * @returns {number} epoch milliseconds of the next `endHour:00`
 */
export function nextShiftEnd(epochMs, window) {
  const parts = zonedParts(epochMs, window.timeZone)
  const today = { ...parts, hour: window.endHour, minute: 0, second: 0 }
  let candidate = zonedToUtc(today, window.timeZone)
  if (candidate <= epochMs) candidate = zonedToUtc(addDays(today, 1), window.timeZone)
  return candidate
}

/**
 * The next shift start strictly after an instant.
 *
 * @param {number} epochMs instant
 * @param {{ startHour: number, endHour: number, timeZone: string }} window shift window
 * @returns {number} epoch milliseconds of the next `startHour:00`
 */
export function nextShiftStart(epochMs, window) {
  const parts = zonedParts(epochMs, window.timeZone)
  const today = { ...parts, hour: window.startHour, minute: 0, second: 0 }
  let candidate = zonedToUtc(today, window.timeZone)
  if (candidate <= epochMs) candidate = zonedToUtc(addDays(today, 1), window.timeZone)
  return candidate
}

/**
 * The start of *this* calendar day's shift, in the configured zone.
 *
 * Used for first-run initialization: a company that starts after hours still
 * opens at today's `startHour`, not at the host's current wall-clock time.
 *
 * @param {number} epochMs instant
 * @param {{ startHour: number, endHour: number, timeZone: string }} window shift window
 * @returns {number} epoch milliseconds of today's `startHour:00`
 */
export function dayShiftStart(epochMs, window) {
  const parts = zonedParts(epochMs, window.timeZone)
  return zonedToUtc({ ...parts, hour: window.startHour, minute: 0, second: 0 }, window.timeZone)
}

/**
 * The start of the *next* calendar day's shift, in the configured zone.
 *
 * Unlike `nextShiftStart`, this never returns today's start: it always moves
 * to tomorrow and then applies `startHour`. That is the target of the
 * automatic day advance (`18:00 → next day 08:00`), while `nextShiftStart` is
 * the manual "jump to the next shift boundary" primitive.
 *
 * @param {number} epochMs instant
 * @param {{ startHour: number, endHour: number, timeZone: string }} window shift window
 * @returns {number} epoch milliseconds of tomorrow's `startHour:00`
 */
export function nextDayShiftStart(epochMs, window) {
  const parts = zonedParts(epochMs, window.timeZone)
  const tomorrow = addDays({ ...parts, hour: window.startHour, minute: 0, second: 0 }, 1)
  return zonedToUtc(tomorrow, window.timeZone)
}

/**
 * Difference in whole calendar days between two date keys.
 *
 * @param {string} from `YYYY-MM-DD`
 * @param {string} to `YYYY-MM-DD`
 * @returns {number} `to - from` in days
 */
export function dayDiff(from, to) {
  const parse = key => {
    const [year, month, day] = key.split('-').map(Number)
    return Date.UTC(year, month - 1, day)
  }
  return Math.round((parse(to) - parse(from)) / 86_400_000)
}

/**
 * Resolve the effective time zone (empty means the host's zone).
 *
 * @param {string} configured configured IANA zone or empty
 * @returns {string} IANA zone
 * @throws {RangeError} when the zone is unknown
 */
export function resolveTimeZone(configured) {
  if (typeof configured === 'string' && configured.trim() !== '') {
    // Validate eagerly: an unknown zone must fail at apply, not on the first tick.
    new Intl.DateTimeFormat('en-US', { timeZone: configured.trim() })
    return configured.trim()
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}
