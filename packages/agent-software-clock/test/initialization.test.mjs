/**
 * initialization.test.mjs — first-run virtual time.
 *
 * A company with no `clock.json` opens at *today's* shift start (default
 * 08:00) in the configured zone, even when the host is already past the shift
 * end. A persisted instant always wins over that rule, and the legacy
 * "start at the host's current instant" behavior stays available behind
 * `initializeAtShiftStart: false`.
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
  initializeAtShiftStart: true,
  autoAdvanceDay: true,
  idlePollMs: 1000,
  maxWaitMs: 5000,
}

/**
 * Build a clock with a controllable real-time source.
 *
 * @param {number} startMs real instant
 * @param {object} [settings] settings overrides
 * @param {object} [store] shared fake store (restart tests)
 * @returns {object} fixture
 */
function fixture(startMs, settings = {}, store = fakeStore()) {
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

test('a first run opens at today’s 08:00 and then runs 1:1', () => {
  const { clock, time } = fixture(Date.UTC(2026, 0, 5, 13, 42))
  let now = clock.now()
  assert.equal(now.date, '2026-01-05')
  assert.equal(now.time, '08:00')
  assert.equal(now.iso, '2026-01-05T08:00:00.000Z')
  assert.equal(now.dayIndex, 1)
  assert.equal(now.phase, 'off', 'the clock has not been started yet')

  clock.start()
  assert.equal(clock.now().phase, 'working')
  time.advance(90_000)
  clock.tick()
  now = clock.now()
  assert.equal(now.time, '08:01')
  assert.equal(now.date, '2026-01-05')
  assert.equal(now.dayIndex, 1)
  assert.equal(now.phase, 'working')
})

test('starting after the shift end still opens at 08:00, not at the host clock', () => {
  const { clock, time } = fixture(Date.UTC(2026, 0, 5, 20, 30))
  assert.equal(clock.now().time, '08:00')
  assert.equal(clock.now().date, '2026-01-05')
  assert.equal(clock.now().phase, 'off', 'the clock has not been started yet')

  clock.start()
  time.advance(60_000)
  clock.tick()
  assert.equal(clock.now().time, '08:01', 'the first tick must fall inside the working window')
  assert.equal(clock.now().phase, 'working')
  assert.equal(clock.now().date, '2026-01-05')
})

test('initialization uses the configured time zone', () => {
  // 20:30 UTC is already 04:30 the next day in Shanghai; the company opens on
  // that local date at 08:00, which is 00:00 UTC.
  const shanghai = fixture(Date.UTC(2026, 0, 5, 20, 30), { timezone: 'Asia/Shanghai' })
  let now = shanghai.clock.now()
  assert.equal(now.date, '2026-01-06')
  assert.equal(now.time, '08:00')
  assert.equal(now.iso, '2026-01-06T00:00:00.000Z')
  assert.equal(now.dayIndex, 1)

  // 00:30 UTC is 08:30 in Shanghai on the same local date.
  const morning = fixture(Date.UTC(2026, 0, 5, 0, 30), { timezone: 'Asia/Shanghai' })
  now = morning.clock.now()
  assert.equal(now.date, '2026-01-05')
  assert.equal(now.time, '08:00')
  assert.equal(now.iso, '2026-01-05T00:00:00.000Z')
  morning.clock.start()
  morning.time.advance(60_000)
  morning.clock.tick()
  assert.equal(morning.clock.now().time, '08:01')
  assert.equal(morning.clock.now().phase, 'working')
})

test('initializeAtShiftStart: false keeps the legacy host-time start', () => {
  const { clock, time } = fixture(Date.UTC(2026, 0, 5, 13, 42), { initializeAtShiftStart: false })
  assert.equal(clock.now().time, '13:42')
  assert.equal(clock.now().date, '2026-01-05')
  assert.equal(clock.now().dayIndex, 1)
  assert.equal(clock.panel().initializeAtShiftStart, false)

  clock.start()
  time.advance(60_000)
  clock.tick()
  assert.equal(clock.now().time, '13:43')
})

test('a persisted instant wins over first-run initialization', () => {
  const store = fakeStore()
  const first = fixture(Date.UTC(2026, 0, 5, 13, 0), {}, store)
  assert.equal(first.clock.now().time, '08:00')
  first.clock.setTime('2026-01-06T09:15:00.000Z')
  assert.equal(first.clock.now().date, '2026-01-06')
  assert.equal(first.clock.now().dayIndex, 2)
  first.clock.dispose()

  const second = fixture(Date.UTC(2026, 0, 5, 23, 45), {}, store)
  const restored = second.clock.now()
  assert.equal(restored.date, '2026-01-06', 'the persisted date must win over today')
  assert.equal(restored.time, '09:15', 'the persisted instant must win over 08:00 initialization')
  assert.equal(restored.dayIndex, 2)
  assert.equal(second.clock.panel().initializeAtShiftStart, true)
})

test('the config default is initializeAtShiftStart: true', async () => {
  const { readConfig } = await import('../lib/config.js')
  assert.equal(readConfig({}).initializeAtShiftStart, true)
  assert.equal(readConfig({ initializeAtShiftStart: false }).initializeAtShiftStart, false)
  assert.equal(readConfig({ initializeAtShiftStart: true }).initializeAtShiftStart, true)
})

test('clock.json carries phase/paused/running, and a legacy file is upgraded in place', () => {
  // Running clock: the persisted file must state the calendar phase.
  const running = fixture(Date.UTC(2026, 0, 5, 9, 0))
  running.clock.start()
  running.clock.dispose()
  const written = running.store.readJson('clock.json', null)
  assert.equal(typeof written.phase, 'string')
  assert.equal(written.paused, false)
  assert.equal(written.running, false, 'dispose stops the clock before persisting')
  assert.equal(written.phase, 'off', 'a stopped clock is off')

  // Legacy file without `phase`: loading derives and rewrites it once.
  const legacyStore = fakeStore()
  legacyStore.writeJson('clock.json', {
    version: 1,
    simMs: Date.UTC(2026, 0, 6, 9, 15),
    anchorDate: '2026-01-06',
    date: '2026-01-06',
    time: '09:15',
    dayIndex: 2,
    savedAt: '2026-01-06T09:15:00.000Z',
  })
  const upgraded = fixture(Date.UTC(2026, 0, 6, 9, 20), {}, legacyStore)
  upgraded.clock.start()
  const rewritten = legacyStore.readJson('clock.json', null)
  assert.equal(rewritten.phase, 'working', '09:15 inside 08:00–18:00 is working')
  assert.equal(rewritten.running, true)
  assert.equal(rewritten.paused, false)
  assert.equal(rewritten.date, '2026-01-06', 'the persisted instant is untouched')
  upgraded.clock.stop()
})
