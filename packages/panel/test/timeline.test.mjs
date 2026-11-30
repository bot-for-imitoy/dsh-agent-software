/**
 * timeline.test.mjs — the panel timeline must mirror the clock's automatic
 * day-advance event, not just the older boundary events.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { CLOCK_EVENTS, createTimeline } from '../lib/timeline.js'

test('the timeline subscribes to day-advance and keeps its scalar fields', () => {
  assert.ok(CLOCK_EVENTS.includes('day-advance'))
  const handlers = new Map()
  const clock = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set())
      handlers.get(event).add(handler)
      return () => handlers.get(event)?.delete(handler)
    },
    fire(event, payload) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload)
    },
  }
  const timeline = createTimeline()
  const off = timeline.bind(clock)
  clock.fire('day-advance', {
    from: '2026-01-05',
    to: '2026-01-06',
    dayIndex: 2,
    fromDayIndex: 1,
    reason: 'auto',
    waitedMs: 1200,
    timedOut: false,
    date: '2026-01-06',
    time: '08:00',
  })
  const [record] = timeline.list()
  assert.equal(record.event, 'day-advance')
  assert.deepEqual(record.data, {
    date: '2026-01-06',
    time: '08:00',
    from: '2026-01-05',
    to: '2026-01-06',
    dayIndex: 2,
    fromDayIndex: 1,
    reason: 'auto',
    timedOut: false,
    waitedMs: 1200,
  })
  off()
  clock.fire('day-advance', { from: 'x', to: 'y' })
  assert.equal(timeline.list().length, 1, 'disposing must drop the subscription')
})
