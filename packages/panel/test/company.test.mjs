/**
 * company.test.mjs — the panel's company aggregation: roster, computers,
 * notes, journals, activity and the lazy note read.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createCompanyReader, KNOWN_BACKENDS, modeOf } from '../lib/company.js'
import { createSnapshot } from '../lib/snapshot.js'
import { fakeCtx } from './helpers.mjs'

/**
 * Build one full role profile (the shape `roles.list()` returns).
 *
 * @param {string} id role id
 * @param {string} name display name
 * @param {string} state role state
 * @param {object} [extra] overrides
 * @returns {object} role
 */
function role(id, name, state, extra = {}) {
  return {
    id,
    name,
    title: 'Architect',
    titleZh: '架构师',
    templateId: 'architect',
    group: 'engineering',
    state,
    retired: false,
    sessionId: `agent-${id}`,
    model: { provider: 'test', model: 'test-model' },
    wakeCount: 2,
    lastWakeAt: '2026-03-04T09:10:00.000Z',
    currentTask: state === 'working' ? { title: '拆分服务', at: '2026-03-04T09:10:00.000Z' } : null,
    createdAt: '2026-03-01T08:00:00.000Z',
    stateUpdatedAt: '2026-03-04T09:10:00.000Z',
    context: '昨天完成了架构评审。',
    skills: ['ddd', 'api'],
    ...extra,
  }
}

/**
 * Build a company context with every panel-facing service.
 *
 * @param {object} [overrides] service overrides
 * @returns {{ ctx: object, services: object, calls: object[] }} fixture
 */
function company(overrides = {}) {
  const calls = []
  const roles = [role('alice', 'Alice', 'working'), role('bob', 'Bob', 'offline', { retired: true })]
  const store = {
    panel: () => ({ dataDir: '/tmp/data', templateCount: 55, roles: 2, journalDays: 1, eventFiles: 1 }),
    list: dir => (dir === 'journals' ? ['2026-03-04'] : []),
    readJsonl: (rel, options) => {
      calls.push({ method: 'readJsonl', rel, options })
      if (rel.endsWith('wakes.jsonl')) return [{ at: '2026-03-04T09:10:00.000Z', date: '2026-03-04', time: '09:10', title: '拆分服务' }]
      if (rel.endsWith('inbox.jsonl')) {
        return [{ at: '2026-03-04T09:12:00.000Z', date: '2026-03-04', time: '09:12', kind: 'talk', from: 'bob', fromName: 'Bob', message: '接口定了吗', to: 'alice' }]
      }
      return []
    },
    journalEntries: roleId => ({
      roleId,
      dates: ['2026-03-04'],
      entries: [{ date: '2026-03-04', time: '09:15', title: '架构评审', tags: ['架构'], excerpt: '结论：拆分服务。', chars: 8 }],
    }),
  }
  const clock = {
    panel: () => ({ now: { date: '2026-03-04', time: '09:20', iso: '2026-03-04T09:20:00.000Z', phase: 'working' }, timers: [] }),
    timeline: () => [{ event: 'shift-start', ts: '2026-03-04T08:00:00.000Z', date: '2026-03-04', time: '08:00', phase: 'working' }],
  }
  const rolesService = { list: () => roles, panel: () => ({ roles, count: roles.length }) }
  const computers = {
    panel: () => ({
      ok: true,
      priority: ['docker', 'local'],
      backends: [
        { id: 'local', available: true, detail: '本机 /bin/sh' },
        { id: 'docker', available: false, detail: 'Docker 守护进程不可用' },
      ],
      instances: [{
        roleId: 'alice',
        backend: 'local',
        detail: '/tmp/roles/alice/computer',
        provisionedAt: '2026-03-02T10:00:00.000Z',
        // PANEL-5: the manager now reports what the backend says right now.
        live: { state: 'live', ready: true, detail: '本地目录 /tmp/roles/alice/computer（bwrap 沙箱）' },
      }],
    }),
  }
  const notes = {
    list: (roleId, options) => {
      calls.push({ method: 'note.list', roleId, options })
      return { ok: true, count: 1, notes: [{ name: 'design.md', title: '设计', tags: ['架构'], created: '2026-03-04T09:00:00.000Z', updated: '2026-03-04T09:05:00.000Z', bytes: 12, summary: '拆分服务。' }] }
    },
    read: (roleId, name) => {
      calls.push({ method: 'note.read', roleId, name })
      return { ok: true, name, title: '设计', tags: [], created: '2026-03-04T09:00:00.000Z', updated: '2026-03-04T09:05:00.000Z', content: '完整正文', bytes: 12 }
    },
  }
  const todo = { panel: roleId => ({ counts: { open: roleId === 'alice' ? 2 : 0, done: 1, overdue: 0 }, items: [{ id: `${roleId}-1`, title: '写文档', done: false, status: 'open' }] }) }
  const services = {
    agentSoftwareStore: store,
    companyClock: clock,
    agentSoftwareRoles: rolesService,
    computerManager: computers,
    agentSoftwareNote: notes,
    agentSoftwareTodo: todo,
    ...overrides,
  }
  return { ctx: fakeCtx(services), services, calls }
}

test('company roster carries role, task, computer, notes, todos and journal', () => {
  const { ctx } = company()
  const reader = createCompanyReader(ctx)
  const view = reader.build({ roleRows: ctx.get('agentSoftwareRoles').list(), generatedAt: '2026-03-04T09:20:00.000Z' })
  assert.equal(view.employees.length, 2)
  const alice = view.employees[0]
  assert.equal(alice.id, 'alice')
  assert.equal(alice.name, 'Alice')
  assert.equal(alice.templateId, 'architect')
  assert.equal(alice.state, 'working')
  assert.equal(alice.currentTask.title, '拆分服务')
  assert.equal(alice.computer.backend, 'local')
  assert.equal(alice.computer.mode, 'host')
  assert.equal(alice.computer.status, 'provisioned')
  assert.equal(alice.notes.count, 1)
  assert.equal(alice.notes.recent[0].title, '设计')
  assert.equal(alice.todos.open, 2)
  assert.equal(alice.todos.items[0].title, '写文档')
  assert.equal(alice.journal.entries[0].title, '架构评审')
  assert.ok(['wake', 'journal', 'state', 'created', 'note'].includes(alice.lastActivity.kind))
  assert.equal(view.counts.employees, 2)
  assert.equal(view.counts.onlineEmployees, 1)
  assert.equal(view.counts.workingEmployees, 1)
  assert.equal(view.counts.retiredEmployees, 1)
  assert.equal(view.notes.total, 2)
  assert.equal(view.counts.todosOpen, 2)
})

test('every known backend is listed; missing ones are explicit not-installed rows', () => {
  const { ctx } = company()
  const reader = createCompanyReader(ctx)
  const view = reader.build({ roleRows: ctx.get('agentSoftwareRoles').list(), generatedAt: '2026-03-04T09:20:00.000Z' })
  assert.deepEqual(view.computers.backends.map(backend => backend.id), [...KNOWN_BACKENDS])
  const local = view.computers.backends.find(backend => backend.id === 'local')
  assert.equal(local.installed, true)
  assert.equal(local.available, true)
  assert.deepEqual(local.boundRoles, ['alice'])
  assert.deepEqual(local.boundRoleNames, ['Alice'])
  assert.equal(local.lastProbe.at, '2026-03-04T09:20:00.000Z')
  for (const id of ['podman', 'qemu', 'lxc']) {
    const backend = view.computers.backends.find(row => row.id === id)
    assert.equal(backend.installed, false, id)
    assert.equal(backend.available, false, id)
    assert.equal(backend.lastProbe, null, id)
    assert.equal(backend.mode, modeOf(id))
  }
  assert.equal(view.counts.backends, 5)
  assert.equal(view.counts.backendsAvailable, 1)
  assert.equal(view.counts.backendsMissing, 3)
})

test('a missing note service degrades to not-loaded; an empty list stays empty', () => {
  const missing = company({ agentSoftwareNote: undefined })
  const view = createCompanyReader(missing.ctx).build({ roleRows: missing.ctx.get('agentSoftwareRoles').list() })
  assert.equal(view.notes.loaded, false)
  assert.equal(view.notes.byRole[0].loaded, false)
  assert.equal(view.notes.byRole[0].reason, 'not-installed')
  assert.ok(view.errors.some(entry => entry.source === 'notes' && typeof entry.message === 'string'))

  const empty = company({ agentSoftwareNote: { list: () => ({ ok: true, count: 0, notes: [] }) } })
  const emptyView = createCompanyReader(empty.ctx).build({ roleRows: empty.ctx.get('agentSoftwareRoles').list() })
  assert.equal(emptyView.notes.loaded, true)
  assert.equal(emptyView.notes.byRole[0].loaded, true)
  assert.equal(emptyView.notes.byRole[0].count, 0)
  assert.deepEqual(emptyView.notes.byRole[0].notes, [])
})

test('activity merges shift, hire, task, message and journal records newest first', () => {
  const { ctx } = company()
  const view = createCompanyReader(ctx).build({ roleRows: ctx.get('agentSoftwareRoles').list(), generatedAt: '2026-03-04T09:20:00.000Z' })
  const types = new Set(view.activity.map(record => record.type))
  assert.deepEqual([...types].sort(), ['hire', 'journal', 'message', 'shift', 'task'])
  const timestamps = view.activity.map(record => Date.parse(record.at))
  assert.deepEqual(timestamps, [...timestamps].sort((left, right) => right - left))
  const message = view.activity.find(record => record.type === 'message')
  assert.equal(message.roleId, 'alice')
  assert.equal(message.summary, '接口定了吗')
  assert.equal(message.detail, 'Bob')
})

test('snapshot exposes the company block and derived counts', async () => {
  const { ctx } = company()
  const snapshot = await createSnapshot(ctx, { getConfig: () => ({}) }).snapshot()
  assert.ok(snapshot.company)
  assert.equal(snapshot.company.employees.length, 2)
  assert.equal(snapshot.counts.employees, 2)
  assert.equal(snapshot.counts.onlineEmployees, 1)
  assert.equal(snapshot.counts.backends, 5)
  assert.equal(snapshot.counts.notesTotal, 2)
  assert.ok(snapshot.company.activity.length > 0)
})

test('readNote delegates to the note adapter and reports missing services', () => {
  const { ctx, calls } = company()
  const reader = createSnapshot(ctx, { getConfig: () => ({}) })
  const result = reader.readNote('alice', 'design.md')
  assert.equal(result.ok, true)
  assert.equal(result.note.content, '完整正文')
  assert.ok(calls.some(call => call.method === 'note.read' && call.name === 'design.md'))

  const missing = createSnapshot(fakeCtx({}), { getConfig: () => ({}) })
  assert.equal(missing.readNote('alice', 'design.md').error.code, 'E_NO_SERVICE')
  assert.equal(missing.readNote('', 'design.md').error.code, 'E_BAD_ARGS')
})
