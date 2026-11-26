/**
 * take-rest.test.mjs — `take_rest`: state transition, rest.json, clock jump,
 * timers firing during the rest, and every degradation path.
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
  NOW,
  testConfig,
} from './helpers.mjs'
import { CODES, setReminder, takeRest } from '../lib/time.js'

const REST_END = '2026-11-27T14:35:00.000Z'

describe('take_rest', () => {
  it('sets resting, records rest.json, jumps the clock, then restores idle', async () => {
    const env = environment()
    const result = await takeRest({ minutes: 30 }, env)

    assert.equal(result.ok, true)
    assert.equal(result.from, '14:05')
    assert.equal(result.to, '14:35')
    assert.equal(result.restedFrom, NOW)
    assert.equal(result.restedTo, REST_END)
    assert.equal(result.minutes, 30)
    assert.equal(result.state, 'resting')
    assert.equal(result.stateApplied, true)
    assert.equal(result.stateRestored, true)
    assert.equal(result.restCount, 1)
    assert.equal(result.warning, undefined)

    assert.equal(env.clock.now().iso, REST_END)
    assert.deepEqual(env.roles.calls, [
      { method: 'setState', roleId: 'role-a', state: 'resting' },
      { method: 'setState', roleId: 'role-a', state: 'idle' },
    ])
    assert.equal(env.roles.currentState(), 'idle')

    const doc = env.store.readJson('roles/role-a/rest.json')
    assert.equal(doc.roleId, 'role-a')
    assert.equal(doc.rests.length, 1)
    assert.equal(doc.rests[0].from, NOW)
    assert.equal(doc.rests[0].to, REST_END)
    assert.equal(doc.rests[0].minutes, 30)
    assert.equal(doc.rests[0].stateApplied, true)
    assert.match(doc.rests[0].at, /^\d{4}-\d{2}-\d{2}T/)
  })

  it('restores the previous state instead of always idle', async () => {
    const roles = createFakeRoles({ state: 'working' })
    const env = environment({ roles })

    const result = await takeRest({ minutes: 15 }, env)

    assert.equal(result.ok, true)
    assert.equal(env.roles.currentState(), 'working')
    assert.deepEqual(env.roles.calls.map(call => call.state), ['resting', 'working'])
  })

  it('fires timers that become due during the jump', async () => {
    const env = environment()
    const scheduled = setReminder({ at: '2026-11-27T14:20:00.000Z', text: '喝水' }, env)
    assert.equal(scheduled.ok, true)
    assert.equal(env.clock.timers.size, 1)

    const result = await takeRest({ minutes: 30 }, env)

    assert.equal(result.ok, true)
    assert.equal(env.clock.timers.size, 0)
    assert.equal(env.roles.wakes.length, 1)
    assert.equal(env.roles.wakes[0].id, 'role-a')
    assert.equal(env.roles.wakes[0].text, '喝水')

    const inbox = env.store.readJsonl('roles/role-a/inbox.jsonl')
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].kind, 'reminder')
    assert.equal(inbox[0].reminderId, scheduled.id)

    const reminders = env.store.readJson('roles/role-a/reminders.json')
    assert.notEqual(reminders.items[0].firedAt, null)
  })

  it('fails with E_NO_STORE when the store is missing', async () => {
    const result = await takeRest({ minutes: 10 }, environment({ withStore: false }))
    assert.equal(result.code, CODES.NO_STORE)
  })

  it('restores the role when rest.json cannot be written', async () => {
    const store = createFakeStore()
    const writeJson = store.writeJson
    store.writeJson = (rel, value) => {
      if (rel.endsWith('rest.json')) throw new Error('磁盘满了')
      return writeJson(rel, value)
    }
    const roles = createFakeRoles({ state: 'working' })
    const env = environment({ store, roles })

    const result = await takeRest({ minutes: 10 }, env)

    assert.equal(result.code, CODES.STORE)
    assert.match(result.error, /磁盘满了/)
    assert.equal(roles.currentState(), 'working')
    assert.deepEqual(roles.calls.map(call => call.state), ['resting', 'working'])
    assert.equal(env.clock.now().iso, NOW)
  })

  it('fails with E_NO_CLOCK when the clock is missing', async () => {
    const result = await takeRest({ minutes: 10 }, environment({ withClock: false }))
    assert.equal(result.code, CODES.NO_CLOCK)
  })

  it('fails with E_NO_CLOCK when the clock has no setTime()', async () => {
    const clock = createFakeClock()
    delete clock.setTime
    const result = await takeRest({ minutes: 10 }, environment({ clock }))
    assert.equal(result.code, CODES.NO_CLOCK)
  })

  it('fails with E_NO_ROLE when the caller cannot be mapped', async () => {
    const roles = createFakeRoles({ resolveCaller: () => undefined })
    const result = await takeRest({ minutes: 10 }, environment({ roles }))
    assert.equal(result.code, CODES.NO_ROLE)
  })

  it('rejects bad minutes before touching any service', async () => {
    const empty = environment({ withStore: false, withClock: false, withRoles: false })
    for (const minutes of [0, -1, 1.5, '5', null, undefined, Number.NaN, 481]) {
      const result = await takeRest({ minutes }, empty)
      assert.equal(result.code, CODES.BAD_ARGS, `minutes=${String(minutes)} 应被拒绝`)
    }
  })

  it('honours a configured maxRestMinutes', async () => {
    const env = environment({ config: testConfig({ maxRestMinutes: 30 }) })
    const rejected = await takeRest({ minutes: 31 }, env)
    assert.equal(rejected.code, CODES.BAD_ARGS)

    const accepted = await takeRest({ minutes: 30 }, env)
    assert.equal(accepted.ok, true)
    assert.equal(accepted.restedTo, REST_END)
  })

  it('accepts the default 480-minute boundary', async () => {
    const env = environment()
    const result = await takeRest({ minutes: 480 }, env)
    assert.equal(result.ok, true)
    assert.equal(result.restedTo, '2026-11-27T22:05:00.000Z')
    assert.equal(result.to, '22:05')
  })

  it('keeps resting even when role state cannot be set', async () => {
    const roles = createFakeRoles({ setter: 'none' })
    const env = environment({ roles })

    const result = await takeRest({ minutes: 5 }, env)

    assert.equal(result.ok, true)
    assert.equal(result.stateApplied, false)
    assert.equal(result.stateCode, CODES.NO_STATE_SETTER)
    assert.equal(result.stateRestored, false)
    assert.equal(env.clock.now().iso, '2026-11-27T14:10:00.000Z')
    assert.equal(env.store.readJson('roles/role-a/rest.json').rests.length, 1)
    assert.equal(env.store.readJson('roles/role-a/rest.json').rests[0].stateApplied, false)
    assert.equal(env.store.readJson('roles/role-a/rest.json').rests[0].stateCode, CODES.NO_STATE_SETTER)
  })

  it('contains a throwing setState and still records the rest', async () => {
    const roles = createFakeRoles({ setter: 'throwing' })
    const env = environment({ roles })

    const result = await takeRest({ minutes: 5 }, env)

    assert.equal(result.ok, true)
    assert.equal(result.stateApplied, false)
    assert.equal(result.stateCode, CODES.STATE_FAILED)
    assert.equal(result.stateRestored, false)
    assert.equal(env.clock.now().iso, '2026-11-27T14:10:00.000Z')
  })

  it('contains an async-rejecting setState', async () => {
    const roles = createFakeRoles({ setter: 'asyncReject' })
    const env = environment({ roles })

    const result = await takeRest({ minutes: 5 }, env)

    assert.equal(result.ok, true)
    assert.equal(result.stateApplied, false)
    assert.equal(result.stateCode, CODES.STATE_FAILED)
    assert.equal(result.stateRestored, false)
  })

  it('uses markResting() when setState() is absent', async () => {
    const roles = createFakeRoles({ setter: 'markResting', state: 'resting' })
    const env = environment({ roles })

    const result = await takeRest({ minutes: 5 }, env)

    assert.equal(result.ok, true)
    assert.equal(result.stateApplied, true)
    assert.equal(result.stateRestored, true)
    assert.deepEqual(env.roles.calls.map(call => call.method), ['markResting', 'markResting'])
  })

  it('falls back to the roles lifecycle pair suspend()/resume()', async () => {
    const roles = createFakeRoles({ setter: 'none', state: 'idle' })
    const calls = []
    let current = 'idle'
    roles.suspend = id => {
      calls.push({ method: 'suspend', roleId: id })
      current = 'resting'
      return { id, state: 'resting' }
    }
    roles.resume = id => {
      calls.push({ method: 'resume', roleId: id })
      current = 'idle'
      return { id, state: 'idle' }
    }
    roles.get = id => ({ id, name: '阿甲', title: '工程师', state: current })
    const env = environment({ roles })

    const result = await takeRest({ minutes: 5 }, env)

    assert.equal(result.ok, true)
    assert.equal(result.stateApplied, true)
    assert.equal(result.stateRestored, true)
    assert.deepEqual(calls, [
      { method: 'suspend', roleId: 'role-a' },
      { method: 'resume', roleId: 'role-a' },
    ])
    assert.equal(current, 'idle')
  })

  it('returns a warning but keeps the rest record when the clock jump throws', async () => {
    const clock = createFakeClock()
    clock.setTime = () => { throw new Error('跳不动') }
    const env = environment({ clock })

    const result = await takeRest({ minutes: 10 }, env)

    assert.equal(result.ok, true)
    assert.equal(result.warning.code, CODES.NO_CLOCK)
    assert.match(result.warning.error, /跳不动/)
    assert.equal(result.restedTo, '2026-11-27T14:15:00.000Z')
    assert.equal(env.store.readJson('roles/role-a/rest.json').rests.length, 1)
  })

  it('keeps only the most recent 50 rest records', async () => {
    const store = createFakeStore()
    const rests = Array.from({ length: 50 }, (_value, index) => ({
      from: NOW,
      to: REST_END,
      minutes: 1,
      at: NOW,
      stateApplied: true,
      marker: index,
    }))
    store.writeJson('roles/role-a/rest.json', { roleId: 'role-a', rests })
    const env = environment({ store })

    const result = await takeRest({ minutes: 7 }, env)

    assert.equal(result.ok, true)
    assert.equal(result.restCount, 50)
    const doc = store.readJson('roles/role-a/rest.json')
    assert.equal(doc.rests.length, 50)
    assert.equal(doc.rests[0].marker, 1)
    assert.equal(doc.rests.at(-1).minutes, 7)
  })

  it('fails with E_NO_CLOCK when now().iso cannot be parsed', async () => {
    const clock = createFakeClock()
    clock.now = () => ({ date: 'x', time: 'y', iso: 'not-a-time', dayIndex: 1, phase: 'working' })
    const result = await takeRest({ minutes: 10 }, environment({ clock }))
    assert.equal(result.code, CODES.NO_CLOCK)
  })
})
