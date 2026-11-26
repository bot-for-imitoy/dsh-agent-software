/**
 * set-reminder.test.mjs — `set_reminder`: persistence, timer registration,
 * firing (firedAt + inbox + wake), limits, pruning, and degradation.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createFakeClock,
  createFakeRoles,
  createFakeStore,
  environment,
  flush,
  NOW,
  testConfig,
} from './helpers.mjs'
import { CODES, setReminder } from '../lib/time.js'

const LATER = '2026-11-27T15:00:00.000Z'

/**
 * Seed a reminders document.
 *
 * @param {any} store store double
 * @param {object[]} items reminder items
 * @returns {void}
 */
function seedReminders(store, items) {
  store.writeJson('roles/role-a/reminders.json', { roleId: 'role-a', updatedAt: NOW, items })
}

describe('set_reminder', () => {
  it('persists the reminder with a timer id and fires it into the inbox', async () => {
    const env = environment()
    const result = setReminder({ at: LATER, text: '  喝水  ' }, env)

    assert.equal(result.ok, true)
    assert.match(result.id, /^rem-/)
    assert.equal(result.at, LATER)
    assert.equal(result.text, '喝水')
    assert.equal(result.immediate, false)

    const doc = env.store.readJson('roles/role-a/reminders.json')
    assert.equal(doc.roleId, 'role-a')
    assert.equal(doc.items.length, 1)
    assert.deepEqual(
      { id: doc.items[0].id, at: doc.items[0].at, text: doc.items[0].text, firedAt: doc.items[0].firedAt },
      { id: result.id, at: LATER, text: '喝水', firedAt: null },
    )
    assert.equal(doc.items[0].timerId, 'timer-1')
    assert.match(doc.items[0].createdAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(env.clock.timers.size, 1)
    assert.deepEqual([...env.state.timers], ['timer-1'])

    env.clock.setTime(LATER)

    const firedDoc = env.store.readJson('roles/role-a/reminders.json')
    assert.notEqual(firedDoc.items[0].firedAt, null)
    assert.equal(env.state.timers.size, 0)
    assert.equal(env.roles.wakes.length, 1)
    assert.deepEqual(env.roles.wakes[0], { id: 'role-a', text: '喝水' })

    const inbox = env.store.readJsonl('roles/role-a/inbox.jsonl')
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].kind, 'reminder')
    assert.equal(inbox[0].from, 'system')
    assert.equal(inbox[0].fromName, '提醒')
    assert.equal(inbox[0].to, 'role-a')
    assert.equal(inbox[0].message, '喝水')
    assert.equal(inbox[0].reminderId, result.id)
    assert.match(inbox[0].ts, /^\d{4}-\d{2}-\d{2}T/)
  })

  it('fires a past instant immediately on a microtask', async () => {
    const env = environment()
    const result = setReminder({ at: '2026-11-27T13:00:00.000Z', text: '已经过了' }, env)

    assert.equal(result.ok, true)
    assert.equal(result.immediate, true)
    assert.equal(env.clock.timers.size, 0)
    assert.equal(env.store.readJson('roles/role-a/reminders.json').items[0].firedAt, null)

    await flush()

    assert.notEqual(env.store.readJson('roles/role-a/reminders.json').items[0].firedAt, null)
    assert.equal(env.store.readJsonl('roles/role-a/inbox.jsonl').length, 1)
    assert.equal(env.roles.wakes.length, 1)
    assert.equal(env.state.timers.size, 0)
  })

  it('fires several reminders independently when the clock jumps', async () => {
    const env = environment()
    const first = setReminder({ at: '2026-11-27T14:30:00.000Z', text: '一' }, env)
    const second = setReminder({ at: '2026-11-27T14:20:00.000Z', text: '二' }, env)

    env.clock.setTime('2026-11-27T14:40:00.000Z')

    const doc = env.store.readJson('roles/role-a/reminders.json')
    for (const id of [first.id, second.id]) {
      assert.notEqual(doc.items.find(item => item.id === id).firedAt, null)
    }
    assert.deepEqual(env.roles.wakes.map(wake => wake.text), ['二', '一'])
    assert.equal(env.clock.timers.size, 0)
  })

  it('fails with E_NO_STORE when the store is missing', () => {
    const result = setReminder({ at: LATER, text: 'x' }, environment({ withStore: false }))
    assert.equal(result.code, CODES.NO_STORE)
  })

  it('fails with E_NO_CLOCK when the clock is missing', () => {
    const result = setReminder({ at: LATER, text: 'x' }, environment({ withClock: false }))
    assert.equal(result.code, CODES.NO_CLOCK)
  })

  it('fails with E_NO_CLOCK when scheduleTimer() is missing', () => {
    const clock = createFakeClock()
    delete clock.scheduleTimer
    const result = setReminder({ at: LATER, text: 'x' }, environment({ clock }))
    assert.equal(result.code, CODES.NO_CLOCK)
  })

  it('fails with E_NO_ROLE when the caller cannot be mapped', () => {
    const roles = createFakeRoles({ resolveCaller: () => undefined })
    const result = setReminder({ at: LATER, text: 'x' }, environment({ roles }))
    assert.equal(result.code, CODES.NO_ROLE)
  })

  it('rejects bad arguments before touching any service', () => {
    const empty = environment({ withStore: false, withClock: false, withRoles: false })
    for (const args of [
      {},
      { at: '', text: 'x' },
      { at: '不是时间', text: 'x' },
      { at: LATER, text: '' },
      { at: LATER, text: '   ' },
      { at: LATER, text: 42 },
      { at: LATER, text: 'x'.repeat(501) },
    ]) {
      const result = setReminder(args, empty)
      assert.equal(result.code, CODES.BAD_ARGS, `应拒绝 ${JSON.stringify(args).slice(0, 80)}`)
    }
  })

  it('honours a configured maxTextChars', () => {
    const env = environment({ config: testConfig({ maxTextChars: 5 }) })
    assert.equal(setReminder({ at: LATER, text: 'x'.repeat(6) }, env).code, CODES.BAD_ARGS)
    const accepted = setReminder({ at: LATER, text: '12345' }, env)
    assert.equal(accepted.ok, true)
    assert.equal(accepted.text, '12345')
  })

  it('rejects a new pending reminder at the limit without touching the file', () => {
    const store = createFakeStore()
    const pending = id => ({ id, at: LATER, text: id, createdAt: NOW, timerId: `timer-${id}`, firedAt: null })
    seedReminders(store, [pending('rem-a'), pending('rem-b')])
    const env = environment({ store, config: testConfig({ maxReminders: 2 }) })

    const result = setReminder({ at: LATER, text: '第三条' }, env)

    assert.equal(result.code, CODES.REMINDER_LIMIT)
    assert.equal(store.readJson('roles/role-a/reminders.json').items.length, 2)
    assert.equal(env.clock.timers.size, 0)
  })

  it('prunes the oldest fired reminders to stay under maxReminders', () => {
    const store = createFakeStore()
    seedReminders(store, [
      { id: 'rem-fired-old', at: '2026-11-27T12:00:00.000Z', text: '旧', createdAt: NOW, timerId: 'timer-old', firedAt: '2026-11-27T12:01:00.000Z' },
      { id: 'rem-pending', at: LATER, text: '待触发', createdAt: NOW, timerId: 'timer-pending', firedAt: null },
    ])
    const env = environment({ store, config: testConfig({ maxReminders: 2 }) })

    const result = setReminder({ at: '2026-11-27T16:00:00.000Z', text: '新' }, env)

    assert.equal(result.ok, true)
    const doc = store.readJson('roles/role-a/reminders.json')
    assert.equal(doc.items.length, 2)
    assert.deepEqual(doc.items.map(item => item.id).sort(), ['rem-pending', result.id].sort())
    assert.equal(doc.items.some(item => item.id === 'rem-fired-old'), false)
  })

  it('survives a synchronously throwing wake', async () => {
    const roles = createFakeRoles({ wake: () => { throw new Error('wake 炸了') } })
    const env = environment({ roles })

    setReminder({ at: '2026-11-27T13:00:00.000Z', text: '提醒' }, env)
    await flush()

    assert.notEqual(env.store.readJson('roles/role-a/reminders.json').items[0].firedAt, null)
    assert.equal(env.store.readJsonl('roles/role-a/inbox.jsonl').length, 1)
  })

  it('survives an asynchronously rejecting wake', async () => {
    const roles = createFakeRoles({ wake: () => Promise.reject(new Error('wake 异步炸了')) })
    const env = environment({ roles })

    setReminder({ at: '2026-11-27T13:00:00.000Z', text: '提醒' }, env)
    await flush()

    assert.notEqual(env.store.readJson('roles/role-a/reminders.json').items[0].firedAt, null)
    assert.equal(env.store.readJsonl('roles/role-a/inbox.jsonl').length, 1)
  })

  it('fails with E_STORE when reminders.json is corrupt', () => {
    const store = createFakeStore({ corrupt: ['roles/role-a/reminders.json'] })
    const result = setReminder({ at: LATER, text: 'x' }, environment({ store }))
    assert.equal(result.code, CODES.STORE)
    assert.match(result.error, /reminders\.json/)
  })

  it('rolls the record back when scheduleTimer() throws', () => {
    const clock = createFakeClock()
    clock.scheduleTimer = () => { throw new Error('定时器坏了') }
    const env = environment({ clock })

    const result = setReminder({ at: LATER, text: 'x' }, env)

    assert.equal(result.code, CODES.NO_CLOCK)
    assert.match(result.error, /定时器坏了/)
    assert.deepEqual(env.store.readJson('roles/role-a/reminders.json').items, [])
    assert.equal(env.state.timers.size, 0)
    assert.equal(clock.timers.size, 0)
  })

  it('fails with E_NO_CLOCK when now().iso cannot be parsed', () => {
    const clock = createFakeClock()
    clock.now = () => ({ date: 'x', time: 'y', iso: 'nope', dayIndex: 1, phase: 'working' })
    const result = setReminder({ at: LATER, text: 'x' }, environment({ clock }))
    assert.equal(result.code, CODES.NO_CLOCK)
  })
})
