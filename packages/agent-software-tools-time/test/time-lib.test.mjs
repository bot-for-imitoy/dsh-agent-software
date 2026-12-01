/**
 * time-lib.test.mjs — pure helpers: limits, reminder filtering/pruning, state
 * probing, shift/clock rendering.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createFakeRoles, createFakeStore, NOW } from './helpers.mjs'
import {
  applyRoleState,
  callerRoleId,
  clockTimeOf,
  CODES,
  DEFAULT_LIMITS,
  humanStamp,
  limitsOf,
  normalizeRestDoc,
  pendingReminders,
  pruneFiredReminders,
  readReminderDoc,
  roleStateOf,
  shiftOf,
} from '../lib/time.js'

describe('helpers', () => {
  it('normalizes config limits with safe defaults', () => {
    assert.deepEqual(limitsOf({}), { ...DEFAULT_LIMITS })
    assert.deepEqual(limitsOf({ maxReminders: 5, maxTextChars: 12, maxRestMinutes: 30 }), {
      maxReminders: 5,
      maxTextChars: 12,
      maxRestMinutes: 30,
    })
    assert.deepEqual(limitsOf({ maxReminders: 0, maxTextChars: 'x', maxRestMinutes: -1 }), { ...DEFAULT_LIMITS })
    assert.deepEqual(limitsOf({ maxReminders: 2.5 }), { ...DEFAULT_LIMITS })
  })

  it('filters pending reminders by firedAt and time, sorts and caps', () => {
    const items = [
      { id: 'late', at: '2026-11-27T16:00:00.000Z', firedAt: null },
      { id: 'fired', at: '2026-11-27T16:30:00.000Z', firedAt: NOW },
      { id: 'past', at: '2026-11-27T13:00:00.000Z', firedAt: null },
      { id: 'early', at: '2026-11-27T14:10:00.000Z', firedAt: null },
      { id: 'broken', at: 'not-a-time', firedAt: null },
      null,
    ]
    assert.deepEqual(pendingReminders(items, NOW).map(item => item.id), ['early', 'late'])
    assert.deepEqual(pendingReminders(items, NOW, 1).map(item => item.id), ['early'])
  })

  it('prunes the oldest fired reminders but never pending ones', () => {
    const items = [
      { id: 'fired-old', firedAt: '2026-11-27T10:00:00.000Z' },
      { id: 'pending', firedAt: null },
      { id: 'fired-new', firedAt: '2026-11-27T11:00:00.000Z' },
    ]
    assert.deepEqual(pruneFiredReminders(items, 2).map(item => item.id), ['pending', 'fired-new'])
    assert.deepEqual(pruneFiredReminders(items, 3).map(item => item.id), ['fired-old', 'pending', 'fired-new'])
    assert.deepEqual(pruneFiredReminders([{ id: 'a', firedAt: null }, { id: 'b', firedAt: null }], 1).length, 2)
  })

  it('normalizes rest documents', () => {
    assert.deepEqual(normalizeRestDoc(null, 'role-a'), { roleId: 'role-a', rests: [] })
    assert.deepEqual(normalizeRestDoc({ rests: [{ minutes: 1 }, null] }, 'role-a').rests, [{ minutes: 1 }])
  })

  it('labels every clock phase in Chinese', () => {
    assert.equal(humanStamp({ date: '2026-11-27', time: '14:05', phase: 'working' }), '2026-11-27 14:05（班内）')
    assert.equal(humanStamp({ date: '2026-11-27', time: '07:05', phase: 'before_work' }), '2026-11-27 07:05（未上班）')
    assert.equal(humanStamp({ date: '2026-11-27', time: '18:05', phase: 'after_work' }), '2026-11-27 18:05（已下班）')
    assert.equal(humanStamp({ date: '2026-11-27', time: '09:00', phase: 'off' }), '2026-11-27 09:00（停表）')
    assert.equal(humanStamp({ date: '2026-11-27', time: '09:00', phase: 'paused' }), '2026-11-27 09:00（已暂停）')
    assert.equal(humanStamp({ date: '2026-11-27', time: '09:00', phase: 'weird' }), '2026-11-27 09:00（weird）')
  })

  it('renders HH:mm in the clock zone and tolerates bad input', () => {
    assert.equal(clockTimeOf('2026-11-27T14:35:00.000Z', 'UTC'), '14:35')
    assert.equal(clockTimeOf('2026-11-27T14:35:00.000Z', 'Asia/Shanghai'), '22:35')
    assert.equal(clockTimeOf('nope', 'UTC'), '')
  })

  it('returns null shift without panel() and null fields for a sparse panel', () => {
    assert.equal(shiftOf(undefined), null)
    assert.equal(shiftOf({}), null)
    assert.equal(shiftOf({ panel: () => { throw new Error('boom') } }), null)
    assert.deepEqual(shiftOf({ panel: () => ({ startHour: 9 }) }), {
      startHour: 9,
      endHour: null,
      nextShiftStart: null,
      nextShiftEnd: null,
    })
  })

  it('probes role state helpers: setState, markResting, missing, throwing', async () => {
    assert.deepEqual(await applyRoleState(undefined, 'role-a', 'resting'), {
      applied: false,
      code: CODES.NO_ROLES,
    })
    assert.deepEqual(await applyRoleState({}, 'role-a', 'resting'), {
      applied: false,
      code: CODES.NO_STATE_SETTER,
    })
    assert.deepEqual(await applyRoleState(createFakeRoles(), 'role-a', 'resting'), {
      applied: true,
      code: null,
    })
    assert.deepEqual(await applyRoleState(createFakeRoles({ setter: 'throwing' }), 'role-a', 'resting'), {
      applied: false,
      code: CODES.STATE_FAILED,
    })
    const markOnly = createFakeRoles({ setter: 'markResting' })
    assert.equal((await applyRoleState(markOnly, 'role-a', 'resting')).applied, true)
    assert.equal((await applyRoleState(markOnly, 'role-a', 'idle')).code, CODES.NO_STATE_SETTER)
  })

  it('reads the previous role state tolerantly', () => {
    assert.equal(roleStateOf(createFakeRoles({ state: 'working' }), 'role-a'), 'working')
    assert.equal(roleStateOf(createFakeRoles({ roleId: 'role-b' }), 'role-a'), 'idle')
    const broken = createFakeRoles()
    broken.get = () => { throw new Error('boom') }
    assert.equal(roleStateOf(broken, 'role-a'), 'idle')
    assert.equal(roleStateOf(undefined, 'role-a'), 'idle')
  })

  it('reads missing, corrupt, and normal reminder documents', () => {
    const store = createFakeStore()
    assert.deepEqual(readReminderDoc(store, 'role-a').doc.items, [])
    store.writeJson('roles/role-a/reminders.json', [])
    assert.equal(readReminderDoc(store, 'role-a').code, CODES.STORE)
    const corrupt = createFakeStore({ corrupt: ['roles/role-a/reminders.json'] })
    assert.equal(readReminderDoc(corrupt, 'role-a').code, CODES.STORE)
    assert.equal(readReminderDoc(undefined, 'role-a').code, CODES.NO_STORE)
  })

  it('resolves callers only through the roles service', () => {
    assert.equal(callerRoleId(createFakeRoles(), {}), 'role-a')
    assert.equal(callerRoleId(createFakeRoles({ resolveCaller: () => undefined }), {}), undefined)
    assert.equal(callerRoleId({}, {}), undefined)
    assert.equal(callerRoleId({ resolveCaller: () => '' }, {}), undefined)
    assert.equal(callerRoleId({ resolveCaller: () => { throw new Error('boom') } }, {}), undefined)
  })
})
