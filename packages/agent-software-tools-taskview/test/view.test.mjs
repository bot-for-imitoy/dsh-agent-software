/**
 * view.test.mjs — normal, filter, error, degraded, and read-only paths.
 */
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { companyOverview, companyRoster, companyTasks, companyTodos } from '../lib/view.js'
import { createFakeRoles, createFakeStore, environment, seedRole } from './helpers.mjs'

const NOW = { now: () => ({ iso: '2026-11-27T12:00:00.000Z', date: '2026-11-27', time: '12:00' }) }

/**
 * Build a populated company and dispose it after the test.
 *
 * @param {import('node:test').TestContext} t test context
 * @param {object} [options] options
 * @returns {any} environment
 */
function fixture(t, options = {}) {
  const store = createFakeStore()
  t.after(() => store.dispose())
  seedRole(store, {
    id: 'ada',
    name: 'Ada',
    titleZh: '架构师',
    group: 'Architecture',
    state: 'working',
    wakeCount: 4,
    lastWakeAt: '2026-11-27T11:00:00.000Z',
    currentTask: { title: '设计任务', at: '2026-11-27T10:00:00.000Z' },
  }, [
    { id: 't1', title: '逾期项', body: '很长的正文'.repeat(100), done: false, dueAt: '2026-11-26T00:00:00.000Z', tags: ['urgent'], createdAt: '2026-11-20T00:00:00.000Z' },
    { id: 't2', title: '未来项', body: '', done: false, dueAt: '2026-11-28T00:00:00.000Z', tags: [], createdAt: '2026-11-21T00:00:00.000Z' },
    { id: 't3', title: '完成项', body: '', done: true, dueAt: null, tags: [], createdAt: '2026-11-19T00:00:00.000Z' },
  ], [
    { id: 'k1', title: '设计任务', status: 'working', createdAt: '2026-11-27T09:00:00.000Z', updatedAt: '2026-11-27T10:00:00.000Z' },
    { id: 'k2', title: '失败任务', status: 'failed', error: '超时', createdAt: '2026-11-27T08:00:00.000Z', updatedAt: '2026-11-27T08:30:00.000Z' },
  ])
  seedRole(store, {
    id: 'bob',
    name: 'Bob',
    titleZh: '测试',
    group: 'Quality',
    state: 'idle',
    sessionId: 'session-bob',
  }, [
    { id: 't4', title: 'Bob 待办', done: false, dueAt: null },
  ], [])
  seedRole(store, {
    id: 'old',
    name: 'Old',
    titleZh: '前员工',
    group: 'Quality',
    state: 'offline',
    retired: true,
    sessionId: null,
  }, [], [])
  return environment({ store, clock: NOW, ...options })
}

describe('company_overview', () => {
  it('aggregates roles, todos, tasks, and recent wakes from disk', async t => {
    const env = fixture(t)
    const result = await companyOverview({}, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.roles.total, 3)
    assert.equal(result.roles.active, 2)
    assert.equal(result.roles.retired, 1)
    assert.equal(result.roles.byState.working, 1)
    assert.equal(result.roles.byState.idle, 1)
    assert.equal(result.roles.byState.offline, 1)
    assert.equal(result.roles.source, 'disk')
    assert.equal(result.todos.total, 4)
    assert.equal(result.todos.open, 3)
    assert.equal(result.todos.done, 1)
    assert.equal(result.todos.overdue, 1)
    assert.equal(result.tasks.total, 2)
    assert.equal(result.tasks.in_progress, 1, 'legacy working counts as in_progress')
    assert.equal(result.tasks.stale, 0)
    assert.equal(result.tasks.delivered, 0)
    assert.equal(result.tasks.failed, 1)
    assert.equal(result.recentWakes.length, 1)
    assert.equal(result.readOnly, true)
  })

  it('uses the roles service when it is present', async t => {
    const env = fixture(t)
    const roles = createFakeRoles([
      { id: 'ada', name: 'Ada', titleZh: '架构师', group: 'Architecture', state: 'working', retired: false, sessionId: 'session-ada', wakeCount: 1, lastWakeAt: null, currentTask: null, createdAt: null },
    ])
    const result = await companyOverview({}, { ...env, ctx: { get: name => (name === 'agentSoftwareRoles' ? roles : env.ctx.get(name)), logger: env.ctx.logger } })
    assert.equal(result.roles.source, 'service')
    assert.equal(result.roles.total, 1)
  })
})

describe('company_roster', () => {
  it('lists active roles with todo/task counts and hides retired by default', async t => {
    const env = fixture(t)
    const result = await companyRoster({}, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.count, 2)
    const ada = result.roles.find(role => role.id === 'ada')
    assert.equal(ada.todos.open, 2)
    assert.equal(ada.todos.overdue, 1)
    assert.equal(ada.tasks.open, 1)
    assert.equal(ada.tasks.failed, 1)
    assert.equal(ada.currentTask.title, '设计任务')
    assert.equal(result.source, 'disk')
  })

  it('filters by group, state, and retired inclusion', async t => {
    const env = fixture(t)
    const quality = await companyRoster({ group: 'quality' }, env)
    assert.deepEqual(quality.roles.map(role => role.id), ['bob'])

    const working = await companyRoster({ state: 'working' }, env)
    assert.deepEqual(working.roles.map(role => role.id), ['ada'])

    const retired = await companyRoster({ state: 'retired', includeRetired: true }, env)
    assert.deepEqual(retired.roles.map(role => role.id), ['old'])

    const retiredWithoutFlag = await companyRoster({ state: 'retired' }, env)
    assert.deepEqual(retiredWithoutFlag.roles.map(role => role.id), ['old'], 'state=retired implies inclusion')

    const all = await companyRoster({ includeRetired: true }, env)
    assert.equal(all.count, 3)

    const limited = await companyRoster({ limit: 1 }, env)
    assert.equal(limited.count, 1)
    assert.equal(limited.total, 2)
  })

  it('rejects invalid filters and limits', async t => {
    const env = fixture(t)
    assert.equal((await companyRoster({ state: 'sleeping' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await companyRoster({ limit: 0 }, env)).code, 'E_BAD_ARGS')
    assert.equal((await companyRoster({ limit: 5000 }, env)).code, 'E_BAD_ARGS')
  })
})

describe('company_todos', () => {
  it('aggregates todos across roles, sorted overdue first', async t => {
    const env = fixture(t)
    const result = await companyTodos({}, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.total, 3)
    assert.equal(result.counts.open, 3)
    assert.equal(result.counts.done, 1)
    assert.equal(result.counts.overdue, 1)
    assert.equal(result.todos[0].id, 't1')
    assert.equal(result.todos[0].overdue, true)
    assert.equal(result.todos[0].roleId, 'ada')
    assert.equal(result.todos[0].preview.length > 50, true, 'preview is kept short')
  })

  it('filters by role, status, overdue, and limit', async t => {
    const env = fixture(t)
    const bob = await companyTodos({ roleId: 'bob' }, env)
    assert.deepEqual(bob.todos.map(todo => todo.id), ['t4'])

    const done = await companyTodos({ status: 'done' }, env)
    assert.deepEqual(done.todos.map(todo => todo.id), ['t3'])

    const all = await companyTodos({ status: 'all' }, env)
    assert.equal(all.total, 4)

    const overdue = await companyTodos({ overdueOnly: true }, env)
    assert.deepEqual(overdue.todos.map(todo => todo.id), ['t1'])

    const limited = await companyTodos({ limit: 1 }, env)
    assert.equal(limited.count, 1)

    const previewless = await companyTodos({}, { ...env, getConfig: () => ({ todoPreviewChars: 0 }) })
    assert.equal(previewless.todos.find(todo => todo.id === 't1').preview, '')
  })

  it('reports unknown roles and invalid arguments', async t => {
    const env = fixture(t)
    assert.equal((await companyTodos({ roleId: 'nobody' }, env)).code, 'E_ROLE_NOT_FOUND')
    assert.equal((await companyTodos({ roleId: '../x' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await companyTodos({ status: 'waiting' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await companyTodos({ limit: 0 }, env)).code, 'E_BAD_ARGS')
  })
})

describe('company_tasks', () => {
  it('aggregates the task board and counts every status', async t => {
    const env = fixture(t)
    const result = await companyTasks({}, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.total, 2)
    assert.equal(result.byStatus.in_progress, 1, 'legacy working normalizes to in_progress')
    assert.equal(result.byStatus.delivered, 0, 'nothing is delivered in this fixture')
    assert.equal(result.byStatus.failed, 1)
    assert.equal(result.tasks[0].id, 'k1', 'newest updated first')
    assert.equal(result.tasks[0].current, true)
  })

  it('filters by status and role, and reports failures', async t => {
    const env = fixture(t)
    const failed = await companyTasks({ status: 'failed' }, env)
    assert.equal(failed.total, 1)
    assert.equal(failed.tasks[0].error, '超时')

    const bob = await companyTasks({ roleId: 'bob' }, env)
    assert.equal(bob.total, 0)

    assert.equal((await companyTasks({ status: 'nope' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await companyTasks({ roleId: 'nobody' }, env)).code, 'E_ROLE_NOT_FOUND')
  })
})

describe('read-only and degradation', () => {
  it('never calls a store write method', async t => {
    const env = fixture(t)
    await companyOverview({}, env)
    await companyRoster({ includeRetired: true }, env)
    await companyTodos({ status: 'all' }, env)
    await companyTasks({}, env)
    assert.deepEqual(env.store.writes, [], 'the views must not write')
  })

  it('is callable by the human main session and by a role session alike', async t => {
    const env = fixture(t)
    const human = await companyOverview({}, { ...env, agent: { id: 'human-root' } })
    const role = await companyOverview({}, { ...env, agent: { id: 'session-ada' } })
    assert.equal(human.ok, true)
    assert.equal(role.ok, true)
    assert.deepEqual(human.roles, role.roles)
  })

  it('returns E_NO_STORE when the store is missing', async t => {
    const env = fixture(t)
    const bare = { ...env, ctx: { get: () => undefined, logger: env.ctx.logger } }
    for (const call of [companyOverview, companyRoster, companyTodos, companyTasks]) {
      const result = await call({}, bare)
      assert.equal(result.ok, false)
      assert.equal(result.code, 'E_NO_STORE')
    }
  })

  it('tolerates malformed todo/task files', async t => {
    const env = fixture(t)
    env.store.seed('roles/ada/todos.json', ['not-an-object'])
    env.store.seed('roles/ada/tasks.json', { nope: true })
    const result = await companyTodos({}, env)
    assert.equal(result.ok, true)
    const tasks = await companyTasks({}, env)
    assert.equal(tasks.ok, true)
    assert.equal(tasks.total, 0)
  })
})

describe('client channel visibility (A2)', () => {
  it('company_overview shows how many client requests wait for the human', async t => {
    const env = fixture(t)
    const inner = env.ctx
    env.ctx = {
      ...inner,
      get: name => (name === 'agentSoftwareClient'
        ? { panel: () => ({ ok: true, total: 3, unread: 2, awaitingReply: 2 }) }
        : inner.get(name)),
    }
    const result = await companyOverview({}, env)
    assert.equal(result.ok, true)
    assert.deepEqual(result.client, { unread: 2, awaitingReply: 2, total: 3 }, 'the waiting list is visible where the human looks')
  })
})

describe('episode filtering (R3-1)', () => {
  it('shows current-episode tasks and hides legacy/stale ones', async t => {
    const env = fixture(t)
    const store = env.ctx.get('agentSoftwareStore')
    writeFileSync(path.join(store.root, 'episode.json'), JSON.stringify({ id: 'ep-2', startedAt: '2026-12-02T00:00:00.000Z', startedDayIndex: 2 }))
    writeFileSync(path.join(store.root, 'roles/ada/tasks.json'), JSON.stringify([
      { id: 'old-1', title: '上一单', status: 'done', episode: 'ep-1', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
      { id: 'new-1', title: '本单', status: 'in_progress', episode: 'ep-2', createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' },
      { id: 'legacy', title: '无 episode 的历史任务', status: 'done', createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z' },
    ]))
    const result = await companyTasks({}, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual(result.tasks.map(row => row.id), ['new-1'])
    assert.equal(result.byStatus.in_progress, 1)
    assert.equal(result.byStatus.done, 0, 'archived/legacy tasks must not be counted')
  })

  it('keeps showing everything when the company has no episode yet', async t => {
    const env = fixture(t)
    const store = env.ctx.get('agentSoftwareStore')
    rmSync(path.join(store.root, 'episode.json'), { force: true })
    const result = await companyTasks({}, env)
    assert.equal(result.ok, true)
    assert.equal(result.total, 2, 'legacy companies without episode.json are unaffected')
  })
})
