/**
 * idle-automation.test.mjs — the "no more running empty" automations:
 *
 *   scenario 1  all roles idle + task queue empty → generate the day's
 *               summary and skip the rest of the day (no grace period);
 *   scenario 2  a day that starts with an empty task queue auto-pauses in
 *               the explicit "waiting for tasks" state;
 *   scenario 3  a new task / customer message auto-resumes the company
 *               (a manual pause stays paused);
 *   scenario 4  company creation runs: covered by the roles tests
 *               (`idle-automation.test.mjs` there) because it is the roles
 *               plugin that seeds the CEO's customer-communication task.
 *
 * The day's summary is generated *before* the skip (the `shift-end` the roles
 * plugin wraps on is emitted while the clock is still on the skipped date) and
 * the skip never emits a second `shift-end` — the summary trigger fires once.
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
  autoSkipIdleDay: true,
  autoPauseWithoutWork: true,
  idlePollMs: 1000,
  maxWaitMs: 5000,
}

/**
 * Build a clock with probes that default to "one idle role, empty queue".
 *
 * @param {number} startMs initial real/simulated instant
 * @param {object} [settings] settings overrides
 * @returns {object} fixture
 */
function fixture(startMs, settings = {}) {
  const time = fakeNow(startMs)
  const intervals = fakeIntervals()
  const logs = []
  const store = fakeStore()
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
  const probes = {
    busy: false,
    working: [],
    resting: [],
    total: 1,
    pending: 0,
  }
  clock.setOccupancyProbe(() => ({
    busy: probes.busy,
    working: probes.busy ? probes.working : [],
    resting: probes.resting,
    total: probes.total,
  }))
  clock.setTaskQueueProbe(() => ({ pending: probes.pending, total: probes.pending }))
  return { clock, store, time, intervals, logs, probes }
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

test('scenario 1: idle + empty queue skips the rest of the day after generating the summary', () => {
  const { clock, store, probes } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  assert.equal(clock.now().phase, 'working')

  clock.tick() // no grace period: the very first tick sees idle + empty queue and skips

  assert.equal(clock.now().date, '2026-01-06', 'the rest of the day is skipped')
  assert.equal(clock.now().time, '08:00')
  assert.equal(clock.now().dayIndex, 2)

  const events = eventsOf(store)
  const names = events.map(event => event.event)
  const summaryIndex = names.indexOf('shift-end')
  const skipIndex = names.indexOf('day-advance')
  assert.ok(summaryIndex !== -1, 'the day must end (summary trigger) before the skip')
  assert.ok(skipIndex !== -1, 'the calendar must advance')
  assert.ok(summaryIndex < skipIndex, 'the daily summary is generated BEFORE skipping')
  assert.deepEqual(
    names.filter(name => ['shift-end', 'day-advance', 'day-change', 'hour', 'shift-start'].includes(name)),
    ['shift-end', 'day-advance', 'day-change', 'hour', 'shift-start'],
  )
  assert.equal(events[summaryIndex].reason, 'idle-skip')
  assert.equal(events[summaryIndex].manual, false)
  assert.equal(events[skipIndex].reason, 'idle-skip')
  assert.equal(events[skipIndex].from, '2026-01-05')
  assert.equal(events[skipIndex].to, '2026-01-06')
  assert.equal(events.filter(event => event.event === 'shift-end').length, 1,
    'the skip must not emit a second shift-end (summary generated exactly once)')
  assert.equal(events.filter(event => event.event === 'day-advance').length, 1)

  // Idempotent: ticking further on the new day does not skip again for the old
  // date, and the panel reports what happened.
  clock.tick()
  assert.equal(clock.now().date, '2026-01-06', 'a second tick does not re-skip the same day')
  const panel = clock.panel()
  assert.equal(panel.autoSkip.enabled, true)
  assert.equal(panel.autoSkip.last.reason, 'idle-skip')
  assert.deepEqual(panel.autoSkip.last.queue, { pending: 0, total: 0 })
  assert.equal(probes.pending, 0)
})

test('scenario 1: a busy role, queued work, or an unknown queue blocks the skip', () => {
  // (a) somebody is still working/resting → the day continues
  {
    const { clock, probes } = fixture(Date.UTC(2026, 0, 5, 9, 0))
    probes.busy = true
    probes.working = ['ada']
    clock.start()
    clock.tick()
    assert.equal(clock.now().date, '2026-01-05', 'a busy role must block the skip')
  }
  // (b) the task queue is not empty → the day continues (check the queue first!)
  {
    const { clock, probes } = fixture(Date.UTC(2026, 0, 5, 9, 0))
    probes.pending = 2
    clock.start()
    clock.tick()
    assert.equal(clock.now().date, '2026-01-05', 'a non-empty task queue must block the skip')
  }
  // (c) an empty role pool is not "all idle"
  {
    const { clock, probes } = fixture(Date.UTC(2026, 0, 5, 9, 0))
    probes.total = 0
    clock.start()
    clock.tick()
    assert.equal(clock.now().date, '2026-01-05', 'an empty role pool must block the skip')
  }
  // (d) without a queue probe emptiness cannot be proven → never skip
  {
    const { clock, store, time, intervals, logs } = fixture(Date.UTC(2026, 0, 5, 9, 0))
    const bare = createClock({
      settings: { ...SETTINGS },
      store,
      now: time.now,
      setIntervalFn: intervals.setIntervalFn,
      clearIntervalFn: intervals.clearIntervalFn,
      logger: { info: () => {}, warn: () => {}, error: () => logs.push('error') },
    })
    bare.setOccupancyProbe(() => ({ busy: false, working: [], resting: [], total: 1 }))
    bare.start()
    bare.tick()
    assert.equal(bare.now().date, '2026-01-05', 'no task-queue probe must never skip the day')
  }
})

test('scenario 2: a day that starts with an empty queue auto-pauses "waiting for tasks"', () => {
  const { clock, store } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()

  clock.advanceToNextDay() // day start (shift-start) with an empty queue

  assert.equal(clock.now().date, '2026-01-06')
  assert.equal(clock.now().time, '08:00')
  assert.equal(clock.now().paused, true, 'the company must auto-pause')
  assert.equal(clock.now().pauseReason, 'waiting-for-tasks')
  assert.equal(clock.now().waitingForTasks, true)
  assert.equal(clock.now().phase, 'off', 'a paused clock is frozen, not working')
  const panel = clock.panel()
  assert.equal(panel.paused, true)
  assert.equal(panel.waitingForTasks, true)
  assert.equal(panel.pauseReason, 'waiting-for-tasks')
  assert.equal(panel.running, true, 'the clock service is up, only the simulation waits')

  // The clock really stops: ticks do not move simulated time while waiting.
  const frozen = clock.now().iso
  clock.tick()
  assert.equal(clock.now().iso, frozen, 'a waiting company must not burn simulated time')
  assert.equal(store.readJson('clock.json', null).paused, true, 'the wait survives a restart')
})

test('scenario 2: a day that starts with upcoming work keeps running', () => {
  const { clock, probes } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  probes.pending = 1
  clock.start()

  clock.advanceToNextDay()

  assert.equal(clock.now().paused, false, 'queued work at day start keeps the company running')
  assert.equal(clock.now().waitingForTasks, false)
  assert.equal(clock.now().phase, 'working')
})

test('scenario 2: an unknown queue (no probe) never auto-pauses the company', () => {
  const { clock, store, time, intervals } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  const bare = createClock({
    settings: { ...SETTINGS },
    store,
    now: time.now,
    setIntervalFn: intervals.setIntervalFn,
    clearIntervalFn: intervals.clearIntervalFn,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  bare.start()
  bare.advanceToNextDay()
  assert.equal(bare.now().paused, false, 'without a queue probe the company must keep running')
})

test('scenario 3: new work (task or customer message) auto-resumes the waiting company', () => {
  const { clock, probes, time } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  clock.advanceToNextDay()
  assert.equal(clock.now().waitingForTasks, true)

  // A new task arrived (queue no longer empty): the company auto-resumes and
  // keeps running — the day is not skipped over the fresh work.
  probes.pending = 1
  const arrival = clock.notifyWorkArrived({ source: 'task' })
  assert.equal(arrival.resumed, true)
  assert.equal(clock.now().paused, false)
  assert.equal(clock.now().pauseReason, null)
  assert.equal(clock.now().phase, 'working')

  // The clock runs again.
  const before = clock.now().iso
  time.advance(1000)
  clock.tick()
  assert.notEqual(clock.now().iso, before, 'the resumed clock advances again')
  assert.equal(clock.now().date, '2026-01-06', 'queued work keeps the resumed company on its day')

  // A manual pause is NOT auto-resumed by incoming work.
  clock.pause()
  assert.equal(clock.now().pauseReason, 'manual')
  const manual = clock.notifyWorkArrived({ source: 'task' })
  assert.equal(manual.resumed, false, 'a manual pause must stay paused')
  assert.equal(clock.now().paused, true)
  clock.resume()
  assert.equal(clock.now().paused, false)

  // A customer message arriving at a waiting company auto-resumes it too.
  probes.pending = 0 // the task was completed; the queue is empty again
  clock.advanceToNextDay() // empty queue again → waiting for tasks
  assert.equal(clock.now().waitingForTasks, true)
  const message = clock.notifyWorkArrived({ source: 'client' })
  assert.equal(message.resumed, true, 'a customer message must auto-resume the company')
  assert.equal(clock.now().paused, false)
})

test('scenario 3: work that arrives while running is a no-op, not an error', () => {
  const { clock } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  const arrival = clock.notifyWorkArrived({ source: 'task' })
  assert.equal(arrival.resumed, false)
  assert.equal(clock.now().paused, false)
})

test('the idle skip can be disabled without touching the day advance', () => {
  const { clock } = fixture(Date.UTC(2026, 0, 5, 9, 0), { autoSkipIdleDay: false })
  clock.start()
  clock.tick()
  assert.equal(clock.now().date, '2026-01-05', 'autoSkipIdleDay: false keeps the day running')
  assert.equal(clock.panel().autoSkip.enabled, false)
})

test('scenario 2: the waiting-for-tasks pause survives a restart', () => {
  const { clock, store, time, intervals } = fixture(Date.UTC(2026, 0, 5, 9, 0))
  clock.start()
  clock.advanceToNextDay()
  assert.equal(clock.now().waitingForTasks, true)
  clock.dispose() // plugin unload / DSH shutdown

  // A restarted company must come back *waiting* (clearly labelled), not
  // silently running empty until the next day start.
  const reborn = createClock({
    settings: { ...SETTINGS },
    store,
    now: time.now,
    setIntervalFn: intervals.setIntervalFn,
    clearIntervalFn: intervals.clearIntervalFn,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  reborn.setOccupancyProbe(() => ({ busy: false, working: [], resting: [], total: 1 }))
  reborn.setTaskQueueProbe(() => ({ pending: 0, total: 0 }))
  reborn.start()
  assert.equal(reborn.now().paused, true, 'the wait survives the restart')
  assert.equal(reborn.now().waitingForTasks, true)
  assert.equal(reborn.now().pauseReason, 'waiting-for-tasks')

  // New work still auto-resumes after the restart.
  const arrival = reborn.notifyWorkArrived({ source: 'task' })
  assert.equal(arrival.resumed, true)
  assert.equal(reborn.now().paused, false)
})
