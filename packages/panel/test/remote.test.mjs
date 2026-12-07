/**
 * remote.test.mjs — Host wiring: service registration, source-mode markers,
 * and the exported methods.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadShipped } from '../lib/shipped.js'
import { AgentSoftwarePanel, apply, name } from '../index.js'
import { REMOTE_METHODS, REMOTE_NAMESPACE, SERVICE_KEY, remoteDescriptor } from '../lib/remote.js'

const cordis = await loadShipped('@deepseek-ai/cordis')
const RealContext = cordis.Context

/**
 * Build the fake services the panel probes.
 *
 * @returns {object} service map
 */
function services() {
  const clock = {
    panel: () => ({ now: { iso: '2026-01-05T09:00:00.000Z', time: '09:00', phase: 'working' }, running: true, paused: false, timers: [] }),
    on: () => () => {},
    pause() {},
    resume() {},
    tick() {},
  }
  const store = {
    panel: () => ({ dataDir: '/tmp/company', templateCount: 55, roles: 0, journalDays: 0, eventFiles: 0 }),
    appendJsonl() {},
    readJsonl() { return [] },
  }
  return {
    agentSoftwareStore: store,
    companyClock: clock,
    agentSoftwareRoles: { panel: () => ({ roles: [{ id: 'alice', name: 'Alice', state: 'idle' }], count: 1 }) },
    computerManager: { panel: () => ({ ok: true, backends: [], priority: [], instances: [] }) },
    agentSoftwareTalk: { panel: () => ({ ok: true, groups: [] }) },
    agentSoftwareClientInbox: { panel: () => ({ ok: true, total: 0, unread: 0 }) },
    agentSoftwareTodo: { panel: () => ({ counts: { open: 0, done: 0, overdue: 0 }, items: [] }) },
    agentSoftwareNote: { panel: () => ({ ok: true, count: 0, notes: [] }) },
    agentSoftwareTime: { panel: () => ({ ok: true, now: null, reminders: [] }) },
    agentSoftwareHr: { panel: () => ({ ok: true, roster: [], retired: [] }) },
    agentSoftwareEmail: { panel: () => ({ ok: true, counts: { outbox: 0, boxes: 0, inbound: 0 } }) },
    agentSoftwareSkill: { panel: () => ({ ok: true, count: 0, skills: [] }) },
    agentSoftwareTaskview: { panel: () => ({ ok: true, readOnly: true }) },
    agentSoftwareMemory: { panel: () => ({ ok: true, total: 0, roles: [] }) },
    agentSoftwareMcp: { panel: () => ({ ok: true, servers: [], roleAllowlist: [], attached: [] }) },
    agentSoftwareApp: { check: () => ({ ok: true, missing: [], summary: 'ok' }) },
    settings: {
      writable: true,
      describe: () => [{
        ns: 'agent-software-panel',
        autoGenerate: true,
        schema: {
          uid: 1,
          refs: {
            1: { type: 'object', meta: {}, dict: { hiddenPanels: 2, devMode: 3 } },
            2: { type: 'array', meta: { volatile: true }, inner: 4 },
            4: { type: 'string', meta: {} },
            3: { type: 'boolean', meta: { volatile: true } },
          },
        },
        value: { hiddenPanels: [], devMode: false },
        revision: 3,
        secrets: [],
      }],
      async mutate() {},
      async update() {},
      async replace() {},
    },
    configEditor: { entries: () => [], configuration: () => [] },
  }
}

test('marker descriptor exports exactly the documented methods', () => {
  assert.equal(REMOTE_NAMESPACE, 'agentSoftware')
  assert.equal(SERVICE_KEY, 'agentSoftwarePanel')
  const descriptor = remoteDescriptor(AgentSoftwarePanel.prototype)
  assert.equal(descriptor.version, 1)
  assert.deepEqual(descriptor.methods.map(marker => marker.method), [...REMOTE_METHODS])
  assert.ok(descriptor.methods.every(marker => marker.invocation.kind === 'direct'))

  // The Gateway's source-mode fallback reads parameter names from source; make
  // sure each method has the plain identifier parameters the client declares.
  const expected = {
    snapshot: ['roleId', 'paging'],
    'client.threads': [],
    'client.thread': ['roleId'],
    'client.reply': ['requestId', 'text'],
    'client.targets': [],
    'client.state': [],
    'client.send': ['roleId', 'mode', 'text'],
    'client.end': [],
    'roles.update': ['roleId', 'patch'],
    'roles.membership': ['roleId', 'membership', 'reason'],
    'note.read': ['roleId', 'name'],
    'settings.describe': [],
    'settings.mutate': ['ns', 'ops', 'revision'],
    'settings.update': ['ns', 'patch', 'revision'],
    'settings.replace': ['ns', 'section', 'revision'],
    'settings.reset': ['ns', 'revision'],
    action: ['action', 'payload'],
    dev: ['op', 'payload'],
  }
  for (const method of REMOTE_METHODS) {
    const source = AgentSoftwarePanel.prototype[method].toString()
    const open = source.indexOf('(')
    const close = source.indexOf(')', open + 1)
    const names = source.slice(open + 1, close).split(',').map(part => part.trim()).filter(Boolean)
    assert.deepEqual(names, expected[method], method)
  }
})

test('apply provides the service and its typert binding', async () => {
  const ctx = new RealContext()
  for (const [key, value] of Object.entries(services())) ctx.provide(key, value)
  assert.equal(name, 'agent-software-panel')
  apply(ctx, { hiddenPanels: [], devMode: false })
  const service = ctx.get(SERVICE_KEY)
  assert.ok(service instanceof AgentSoftwarePanel)
  assert.equal(service.typertRemote.namespace, 'agentSoftware')
  assert.equal(service.typertRemote.serviceKey, 'agentSoftwarePanel')

  const snapshot = await service.snapshot(null)
  assert.equal(snapshot.roleId, 'alice')
  assert.equal(snapshot.services.length, 16)
  assert.equal(snapshot.panel.devMode, false)

  const description = service['settings.describe']()
  assert.equal(description.namespaces.length, 17)
  const panelView = description.namespaces.find(row => row.ns === 'agent-software-panel')
  assert.equal(panelView.source, 'settings')
  assert.equal(panelView.revision, 3)

  await assert.rejects(() => service.dev('raw', {}), error => {
    assert.equal(error.code, 'agentSoftware/dev-required')
    return true
  })
  await ctx.fiber.dispose()
})

test('a second panel instance is refused', async () => {
  const ctx = new RealContext()
  for (const [key, value] of Object.entries(services())) ctx.provide(key, value)
  apply(ctx, {})
  assert.throws(() => apply(ctx, {}), /已被另一个插件注册/)
  await ctx.fiber.dispose()
})
