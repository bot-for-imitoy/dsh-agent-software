/**
 * time.test.mjs — time-zone math used by the shift window.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addDays, dateKey, dayDiff, dayShiftStart, isInShift, nextDayShiftStart, nextShiftEnd, nextShiftStart, timeKey,
  zonedParts, zonedToUtc,
} from '../lib/time.js'

const SHANGHAI = { startHour: 8, endHour: 18, timeZone: 'Asia/Shanghai' }

test('zoned parts and keys for a known instant', () => {
  const instant = Date.UTC(2026, 0, 5, 1, 30) // 09:30 in Shanghai
  assert.deepEqual(zonedParts(instant, 'Asia/Shanghai'), {
    year: 2026, month: 1, day: 5, hour: 9, minute: 30, second: 0,
  })
  assert.equal(dateKey(instant, 'Asia/Shanghai'), '2026-01-05')
  assert.equal(timeKey(instant, 'Asia/Shanghai'), '09:30')
})

test('zonedToUtc inverts wall-clock fields across a DST zone', () => {
  const local = { year: 2026, month: 7, day: 1, hour: 8, minute: 0 }
  const instant = zonedToUtc(local, 'Europe/Berlin')
  const parts = zonedParts(instant, 'Europe/Berlin')
  assert.equal(parts.hour, 8)
  assert.equal(parts.minute, 0)
  assert.equal(parts.day, 1)
})

test('shift membership is [start, end)', () => {
  assert.equal(isInShift(Date.UTC(2026, 0, 5, 0, 0), SHANGHAI), true, '08:00 is inside')
  assert.equal(isInShift(Date.UTC(2026, 0, 5, 9, 59), SHANGHAI), true, '17:59 is inside')
  assert.equal(isInShift(Date.UTC(2026, 0, 5, 10, 0), SHANGHAI), false, '18:00 is outside')
  assert.equal(isInShift(Date.UTC(2026, 0, 4, 23, 59), SHANGHAI), false, '07:59 is outside')
})

test('next shift boundaries are strictly in the future', () => {
  const beforeStart = zonedToUtc({ year: 2026, month: 1, day: 5, hour: 7, minute: 0 }, 'Asia/Shanghai')
  assert.equal(nextShiftStart(beforeStart, SHANGHAI), zonedToUtc({ year: 2026, month: 1, day: 5, hour: 8, minute: 0 }, 'Asia/Shanghai'))
  assert.equal(nextShiftEnd(beforeStart, SHANGHAI), zonedToUtc({ year: 2026, month: 1, day: 5, hour: 18, minute: 0 }, 'Asia/Shanghai'))

  const inside = zonedToUtc({ year: 2026, month: 1, day: 5, hour: 10, minute: 0 }, 'Asia/Shanghai')
  assert.equal(nextShiftStart(inside, SHANGHAI), zonedToUtc({ year: 2026, month: 1, day: 6, hour: 8, minute: 0 }, 'Asia/Shanghai'))
  assert.equal(nextShiftEnd(inside, SHANGHAI), zonedToUtc({ year: 2026, month: 1, day: 5, hour: 18, minute: 0 }, 'Asia/Shanghai'))

  const afterEnd = zonedToUtc({ year: 2026, month: 1, day: 5, hour: 19, minute: 0 }, 'Asia/Shanghai')
  assert.equal(nextShiftEnd(afterEnd, SHANGHAI), zonedToUtc({ year: 2026, month: 1, day: 6, hour: 18, minute: 0 }, 'Asia/Shanghai'))
  assert.equal(nextShiftStart(afterEnd, SHANGHAI), zonedToUtc({ year: 2026, month: 1, day: 6, hour: 8, minute: 0 }, 'Asia/Shanghai'))
})

test('dayShiftStart returns today at startHour, even when that instant is past', () => {
  const afterEnd = zonedToUtc({ year: 2026, month: 1, day: 5, hour: 20, minute: 30 }, 'Asia/Shanghai')
  assert.equal(dayShiftStart(afterEnd, SHANGHAI), zonedToUtc({ year: 2026, month: 1, day: 5, hour: 8, minute: 0 }, 'Asia/Shanghai'))

  const beforeStart = zonedToUtc({ year: 2026, month: 1, day: 5, hour: 6, minute: 0 }, 'Asia/Shanghai')
  assert.equal(dayShiftStart(beforeStart, SHANGHAI), zonedToUtc({ year: 2026, month: 1, day: 5, hour: 8, minute: 0 }, 'Asia/Shanghai'))

  const utc = { startHour: 8, endHour: 18, timeZone: 'UTC' }
  assert.equal(dayShiftStart(Date.UTC(2026, 0, 5, 23, 0), utc), Date.UTC(2026, 0, 5, 8, 0))
})

test('nextDayShiftStart always targets tomorrow at startHour', () => {
  const beforeStart = zonedToUtc({ year: 2026, month: 1, day: 5, hour: 7, minute: 0 }, 'Asia/Shanghai')
  assert.equal(nextDayShiftStart(beforeStart, SHANGHAI), zonedToUtc({ year: 2026, month: 1, day: 6, hour: 8, minute: 0 }, 'Asia/Shanghai'))

  const afterEnd = zonedToUtc({ year: 2026, month: 1, day: 5, hour: 18, minute: 0 }, 'Asia/Shanghai')
  assert.equal(nextDayShiftStart(afterEnd, SHANGHAI), zonedToUtc({ year: 2026, month: 1, day: 6, hour: 8, minute: 0 }, 'Asia/Shanghai'))

  const monthEnd = zonedToUtc({ year: 2026, month: 1, day: 31, hour: 12, minute: 0 }, 'UTC')
  assert.equal(nextDayShiftStart(monthEnd, { startHour: 8, endHour: 18, timeZone: 'UTC' }), Date.UTC(2026, 1, 1, 8, 0))
})

test('endHour 24 means midnight of the next calendar day', () => {
  const window = { startHour: 8, endHour: 24, timeZone: 'UTC' }
  const instant = Date.UTC(2026, 0, 5, 10, 0)
  assert.equal(nextShiftEnd(instant, window), Date.UTC(2026, 0, 6, 0, 0))
  assert.equal(nextShiftStart(instant, window), Date.UTC(2026, 0, 6, 8, 0))
})

test('addDays and dayDiff cross month and year boundaries', () => {
  assert.deepEqual(addDays({ year: 2026, month: 12, day: 31, hour: 8, minute: 0 }, 1), {
    year: 2027, month: 1, day: 1, hour: 8, minute: 0, second: 0,
  })
  assert.equal(dayDiff('2026-01-05', '2026-01-06'), 1)
  assert.equal(dayDiff('2026-01-05', '2026-01-05'), 0)
  assert.equal(dayDiff('2026-01-05', '2026-01-04'), -1)
})
