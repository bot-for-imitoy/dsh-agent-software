/**
 * host.test.mjs — Host wiring: Config normalization, source-mode markers,
 * Remote methods, and the employee-naming behavior (title pinning).
 *
 * The fakes model production faithfully: sessions live in `ctx.sessions` only
 * while their agent is live here, cold sessions are read from the session log
 * files under a throwaway `DSH_HOME`, and a rename writes the pinned title the
 * way DSH does (visible in the log afterwards).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadShipped } from '../lib/shipped.js'
import { AgentSoftwareSessionUi, apply, name } from '../index.js'
import { readConfig, DEFAULTS } from '../lib/config.js'
import { REMOTE_METHODS, REMOTE_NAMESPACE, SERVICE_KEY, remoteDescriptor } from '../lib/remote.js'

const cordis = await loadShipped('@deepseek-ai/cordis')
const RealContext = cordis.Context

const T = Date.parse('2026-12-02T09:27:46.158Z')

/** The auto-titler's wrong titles — what the boss saw before the fix. */
const AUTO_TITLES = {
  'sess-ceo': '你是「Lin Zong」，岗位：首席',
  'sess-cfo': '你是「Qian Cai」，岗位：首席',
}

/** Role id per fake session (feeds the `subagent/descriptor` label). */
const ROLE_OF = { 'sess-ceo': 'CEO', 'sess-cfo': 'CFO' }

/** The employee roster as agentSoftwareRoles.list() returns it. */
const ROSTER = [
  { id: 'CEO', name: 'Lin Zong', sessionId: 'sess-ceo', retired: false },
  { id: 'CFO', name: 'Qian Cai', sessionId: 'sess-cfo', retired: false },
]

/** Throwaway DSH home holding cold session logs. */
const HOME = mkdtempSync(path.join(os.tmpdir(), 'assui-host-'))
process.env.DSH_HOME = HOME

/**
 * Write one cold session's log file (identity = what the log reader caches on).
 *
 * @param {string} sessionId session id
 * @param {string} roleId employee id
 * @param {string|null} title current folded title
 * @returns {void}
 */
function writeLog(sessionId, roleId, title) {
  const dir = path.join(HOME, 'sessions', '--w--', sessionId)
  mkdirSync(dir, { recursive: true })
  const lines = [
    { type: 'session', version: 4, id: sessionId, createdAt: T, origin: 'subagent' },
    { type: 'subagent/descriptor', seq: 1, time: T, data: { version: 3, mode: 'continuable', label: `role:${roleId}` } },
  ]
  if (title !== null && title !== undefined) {
    lines.push({ type: 'session/title', seq: 2, time: T + 100, data: { title, source: { kind: 'fallback' } } })
  }
  writeFileSync(path.join(dir, 'session.v4.jsonl'), `${lines.map(line => JSON.stringify(line)).join('\n')}\n`)
}

for (const [sessionId, roleId] of Object.entries(ROLE_OF)) writeLog(sessionId, roleId, AUTO_TITLES[sessionId])

/**
 * Reset the fake home to the pre-fix state (wrong auto titles everywhere).
 * Every test builds fresh fakes, so every test starts from the same logs.
 *
 * @returns {void}
 */
function resetHome() {
  rmSync(path.join(HOME, 'sessions'), { recursive: true, force: true })
  for (const [sessionId, roleId] of Object.entries(ROLE_OF)) writeLog(sessionId, roleId, AUTO_TITLES[sessionId])
}
test.after(() => { rmSync(HOME, { recursive: true, force: true }) })

/** A tiny session log body for the live `sess-ceo` (without a title event). */
const LOG_EVENTS = [
  { type: 'session', seq: 1, time: T, data: { origin: 'subagent' } },
  { type: 'subagent/descriptor', seq: 2, time: T, data: { version: 3, mode: 'continuable', label: 'role:CEO' } },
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

/**
 * Build the fake services the plugin probes.
 *
 * `state.titles` is the source of truth for live titles; cold sessions keep
 * theirs in the log files above. `applyTitle` performs a rename the way DSH
 * does: it pins the title where the reader will see it.
 *
 * @param {object} [overrides] service overrides
 * @returns {object} service map with a `state` handle for tests
 */
function services(overrides = {}) {
  resetHome()
  const state = {
    titles: new Map(Object.entries(AUTO_TITLES)),
    roles: ROSTER.map(role => ({ ...role })),
    attached: new Set(['sess-ceo']), // agents live in this process
    failControllerOnce: false,
    failResumeOnce: false,
    controllerRefuses: false, // the real controller refuses origin=subagent
    resumes: [],
  }
  /** Pin a title where its readers look (live map and/or the log file). */
  const applyTitle = (sessionId, title) => {
    state.titles.set(sessionId, title)
    const role = state.roles.find(item => item.sessionId === sessionId)
    if (role !== undefined) writeLog(sessionId, role.id, title)
    else if (ROLE_OF[sessionId] !== undefined) writeLog(sessionId, ROLE_OF[sessionId], title)
  }
  /** Events of one session, with the CURRENT folded title appended. */
  const eventsOf = id => {
    const base = id === 'sess-ceo'
      ? LOG_EVENTS
      : [{ type: 'session', seq: 1, time: T, data: { origin: 'subagent' } }]
    const title = state.titles.get(id)
    return [...base, ...(title === undefined ? [] : [{ type: 'session/title', seq: 99, time: T + 9000, data: { title, source: { kind: 'fallback' } } }])]
  }
  const sessionTitle = {
    renames: [],
    rename(session, title) {
      this.renames.push({ sessionId: session.id, title })
      applyTitle(session.id, title)
      return { title, eventSeq: 1 }
    },
  }
  const sessionController = {
    calls: [],
    async rename(request) {
      this.calls.push({ ...request })
      if (state.controllerRefuses) throw new Error('session/agent-busy')
      if (state.failControllerOnce) {
        state.failControllerOnce = false
        throw new Error('session/agent-busy')
      }
      applyTitle(request.sessionId, request.title)
      return { title: request.title, seq: 1 }
    },
  }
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
  const fakes = {
    agentSoftwareRoles: { list: () => state.roles.map(role => ({ ...role })) },
    agentSoftwareStore: store,
    sessionTitle,
    sessionController,
    agents: {
      get: id => (state.attached.has(id) ? { session: { id, snapshotEvents: () => eventsOf(id) } } : undefined),
      resume: async ({ resumeSessionId }) => {
        state.resumes.push(resumeSessionId)
        if (state.failResumeOnce) {
          state.failResumeOnce = false
          throw new Error('session/writer-held')
        }
        return { agent: { session: { id: resumeSessionId, snapshotEvents: () => eventsOf(resumeSessionId) } } }
      },
    },
    sessions: {
      // `ctx.sessions` holds exactly the sessions live in this process.
      get: id => (state.attached.has(id) ? { id, snapshotEvents: () => eventsOf(id) } : undefined),
    },
    ...overrides,
  }
  fakes.state = state
  fakes.applyTitle = applyTitle
  return fakes
}

/**
 * Let fire-and-forget work (the eager sync pass at apply()) settle.
 *
 * @returns {Promise<void>} resolves after a few microtask/macrotask turns
 */
async function settle() {
  await new Promise(resolve => setTimeout(resolve, 30))
}

test('readConfig normalizes out-of-range values to defaults', () => {
  assert.deepEqual(readConfig({}), DEFAULTS)
  assert.equal(readConfig({ pageSize: 100 }).pageSize, 100)
  assert.equal(readConfig({ pageSize: 3 }).pageSize, DEFAULTS.pageSize)
  assert.equal(readConfig({ maxBodyChars: 'x' }).maxBodyChars, DEFAULTS.maxBodyChars)
  assert.equal(readConfig({ titleSync: false }).titleSync, false)
  assert.equal(readConfig({ titleSync: undefined }).titleSync, true)
  assert.equal(readConfig({ titleSyncIntervalMs: 0 }).titleSyncIntervalMs, 0)
  assert.equal(readConfig({ titleSyncIntervalMs: 30_000 }).titleSyncIntervalMs, 30_000)
  assert.equal(readConfig({ titleSyncIntervalMs: 5 }).titleSyncIntervalMs, DEFAULTS.titleSyncIntervalMs)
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
  const fakes = services()
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  assert.equal(name, 'agent-software-session-ui')
  apply(ctx, { pageSize: 50, titleSync: true, maxBodyChars: 2000, titleSyncIntervalMs: 0 })
  const service = ctx.get(SERVICE_KEY)
  assert.ok(service instanceof AgentSoftwareSessionUi)
  assert.equal(service.typertRemote.namespace, 'agentSoftwareSessionUi')
  assert.equal(service.typertRemote.serviceKey, 'agentSoftwareSessionUi')
  await ctx.fiber.dispose()
})

test('mapping.resolve maps an employee session and rejects bad args', async () => {
  const ctx = new RealContext()
  const fakes = services()
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: false })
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

test('mapping.resolve maps by the frozen subagent label even with a wrong title', async () => {
  const ctx = new RealContext()
  const fakes = services()
  // A session whose state.json link is gone but whose log still says role:CEO.
  fakes.state.roles = [{ id: 'CEO', name: 'Lin Zong', sessionId: null, retired: false }]
  writeLog('sess-orphan', 'CEO', '你是「Lin Zong」，岗位：首席')
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: false })
  const service = ctx.get(SERVICE_KEY)
  const mapped = await service['mapping.resolve']('sess-orphan')
  assert.equal(mapped.mapping.roleId, 'CEO')
  assert.equal(mapped.mapping.mappedBy, 'subagent-label')
  await ctx.fiber.dispose()
})

test('activity.page merges both sources with dedup and pages', async () => {
  const ctx = new RealContext()
  const fakes = services()
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: false })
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
  const fakes = services(overrides)
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: false })
  const service = ctx.get(SERVICE_KEY)
  const page = await service['activity.page']('sess-misc', {})
  assert.equal(page.ok, true)
  assert.equal(page.mapping, null)
  assert.deepEqual(page.events, [])
  // The teachable empty state: even when unmapped, the page lists the employee
  // sessions the user should open (canonical name + persona display name).
  assert.ok(Array.isArray(page.employees), 'unmapped pages must teach with the employee list')
  assert.deepEqual(page.employees.map(e => e.employee).sort(), ['CEO', 'CFO'])
  assert.equal(page.employees.find(e => e.roleId === 'CEO').name, 'Lin Zong')
  assert.equal(page.employees.find(e => e.roleId === 'CEO').sessionId, 'sess-ceo')
  assert.equal(storeReads, 0)
  await ctx.fiber.dispose()
})

test('a session-* human-client task session keeps its title and the page teaches (by design)', async () => {
  const ctx = new RealContext()
  const fakes = services()
  // The boss's case: the headless human-client verification session
  // 「验证招聘申请批准降级链路」. Task/test sessions use the `session-*` id
  // convention, carry no `role:` label, and keep their own task title — the
  // employee naming must leave them untouched and the page must teach.
  const taskId = 'session-cb60e415-5ff0-495b-9594-be463a7b5757'
  const dir = path.join(HOME, 'sessions', '--w--', taskId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'session.v4.jsonl'), `${[
    { type: 'session', version: 4, id: taskId, createdAt: T, origin: 'client' },
    { type: 'session/title', seq: 2, time: T + 100, data: { title: '验证招聘申请批准降级链路', source: { kind: 'fallback' } } },
  ].map(line => JSON.stringify(line)).join('\n')}\n`)
  fakes.state.titles.set(taskId, '验证招聘申请批准降级链路')
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true, titleSyncIntervalMs: 0 })
  await settle()
  const service = ctx.get(SERVICE_KEY)
  const pass = await service['mapping.syncTitles']()
  assert.ok(!pass.renames.some(item => item.sessionId === taskId), 'task sessions must keep their own title')
  assert.equal(fakes.state.titles.get(taskId), '验证招聘申请批准降级链路')
  // Unmapped, with the teachable employee directory — never a bare "no mapping".
  const page = await service['activity.page'](taskId, {})
  assert.equal(page.ok, true)
  assert.equal(page.mapping, null)
  assert.deepEqual(page.employees.map(e => e.employee).sort(), ['CEO', 'CFO'])
  await ctx.fiber.dispose()
})

test('naming: apply pins employee session names eagerly, without any tab open', async () => {
  const ctx = new RealContext()
  const fakes = services()
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true, titleSyncIntervalMs: 0 })
  await settle()
  // No Remote call happened — the activation pass alone renamed both, one per
  // rename path (live session → sessionTitle; cold session → sessionController).
  assert.deepEqual([...fakes.state.titles.values()].sort(), ['CEO', 'CFO'])
  const renamed = [
    ...fakes.sessionTitle.renames.map(item => `${item.sessionId}:${item.title}`),
    ...fakes.sessionController.calls.map(item => `${item.sessionId}:${item.title}`),
  ]
  assert.deepEqual(renamed.sort(), ['sess-ceo:CEO', 'sess-cfo:CFO'])
  await ctx.fiber.dispose()
})

test('naming: a second pass pins nothing; drift re-pins (self-healing)', async () => {
  const ctx = new RealContext()
  const fakes = services()
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true, titleSyncIntervalMs: 0 })
  await settle()
  const service = ctx.get(SERVICE_KEY)
  const second = await service['mapping.syncTitles']()
  assert.deepEqual(second.renames, [], 'already-pinned sessions must not be renamed again')
  // The automatic titler overwrites CEO's title again…
  fakes.applyTitle('sess-ceo', '你是「Lin Zong」，岗位：首席')
  const third = await service['mapping.syncTitles']()
  assert.deepEqual(third.renames.map(item => item.roleId), ['CEO'])
  assert.equal(fakes.state.titles.get('sess-ceo'), 'CEO', 'drifted title must be re-pinned')
  await ctx.fiber.dispose()
})

test('naming: sessions created after install (new hires) get pinned on the next pass', async () => {
  const ctx = new RealContext()
  const fakes = services()
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true, titleSyncIntervalMs: 0 })
  await settle()
  // A new hire mid-trial: a new role with a brand-new, wrongly-titled session.
  fakes.state.roles.push({ id: 'qa_engineer', name: '测试', sessionId: 'sess-qa-new', retired: false })
  writeLog('sess-qa-new', 'qa_engineer', '你是「测试」，岗位：质量工程师')
  fakes.state.titles.set('sess-qa-new', '你是「测试」，岗位：质量工程师')
  const service = ctx.get(SERVICE_KEY)
  const pass = await service['mapping.syncTitles']()
  assert.deepEqual(pass.renames.map(item => item.roleId), ['qa_engineer'])
  assert.equal(fakes.state.titles.get('sess-qa-new'), 'qa_engineer')
  await ctx.fiber.dispose()
})

test('naming: a live session is renamed directly; a cold one goes through sessionController.rename', async () => {
  const ctx = new RealContext()
  const fakes = services()
  fakes.state.attached = new Set(['sess-cfo']) // only CFO's session is live here
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true, titleSyncIntervalMs: 0 })
  await settle()
  // CEO (cold): the GUI rename operation loaded it.
  assert.ok(fakes.sessionController.calls.some(call => call.sessionId === 'sess-ceo' && call.title === 'CEO'))
  // CFO (live here): renamed directly, not through the controller.
  assert.ok(fakes.sessionTitle.renames.some(call => call.sessionId === 'sess-cfo' && call.title === 'CFO'))
  assert.ok(!fakes.sessionController.calls.some(call => call.sessionId === 'sess-cfo'))
  assert.deepEqual([...fakes.state.titles.values()].sort(), ['CEO', 'CFO'])
  await ctx.fiber.dispose()
})

test('naming: a failed rename is reported and succeeds on the next pass', async () => {
  const ctx = new RealContext()
  const fakes = services()
  fakes.state.attached = new Set() // everything cold
  fakes.state.controllerRefuses = true // reality: sessionController refuses origin=subagent
  fakes.state.failResumeOnce = true // and the first resume attempt hits a write lease
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true, titleSyncIntervalMs: 0 })
  await settle()
  const service = ctx.get(SERVICE_KEY)
  const retry = await service['mapping.syncTitles']()
  assert.ok(retry.renames.every(item => item.status === 'renamed'), JSON.stringify(retry.renames))
  assert.deepEqual([...fakes.state.titles.values()].sort(), ['CEO', 'CFO'])
  await ctx.fiber.dispose()
})

test('naming: titleSync=false disables every rename path', async () => {
  const ctx = new RealContext()
  const fakes = services()
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: false })
  await settle()
  const service = ctx.get(SERVICE_KEY)
  const result = await service['mapping.syncTitles']()
  assert.equal(result.enabled, false)
  assert.deepEqual(fakes.sessionTitle.renames, [])
  assert.deepEqual(fakes.sessionController.calls, [])
  assert.deepEqual([...fakes.state.titles.values()].sort(), [AUTO_TITLES['sess-cfo'], AUTO_TITLES['sess-ceo']].sort())
  await ctx.fiber.dispose()
})

test('naming: missing rename machinery is reported, never thrown', async () => {
  const ctx = new RealContext()
  const fakes = services({ sessionTitle: undefined })
  delete fakes.sessionTitle
  delete fakes.sessionController
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true, titleSyncIntervalMs: 0 })
  await settle()
  const service = ctx.get(SERVICE_KEY)
  const result = await service['mapping.syncTitles']()
  assert.equal(result.ok, true)
  assert.equal(result.renames[0].status, 'no-sessionTitle-service')
  await ctx.fiber.dispose()
})

test('naming: name-at-touch pins a session the moment it is live here (new hires included)', async () => {
  const ctx = new RealContext()
  const fakes = services()
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true, titleSyncIntervalMs: 0 })
  await settle()
  const service = ctx.get(SERVICE_KEY)
  // A brand-new hire's session becomes live in this process (it was hired
  // here), carrying a wrong auto title and the frozen role: label.
  fakes.state.roles.push({ id: 'qa_engineer', name: '测试', sessionId: 'sess-qa-new', retired: false })
  const liveSession = {
    id: 'sess-qa-new',
    snapshotEvents: () => [
      { type: 'session', seq: 1, time: T, data: { origin: 'subagent' } },
      { type: 'subagent/descriptor', seq: 2, time: T, data: { label: 'role:qa_engineer' } },
      { type: 'session/title', seq: 3, time: T, data: { title: '你是「测试」，岗位：质量工程师', source: { kind: 'fallback' } } },
    ],
  }
  await service.pinIfEmployee('sess-qa-new', liveSession)
  assert.ok(fakes.sessionTitle.renames.some(call => call.sessionId === 'sess-qa-new' && call.title === 'qa_engineer'))
  // Already-correct and non-employee sessions are left alone.
  const before = fakes.sessionTitle.renames.length
  await service.pinIfEmployee('sess-ceo', { id: 'sess-ceo', snapshotEvents: () => fakes.eventsOf('sess-ceo') })
  await service.pinIfEmployee('sess-misc', { id: 'sess-misc', snapshotEvents: () => [] })
  assert.equal(fakes.sessionTitle.renames.length, before, 'correct and non-employee sessions must not be renamed')
  await ctx.fiber.dispose()
})

test('naming: cold subagent sessions are renamed via agents.resume when the controller refuses (reality path)', async () => {
  const ctx = new RealContext()
  const fakes = services()
  fakes.state.attached = new Set() // cold sessions, owned by nobody
  fakes.state.controllerRefuses = true // the real sessionController refuses origin=subagent
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true, titleSyncIntervalMs: 0 })
  await settle()
  // Both sessions were opened via agents.resume (the GUI's own open primitive)
  // and their pinned titles landed.
  assert.deepEqual(fakes.state.resumes.sort(), ['sess-ceo', 'sess-cfo'])
  assert.deepEqual([...fakes.state.titles.values()].sort(), ['CEO', 'CFO'])
  await ctx.fiber.dispose()
})

test('naming: eager — the moment the mapping resolves the title pins, with zero UI touches', async () => {
  const ctx = new RealContext()
  const fakes = services()
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true, titleSyncIntervalMs: 0 })
  await settle()
  const service = ctx.get(SERVICE_KEY)
  service.rolesCacheMs = 0
  // A brand-new hire: the session appears in THIS process with its frozen
  // role: label — no tab opened, no Remote call made.
  fakes.state.roles.push({ id: 'qa_engineer', name: '测试', sessionId: 'sess-qa-new', retired: false })
  fakes.state.titles.set('sess-qa-new', '你是「测试」，岗位：质量工程师')
  const liveSession = {
    id: 'sess-qa-new',
    snapshotEvents: () => [
      { type: 'session', seq: 1, time: T, data: { origin: 'subagent' } },
      { type: 'subagent/descriptor', seq: 2, time: T, data: { label: 'role:qa_engineer' } },
      { type: 'session/title', seq: 3, time: T, data: { title: '你是「测试」，岗位：质量工程师', source: { kind: 'fallback' } } },
    ],
  }
  ctx.emit('session/event', liveSession, { type: 'subagent/descriptor', seq: 2, data: { label: 'role:qa_engineer' } })
  await settle()
  assert.ok(
    fakes.sessionTitle.renames.some(call => call.sessionId === 'sess-qa-new' && call.title === 'qa_engineer'),
    'mapping resolution must pin the title eagerly, without any UI interaction',
  )
  await ctx.fiber.dispose()
})

test('naming: eager retry — an unmapped session is never settled and pins when the mapping lands', async () => {
  const ctx = new RealContext()
  const fakes = services()
  for (const [key, value] of Object.entries(fakes)) ctx.provide(key, value)
  apply(ctx, { titleSync: true, titleSyncIntervalMs: 0 })
  await settle()
  const service = ctx.get(SERVICE_KEY)
  service.rolesCacheMs = 0
  // The role exists but its state.json session id is not written yet.
  fakes.state.roles.push({ id: 'qa_engineer', name: '测试', sessionId: null, retired: false })
  const events = [{ type: 'session', seq: 1, time: T, data: { origin: 'subagent' } }]
  const liveSession = { id: 'sess-mystery', snapshotEvents: () => [...events] }
  ctx.emit('session/event', liveSession, { type: 'user/message', seq: 2, time: T, data: {} })
  await settle()
  assert.ok(!fakes.sessionTitle.renames.some(call => call.sessionId === 'sess-mystery'), 'unmapped sessions must not be renamed')
  // The mapping resolves a moment later (the role: descriptor lands)…
  events.push({ type: 'subagent/descriptor', seq: 3, time: T + 500, data: { label: 'role:qa_engineer' } })
  ctx.emit('session/event', liveSession, { type: 'subagent/descriptor', seq: 3, data: { label: 'role:qa_engineer' } })
  await settle()
  assert.ok(
    fakes.sessionTitle.renames.some(call => call.sessionId === 'sess-mystery' && call.title === 'qa_engineer'),
    'the first event after mapping resolution must pin the title (retry, not settle-on-failure)',
  )
  await ctx.fiber.dispose()
})
