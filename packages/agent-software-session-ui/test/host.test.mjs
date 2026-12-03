/**
 * host.test.mjs — Host wiring: Config normalization, source-mode markers,
 * and the three Remote methods against fake family services.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadShipped } from '../lib/shipped.js'
import { AgentSoftwareSessionUi, apply, name } from '../index.js'
import { readConfig, DEFAULTS } from '../lib/config.js'
import { REMOTE_METHODS, REMOTE_NAMESPACE, SERVICE_KEY, remoteDescriptor } from '../lib/remote.js'

const cordis = await loadShipped('@deepseek-ai/cordis')
const RealContext = cordis.Context

const T = Date.parse('2026-12-02T09:27:46.158Z')

/**
 * Build the fake services the plugin probes.
 *
 * @param {object} [overrides] service overrides
 * @returns {object} service map
 */
function services(overrides = {}) {
  const store = {
    readJsonl(rel) {
      if (rel === 'roles/CEO/inbox.jsonl') {
        return [{ id: 'msg-1', kind: 'talk', from: 'CFO', to: 'CEO', at: '2026-12-02T09:29:50.436Z', body: '【CFO·预算基线报批】盘点结论：公司当前无任何预算台账，请核定季度总预算。' }]
      }
      if (rel === 'roles/CEO/memory.jsonl') {
        return [{ id: 'mem-1', at: '2026-12-02T10:07:47.863Z', text: '平台权限边界' }]
      }
      return []
    },
    readJson(rel, fallback) {
      if (rel === 'roles/CEO/tasks.json') {
        return [{ id: 'task-1', title: '内部工具', status: 'done', createdAt: '2026-12-02T09:27:46.158Z', result: '交付完成' }]
      }
      return fallback
    },
    path(rel) { return `/fake-store/${rel}` },
  }
  return {
    agentSoftwareRoles: {
      list: () => [
        { id: 'CEO', name: 'Lin Zong', sessionId: 'sess-ceo', retired: false },
        { id: 'CFO', name: 'Qian Cai', sessionId: 'sess-cfo', retired: false },
      ],
    },
    agentSoftwareStore: store,
    sessionTitle: {
      renames: [],
      rename(session, title) {
        this.renames.push({ sessionId: session.id, title })
        return { title, eventSeq: 1 }
      },
    },
    agents: {
      get: id => (id === 'sess-ceo' ? { session: { id, snapshotEvents: () => LOG_EVENTS } } : undefined),
      resolveAgent: async id => ({ agent: { session: { id, snapshotEvents: () => [] } } }),
    },
    sessions: {
      get: id => (id === 'sess-ceo' ? { snapshotEvents: () => LOG_EVENTS } : undefined),
    },
    ...overrides,
  }
}

/** A tiny live session log for `sess-ceo`. */
const LOG_EVENTS = [
  { type: 'session', seq: 1, time: T },
  { type: 'session/title', seq: 2, time: T, data: { title: '你是「Lin Zong」，岗位：首席', source: { kind: 'fallback' } } },
  {
    type: 'user/message', seq: 3, time: T + 1000,
    data: { content: [{ type: 'text', text: '【CFO·预算基线报批】盘点结论：公司当前无任何预算台账，请核定季度总预算。' }] },
  },
  {
    type: 'assistant/message', seq: 4, time: T + 2000,
    data: { message: { content: [
      { type: 'reasoning', text: '先看收件箱。' },
      { type: 'tool-call', id: 'c1', name: 'get_time', arguments: '{}' },
      { type: 'tool-call', id: 'c2', name: 'complete_task', arguments: '{"taskId":"task-1","result":"交付完成"}' },
    ] } },
  },
  { type: 'tool/result', seq: 5, time: T + 2100, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: '10:27' }], isError: false } } },
  { type: 'tool/result', seq: 6, time: T + 2200, data: { message: { toolCallId: 'c2', content: [{ type: 'text', text: '✓' }], isError: false } } },
]

test('readConfig normalizes out-of-range values to defaults', () => {
  assert.deepEqual(readConfig({}), DEFAULTS)
  assert.equal(readConfig({ pageSize: 100 }).pageSize, 100)
  assert.equal(readConfig({ pageSize: 3 }).pageSize, DEFAULTS.pageSize)
  assert.equal(readConfig({ maxBodyChars: 'x' }).maxBodyChars, DEFAULTS.maxBodyChars)
  assert.equal(readConfig({ titleSync: false }).titleSync, false)
  assert.equal(readConfig({ titleSync: undefined }).titleSync, true)
  // Reactive holders (`value.get()`) are unwrapped.
  assert.equal(readConfig({ pageSize: { get: () => 25 } }).pageSize, 25)
})

test('marker descriptor exports exactly the documented methods with plain parameters', () => {
  assert.equal(REMOTE_NAMESPACE, 'agentSoftwareSessionUi')
  assert.equal(SERVICE_KEY, 'agentSoftwareSessionUi')
  const descriptor = remoteDescriptor(AgentSoftwareSessionUi.prototype)
  assert.equal(descriptor.version, 1)
  assert.deepEqual(descriptor.methods.map(marker => marker.method), [...REMOTE_METHODS])
  const expected = {
    'mapping.resolve': ['sessionId'],
    'mapping.syncTitles': [],
    'activity.page': ['sessionId', 'options'],
  }
  for (const method of REMOTE_METHODS) {
    const source = AgentSoftwareSessionUi.prototype[method].toString()
    const open = source.indexOf('(')
    const close = source.indexOf(')', open + 1)
    const names = source.slice(open + 1, close).split(',').map(part => part.trim()).filter(Boolean)
    assert.deepEqual(names, expected[method], method)
  }
})

test('apply provides the service and its typert binding', async () => {
  const ctx = new RealContext()
  for (const [key, value] of Object.entries(services())) ctx.provide(key, value)
  assert.equal(name, 'agent-software-session-ui')
  apply(ctx, { pageSize: 50, titleSync: true, maxBodyChars: 2000 })
  const service = ctx.get(SERVICE_KEY)
  assert.ok(service instanceof AgentSoftwareSessionUi)
  assert.equal(service.typertRemote.namespace, 'agentSoftwareSessionUi')
  assert.equal(service.typertRemote.serviceKey, 'agentSoftwareSessionUi')
  await ctx.fiber.dispose()
})

test('mapping.resolve maps an employee session and rejects bad args', async () => {
  const ctx = new RealContext()
  for (const [key, value] of Object.entries(services())) ctx.provide(key, value)
  apply(ctx, {})
  const service = ctx.get(SERVICE_KEY)
  const mapped = await service['mapping.resolve']('sess-cfo')
  assert.equal(mapped.ok, true)
  assert.equal(mapped.mapping.roleId, 'CFO')
  assert.equal(mapped.mapping.mappedBy, 'recorded-session-id')
  const byName = await service['mapping.resolve']('sess-misc')
  assert.equal(byName.mapping, null)
  const bad = await service['mapping.resolve']('')
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'E_BAD_ARGS')
  await ctx.fiber.dispose()
})

test('activity.page merges both sources with dedup and pages', async () => {
  const ctx = new RealContext()
  for (const [key, value] of Object.entries(services())) ctx.provide(key, value)
  apply(ctx, {})
  const service = ctx.get(SERVICE_KEY)
  const page = await service['activity.page']('sess-ceo', { limit: 50 })
  assert.equal(page.ok, true)
  assert.equal(page.mapping.roleId, 'CEO')
  assert.equal(page.title, '你是「Lin Zong」，岗位：首席')
  assert.equal(page.sources.sessionLog, 'live')
  // The user/message duplicates the store inbox delivery (store wins) and the
  // task record folds into its complete_task call (call wins), so the stream
  // holds: reasoning, get_time, complete_task, inbox, memory.
  const kinds = page.events.map(item => item.kind)
  assert.ok(kinds.includes('reasoning'))
  assert.ok(kinds.includes('tool-call'))
  assert.ok(kinds.includes('inbox'))
  assert.ok(kinds.includes('memory'))
  assert.ok(!kinds.includes('user-message'))
  assert.ok(!kinds.includes('task'))
  assert.equal(page.counts.total, 5)
  // Paging walks strictly older than the cursor, newest first.
  const seen = []
  let cursor = null
  for (let round = 0; round < 5; round += 1) {
    const chunk = await service['activity.page']('sess-ceo', { limit: 2, cursor })
    seen.push(...chunk.events.map(item => item.id))
    cursor = chunk.nextCursor
    if (cursor === null) break
  }
  assert.equal(seen.length, 5)
  const stamps = page.events.map(item => Date.parse(item.at))
  assert.deepEqual(stamps, [...stamps].sort((a, b) => b - a))
  await ctx.fiber.dispose()
})

test('activity.page reports a non-employee session without touching the store', async () => {
  const ctx = new RealContext()
  let storeReads = 0
  const overrides = {
    agentSoftwareStore: {
      readJsonl: () => { storeReads += 1; return [] },
      readJson: (rel, fallback) => { storeReads += 1; return fallback },
      path: rel => `/fake/${rel}`,
    },
  }
  for (const [key, value] of Object.entries(services(overrides))) ctx.provide(key, value)
  apply(ctx, {})
  const service = ctx.get(SERVICE_KEY)
  const page = await service['activity.page']('sess-misc', {})
  assert.equal(page.ok, true)
  assert.equal(page.mapping, null)
  assert.deepEqual(page.events, [])
  assert.equal(storeReads, 0)
  await ctx.fiber.dispose()
})

test('mapping.syncTitles pins employee session names and honors titleSync', async () => {
  const ctx = new RealContext()
  const fakes = services()
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true })
  const service = ctx.get(SERVICE_KEY)
  const result = await service['mapping.syncTitles']()
  assert.equal(result.ok, true)
  assert.equal(result.enabled, true)
  const renamed = result.renames.filter(item => item.status === 'renamed')
  assert.deepEqual(renamed.map(item => item.roleId).sort(), ['CEO', 'CFO'])
  assert.deepEqual(fakes.sessionTitle.renames.map(item => item.title).sort(), ['CEO', 'CFO'])
  await ctx.fiber.dispose()

  const off = new RealContext()
  const offFakes = services()
  for (const [key, value] of Object.entries(offFakes)) ctx.provide(key, value)
  apply(off, { titleSync: false })
  const offService = off.get(SERVICE_KEY)
  const offResult = await offService['mapping.syncTitles']()
  assert.equal(offResult.enabled, false)
  assert.deepEqual(offFakes.sessionTitle.renames, [])
  await off.fiber.dispose()
})

test('mapping.syncTitles reports a missing sessionTitle service instead of throwing', async () => {
  const ctx = new RealContext()
  const fakes = services({ sessionTitle: undefined })
  delete fakes.sessionTitle
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true })
  const service = ctx.get(SERVICE_KEY)
  const result = await service['mapping.syncTitles']()
  assert.equal(result.ok, true)
  assert.equal(result.renames[0].status, 'no-sessionTitle-service')
  await ctx.fiber.dispose()
})
