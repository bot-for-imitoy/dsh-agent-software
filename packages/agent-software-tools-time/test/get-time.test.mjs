/**
 * get-time.test.mjs — `get_time` snapshot, shift block, reminders, degradation.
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
} from './helpers.mjs'
import { CODES, getTime } from '../lib/time.js'

/**
 * Seed a reminders document.
 *
 * @param {any} store store double
 * @param {object[]} items reminder items
 * @param {string} [roleId] role id
 * @returns {void}
 */
function seedReminders(store, items, roleId = 'role-a') {
  store.writeJson(`roles/${roleId}/reminders.json`, { roleId, updatedAt: NOW, items })
}

describe('get_time', () => {
  it('returns the clock snapshot, human phase label, shift and pending reminders', () => {
    const store = createFakeStore()
    seedReminders(store, [
      { id: 'rem-fired', at: '2026-11-27T16:00:00.000Z', text: '已触发', createdAt: NOW, timerId: 'timer-1', firedAt: NOW },
      { id: 'rem-past', at: '2026-11-27T13:00:00.000Z', text: '已过期未触发', createdAt: NOW, timerId: 'timer-2', firedAt: null },
      { id: 'rem-later', at: '2026-11-27T15:00:00.000Z', text: '下午三点', createdAt: NOW, timerId: 'timer-3', firedAt: null },
      { id: 'rem-now', at: NOW, text: '就是现在', createdAt: NOW, timerId: 'timer-4', firedAt: null },
      { id: 'rem-soon', at: '2026-11-27T14:30:00.000Z', text: '下午两点半', createdAt: NOW, timerId: 'timer-5', firedAt: null },
    ])
    const clock = createFakeClock()
    const env = environment({ store, clock })

    const result = getTime({}, env)

    assert.equal(result.ok, true)
    assert.deepEqual(result.now, clock.now())
    assert.equal(result.human, '2026-11-27 14:05（班内）')
    assert.equal(result.roleId, 'role-a')
    assert.deepEqual(result.reminders.map(item => item.id), ['rem-now', 'rem-soon', 'rem-later'])
    assert.deepEqual(result.reminders[0], { id: 'rem-now', at: NOW, text: '就是现在' })

    const panel = clock.panel()
    assert.deepEqual(result.shift, {
      startHour: 8,
      endHour: 18,
      nextShiftStart: panel.nextShiftStart,
      nextShiftEnd: panel.nextShiftEnd,
    })
  })

  it('labels the four calendar phases and keeps legacy values readable', () => {
    const clock = createFakeClock()
    const env = environment({ clock })

    clock.setPhase('before_work')
    assert.equal(getTime({}, env).human, '2026-11-27 14:05（未上班）')
    clock.setPhase('after_work')
    assert.equal(getTime({}, env).human, '2026-11-27 14:05（已下班）')
    clock.setPhase('off')
    assert.equal(getTime({}, env).human, '2026-11-27 14:05（停表）')
    assert.equal(getTime({}, env).now.phase, 'off')
    // Legacy snapshots (old clock or a paused clock) still render.
    clock.setPhase('paused')
    assert.equal(getTime({}, env).human, '2026-11-27 14:05（已暂停）')
  })

  it('still succeeds without a role: roleId null and reminders empty', () => {
    const store = createFakeStore()
    seedReminders(store, [{ id: 'rem-1', at: '2026-11-27T15:00:00.000Z', text: 'x', firedAt: null }])
    const env = environment({ store, roles: createFakeRoles({ resolveCaller: () => undefined }) })

    const result = getTime({}, env)

    assert.equal(result.ok, true)
    assert.equal(result.roleId, null)
    assert.deepEqual(result.reminders, [])
  })

  it('succeeds without the roles service entirely', () => {
    const env = environment({ withRoles: false })
    const result = getTime({}, env)
    assert.equal(result.ok, true)
    assert.equal(result.roleId, null)
    assert.deepEqual(result.reminders, [])
  })

  it('fails with E_NO_CLOCK when the clock is missing', () => {
    const result = getTime({}, environment({ withClock: false }))
    assert.equal(result.ok, false)
    assert.equal(result.code, CODES.NO_CLOCK)
    assert.match(result.error, /companyClock/)
  })

  it('fails with E_NO_CLOCK when now() throws', () => {
    const clock = createFakeClock()
    clock.now = () => { throw new Error('时钟坏了') }
    const result = getTime({}, environment({ clock }))
    assert.equal(result.code, CODES.NO_CLOCK)
    assert.match(result.error, /时钟坏了/)
  })

  it('succeeds without a store but reports no reminders', () => {
    const env = environment({ store: createFakeStore(), withStore: false })
    const result = getTime({}, env)
    assert.equal(result.ok, true)
    assert.equal(result.roleId, 'role-a')
    assert.deepEqual(result.reminders, [])
  })

  it('degrades to shift null when the clock has no panel()', () => {
    const clock = createFakeClock()
    delete clock.panel
    const result = getTime({}, environment({ clock }))
    assert.equal(result.ok, true)
    assert.equal(result.shift, null)
  })

  it('degrades to shift null when panel() throws', () => {
    const clock = createFakeClock()
    clock.panel = () => { throw new Error('面板坏了') }
    const result = getTime({}, environment({ clock }))
    assert.equal(result.ok, true)
    assert.equal(result.shift, null)
  })

  it('caps pending reminders at 20 and keeps the earliest', () => {
    const store = createFakeStore()
    const items = Array.from({ length: 25 }, (_value, index) => ({
      id: `rem-${index}`,
      at: new Date(Date.parse(NOW) + (index + 1) * 60_000).toISOString(),
      text: `提醒 ${index}`,
      createdAt: NOW,
      timerId: `timer-${index}`,
      firedAt: null,
    }))
    seedReminders(store, items)

    const result = getTime({}, environment({ store }))

    assert.equal(result.reminders.length, 20)
    assert.equal(result.reminders[0].id, 'rem-0')
    assert.equal(result.reminders[19].id, 'rem-19')
  })

  it('degrades with remindersError when reminders.json is corrupt', () => {
    const store = createFakeStore({ corrupt: ['roles/role-a/reminders.json'] })
    const result = getTime({}, environment({ store }))
    assert.equal(result.ok, true)
    assert.deepEqual(result.reminders, [])
    assert.equal(result.remindersError.code, CODES.STORE)
    assert.match(result.remindersError.error, /reminders\.json/)
  })

  it('tolerates a throwing resolveCaller', () => {
    const roles = createFakeRoles()
    roles.resolveCaller = () => { throw new Error('身份映射坏了') }
    const result = getTime({}, environment({ roles }))
    assert.equal(result.ok, true)
    assert.equal(result.roleId, null)
  })
})
