/**
 * activation.test.mjs — cross-package integration smoke test.
 *
 * Loads every P1 plugin in one process on a real Cordis context (the same
 * container DSH uses), with only the host services they expect faked:
 * `tools` (registry), `agents`/`subagents` (session delivery). It then asserts
 * that the services appear, the tools are registered, and the model-facing
 * tools answer with the documented error codes when no role is attached.
 *
 * It exists because the packages were written by two parallel sessions against
 * one spec: unit tests pass on both sides even when the two halves disagree.
 *
 * @module dsh-agent-software/integration
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')

/** DSH installation root, used to reach the Cordis runtime the plugins ship against. */
const DSH_ROOT = process.env.DSH_INSTALL_ROOT ?? '/usr/lib/node_modules/@deepseek-ai/dsh'

/** Package directories of the P1 plugins, in the order the spec loads them. */
const PACKAGES = [
  'agent-software-core',
  'agent-software-clock',
  'agent-software-roles',
  'agent-software-computers',
  'agent-software-tools-talk',
  'agent-software-tools-client',
  'agent-software-tools-todo',
  'agent-software-tools-note',
  'agent-software-tools-time',
  'agent-software-app',
]

/** Tools the P1 packages must register, by owning package. */
const EXPECTED_TOOLS = {
  'agent-software-roles': ['approve_recruitment', 'assign_task', 'complete_task', 'create_task', 'delete_task', 'hire_role', 'list_tasks', 'list_templates', 'my_tasks', 'reject_recruitment', 'reply_to_role', 'request_recruitment', 'seed_default_roles', 'start_episode', 'update_task'],
  'agent-software-tools-talk': ['talk', 'talk_group', 'list_roles'],
  'agent-software-tools-client': ['talk_to_client'],
  'agent-software-tools-todo': ['todo_add', 'todo_list', 'todo_update', 'todo_delete'],
  'agent-software-tools-note': ['note_write', 'note_read', 'note_list', 'note_search', 'note_edit', 'note_delete'],
  'agent-software-tools-time': ['get_time', 'take_rest', 'set_reminder', 'set_clock'],
}

/**
 * Import the Cordis runtime the DSH installation ships.
 *
 * @returns {Promise<typeof import('@deepseek-ai/cordis')>} cordis module
 */
async function loadCordis() {
  const require = createRequire(path.join(DSH_ROOT, 'noop.cjs'))
  const entry = require.resolve('@deepseek-ai/cordis')
  return import(pathToFileURL(entry).href)
}

/**
 * Load every plugin module concurrently, the way a profile does.
 *
 * Concurrent imports are deliberate: `@deepseek-ai/schemastery` is dual
 * CJS/ESM, and importing its CJS build while another plugin's ESM graph is in
 * flight fails with `ERR_REQUIRE_ESM_RACE_CONDITION`. Unit tests import one
 * package at a time and never see it.
 *
 * @returns {Promise<Record<string, any>[]>} plugin modules in P1 order
 */
async function loadPlugins() {
  return Promise.all(
    PACKAGES.map(name => import(pathToFileURL(path.join(repo, 'packages', name, 'index.js')).href)),
  )
}

/**
 * Build the host services the plugins expect, recording what they register.
 *
 * @param {string} dataDir temporary data root
 * @returns {{ services: Record<string, any>, tools: Map<string, any>, calls: object[] }} fake host
 */
function makeHost(dataDir) {
  const tools = new Map()
  const calls = []
  const services = {
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }),
    },
    tools: {
      register(tool) {
        if (typeof tool?.name !== 'string') throw new TypeError('工具缺少 name')
        if (tools.has(tool.name)) throw new Error(`工具重名：${tool.name}`)
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
      list() {
        return [...tools.keys()]
      },
    },
    agents: {
      async deliver(target, message) {
        calls.push({ kind: 'agents.deliver', target, message })
        return { ok: true }
      },
    },
    subagents: {
      async startActivation(options) {
        calls.push({ kind: 'subagents.startActivation', options })
        const childId = `fake-child-${calls.length}`
        return {
          childId,
          agent: { id: childId },
          messageId: `fake-message-${calls.length}`,
          result: Promise.resolve({ stopReason: 'completed' }),
          dispose() {},
        }
      },
    },
  }
  return { services, tools, calls, dataDir }
}

/**
 * Create a Cordis context with the fake host services provided.
 *
 * @param {Record<string, any>} services fake services
 * @returns {Promise<any>} ready context
 */
async function makeContext(services) {
  const cordis = await loadCordis()
  const ctx = new cordis.Context()
  for (const [name, value] of Object.entries(services)) ctx.provide(name, value)
  return ctx
}

/**
 * Run the whole P1 family on one context.
 *
 * @returns {Promise<{ ctx: any, mods: Record<string, any>[], host: ReturnType<typeof makeHost>, dataDir: string }>} fixture
 */
async function activateAll() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-software-'))
  const host = makeHost(dataDir)
  const ctx = await makeContext(host.services)
  const mods = await loadPlugins()
  const configs = {
    'agent-software-core': { dataDir },
    'agent-software-clock': {
      autoStart: false,
      tickMs: 60_000,
      timezone: 'UTC',
      idlePollMs: 100,
      maxWaitMs: 60_000,
    },
    // The activation integration test counts exactly the roles it hires; the
    // default-role seeding has its own tests (roles/defaults-groups.test.mjs).
    'agent-software-roles': { subagentProvider: 'spawn', autoSeedDefaults: false, enableRecruitment: true },
  }
  mods.forEach((mod, index) => {
    ctx.plugin(mod, configs[mod.name] ?? {})
  })
  await settle(ctx)
  return { ctx, mods, host, dataDir }
}

/**
 * Wait for Cordis lifecycle work to finish.
 *
 * @param {any} ctx context
 * @returns {Promise<void>} resolves once every fiber is idle or failed
 */
async function settle(ctx) {
  for (let round = 0; round < 20; round += 1) {
    await new Promise(resolve => setTimeout(resolve, 25))
    const pending = typeof ctx.fiber?.runtime === 'object' && ctx.fiber.runtime?.[Symbol.for('cordis.pending')]
    if (!pending) return
  }
}

test('every P1 plugin activates together on one Cordis context', async t => {
  const { ctx, mods, host, dataDir } = await activateAll()
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  assert.equal(mods.length, PACKAGES.length)
  for (const [index, name] of PACKAGES.entries()) {
    assert.equal(mods[index].name, name, `第 ${index} 个包的 name 应与包名一致`)
    assert.equal(typeof mods[index].apply, 'function', `${name} 缺少 apply`)
  }

  assert.notEqual(ctx.get('agentSoftwareStore'), undefined, 'agentSoftwareStore 未注册')
  assert.notEqual(ctx.get('companyClock'), undefined, 'companyClock 未注册')
  assert.notEqual(ctx.get('agentSoftwareRoles'), undefined, 'agentSoftwareRoles 未注册')
  assert.notEqual(ctx.get('computerManager'), undefined, 'computerManager 未注册')

  for (const [pkg, names] of Object.entries(EXPECTED_TOOLS)) {
    for (const tool of names) {
      assert.ok(host.tools.has(tool), `${pkg} 未注册工具 ${tool}`)
    }
  }
  assert.equal(host.tools.size, Object.values(EXPECTED_TOOLS).flat().length, '工具数量与契约不符')
})

test('the store writes into the configured data root', async t => {
  const { ctx, dataDir } = await activateAll()
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  const store = ctx.get('agentSoftwareStore')
  store.writeJson('probe.json', { ok: true })
  assert.deepEqual(store.readJson('probe.json', null), { ok: true })
  assert.ok(store.path('probe.json').startsWith(dataDir))
  assert.equal(store.templates().length, 55, '角色模板应为 55 条')
})

test('the clock reports a simulated time and can be skipped by hand', async t => {
  const { ctx, dataDir } = await activateAll()
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  const clock = ctx.get('companyClock')
  const before = clock.now()
  assert.match(before.date, /^\d{4}-\d{2}-\d{2}$/)
  assert.match(before.time, /^\d{2}:\d{2}$/)
  assert.ok(['working', 'off', 'paused'].includes(before.phase))

  const skipped = clock.skipToShiftEnd()
  assert.ok(skipped, 'skipToShiftEnd 应返回结果或 throw 之外的落点')
  const after = clock.now()
  assert.ok(after.iso >= before.iso, '手动跳班不能把模拟时间往回拨')
})

test('tools refuse calls without a role identity', async t => {
  const { host, dataDir } = await activateAll()
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  const call = async (name, args = {}) => {
    const tool = host.tools.get(name)
    assert.ok(tool, `工具 ${name} 未注册`)
    return tool.execute(args, { agent: { id: 'unmapped-agent' } })
  }

  // P1 bootstrap: an unmapped human session may inspect templates and attempt
  // a hire; it is the only model-facing way to create the first role.
  const templates = await call('list_templates')
  assert.equal(templates.ok, true)
  assert.equal(templates.count, 55)
  assert.ok(templates.templates.every(template => Object.keys(template).length === 5), 'id/title/titleZh/group/isDefault')

  const unknownHire = await call('hire_role', { templateId: 'no-such-template' })
  assert.equal(unknownHire.ok, false)
  assert.equal(unknownHire.code, 'E_UNKNOWN_TEMPLATE')

  const talk = await call('talk', { to: 'CEO', message: 'hi' })
  assert.equal(talk.ok, false)
  assert.equal(talk.code, 'E_NO_ROLE')

  const note = await call('note_write', { title: 't', content: 'c' })
  assert.equal(note.ok, false)
  assert.equal(note.code, 'E_NO_ROLE')

  const todo = await call('todo_add', { title: 't' })
  assert.equal(todo.ok, false)
  assert.equal(todo.code, 'E_NO_ROLE')

  // get_time only depends on the clock, so it answers without a role.
  const time = await call('get_time')
  assert.equal(time.ok, true)
  assert.ok(time.now)
})

test('the human session can hire the first role and the role cannot self-hire', async t => {
  const { host, ctx, dataDir } = await activateAll()
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  const roles = ctx.get('agentSoftwareRoles')
  const hire = await host.tools.get('hire_role').execute(
    { templateId: 'architect', name: 'Ada' },
    { agent: { id: 'human-root' } },
  )
  assert.equal(hire.ok, true, JSON.stringify(hire))
  assert.equal(hire.roleId, 'ada')
  assert.equal(hire.state, 'idle')
  assert.equal(hire.template.id, 'architect')
  assert.match(hire.session.id, /^fake-child-/)
  assert.equal(roles.resolveCaller(hire.session.id), 'ada', 'the new session must map to the new role')

  const denied = await host.tools.get('hire_role').execute(
    { templateId: 'qa_engineer', name: 'Eve' },
    { agent: { id: hire.session.id } },
  )
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'E_ROLE_CALLER')
  assert.equal(roles.list().length, 1, 'a refused hire must not add a role')
})

test('a minimal profile without core still activates the tool plugins', async t => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-software-bare-'))
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  const host = makeHost(dataDir)
  const ctx = await makeContext(host.services)
  const mods = await loadPlugins()
  // Only the tool packages: no store, no clock, no roles.
  for (const mod of mods.filter(m => m.name.startsWith('agent-software-tools-'))) ctx.plugin(mod, {})
  await settle(ctx)

  const toolOnlyCount = Object.entries(EXPECTED_TOOLS)
    .filter(([pkg]) => pkg.startsWith('agent-software-tools-'))
    .reduce((count, [, names]) => count + names.length, 0)
  assert.equal(host.tools.size, toolOnlyCount)

  const talk = await host.tools.get('talk').execute({ to: 'CEO', message: 'hi' }, { agent: { id: 'x' } })
  assert.equal(talk.ok, false)
  assert.ok(['E_NO_ROLE', 'E_NO_STORE'].includes(talk.code), `降级应给出明确错误码，实际 ${talk.code}`)

  const time = await host.tools.get('get_time').execute({}, { agent: { id: 'x' } })
  assert.equal(time.ok, false)
  assert.equal(time.code, 'E_NO_CLOCK')
})

test('a hired role can use the whole P1 tool set end to end', async t => {
  const { host, ctx, dataDir } = await activateAll()
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  const run = async (name, args, agentId) => {
    const tool = host.tools.get(name)
    assert.ok(tool, `工具 ${name} 未注册`)
    return tool.execute(args, { agent: { id: agentId } })
  }

  const human = 'human-root'
  const ada = await run('hire_role', { templateId: 'architect', name: 'Ada' }, human)
  assert.equal(ada.ok, true, JSON.stringify(ada))
  const eve = await run('hire_role', { templateId: 'architect', name: 'Eve' }, human)
  assert.equal(eve.ok, true, JSON.stringify(eve))

  const adaSession = ada.session.id
  const eveSession = eve.session.id

  // The role identity reaches every tool through resolveCaller.
  const time = await run('get_time', {}, adaSession)
  assert.equal(time.ok, true, JSON.stringify(time))
  assert.equal(time.roleId, 'ada')

  const todo = await run('todo_add', { title: '写系统设计文档' }, adaSession)
  assert.equal(todo.ok, true, JSON.stringify(todo))
  const todos = await run('todo_list', {}, adaSession)
  assert.equal(todos.ok, true)
  const todoText = JSON.stringify(todos)
  assert.match(todoText, /写系统设计文档/, '待办应能被同一角色读回')

  const note = await run('note_write', { title: '架构笔记', content: '# 结论\n纯 JS 插件。' }, adaSession)
  assert.equal(note.ok, true, JSON.stringify(note))
  const notes = await run('note_list', {}, adaSession)
  assert.equal(notes.ok, true)
  assert.match(JSON.stringify(notes), /架构笔记/)

  // Role-to-role delivery lands in the recipient's inbox.
  const talk = await run('talk', { to: 'Eve', message: '设计评审下午三点' }, adaSession)
  assert.equal(talk.ok, true, JSON.stringify(talk))
  const store = ctx.get('agentSoftwareStore')
  const inbox = store.readJsonl('roles/eve/inbox.jsonl', {}).map(record => JSON.stringify(record)).join('\n')
  assert.match(inbox, /设计评审下午三点/, '消息应写入收件人 inbox.jsonl')

  // list_roles is a role-scoped tool: the human session gets E_NO_ROLE (P1
  // limitation, see SPEC §4), so the roster is read from a role session.
  const denied = await run('list_roles', {}, human)
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'E_NO_ROLE')

  const roster = await run('list_roles', {}, adaSession)
  assert.equal(roster.ok, true)
  assert.equal(JSON.stringify(roster).match(/ada/g)?.length >= 1, true)
  assert.equal(JSON.stringify(roster).match(/eve/g)?.length >= 1, true)
})

test('the clock auto-advances to the next day after every role is idle', async t => {
  const { host, ctx, dataDir } = await activateAll()
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  const clock = ctx.get('companyClock')
  const roles = ctx.get('agentSoftwareRoles')
  const hire = await host.tools.get('hire_role').execute(
    { templateId: 'architect', name: 'Ada' },
    { agent: { id: 'human-root' } },
  )
  assert.equal(hire.ok, true, JSON.stringify(hire))
  assert.equal(roles.get('ada').state, 'idle')

  clock.start()
  clock.setTime('2026-01-05T09:00:00.000Z') // enter the shift
  clock.setTime('2026-01-05T18:00:01.000Z') // cross the shift end
  const beforeDay = clock.now().dayIndex
  await settle(ctx)
  clock.tick() // everybody is offline after the wrap: the calendar advances
  await settle(ctx)

  assert.equal(clock.now().date, '2026-01-06')
  assert.equal(clock.now().time, '08:00')
  assert.equal(clock.now().dayIndex, beforeDay + 1, 'the virtual day index must advance by one')
  // A day that starts with an empty task queue auto-pauses in the explicit
  // "waiting for tasks" state instead of running empty (the approved plan).
  assert.equal(clock.now().paused, true, 'empty queue at day start must auto-pause the company')
  assert.equal(clock.now().waitingForTasks, true)
  assert.equal(clock.panel().waitingForTasks, true)
  assert.equal(clock.now().pauseReason, 'waiting-for-tasks')
  // A new task / customer message auto-resumes the company.
  const arrival = clock.notifyWorkArrived({ source: 'task' })
  assert.equal(arrival.resumed, true, 'new work must auto-resume the waiting company')
  assert.equal(clock.now().paused, false)
  assert.equal(clock.now().phase, 'working')
  assert.equal(roles.get('ada').state, 'idle', 'shift-start must put the offline role back on duty')

  const calendarEvents = clock.timeline()
    .filter(event => ['shift-end', 'day-advance', 'day-change', 'shift-start'].includes(event.event))
    .slice(-4)
  assert.deepEqual(
    calendarEvents.map(event => event.event),
    ['shift-end', 'day-advance', 'day-change', 'shift-start'],
  )
  assert.equal(calendarEvents[1].from, '2026-01-05')
  assert.equal(calendarEvents[1].to, '2026-01-06')

  // A resting role blocks the calendar until it is resumed, then the clock
  // catches up on the next poll.
  roles.suspend('ada')
  clock.setTime('2026-01-06T18:00:01.000Z')
  await settle(ctx)
  clock.tick()
  assert.equal(clock.now().date, '2026-01-06')
  assert.equal(clock.now().phase, 'after_work', '18:00+ is after work now, not a stopped clock')
  assert.equal(clock.panel().autoAdvance.waiting, true)
  assert.deepEqual(clock.panel().autoAdvance.lastProbe.resting, ['ada'])

  roles.resume('ada')
  await new Promise(resolve => setTimeout(resolve, 150))
  clock.tick()
  await settle(ctx)
  assert.equal(clock.now().date, '2026-01-07')
  assert.equal(clock.now().time, '08:00')
  assert.equal(roles.get('ada').state, 'idle')
})
