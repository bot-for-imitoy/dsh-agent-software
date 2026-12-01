/**
 * todo.test.mjs — unit tests for todo storage, reminders, identity and errors.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createCtx, createFakeClock, createFakeRoles, createFakeStore } from './helpers.mjs'
import {
  CODES,
  countItems,
  normalizeTags,
  parseDueAt,
  reminderAtIso,
  reminderWakeText,
  resumeReminders,
  sortItems,
  todoAdd,
  todoDelete,
  todoList,
  todoUpdate,
} from '../lib/todo.js'
import { panel } from '../lib/panel.js'

const NOW = '2026-03-02T09:00:00.000Z'
const PATH = 'roles/role-a/todos.json'
const INBOX = 'roles/role-a/inbox.jsonl'

/**
 * Build one plugin configuration.
 *
 * @param {Record<string, any>} [overrides] changed fields
 * @returns {any} configuration
 */
function config(overrides = {}) {
  return { defaultRemindMinutes: 15, maxItems: 500, wakeMaxChars: 500, ...overrides }
}

/**
 * Build one handler environment with all services available by default.
 *
 * @param {object} [options]
 * @param {any} [options.store] store double
 * @param {any} [options.rolesDouble] roles double
 * @param {any} [options.clock] clock double; `null` removes the service
 * @param {any} [options.state] shared timer map
 * @param {any} [options.config] plugin config
 * @returns {any} environment
 */
function environment({
  store = createFakeStore(),
  rolesDouble = createFakeRoles(),
  clock = createFakeClock(),
  state = { timers: new Map() },
  config: cfg = config(),
} = {}) {
  /** @type {Record<string, any>} */
  const services = { agentSoftwareStore: store, agentSoftwareRoles: rolesDouble }
  if (clock !== null && clock !== undefined) services.companyClock = clock
  const ctx = createCtx(services)
  return { ctx, store, roles: rolesDouble, clock, state, agent: { id: 'session-1' }, getConfig: () => cfg, log: () => {} }
}

/**
 * Build one persisted todo item.
 *
 * @param {Record<string, any>} [overrides] changed fields
 * @returns {any} item
 */
function makeItem(overrides = {}) {
  return {
    id: 'todo-seed',
    title: '待办',
    body: '',
    tags: [],
    done: false,
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-01T00:00:00.000Z',
    dueAt: null,
    reminder: { at: null, registered: false, timerId: null, firedAt: null },
    ...overrides,
  }
}

/**
 * Seed the role's todo file.
 *
 * @param {any} env environment
 * @param {any[]} items items
 * @param {string} [roleId] role id
 * @returns {void}
 */
function seed(env, items, roleId = 'role-a') {
  env.store.writeJson(`roles/${roleId}/todos.json`, { roleId, updatedAt: NOW, items })
}

describe('todo_add', () => {
  it('adds an item with defaults and persists it', async () => {
    const env = environment()
    const result = await todoAdd({ title: '  写周报  ', body: '  本周进展  ', tags: ['工作', ' 工作 ', ''] }, env)

    assert.equal(result.ok, true)
    assert.match(result.id, /^todo-/)
    assert.equal(result.item.id, result.id)
    assert.equal(result.item.title, '写周报')
    assert.equal(result.item.body, '本周进展')
    assert.deepEqual(result.item.tags, ['工作'])
    assert.equal(result.item.done, false)
    assert.equal(result.item.dueAt, null)
    assert.equal(result.item.createdAt, NOW)
    assert.deepEqual(result.item.reminder, { at: null, registered: false, timerId: null, firedAt: null })

    const doc = env.store.readJson(PATH)
    assert.equal(doc.roleId, 'role-a')
    assert.equal(doc.updatedAt, NOW)
    assert.equal(doc.items.length, 1)
    assert.deepEqual(doc.items[0], result.item)
  })

  it('registers a clock timer for a due date', async () => {
    const env = environment()
    const result = await todoAdd({ title: '评审', dueAt: '2026-03-02T10:00:00.000Z', remindMinutes: 10 }, env)

    assert.equal(result.ok, true)
    assert.equal(result.item.dueAt, '2026-03-02T10:00:00.000Z')
    assert.equal(result.item.reminder.at, '2026-03-02T09:50:00.000Z')
    assert.equal(result.item.reminder.registered, true)
    assert.equal(result.item.reminder.timerId, 'timer-1')
    assert.deepEqual(env.clock.cancelled, [])
    assert.equal(env.clock.pending().length, 1)
    assert.equal(env.clock.pending()[0].at, '2026-03-02T09:50:00.000Z')
    assert.equal(env.state.timers.get(result.id), 'timer-1')
    assert.equal(env.store.readJson(PATH).items[0].reminder.timerId, 'timer-1')
  })

  it('uses the configured defaultRemindMinutes', async () => {
    const env = environment({ config: config({ defaultRemindMinutes: 30 }) })
    const result = await todoAdd({ title: '周会', dueAt: '2026-03-02T10:00:00.000Z' }, env)
    assert.equal(result.item.reminder.at, '2026-03-02T09:30:00.000Z')
    assert.equal(result.item.reminder.registered, true)
  })

  it('saves the item with E_NO_CLOCK when the clock is missing', async () => {
    const env = environment({ clock: null })
    const result = await todoAdd({ title: '交报告', dueAt: '2026-03-02T10:00:00.000Z' }, env)

    assert.equal(result.ok, true)
    assert.equal(result.item.reminder.at, '2026-03-02T09:45:00.000Z')
    assert.equal(result.item.reminder.registered, false)
    assert.equal(result.item.reminder.timerId, null)
    assert.equal(result.item.reminder.code, CODES.NO_CLOCK)
    assert.equal(env.store.readJson(PATH).items.length, 1)
    assert.equal(env.store.readJson(PATH).items[0].reminder.code, CODES.NO_CLOCK)
  })

  it('keeps the item with E_CLOCK when scheduleTimer throws', async () => {
    const clock = createFakeClock()
    clock.scheduleTimer = () => { throw new Error('clock boom') }
    const env = environment({ clock })
    const result = await todoAdd({ title: '交报告', dueAt: '2026-03-02T10:00:00.000Z' }, env)

    assert.equal(result.ok, true)
    assert.equal(result.item.reminder.registered, false)
    assert.equal(result.item.reminder.code, CODES.CLOCK)
    assert.equal(env.store.readJson(PATH).items.length, 1)
  })

  it('rejects bad arguments before touching services', async () => {
    const ctx = createCtx({})
    const env = { ctx, agent: {}, getConfig: config, log: () => {} }
    const cases = [
      {},
      { title: '   ' },
      { title: 'x', dueAt: 'not-a-date' },
      { title: 'x', dueAt: 123 },
      { title: 'x', remindMinutes: -1 },
      { title: 'x', remindMinutes: 10081 },
      { title: 'x', remindMinutes: 1.5 },
      { title: 'x', remindMinutes: '15' },
      { title: 'x', tags: 'work' },
    ]
    for (const args of cases) {
      const result = await todoAdd(args, env)
      assert.equal(result.ok, false, JSON.stringify(args))
      assert.equal(result.code, CODES.BAD_ARGS, JSON.stringify(args))
    }
  })

  it('rejects adding beyond maxItems', async () => {
    const env = environment({ config: config({ maxItems: 1 }) })
    const first = await todoAdd({ title: '第一条' }, env)
    assert.equal(first.ok, true)

    const second = await todoAdd({ title: '第二条' }, env)
    assert.equal(second.ok, false)
    assert.equal(second.code, CODES.TODO_LIMIT)
    assert.equal(second.limit, 1)
    assert.equal(env.store.readJson(PATH).items.length, 1)
  })
})

describe('todo_list', () => {
  it('sorts by due date ascending with undated items last', async () => {
    const env = environment()
    await todoAdd({ title: '下午', dueAt: '2026-03-02T12:00:00.000Z' }, env)
    await todoAdd({ title: '上午', dueAt: '2026-03-02T10:00:00.000Z' }, env)
    await todoAdd({ title: '无期限' }, env)

    const result = await todoList({}, env)
    assert.equal(result.ok, true)
    assert.deepEqual(result.items.map(item => item.title), ['上午', '下午', '无期限'])
    assert.equal(result.total, 3)
    assert.deepEqual(result.counts, { open: 3, done: 0, overdue: 0 })
  })

  it('breaks a due-date tie by createdAt', async () => {
    const env = environment()
    seed(env, [
      makeItem({ id: 'todo-b', title: '后建', dueAt: '2026-03-02T11:00:00.000Z', createdAt: '2026-03-01T02:00:00.000Z' }),
      makeItem({ id: 'todo-a', title: '先建', dueAt: '2026-03-02T11:00:00.000Z', createdAt: '2026-03-01T01:00:00.000Z' }),
    ])
    const result = await todoList({ status: 'all' }, env)
    assert.deepEqual(result.items.map(item => item.id), ['todo-a', 'todo-b'])
  })

  it('filters by status and reports open/done/overdue counts', async () => {
    const env = environment()
    seed(env, [
      makeItem({ id: 'overdue', title: '逾期', dueAt: '2026-03-02T08:00:00.000Z' }),
      makeItem({ id: 'future', title: '将来', dueAt: '2026-03-03T08:00:00.000Z' }),
      makeItem({ id: 'done-future', title: '已完成', done: true, dueAt: '2026-03-03T09:00:00.000Z' }),
      makeItem({ id: 'done-none', title: '已完成无期限', done: true }),
    ])

    const open = await todoList({}, env)
    assert.deepEqual(open.items.map(item => item.id), ['overdue', 'future'])
    assert.deepEqual(open.counts, { open: 2, done: 2, overdue: 1 })

    const done = await todoList({ status: 'done' }, env)
    assert.deepEqual(done.items.map(item => item.id), ['done-future', 'done-none'])
    assert.deepEqual(done.counts, { open: 2, done: 2, overdue: 1 })

    const all = await todoList({ status: 'all' }, env)
    assert.equal(all.items.length, 4)

    const bad = await todoList({ status: 'weird' }, env)
    assert.equal(bad.ok, false)
    assert.equal(bad.code, CODES.BAD_ARGS)
  })

  it('filters by dueBefore (inclusive) and limits the page', async () => {
    const env = environment()
    seed(env, [
      makeItem({ id: 'early', dueAt: '2026-03-02T09:00:00.000Z' }),
      makeItem({ id: 'late', dueAt: '2026-03-02T12:00:00.000Z' }),
      makeItem({ id: 'none' }),
    ])

    const before = await todoList({ status: 'all', dueBefore: '2026-03-02T10:00:00.000Z' }, env)
    assert.deepEqual(before.items.map(item => item.id), ['early'])
    assert.equal(before.total, 1)

    const inclusive = await todoList({ status: 'all', dueBefore: '2026-03-02T12:00:00.000Z' }, env)
    assert.deepEqual(inclusive.items.map(item => item.id), ['early', 'late'])

    const limited = await todoList({ status: 'all', limit: 1 }, env)
    assert.equal(limited.items.length, 1)
    assert.equal(limited.total, 3)

    const badBefore = await todoList({ dueBefore: 'nope' }, env)
    assert.equal(badBefore.code, CODES.BAD_ARGS)

    for (const limit of [0, 201, 1.5, '2']) {
      const bad = await todoList({ limit }, env)
      assert.equal(bad.code, CODES.BAD_ARGS, JSON.stringify(limit))
    }
  })

  it('returns zero counts for an empty role', async () => {
    const result = await todoList({}, environment())
    assert.deepEqual(result.items, [])
    assert.deepEqual(result.counts, { open: 0, done: 0, overdue: 0 })
    assert.equal(result.total, 0)
  })
})

describe('todo_update', () => {
  it('updates title, body and tags without touching reminders', async () => {
    const env = environment()
    const added = await todoAdd({ title: '旧', body: '旧说明', tags: ['a'] }, env)

    const result = await todoUpdate({ id: added.id, title: '新', body: '新说明', tags: ['b', 'b'] }, env)
    assert.equal(result.ok, true)
    assert.equal(result.item.title, '新')
    assert.equal(result.item.body, '新说明')
    assert.deepEqual(result.item.tags, ['b'])
    assert.equal(result.item.done, false)
    assert.deepEqual(env.clock.cancelled, [])
    assert.equal(env.store.readJson(PATH).items[0].title, '新')
  })

  it('cancels the old timer and schedules a new one for a new due date', async () => {
    const env = environment()
    const added = await todoAdd({ title: '评审', dueAt: '2026-03-02T10:00:00.000Z', remindMinutes: 10 }, env)
    assert.equal(added.item.reminder.timerId, 'timer-1')

    const result = await todoUpdate({ id: added.id, dueAt: '2026-03-02T11:00:00.000Z', remindMinutes: 5 }, env)
    assert.equal(result.ok, true)
    assert.equal(result.item.dueAt, '2026-03-02T11:00:00.000Z')
    assert.equal(result.item.reminder.at, '2026-03-02T10:55:00.000Z')
    assert.equal(result.item.reminder.timerId, 'timer-2')
    assert.equal(result.item.reminder.registered, true)
    assert.deepEqual(env.clock.cancelled, ['timer-1'])
    assert.equal(env.state.timers.get(added.id), 'timer-2')
    assert.equal(env.store.readJson(PATH).items[0].reminder.timerId, 'timer-2')
  })

  it('cancels on done=true and re-arms on done=false', async () => {
    const env = environment()
    const added = await todoAdd({ title: '任务', dueAt: '2026-03-02T10:00:00.000Z', remindMinutes: 10 }, env)
    const reminderAt = added.item.reminder.at

    const done = await todoUpdate({ id: added.id, done: true }, env)
    assert.equal(done.item.done, true)
    assert.equal(done.item.reminder.registered, false)
    assert.equal(done.item.reminder.timerId, null)
    assert.equal(done.item.reminder.at, reminderAt)
    assert.deepEqual(env.clock.cancelled, ['timer-1'])

    const reopened = await todoUpdate({ id: added.id, done: false }, env)
    assert.equal(reopened.item.done, false)
    assert.equal(reopened.item.reminder.registered, true)
    assert.equal(reopened.item.reminder.timerId, 'timer-2')
    assert.equal(reopened.item.reminder.at, reminderAt)
  })

  it('recomputes the reminder time when the due date changes while done', async () => {
    const env = environment()
    const added = await todoAdd({ title: '任务', dueAt: '2026-03-02T10:00:00.000Z', remindMinutes: 10 }, env)
    await todoUpdate({ id: added.id, done: true }, env)

    const moved = await todoUpdate({ id: added.id, dueAt: '2026-03-02T12:00:00.000Z' }, env)
    assert.equal(moved.item.dueAt, '2026-03-02T12:00:00.000Z')
    assert.equal(moved.item.reminder.at, '2026-03-02T11:45:00.000Z')
    assert.equal(moved.item.reminder.registered, false)

    const reopened = await todoUpdate({ id: added.id, done: false }, env)
    assert.equal(reopened.item.reminder.at, '2026-03-02T11:45:00.000Z')
    assert.equal(reopened.item.reminder.registered, true)
    assert.equal(reopened.item.reminder.timerId, 'timer-2')
  })

  it('clears the due date and reminder when dueAt is empty', async () => {
    const env = environment()
    const added = await todoAdd({ title: '临时', dueAt: '2026-03-02T10:00:00.000Z' }, env)

    const result = await todoUpdate({ id: added.id, dueAt: '' }, env)
    assert.equal(result.ok, true)
    assert.equal(result.item.dueAt, null)
    assert.equal(result.item.reminder.at, null)
    assert.equal(result.item.reminder.registered, false)
    assert.equal(result.item.reminder.timerId, null)
    assert.deepEqual(env.clock.cancelled, ['timer-1'])
  })

  it('rejects unknown ids with E_NO_TODO', async () => {
    const result = await todoUpdate({ id: 'todo-nope', title: 'x' }, environment())
    assert.equal(result.ok, false)
    assert.equal(result.code, CODES.NO_TODO)
    assert.equal(result.id, 'todo-nope')
  })

  it('rejects malformed updates', async () => {
    const env = environment()
    const cases = [
      {},
      { id: '' },
      { id: 'todo-x' },
      { id: 'todo-x', done: 'true' },
      { id: 'todo-x', title: '   ' },
      { id: 'todo-x', dueAt: 'nope' },
      { id: 'todo-x', remindMinutes: 20_000 },
      { id: 'todo-x', tags: 'no' },
    ]
    for (const args of cases) {
      const result = await todoUpdate(args, env)
      assert.equal(result.code, CODES.BAD_ARGS, JSON.stringify(args))
    }
  })
})

describe('todo_delete', () => {
  it('removes the item and cancels its timer', async () => {
    const env = environment()
    const added = await todoAdd({ title: '删我', dueAt: '2026-03-02T10:00:00.000Z' }, env)

    const result = await todoDelete({ id: added.id }, env)
    assert.equal(result.ok, true)
    assert.equal(result.deleted, true)
    assert.equal(result.id, added.id)
    assert.deepEqual(env.clock.cancelled, ['timer-1'])
    assert.equal(env.store.readJson(PATH).items.length, 0)
    assert.equal(env.state.timers.size, 0)

    const again = await todoDelete({ id: added.id }, env)
    assert.equal(again.code, CODES.NO_TODO)

    const bad = await todoDelete({}, env)
    assert.equal(bad.code, CODES.BAD_ARGS)
  })
})

describe('identity and service degradation', () => {
  it('returns E_NO_STORE for every tool without a store', async () => {
    const env = { ctx: createCtx({}), agent: {}, getConfig: config, log: () => {}, state: { timers: new Map() } }
    const calls = [
      () => todoAdd({ title: 'x' }, env),
      () => todoList({}, env),
      () => todoUpdate({ id: 'todo-x', title: 'y' }, env),
      () => todoDelete({ id: 'todo-x' }, env),
    ]
    for (const call of calls) {
      const result = await call()
      assert.equal(result.ok, false)
      assert.equal(result.code, CODES.NO_STORE)
    }
  })

  it('returns E_NO_ROLE when the roles service is missing', async () => {
    const store = createFakeStore()
    const env = {
      ctx: createCtx({ agentSoftwareStore: store }),
      agent: {},
      getConfig: config,
      log: () => {},
      state: { timers: new Map() },
    }
    const calls = [
      () => todoAdd({ title: 'x' }, env),
      () => todoList({}, env),
      () => todoUpdate({ id: 'todo-x', title: 'y' }, env),
      () => todoDelete({ id: 'todo-x' }, env),
    ]
    for (const call of calls) {
      const result = await call()
      assert.equal(result.ok, false)
      assert.equal(result.code, CODES.NO_ROLE)
    }
  })

  it('returns E_NO_ROLE when resolveCaller maps nothing', async () => {
    const env = environment({ rolesDouble: createFakeRoles({ resolveCaller: () => undefined }) })
    const result = await todoAdd({ title: 'x' }, env)
    assert.equal(result.ok, false)
    assert.equal(result.code, CODES.NO_ROLE)
    assert.equal(env.clock.pending().length, 0)
  })
})

describe('reminders', () => {
  it('writes the inbox line and wakes the role when the timer fires', async () => {
    const env = environment()
    const added = await todoAdd({ title: '交周报', body: '别忘了附件', dueAt: '2026-03-02T10:00:00.000Z', remindMinutes: 0 }, env)
    assert.equal(added.item.reminder.timerId, 'timer-1')
    assert.equal(added.item.reminder.at, '2026-03-02T10:00:00.000Z')

    assert.equal(env.clock.fire('timer-1'), true)

    const inbox = env.store.readJsonl(INBOX)
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].kind, 'reminder')
    assert.equal(inbox[0].from, 'system')
    assert.equal(inbox[0].fromName, '待办提醒')
    assert.equal(inbox[0].to, 'role-a')
    assert.equal(inbox[0].todoId, added.id)
    assert.match(inbox[0].id, /^rem-/)
    assert.match(inbox[0].message, /交周报/)
    assert.match(inbox[0].message, /别忘了附件/)

    assert.equal(env.roles.wakes.length, 1)
    assert.equal(env.roles.wakes[0].id, 'role-a')
    assert.match(env.roles.wakes[0].text, /交周报/)

    const doc = env.store.readJson(PATH)
    assert.equal(typeof doc.items[0].reminder.firedAt, 'string')
    assert.equal(doc.items[0].reminder.registered, false)
    assert.equal(doc.items[0].reminder.timerId, null)
    assert.equal(env.state.timers.size, 0)
  })

  it('swallows a synchronous wake throw when a reminder fires', async () => {
    const roles = createFakeRoles({ wake: () => { throw new Error('boom') } })
    const env = environment({ rolesDouble: roles })
    const added = await todoAdd({ title: '提醒', dueAt: '2026-03-02T10:00:00.000Z' }, env)

    assert.doesNotThrow(() => env.clock.fire(added.item.reminder.timerId))
    assert.equal(env.store.readJsonl(INBOX).length, 1)
    assert.equal(env.store.readJson(PATH).items[0].reminder.registered, false)
  })

  it('swallows a rejected wake promise when a reminder fires', async () => {
    const roles = createFakeRoles({ wake: () => Promise.reject(new Error('nope')) })
    const env = environment({ rolesDouble: roles })
    const added = await todoAdd({ title: '提醒', dueAt: '2026-03-02T10:00:00.000Z' }, env)

    env.clock.fire(added.item.reminder.timerId)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(env.store.readJsonl(INBOX).length, 1)
    assert.equal(env.roles.wakes.length, 1)
  })

  it('tolerates a reminder firing after the item was removed', async () => {
    const env = environment()
    const added = await todoAdd({ title: '提醒', dueAt: '2026-03-02T10:00:00.000Z' }, env)
    const timerId = added.item.reminder.timerId
    env.store.writeJson(PATH, { roleId: 'role-a', updatedAt: NOW, items: [] })

    assert.doesNotThrow(() => env.clock.fire(timerId))
    assert.equal(env.store.readJsonl(INBOX).length, 0)
  })
})

describe('store failures', () => {
  it('reports E_STORE when todos.json is broken', async () => {
    const env = environment()
    env.store.files.set(PATH, '{"roleId": "role-a", "items": [')

    const results = [
      await todoList({}, env),
      await todoAdd({ title: 'x' }, env),
      await todoUpdate({ id: 'todo-1', title: 'y' }, env),
      await todoDelete({ id: 'todo-1' }, env),
    ]
    for (const result of results) {
      assert.equal(result.ok, false)
      assert.equal(result.code, CODES.STORE)
      assert.match(result.error, /读取待办文件失败/)
    }
  })

  it('reports E_STORE when the write fails', async () => {
    const env = environment()
    env.store.writeJson = () => { throw new Error('disk full') }
    const result = await todoAdd({ title: 'x' }, env)
    assert.equal(result.ok, false)
    assert.equal(result.code, CODES.STORE)
    assert.match(result.error, /保存待办失败/)
  })

  it('cancels a newly scheduled timer when an update cannot be saved', async () => {
    const env = environment()
    const added = await todoAdd({ title: '任务', dueAt: '2026-03-02T10:00:00.000Z' }, env)

    env.store.writeJson = () => { throw new Error('disk full') }
    const result = await todoUpdate({ id: added.id, dueAt: '2026-03-02T12:00:00.000Z' }, env)
    assert.equal(result.code, CODES.STORE)
    assert.deepEqual(env.clock.cancelled, ['timer-1', 'timer-2'])
    assert.equal(env.state.timers.size, 0)
  })
})

describe('panel', () => {
  it('builds a read-only snapshot and reports missing sources', () => {
    const env = environment()
    seed(env, [
      makeItem({ id: 'b', dueAt: '2026-03-03T00:00:00.000Z' }),
      makeItem({ id: 'a', dueAt: '2026-03-02T08:00:00.000Z' }),
    ])

    const snapshot = panel({ store: env.store, roleId: 'role-a', clock: env.clock })
    assert.deepEqual(snapshot.counts, { open: 2, done: 0, overdue: 1 })
    assert.deepEqual(snapshot.items.map(item => item.id), ['a', 'b'])
    assert.equal(snapshot.error, undefined)

    assert.equal(panel({ roleId: 'role-a' }).error, CODES.NO_STORE)
    assert.equal(panel({ store: env.store }).error, CODES.BAD_ARGS)

    env.store.files.set(PATH, '{bad')
    assert.equal(panel({ store: env.store, roleId: 'role-a', clock: env.clock }).error, CODES.STORE)
  })
})

describe('pure helpers', () => {
  it('normalizes tags, due dates, reminder times and wake text', () => {
    assert.deepEqual(normalizeTags([' a ', 'a', '', 1]), ['a'])
    assert.equal(normalizeTags('a'), undefined)
    assert.deepEqual(normalizeTags(undefined), [])

    assert.equal(parseDueAt('2026-03-02T10:00:00Z'), '2026-03-02T10:00:00.000Z')
    assert.equal(parseDueAt('nope'), undefined)
    assert.equal(parseDueAt(123), undefined)

    assert.equal(reminderAtIso('2026-03-02T10:00:00.000Z', 15), '2026-03-02T09:45:00.000Z')
    assert.equal(reminderWakeText({ title: 't', body: '', dueAt: null }, 6), '[待办提醒]…')
    assert.equal(reminderWakeText({ title: 't', body: '', dueAt: null }, 500), '[待办提醒] t')

    const items = [
      makeItem({ id: 'late', dueAt: '2026-03-03T00:00:00.000Z' }),
      makeItem({ id: 'early', dueAt: '2026-03-02T08:00:00.000Z' }),
      makeItem({ id: 'none' }),
    ]
    assert.deepEqual(sortItems(items).map(item => item.id), ['early', 'late', 'none'])
    assert.deepEqual(countItems(items, Date.parse(NOW)), { open: 3, done: 0, overdue: 1 })
  })
})

describe('tool definitions', () => {
  it('exposes four schemas with the required arguments', async (t) => {
    const module = await import('../lib/tools.js').catch(() => undefined)
    if (module === undefined) {
      t.skip('@deepseek-ai/dsh-tools 不可用，跳过 schema 冒烟测试')
      return
    }

    const tools = module.createTools({
      ctx: createCtx({}),
      getConfig: () => config(),
      log: () => {},
      state: { timers: new Map() },
    })
    assert.deepEqual(tools.map(tool => tool.name), ['todo_add', 'todo_list', 'todo_update', 'todo_delete'])

    const add = tools.find(tool => tool.name === 'todo_add')
    assert.deepEqual(add.parameters.required, ['title'])
    assert.equal(add.parameters.properties.remindMinutes.type, 'number')
    assert.equal(add.parameters.properties.tags.type, 'array')
    assert.equal(add.parameters.properties.tags.items.type, 'string')

    assert.equal(tools.find(tool => tool.name === 'todo_list').parameters.required, undefined)
    assert.deepEqual(tools.find(tool => tool.name === 'todo_update').parameters.required, ['id'])
    assert.deepEqual(tools.find(tool => tool.name === 'todo_delete').parameters.required, ['id'])

    const failure = add.output.render({}, { ok: false, code: 'E_BAD_ARGS', error: 'bad' })
    assert.match(failure[0].text, /E_BAD_ARGS/)
    assert.doesNotThrow(() => add.output.render({}, null))
  })
})

describe('startup re-arm (TODO-1)', () => {
  it('re-arms future reminders and marks past ones E_MISSED instead of dropping them', () => {
    // Regression: timers live only in the clock's memory, so after a reload a
    // future reminder stayed in `todos.json` but was never scheduled, and one
    // that came due during downtime was never delivered and never surfaced
    // (TODO-1).
    const store = createFakeStore()
    const clock = createFakeClock({ iso: NOW })
    const timers = new Map()
    store.writeJson(PATH, {
      roleId: 'role-a',
      updatedAt: NOW,
      items: [
        {
          id: 'todo-missed',
          title: '停机期间过期',
          body: '',
          tags: [],
          done: false,
          createdAt: NOW,
          updatedAt: NOW,
          dueAt: '2026-03-02T09:10:00.000Z',
          reminder: { at: '2026-03-02T08:55:00.000Z', registered: true, timerId: 'timer-stale', firedAt: null },
        },
        {
          id: 'todo-future',
          title: '未来提醒',
          body: '',
          tags: [],
          done: false,
          createdAt: NOW,
          updatedAt: NOW,
          dueAt: '2026-03-02T10:10:00.000Z',
          reminder: { at: '2026-03-02T09:55:00.000Z', registered: false, timerId: null, firedAt: null },
        },
        {
          id: 'todo-done',
          title: '已完成',
          body: '',
          tags: [],
          done: true,
          createdAt: NOW,
          updatedAt: NOW,
          dueAt: null,
          reminder: { at: '2026-03-02T08:00:00.000Z', registered: false, timerId: null, firedAt: null },
        },
      ],
    })

    const counts = resumeReminders({
      store,
      clock,
      roles: createFakeRoles(),
      timers,
      config: config(),
      log: () => {},
      roleId: 'role-a',
    })

    assert.equal(counts.armed, 1)
    assert.equal(counts.missed, 1)
    // Exactly one live timer, for the future item.
    assert.equal(clock.timers.size, 1)
    assert.equal([...clock.timers.values()][0].at, '2026-03-02T09:55:00.000Z')

    const doc = store.readJson(PATH, null)
    const missed = doc.items.find(item => item.id === 'todo-missed')
    assert.equal(missed.reminder.code, 'E_MISSED')
    assert.equal(missed.reminder.firedAt, null, 'a missed reminder is marked, not delivered')
    const future = doc.items.find(item => item.id === 'todo-future')
    assert.equal(future.reminder.code, undefined)
    assert.equal(future.reminder.registered, true)
    assert.notEqual(future.reminder.timerId, null)
    // A done item is never re-armed.
    assert.equal(doc.items.find(item => item.id === 'todo-done').reminder.firedAt, null)

    // `panel()` surfaces the missed count, and the item stays visible.
    const snapshot = panel({ store, roleId: 'role-a', clock })
    assert.equal(snapshot.missed, 1)
    assert.equal(snapshot.items.find(item => item.id === 'todo-missed').reminder.code, 'E_MISSED')

    // The re-armed timer really delivers when it comes due.
    const timerId = future.reminder.timerId
    clock.setTime('2026-03-02T09:55:00.000Z')
    assert.equal(clock.fire(timerId), true)
    const inbox = store.readJsonl(INBOX)
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].todoId, 'todo-future')
  })
})
