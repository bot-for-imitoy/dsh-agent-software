/**
 * tasks.test.mjs — the explicit task lifecycle (`in_progress` → `done` | `stale`).
 *
 * The first trial ended with every delivered task still shown as `queued`, and
 * the attempted fix (guessing from `subagent/end`) was measured not to fire for
 * resident roles. The rule now is: only `complete_task` writes `done`, and a
 * timeout only ever writes `stale` — never `done`.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './helpers.mjs'
import {
  DEFAULT_STALE_HOURS,
  TASK_STATUSES,
  completeTaskRecord,
  createTaskRecord,
  findTask,
  hoursBetween,
  isOpenStatus,
  summarizeTasks,
  sweepTaskList,
} from '../lib/tasks.js'

const NOW = '2026-12-01T09:00:00.000Z'

test('a fresh task is in_progress with a virtual stamp', () => {
  const task = createTaskRecord({
    id: 'task-1',
    roleId: 'dev',
    title: '写代码',
    nowIso: NOW,
    clockIso: '2026-12-01T08:05:00',
  })
  assert.equal(task.status, 'in_progress')
  assert.equal(task.startedVirtual, '2026-12-01T08:05:00')
  assert.equal(task.completedAt, null)
  assert.deepEqual(TASK_STATUSES, ['scheduled', 'in_progress', 'done', 'stale', 'failed', 'cancelled'])
  assert.equal(isOpenStatus('queued'), true, 'legacy queued tasks are still open')
  assert.equal(isOpenStatus('stale'), false)
})

test('completeTaskRecord writes done once and keeps the first result', () => {
  const task = createTaskRecord({ id: 't', roleId: 'dev', title: 'x', nowIso: NOW })
  const first = completeTaskRecord(task, {
    result: '写完了',
    artifacts: ['client/snake/index.html', 42, ' '],
    by: 'dev',
    nowIso: '2026-12-01T10:00:00.000Z',
    clockIso: '2026-12-01T09:00:00',
  })
  assert.equal(first.changed, true)
  assert.equal(task.status, 'done')
  assert.equal(task.result, '写完了')
  assert.deepEqual(task.artifacts, ['client/snake/index.html'])
  assert.equal(task.completedVirtual, '2026-12-01T09:00:00')

  const second = completeTaskRecord(task, { result: 'again', by: 'dev', nowIso: '2026-12-01T11:00:00.000Z' })
  assert.equal(second.changed, false)
  assert.equal(task.result, '写完了')
})

test('the sweep only flips open tasks, and only after the virtual threshold', () => {
  const fresh = createTaskRecord({ id: 'a', roleId: 'dev', title: 'fresh', nowIso: NOW, clockIso: '2026-12-01T08:00:00' })
  const old = createTaskRecord({ id: 'b', roleId: 'dev', title: 'old', nowIso: NOW, clockIso: '2026-12-01T08:00:00' })
  const done = createTaskRecord({ id: 'c', roleId: 'dev', title: 'done', nowIso: NOW, clockIso: '2026-12-01T08:00:00' })
  completeTaskRecord(done, { nowIso: NOW, clockIso: '2026-12-01T08:10:00' })
  const tasks = [old, fresh, done]

  // One virtual hour in: nothing is stale yet.
  const early = sweepTaskList([...tasks], { nowIso: NOW, clockIso: '2026-12-01T09:00:00', staleAfterHours: 2 })
  assert.equal(early.changed, 0)

  // 2.5 virtual hours in: the two open tasks go stale, done is untouched.
  const late = sweepTaskList(tasks, { nowIso: NOW, clockIso: '2026-12-01T10:30:00', staleAfterHours: 2 })
  assert.equal(late.changed, 2)
  assert.equal(old.status, 'stale')
  assert.equal(fresh.status, 'stale')
  assert.equal(done.status, 'done', 'a delivered task must never be downgraded')
  assert.match(old.staleReason, /complete_task/)
  assert.equal(old.staleAfterHours, 2)
  // Virtual by contract: staleAt is company time, the wall clock is kept aside.
  assert.equal(old.staleAt, '2026-12-01T10:30:00', 'staleAt must be virtual')
  assert.equal(old.staleAtWall, NOW, 'staleAtWall keeps the wall clock for debugging')

  // threshold 0 disables the sweep entirely.
  const disabled = sweepTaskList([{ id: 'z', status: 'in_progress', startedVirtual: '2020-01-01T00:00:00' }], {
    nowIso: NOW, clockIso: '2026-12-01T10:00:00', staleAfterHours: 0,
  })
  assert.equal(disabled.changed, 0)
})

test('stale is counted separately from done and never as delivered', () => {
  const tasks = [
    createTaskRecord({ id: 'a', roleId: 'dev', title: 'done', nowIso: NOW, clockIso: '2026-12-01T08:00:00' }),
    createTaskRecord({ id: 'b', roleId: 'dev', title: 'stale', nowIso: NOW, clockIso: '2026-12-01T08:00:00' }),
    createTaskRecord({ id: 'c', roleId: 'qa', title: 'open', nowIso: NOW, clockIso: '2026-12-01T08:40:00' }),
  ]
  completeTaskRecord(tasks[0], { nowIso: NOW, clockIso: '2026-12-01T08:20:00' })
  sweepTaskList(tasks, { nowIso: NOW, clockIso: '2026-12-01T10:30:00', staleAfterHours: DEFAULT_STALE_HOURS })

  const view = summarizeTasks(
    [{ roleId: 'dev', roleName: '前端开发', tasks: [tasks[0], tasks[1]] }, { roleId: 'qa', roleName: '测试', tasks: [tasks[2]] }],
    { nowIso: NOW, clockIso: '2026-12-01T10:30:00' },
  )
  assert.deepEqual(view.counts, { in_progress: 1, done: 1, stale: 1, failed: 0, total: 3 })
  assert.equal(view.delivered, 1, 'stale must not count as delivered')
  const staleRow = view.rows.find(row => row.status === 'stale')
  assert.equal(staleRow.roleName, '前端开发')
  assert.equal(staleRow.hoursOpen, null)
  const openRow = view.rows.find(row => row.status === 'in_progress')
  assert.ok(openRow.hoursOpen > 1.5)
})

test('findTask/hoursBetween degrade cleanly', () => {
  assert.equal(findTask([{ id: 'a' }], 'a').id, 'a')
  assert.equal(findTask([{ id: 'a' }], ' b '), undefined)
  assert.equal(findTask(null, 'a'), undefined)
  assert.equal(hoursBetween('nope', 'also-nope'), null)
  assert.equal(hoursBetween('2026-12-01T08:00:00Z', '2026-12-01T10:30:00Z'), 2.5)
})

test('the service completes a role task and rejects a stranger task id', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const task = await h.service.assign(role.id, { title: '写设计文档' })
    assert.equal(task.status, 'in_progress')

    const completed = h.service.completeTask('ada', task.id, { result: '写完了', by: 'ada', artifacts: ['docs/a.md'] })
    assert.equal(completed.status, 'done')
    assert.equal(completed.completedBy, 'ada')
    assert.deepEqual(completed.artifacts, ['docs/a.md'])

    assert.throws(
      () => h.service.completeTask('ada', 'task-unknown', {}),
      error => error.code === 'E_TASK_NOT_FOUND' && /task-unknown/.test(error.message),
    )
    assert.throws(() => h.service.completeTask('ghost', task.id, {}), error => error.code === 'E_ROLE_NOT_FOUND')

    const view = h.service.tasks()
    assert.equal(view.counts.done, 1)
    assert.equal(view.rows[0].title, '写设计文档')
  } finally {
    h.cleanup()
  }
})

test('the service sweeps an overdue task to stale, never to done', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const task = await h.service.assign(role.id, { title: '会超时' })
    // Rewrite the stored task with a virtual start far in the past.
    const tasks = h.store.readJson('roles/ada/tasks.json')
    tasks[0].startedVirtual = '2026-01-01T08:00:00'
    h.store.writeJson('roles/ada/tasks.json', tasks)

    h.service.sweepStaleTasks()
    const stored = h.store.readJson('roles/ada/tasks.json')
    assert.equal(stored[0].status, 'stale')
    assert.equal(stored[0].status === 'done', false)
    const view = h.service.tasks()
    assert.equal(view.counts.stale, 1)
    assert.equal(view.delivered, 0)
    assert.equal(task.id, stored[0].id)
  } finally {
    h.cleanup()
  }
})
