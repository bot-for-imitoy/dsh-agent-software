/**
 * snapshot.test.mjs — aggregate snapshot behaviour and failure isolation.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createSnapshot } from '../lib/snapshot.js'
import { fakeCtx } from './helpers.mjs'

/**
 * Build a fake company context.
 *
 * @param {object} [overrides] service overrides
 * @returns {object} fake context
 */
function company(overrides = {}) {
  const store = {
    panel: () => ({ dataDir: '/tmp/data', language: 'zh-CN', backupFormat: 'tar.gz', backupDir: '', templateCount: 55, roles: 2, journalDays: 1, eventFiles: 3 }),
  }
  const clock = {
    panel: () => ({
      now: { date: '2026-01-05', time: '09:00', iso: '2026-01-05T09:00:00.000Z', phase: 'working' },
      running: true, paused: false, timers: [{ id: 1 }],
    }),
  }
  const roles = {
    panel: () => ({
      roles: [
        { id: 'alice', name: 'Alice', state: 'working', wakeCount: 2 },
        { id: 'bob', name: 'Bob', state: 'idle', wakeCount: 0 },
      ],
      count: 2,
      budget: { dailyLimitUsd: 0, wakesToday: 2 },
    }),
  }
  const computers = { panel: () => ({ ok: true, backends: [{ id: 'local', available: true }], priority: ['local'], instances: [{ roleId: 'alice', backend: 'local' }] }) }
  const talk = { panel: () => ({ ok: true, dedupeWindowMs: 60000, wakeMaxChars: 2000, groups: [{ name: 'team', members: ['alice'], description: '' }] }) }
  const client = { panel: () => ({ ok: true, total: 3, unread: 1, awaitingReply: 1, recentUnread: [] }) }
  const todo = { panel: roleId => ({ counts: { open: 2, done: 1, overdue: 0 }, items: [{ id: `${roleId}-1`, title: 'write', done: false }] }) }
  const note = { panel: roleId => ({ ok: true, count: 1, notes: [`${roleId}.md`] }) }
  const time = { panel: () => ({ ok: true, now: { time: '09:00' }, shift: null, reminders: [{ at: '2026-01-05T10:00:00Z' }] }) }
  // The five P2 tool packages PANEL-2 added to the catalogue.
  const hr = { panel: () => ({ ok: true, roster: [{ id: 'alice', state: 'working' }], retired: [], counts: { active: 1, retired: 0 } }) }
  const email = { panel: () => ({ ok: true, counts: { outbox: 2, boxes: 1, inbound: 3 } }) }
  const skill = { panel: () => ({ ok: true, count: 4, skills: [{ id: 'deploy' }] }) }
  const taskview = { panel: () => ({ ok: true, plugin: 'agent-software-tools-taskview', readOnly: true }) }
  const memory = { panel: () => ({ ok: true, total: 5, roles: [{ roleId: 'alice', count: 5 }] }) }
  const mcp = { panel: () => ({ ok: true, servers: [{ name: 'github', transport: 'stdio' }], roleAllowlist: ['alice'], attached: [] }) }
  const app = { check: () => ({ ok: true, missing: [], summary: 'all good' }) }
  const services = {
    agentSoftwareStore: store,
    companyClock: clock,
    agentSoftwareRoles: roles,
    computerManager: computers,
    agentSoftwareTalk: talk,
    agentSoftwareClientInbox: client,
    agentSoftwareTodo: todo,
    agentSoftwareNote: note,
    agentSoftwareTime: time,
    agentSoftwareHr: hr,
    agentSoftwareEmail: email,
    agentSoftwareSkill: skill,
    agentSoftwareTaskview: taskview,
    agentSoftwareMemory: memory,
    agentSoftwareMcp: mcp,
    agentSoftwareApp: app,
    ...overrides,
  }
  return { ctx: fakeCtx(services), services }
}

test('snapshot aggregates all fifteen services and counts', async () => {
  const { ctx } = company()
  const reader = createSnapshot(ctx, { getConfig: () => ({ hiddenPanels: ['tools'], devMode: true }) })
  const snapshot = await reader.snapshot()
  assert.equal(snapshot.services.length, 16)
  assert.ok(snapshot.services.every(row => row.ok === true))
  assert.equal(snapshot.roleId, 'alice', 'first role is the default scope')
  assert.equal(snapshot.counts.roles, 2)
  assert.equal(snapshot.counts.busyRoles, 1)
  assert.equal(snapshot.counts.templates, 55)
  assert.equal(snapshot.counts.timers, 1)
  assert.equal(snapshot.counts.computers, 1)
  assert.equal(snapshot.counts.groups, 1)
  assert.equal(snapshot.counts.clientUnread, 1)
  assert.equal(snapshot.counts.todosOpen, 2)
  assert.equal(snapshot.counts.notes, 1)
  assert.equal(snapshot.counts.reminders, 1)
  assert.deepEqual(snapshot.panel.hiddenPanels, ['tools'])
  assert.equal(snapshot.panel.devMode, true)
  assert.ok(snapshot.panel.pages.some(page => page.id === 'settings' && page.hideable === false))
  assert.deepEqual(snapshot.roleIds, ['alice', 'bob'])
})

test('every service row carries its page and bilingual label', async () => {
  const { ctx } = company()
  const reader = createSnapshot(ctx, { getConfig: () => ({}) })
  for (const row of (await reader.snapshot()).services) {
    assert.ok(row.entryId && row.service && row.page)
    assert.ok(row.zh && row.en)
  }
})

test('an explicit roleId scopes role-taking services', async () => {
  const { ctx } = company()
  const reader = createSnapshot(ctx, { getConfig: () => ({}) })
  const snapshot = await reader.snapshot('bob')
  assert.equal(snapshot.roleId, 'bob')
  const todo = snapshot.services.find(row => row.service === 'agentSoftwareTodo')
  assert.equal(todo.value.items[0].id, 'bob-1')
})

test('missing and throwing services become labelled error rows', async () => {
  const { ctx } = company({ companyClock: undefined })
  const reader = createSnapshot(ctx, { getConfig: () => ({}) })
  const snapshot = await reader.snapshot()
  const clock = snapshot.services.find(row => row.service === 'companyClock')
  assert.equal(clock.present, false)
  assert.equal(clock.ok, false)
  assert.equal(clock.error.code, 'E_NO_SERVICE')
  const others = snapshot.services.filter(row => row.service !== 'companyClock')
  assert.ok(others.every(row => row.ok === true), 'one missing service must not fail the snapshot')

  const throwing = createSnapshot(fakeCtx({
    agentSoftwareRoles: { panel: () => { throw Object.assign(new Error('boom'), { code: 'E_BOOM' }) } },
  }), { getConfig: () => ({}) })
  const report = await throwing.snapshot()
  const roles = report.services.find(row => row.service === 'agentSoftwareRoles')
  assert.equal(roles.ok, false)
  assert.equal(roles.error.code, 'E_BOOM')
})

test('hiddenPanels is normalized: unknown ids and settings are dropped', async () => {
  const { ctx } = company()
  const reader = createSnapshot(ctx, { getConfig: () => ({ hiddenPanels: ['clock', 'settings', 'nope', 'clock'], devMode: false }) })
  assert.deepEqual((await reader.snapshot()).panel.hiddenPanels, ['clock'])
})
