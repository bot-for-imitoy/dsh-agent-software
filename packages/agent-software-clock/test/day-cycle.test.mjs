/**
 * day-cycle.test.mjs — the virtual calendar: `now()` fields, the automatic
 * `18:00 → next day 08:00` jump, waiting/timeout/pause/manual overrides, event
 * ordering, idempotency, and persistence across a restart.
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
  autoAdvanceDay: true,
  idlePollMs: 1000,
  maxWaitMs: 5000,
}

/**
 * Build a clock with a controllable real-time source and a captured logger.
 *
 * @param {number} startMs initial real/simulated instant
 * @param {object} [settings] settings overrides
 * @param {object} [store] shared fake store (restart tests)
 * @returns {object} fixture
 */
function fixture(startMs, settings = {}, store = fakeStore()) {
  const time = fakeNow(startMs)
  const intervals = fakeIntervals()
  const logs = []
  const clock = createClock({
    settings: { ...SETTINGS, ...settings },
    store,
    now: time.now,
    setIntervalFn: intervals.setIntervalFn,
    clearIntervalFn: intervals.clearIntervalFn,
    logger: {
      info: message => logs.push({ level: 'info', message }),
      warn: (message, error) => logs.push({ level: 'warn', message, error }),
      error: (message, error) => logs.push({ level: 'error', message, error }),
    },
  })
  return { clock, store, time, intervals, logs }
}

/**
 * Every persisted event across files, in write order.
 *
 * @param {object} store fake store
 * @returns {object[]} events
 */
function eventsOf(store) {
  return [...store.files.keys()].filter(file => file.startsWith('events/')).sort()
    .flatMap(file => store.readJsonl(file))
}

/** @param {object[]} events events @param {string} name event name @returns {number} index */
function indexOf(events, name) {
  return events.findIndex(event => event.event === name)
}

test('now() exposes the virtual date, day index, and next shift boundaries', () => {
  const { clock } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  const now = clock.now()
  assert.equal(now.date, '2026-01-05')
  assert.equal(now.time, '09:00')
  assert.equal(now.dayIndex, 1)
  assert.equal(now.phase, 'working')
  assert.equal(now.nextShiftStart, '2026-01-06T08:00:00.000Z')
  assert.equal(now.nextShiftEnd, '2026-01-05T18:00:00.000Z')

  const panel = clock.panel()
  assert.equal(panel.date, '2026-01-05')
  assert.equal(panel.dayIndex, 1)
  assert.equal(panel.autoAdvance.enabled, true)
  assert.equal(panel.autoAdvance.waiting, false)
  assert.equal(panel.nextAdvance.date, '2026-01-06')
  assert.equal(panel.nextAdvance.at, '2026-01-06T08:00:00.000Z')
  assert.equal(panel.nextAdvance.reason, 'after-shift-end')
})

test('shift-end with everybody idle jumps to the next day 08:00 and orders the events', () => {
  const { clock, store, time } = fixture(Date.UTC(2026, 0, 5, 17, 59))
  clock.start()

  time.advance(2 * 60_000)
  clock.tick() // 18:01: shift-end, then wait
  assert.equal(clock.now().date, '2026-01-05')
  assert.equal(clock.now().phase, 'after_work')
  assert.equal(clock.panel().autoAdvance.waiting, true)
  assert.equal(indexOf(eventsOf(store), 'day-advance'), -1, 'the jump must wait for a later tick')

  clock.tick() // first probe: everybody idle, so the calendar advances
  const now = clock.now()
  assert.equal(now.date, '2026-01-06')
  assert.equal(now.time, '08:00')
  assert.equal(now.dayIndex, 2)
  assert.equal(now.phase, 'working')
  assert.equal(clock.panel().autoAdvance.waiting, false)

  const events = eventsOf(store).filter(event => ['shift-end', 'day-advance', 'day-change', 'shift-start'].includes(event.event))
  assert.deepEqual(events.map(event => event.event), ['shift-end', 'day-advance', 'day-change', 'shift-start'])
  const advance = events.find(event => event.event === 'day-advance')
  assert.equal(advance.from, '2026-01-05')
  assert.equal(advance.to, '2026-01-06')
  assert.equal(advance.dayIndex, 2)
  assert.equal(advance.reason, 'auto')
  assert.equal(advance.timedOut, false)

  const before = eventsOf(store).length
  clock.tick()
  assert.equal(eventsOf(store).length, before, 'a second tick must not emit a duplicate day-advance')
  assert.equal(eventsOf(store).filter(event => event.event === 'day-advance').length, 1)
  assert.ok(clock.timeline().some(event => event.event === 'day-advance'), 'day-advance must land in the timeline')
})

test('a working role delays the jump until it leaves working', () => {
  const { clock, store, time } = fixture(Date.UTC(2026, 0, 5, 17, 59), { idlePollMs: 1000 })
  let busy = true
  clock.setOccupancyProbe(() => ({ busy, working: busy ? ['ada'] : [], resting: [], total: 1 }))
  clock.start()

  time.advance(2 * 60_000)
  clock.tick() // 18:01, arms the wait
  time.advance(1500)
  clock.tick() // busy: stay at 18:01:01
  assert.equal(clock.now().date, '2026-01-05')
  assert.equal(indexOf(eventsOf(store), 'day-advance'), -1)
  assert.equal(clock.panel().autoAdvance.waiting, true)
  assert.equal(clock.panel().autoAdvance.lastProbe.busy, true)
  assert.deepEqual(clock.panel().autoAdvance.lastProbe.working, ['ada'])

  busy = false
  time.advance(1000)
  clock.tick()
  assert.equal(clock.now().date, '2026-01-06')
  assert.equal(clock.now().time, '08:00')
  assert.equal(eventsOf(store).filter(event => event.event === 'day-advance').length, 1)
})

test('waiting across midnight still lands on the shift start after the shift-end day', () => {
  const { clock, store, time } = fixture(Date.UTC(2026, 0, 5, 17, 59), { maxWaitMs: 86_400_000 })
  let busy = true
  clock.setOccupancyProbe(() => ({ busy, working: busy ? ['ada'] : [], resting: [], total: 1 }))
  clock.start()

  time.advance(2 * 60_000)
  clock.tick() // 18:01, arm for 2026-01-05
  assert.equal(clock.panel().nextAdvance.at, '2026-01-06T08:00:00.000Z')

  time.advance(7 * 3600_000)
  clock.tick() // 01:01 on 2026-01-06, still busy
  assert.equal(clock.now().date, '2026-01-06')
  assert.equal(clock.now().phase, 'before_work', 'after midnight but before 08:00')
  assert.equal(indexOf(eventsOf(store), 'day-advance'), -1)

  busy = false
  time.advance(1000)
  clock.tick()
  assert.equal(clock.now().date, '2026-01-06')
  assert.equal(clock.now().time, '08:00')
  const advance = eventsOf(store).find(event => event.event === 'day-advance')
  assert.equal(advance.from, '2026-01-05', 'day-advance must name the shift-end day, not the post-midnight date')
  assert.equal(advance.to, '2026-01-06')
  assert.equal(eventsOf(store).filter(event => event.event === 'day-change').length, 1, 'crossing midnight emits day-change once')
})

test('a stuck role times out with a warning and the clock still advances', () => {
  const { clock, store, time, logs } = fixture(Date.UTC(2026, 0, 5, 17, 59), { maxWaitMs: 5000 })
  clock.setOccupancyProbe(() => ({ busy: true, working: ['ada'], resting: [], total: 1 }))
  clock.start()

  time.advance(2 * 60_000)
  clock.tick() // arm
  time.advance(6000)
  clock.tick() // timeout

  assert.ok(logs.some(entry => entry.level === 'warn' && /超时/.test(entry.message)))
  const advance = eventsOf(store).find(event => event.event === 'day-advance')
  assert.ok(advance, 'a timeout must still advance the calendar')
  assert.equal(advance.reason, 'timeout')
  assert.equal(advance.timedOut, true)
  assert.equal(clock.now().date, '2026-01-06')
  assert.equal(clock.panel().autoAdvance.waiting, false)
})

test('pause cancels the wait and a paused clock never advances', () => {
  const { clock, store, time } = fixture(Date.UTC(2026, 0, 5, 17, 59))
  clock.start()
  time.advance(2 * 60_000)
  clock.tick() // arm
  assert.equal(clock.panel().autoAdvance.waiting, true)

  clock.pause()
  assert.equal(clock.panel().autoAdvance.waiting, false)
  time.advance(10 * 60_000)
  clock.tick()
  assert.equal(clock.now().date, '2026-01-05')
  assert.equal(indexOf(eventsOf(store), 'day-advance'), -1)

  clock.resume()
  time.advance(10 * 60_000)
  clock.tick()
  assert.equal(clock.now().date, '2026-01-05', 'resuming must not replay the cancelled jump')
  assert.equal(indexOf(eventsOf(store), 'day-advance'), -1)
})

test('advanceToNextDay overrides the wait and each explicit call advances exactly one day', () => {
  const { clock, store, time } = fixture(Date.UTC(2026, 0, 5, 17, 59))
  clock.start()
  time.advance(2 * 60_000)
  clock.tick() // arm the automatic wait

  const first = clock.advanceToNextDay()
  assert.equal(first.date, '2026-01-06')
  assert.equal(first.time, '08:00')
  assert.equal(clock.panel().autoAdvance.waiting, false)
  assert.equal(eventsOf(store).filter(event => event.event === 'day-advance').length, 1)
  assert.equal(eventsOf(store).find(event => event.event === 'day-advance').reason, 'manual')

  clock.tick()
  assert.equal(eventsOf(store).filter(event => event.event === 'day-advance').length, 1, 'tick must not add a duplicate')

  const second = clock.advanceToNextDay()
  assert.equal(second.date, '2026-01-07')
  assert.equal(second.time, '08:00')
  assert.equal(eventsOf(store).filter(event => event.event === 'day-advance').length, 2)
})

test('autoAdvanceDay false keeps the clock off shift after 18:00', () => {
  const { clock, store, time } = fixture(Date.UTC(2026, 0, 5, 17, 59), { autoAdvanceDay: false })
  clock.start()
  time.advance(2 * 60_000)
  clock.tick()
  assert.equal(clock.now().date, '2026-01-05')
  assert.equal(clock.now().phase, 'after_work')
  assert.equal(indexOf(eventsOf(store), 'day-advance'), -1)
  assert.equal(clock.panel().autoAdvance.enabled, false)
  assert.equal(clock.panel().nextAdvance, null)
})

test('a duplicate shift-end for an already advanced date is ignored', () => {
  const { clock, store, time } = fixture(Date.UTC(2026, 0, 5, 17, 59))
  clock.start()
  time.advance(2 * 60_000)
  clock.tick()
  clock.tick() // auto-advance to 2026-01-06 08:00
  assert.equal(eventsOf(store).filter(event => event.event === 'day-advance').length, 1)

  // Replay back into the same date and cross its shift end again.
  clock.setTime('2026-01-05T17:59:00.000Z')
  time.advance(2 * 60_000)
  clock.tick() // 18:01 on the replayed date
  clock.tick()
  assert.equal(clock.now().date, '2026-01-05', 'the completed date must not auto-advance twice')
  assert.equal(eventsOf(store).filter(event => event.event === 'day-advance').length, 1)
})

test('skipToNextShift cancels a pending automatic jump', () => {
  const { clock, store, time } = fixture(Date.UTC(2026, 0, 5, 17, 59))
  clock.start()
  time.advance(2 * 60_000)
  clock.tick() // arm
  const skipped = clock.skipToNextShift()
  assert.equal(skipped.date, '2026-01-06')
  assert.equal(skipped.time, '08:00')
  assert.equal(clock.panel().autoAdvance.waiting, false)
  clock.tick()
  assert.equal(eventsOf(store).filter(event => event.event === 'day-advance').length, 0)
  assert.ok(eventsOf(store).some(event => event.event === 'shift-start'))
})

test('the roles wrap notification forces an immediate probe before the poll interval', () => {
  const { clock, store, time } = fixture(Date.UTC(2026, 0, 5, 17, 59), { idlePollMs: 60_000 })
  clock.start()
  time.advance(2 * 60_000)
  clock.tick() // arm; the first probe is due only on the next tick
  assert.equal(clock.now().date, '2026-01-05')

  clock.notifyShiftEndProcessed({ date: '2026-01-05' })
  clock.tick() // no real time has passed, but the wrap flag bypasses idlePollMs
  assert.equal(clock.now().date, '2026-01-06')
  assert.equal(eventsOf(store).filter(event => event.event === 'day-advance').length, 1)
})

test('a throwing occupancy probe counts as busy and cannot deadlock past maxWaitMs', () => {
  const { clock, store, time, logs } = fixture(Date.UTC(2026, 0, 5, 17, 59), { maxWaitMs: 5000 })
  clock.setOccupancyProbe(() => { throw new Error('probe exploded') })
  clock.start()
  time.advance(2 * 60_000)
  clock.tick() // arm
  time.advance(1000)
  clock.tick() // probe error is treated as busy
  assert.equal(clock.now().date, '2026-01-05')
  assert.ok(logs.some(entry => entry.level === 'warn' && /探针/.test(entry.message)))

  time.advance(6000)
  clock.tick() // timeout still advances
  assert.equal(clock.now().date, '2026-01-06')
  assert.equal(eventsOf(store).find(event => event.event === 'day-advance').reason, 'timeout')
})

test('the virtual date and day index survive a restart', () => {
  const store = fakeStore()
  const first = fixture(Date.UTC(2026, 0, 5, 17, 59), {}, store)
  first.clock.start()
  first.time.advance(2 * 60_000)
  first.clock.tick()
  first.clock.tick() // auto-advance to 2026-01-06 08:00
  assert.equal(first.clock.now().date, '2026-01-06')
  first.clock.dispose()
  assert.ok(store.files.has('clock.json'))

  const second = fixture(Date.UTC(2026, 0, 5, 7, 0), {}, store)
  const restored = second.clock.now()
  assert.equal(restored.date, '2026-01-06', 'the virtual date must not reset to the host date')
  assert.equal(restored.time, '08:00')
  assert.equal(restored.dayIndex, 2)
  assert.equal(second.clock.panel().autoAdvance.enabled, true)

  second.clock.start()
  second.time.advance(60_000)
  second.clock.tick()
  assert.equal(second.clock.now().date, '2026-01-06')
  assert.equal(second.clock.now().time, '08:01')
  assert.equal(second.clock.now().dayIndex, 2)
})
