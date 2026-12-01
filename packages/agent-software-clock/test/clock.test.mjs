/**
 * clock.test.mjs — the simulated clock engine: 1:1 advancement, phase,
 * boundary events, manual skips, pause/resume, timers, and timeline replay.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createClock } from '../lib/clock.js'
import { fakeIntervals, fakeNow, fakeStore } from './helpers.mjs'

const SETTINGS = {
  tickMs: 1000,
  startHour: 8,
  endHour: 18,
  timezone: 'UTC',
  autoStart: false,
  initializeAtShiftStart: false,
}

/**
 * Create a clock with a controllable real-time source.
 *
 * @param {number} startMs initial real/simulated instant
 * @param {object} [settings] settings overrides
 * @returns {{ clock: object, store: object, time: object, intervals: object }} fixture
 */
function fixture(startMs, settings = {}) {
  const store = fakeStore()
  const time = fakeNow(startMs)
  const intervals = fakeIntervals()
  const clock = createClock({
    settings: { ...SETTINGS, ...settings },
    store,
    now: time.now,
    setIntervalFn: intervals.setIntervalFn,
    clearIntervalFn: intervals.clearIntervalFn,
    logger: { info() {}, warn() {}, error() {} },
  })
  return { clock, store, time, intervals }
}

/**
 * All persisted events across files.
 *
 * @param {object} store fake store
 * @returns {object[]} events
 */
function eventsOf(store) {
  return [...store.files.keys()].filter(file => file.startsWith('events/')).sort().flatMap(file => store.readJsonl(file))
}

test('time advances 1:1 and the phase follows the shift window', () => {
  const start = Date.UTC(2026, 0, 5, 7, 0)
  const { clock, time } = fixture(start)
  assert.equal(clock.now().phase, 'off', 'not started yet')
  clock.start()
  assert.equal(clock.now().phase, 'before_work', 'started but before startHour')
  assert.equal(clock.now().paused, false)
  assert.equal(clock.now().running, true)
  assert.equal(clock.now().time, '07:00')
  assert.equal(clock.now().dayIndex, 1)

  time.advance(2 * 60_000)
  clock.tick()
  assert.equal(clock.now().time, '07:02')
  assert.equal(clock.now().phase, 'before_work')

  time.advance(59 * 60_000)
  clock.tick()
  assert.equal(clock.now().time, '08:01')
  assert.equal(clock.now().phase, 'working')
  assert.equal(clock.now().date, '2026-01-05')
  assert.match(clock.now().iso, /^2026-01-05T08:01:00\.000Z$/)
})

test('start emits nothing, then shift-start/hour, shift-end, and day-change', () => {
  const start = Date.UTC(2026, 0, 5, 7, 59)
  const { clock, store, time } = fixture(start)
  clock.start()
  assert.deepEqual(eventsOf(store), [])

  time.advance(2 * 60_000)
  clock.tick()
  let events = eventsOf(store)
  assert.deepEqual(events.map(event => event.event).sort(), ['hour', 'shift-start'])
  assert.equal(events.find(event => event.event === 'shift-start').time, '08:01')

  time.advance(10 * 3600_000)
  clock.tick() // 18:01
  events = eventsOf(store)
  assert.ok(events.some(event => event.event === 'shift-end'))
  assert.equal(clock.now().phase, 'after_work', '18:01 is after work, not a stopped clock')

  time.advance(6 * 3600_000)
  clock.tick() // next day 00:01
  events = eventsOf(store)
  assert.ok(events.some(event => event.event === 'day-change'))
  assert.equal(clock.now().date, '2026-01-06')
  assert.equal(clock.now().dayIndex, 2)
  assert.ok(store.files.has('events/2026-01-05.jsonl'))
  assert.ok(store.files.has('events/2026-01-06.jsonl'))
})

test('a multi-hour jump emits one hour event with crossedHours', () => {
  const { clock, store, time } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  time.advance(5 * 3600_000)
  clock.tick()
  const hours = eventsOf(store).filter(event => event.event === 'hour')
  assert.equal(hours.length, 1)
  assert.equal(hours[0].hour, 14)
  assert.equal(hours[0].crossedHours, 5)
})

test('pause freezes simulated time and resume continues from there', () => {
  const { clock, time } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  clock.pause()
  assert.equal(clock.now().phase, 'off', 'a paused clock reports off…')
  assert.equal(clock.now().paused, true, '…and says so separately')
  time.advance(3600_000)
  clock.tick()
  assert.equal(clock.now().time, '09:00', 'paused time must not advance')
  clock.resume()
  time.advance(60_000)
  clock.tick()
  assert.equal(clock.now().time, '09:01')
  assert.equal(clock.now().phase, 'working')
})

test('stop freezes time and reports off', () => {
  const { clock, time } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  clock.stop()
  time.advance(600_000)
  clock.tick()
  assert.equal(clock.now().time, '09:00')
  assert.equal(clock.now().phase, 'off')
})

test('skipToShiftEnd and skipToNextShift move simulated time directly', () => {
  const { clock, store } = fixture(Date.UTC(2026, 0, 5, 10, 0))
  clock.start()

  const atEnd = clock.skipToShiftEnd()
  assert.equal(atEnd.time, '18:00')
  assert.equal(atEnd.date, '2026-01-05')
  assert.equal(atEnd.phase, 'after_work', 'shift end is after_work, not a stopped clock')
  assert.equal(clock.panel().nextShiftEnd, '2026-01-06T18:00:00.000Z')
  assert.ok(eventsOf(store).some(event => event.event === 'shift-end' && event.time === '18:00'))

  const atStart = clock.skipToNextShift()
  assert.equal(atStart.time, '08:00')
  assert.equal(atStart.date, '2026-01-06')
  assert.equal(atStart.phase, 'working')
  const events = eventsOf(store)
  assert.ok(events.some(event => event.event === 'day-change'))
  assert.ok(events.some(event => event.event === 'shift-start' && event.time === '08:00'))
})

test('skipToShiftEnd before the shift goes to the end of the coming shift', () => {
  const { clock } = fixture(Date.UTC(2026, 0, 5, 6, 0))
  clock.start()
  assert.equal(clock.skipToShiftEnd().time, '18:00')
  assert.equal(clock.now().date, '2026-01-05')
})

test('the shift window honours a non-UTC time zone', () => {
  const { clock } = fixture(Date.UTC(2026, 0, 5, 1, 0), { timezone: 'Asia/Shanghai' })
  clock.start()
  assert.equal(clock.now().time, '09:00')
  assert.equal(clock.now().phase, 'working')
  assert.equal(clock.skipToShiftEnd().time, '18:00')
  assert.equal(clock.now().iso, '2026-01-05T10:00:00.000Z')
})

test('setTime validates input and emits boundary events', () => {
  const { clock, store } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  assert.throws(() => clock.setTime('not a time'), error => error.code === 'E_CLOCK')
  const snapshot = clock.setTime('2026-01-05T18:30:00.000Z')
  assert.equal(snapshot.time, '18:30')
  assert.ok(eventsOf(store).some(event => event.event === 'shift-end'))
})

test('scheduleTimer fires on simulated time and can be cancelled', () => {
  const { clock, store, time } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  const fired = []
  const id = clock.scheduleTimer('2026-01-05T09:30:00.000Z', () => fired.push('a'))
  const cancelled = clock.scheduleTimer('2026-01-05T09:45:00.000Z', () => fired.push('b'))
  assert.equal(clock.cancelTimer(cancelled), true)
  assert.equal(clock.cancelTimer(cancelled), false)

  time.advance(31 * 60_000)
  clock.tick()
  assert.deepEqual(fired, ['a'])
  assert.equal(clock.panel().timers.length, 0)
  assert.ok(eventsOf(store).some(event => event.event === 'timer' && event.id === id))
})

test('an already-due timer fires on a microtask', async () => {
  const { clock } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  const fired = []
  clock.scheduleTimer('2026-01-05T08:00:00.000Z', () => fired.push('past'))
  assert.deepEqual(fired, [])
  await Promise.resolve()
  assert.deepEqual(fired, ['past'])
})

test('a throwing timer callback does not break the tick', () => {
  const { clock, time } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  clock.scheduleTimer('2026-01-05T09:01:00.000Z', () => { throw new Error('boom') })
  time.advance(120_000)
  assert.doesNotThrow(() => clock.tick())
  assert.equal(clock.now().time, '09:02')
})

test('timeline replays persisted events with date bounds and a limit', () => {
  const { clock, store } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  clock.skipToShiftEnd()
  clock.skipToNextShift()
  clock.skipToShiftEnd()

  const all = clock.timeline()
  assert.ok(all.length >= 5)
  assert.ok(all.every(event => typeof event.event === 'string'))
  assert.ok(all.some(event => event.date === '2026-01-06'))

  const dayOne = clock.timeline({ from: '2026-01-05', to: '2026-01-05' })
  assert.ok(dayOne.length > 0)
  assert.ok(dayOne.every(event => event.date === '2026-01-05'))
  assert.equal(dayOne.some(event => event.date === '2026-01-06'), false)

  const limited = clock.timeline({ limit: 2 })
  assert.equal(limited.length, 2)
  assert.deepEqual(limited, all.slice(-2))

  assert.throws(() => clock.timeline({ from: 'yesterday' }), error => error.code === 'E_CLOCK')
  assert.ok(store.files.size >= 2)
})

test('timeline without a store fails with a clear error', () => {
  const time = fakeNow(Date.UTC(2026, 0, 5, 9, 0))
  const clock = createClock({
    settings: SETTINGS,
    store: undefined,
    now: time.now,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    logger: { info() {}, warn() {}, error() {} },
  })
  assert.throws(() => clock.timeline(), error => error.code === 'E_CLOCK' && /agentSoftwareStore/.test(error.message))
})

test('the service starts and stops its interval', () => {
  const { clock, intervals } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  assert.equal(intervals.active(), 0)
  clock.start()
  assert.equal(intervals.active(), 1)
  clock.pause()
  assert.equal(intervals.active(), 0)
  clock.resume()
  assert.equal(intervals.active(), 1)
  clock.dispose()
  assert.equal(intervals.active(), 0)
})
