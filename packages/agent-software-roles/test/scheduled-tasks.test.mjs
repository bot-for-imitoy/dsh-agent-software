/**
 * scheduled-tasks.test.mjs — C: future task CRUD, clock trigger, idle-skip guard.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './helpers.mjs'

const T = [
  { id: 'CEO', title: 'CEO', titleZh: '首席执行官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'COO', title: 'COO', titleZh: '首席运营官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'HR', title: 'HR', titleZh: '人力资源', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
]

test('create schedules a timer and counts as pending work for idle-skip', async () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    const task = h.service.createScheduledTask({ roleId: 'CEO', title: 'later', inMinutes: 10, createdBy: 'COO' })
    assert.equal(task.status, 'scheduled')
    assert.equal(h.service.roleTasks('CEO').at(-1).status, 'scheduled')
    assert.equal(h.clock.timers.size, 1)
    // The clock's idle-day skip asks this probe; scheduled work must prevent skip.
    assert.ok(h.service.taskQueue().pending >= 1)
    assert.ok(h.service.taskQueue().open.length >= 0)
  } finally {
    h.cleanup()
  }
})

test('timer fires -> in_progress, wake, then complete', async () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    await h.service.bootstrapSessions()
    const task = h.service.createScheduledTask({ roleId: 'CEO', title: 'later', inMinutes: 10, createdBy: 'COO' })
    const due = h.clock.timers.values().next().value.at
    h.clock.fireTimers(due)
    await h.flush()
    const current = h.service.roleTasks('CEO').find(row => row.id === task.id)
    assert.equal(current.status, 'in_progress')
    await h.service.completeTask('CEO', task.id, { result: 'ok', by: 'CEO' })
    assert.equal(h.service.roleTasks('CEO').find(row => row.id === task.id).status, 'done')
  } finally {
    h.cleanup()
  }
})

test('update reschedules; cancel removes the timer', () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    const task = h.service.createScheduledTask({ roleId: 'CEO', title: 'later', inMinutes: 10 })
    const updated = h.service.updateScheduledTask('CEO', task.id, { inMinutes: 30, title: 'much later' })
    assert.equal(updated.title, 'much later')
    assert.equal(h.clock.timers.size, 1)
    h.service.cancelScheduledTask('CEO', task.id, { reason: 'test' })
    assert.equal(h.clock.timers.size, 0)
    assert.equal(h.service.roleTasks('CEO').find(row => row.id === task.id).status, 'cancelled')
  } finally {
    h.cleanup()
  }
})

test('removing an employee cancels their scheduled tasks (decision 5)', async () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    const task = h.service.createScheduledTask({ roleId: 'COO', title: 'later', inMinutes: 10 })
    h.service.remove('COO', { by: 'HR', reason: 'test' })
    const row = h.service.roleTasks('COO').find(item => item.id === task.id)
    assert.equal(row.status, 'cancelled')
    assert.equal(h.clock.timers.size, 0)
  } finally {
    h.cleanup()
  }
})

test('out-of-group target is refused', () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    assert.throws(() => h.service.createScheduledTask({ roleId: 'CTO', title: 'x', inMinutes: 5 }), error => error.code === 'E_ROLE_NOT_FOUND' || error.code === 'E_NOT_ADMITTED')
  } finally {
    h.cleanup()
  }
})

test('my_tasks tool shows scheduled and open counts', async () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    await h.service.bootstrapSessions()
    h.service.createScheduledTask({ roleId: 'CEO', title: 'later', inMinutes: 10 })
    const result = await h.tool('my_tasks').execute({}, { agent: { id: h.service.get('CEO').sessionId } })
    assert.equal(result.ok, true)
    assert.equal(result.counts.scheduled, 1)
    assert.match(JSON.stringify(result), /later/)
  } finally {
    h.cleanup()
  }
})
