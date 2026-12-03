/**
 * roles.test.mjs — hiring, waking, delivery fallbacks, state transitions,
 * identity mapping, runtime tools, and the daily wrap.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createHarness, makeAgent } from './helpers.mjs'

test('hire creates a role, starts one persistent session, and records identity', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    h.registerTool('todo_add')
    const role = await h.service.hire('architect', { name: 'Ada' })
    assert.equal(role.id, 'ada')
    assert.equal(role.name, 'Ada')
    assert.equal(role.titleZh, '系统架构师')
    assert.equal(role.state, 'idle')
    assert.equal(role.sessionId, 'session-child-1')
    assert.equal(role.hiringSessionId, 'session-parent')
    assert.equal(role.warning, undefined)

    const profile = h.store.readJson('roles/ada/profile.json')
    const state = h.store.readJson('roles/ada/state.json')
    assert.equal(profile.templateId, 'architect')
    assert.equal(state.state, 'idle')
    assert.equal(state.sessionId, 'session-child-1')

    assert.equal(h.activations.length, 1)
    const spec = h.activations[0].spec
    assert.equal(spec.provider, 'spawn')
    assert.equal(spec.delivery, 'caller')
    assert.equal(spec.maxDepth, 1)
    assert.match(spec.prompt[0].text, /系统架构师/)
    assert.match(spec.prompt[0].text, /结论先行/)
    assert.match(spec.prompt[0].text, /talk/)
    assert.match(spec.prompt[0].text, /常驻会话/)
    assert.equal(h.service.list().length, 1)
    assert.equal(h.service.get('ada').id, 'ada')
    assert.equal(h.service.get('missing'), undefined)
  } finally {
    h.cleanup()
  }
})

test('the role tool restriction follows what is registered right now', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    h.registerTool('todo_add')
    // note_write is in the template but the note plugin is absent.
    const role = await h.service.hire('architect', { name: 'Ada' })
    const agent = h.live.get(role.sessionId)
    assert.equal(agent.restrictions.length, 1)
    const allow = agent.restrictions[0].allow
    assert.ok(allow.includes('talk'))
    assert.ok(allow.includes('todo_add'))
    assert.equal(allow.includes('note_write'), false)
    assert.equal(allow.includes('note_read'), false)

    // Loading the note plugin makes the tool available on the next wake: no cache.
    h.registerTool('note_write')
    h.registerTool('note_read')
    await h.service.wake(role.id, { title: 'Review', body: 'Please review the design.' })
    assert.equal(agent.restrictions.length, 2, 'restriction must be recomputed on wake')
    const next = agent.restrictions[1].allow
    assert.ok(next.includes('note_write'))
    assert.ok(next.includes('note_read'))
  } finally {
    h.cleanup()
  }
})

test('wake delivers a summary without waiting for the turn and records it', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })
    const events = []
    h.service.on('role:woke', payload => events.push(payload))
    const agent = h.live.get(role.sessionId)

    const result = await Promise.race([
      h.service.wake(role.id, { title: '架构评审', body: '评审支付服务拆分方案。' }).then(() => 'returned'),
      new Promise(resolve => setTimeout(() => resolve('blocked'), 200)),
    ])
    assert.equal(result, 'returned')
    assert.equal(agent.calls.length, 1)
    const text = agent.calls[0].content[0].text
    assert.match(text, /【任务】架构评审/)
    assert.match(text, /支付服务拆分/)
    assert.match(text, /可用公司工具：[^\n]*talk/)
    assert.match(text, /可用公司工具：[^\n]*complete_task/, 'closing a task must be advertised to every role')

    const current = h.service.get(role.id)
    assert.equal(current.state, 'working')
    assert.equal(current.wakeCount, 1)
    assert.equal(current.currentTask.title, '架构评审')
    assert.equal(typeof current.lastWakeAt, 'string')

    const inbox = h.store.readJsonl('roles/ada/inbox.jsonl')
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].date, '2026-01-05')
    assert.equal(inbox[0].title, '架构评审')
    const wakes = h.store.readJsonl('roles/ada/wakes.jsonl')
    assert.equal(wakes.length, 1)
    assert.equal(wakes[0].via, 'followup')
    assert.deepEqual(events.map(event => event.via), ['followup'])
    assert.ok(events[0].tools.includes('talk'))
  } finally {
    h.cleanup()
  }
})

test('wake rejects unknown, resting, off-shift, retired, and empty requests', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })

    await assert.rejects(h.service.wake('nobody', 'x'), error => error.code === 'E_ROLE_NOT_FOUND')
    await assert.rejects(h.service.wake(role.id, '   '), error => error.code === 'E_WAKE')

    h.service.suspend(role.id)
    assert.equal(h.service.get(role.id).state, 'resting')
    await assert.rejects(h.service.wake(role.id, 'x'), error => error.code === 'E_ROLE_RESTING')

    h.service.resume(role.id)
    h.service.dailyWrap(role.id, { offline: true })
    assert.equal(h.service.get(role.id).state, 'offline')
    await assert.rejects(h.service.wake(role.id, 'x'), error => error.code === 'E_ROLE_OFFLINE')

    h.service.resume(role.id)
    h.service.retire(role.id)
    assert.equal(h.service.get(role.id).retired, true)
    await assert.rejects(h.service.wake(role.id, 'x'), error => error.code === 'E_ROLE_RETIRED')
  } finally {
    h.cleanup()
  }
})

test('wake falls back to sendMessage through the hiring parent, then to resume', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })
    h.live.delete(role.sessionId)

    await h.service.wake(role.id, { title: 'cold-1', body: 'first' })
    assert.equal(h.sentMessages.length, 1)
    assert.equal(h.sentMessages[0].sender, 'session-parent')
    assert.equal(h.sentMessages[0].targetId, role.sessionId)
    assert.match(h.sentMessages[0].text, /cold-1/)
    assert.equal(h.store.readJsonl('roles/ada/wakes.jsonl')[0].via, 'sendMessage')

    h.live.delete('session-parent')
    await h.service.wake(role.id, { title: 'cold-2', body: 'second' })
    assert.deepEqual(h.resumed, [role.sessionId])
    assert.equal(h.store.readJsonl('roles/ada/wakes.jsonl')[1].via, 'resume')

    h.service.retire(role.id)
    await h.flush()
    assert.equal(h.live.has(role.sessionId), false)
  } finally {
    h.cleanup()
  }
})

test('a failed delivery rolls the role back to idle and surfaces the error', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })
    const agent = h.live.get(role.sessionId)
    agent.failFollowup = true
    await assert.rejects(h.service.wake(role.id, 'work'), error => error.code === 'E_WAKE' && /followup failed/.test(error.message))
    assert.equal(h.service.get(role.id).state, 'idle')
    assert.equal(h.store.readJsonl('roles/ada/wakes.jsonl').length, 0)

    agent.failFollowup = false
    h.live.delete(role.sessionId)
    h.live.delete('session-parent')
    h.agents.resume = undefined
    await assert.rejects(h.service.wake(role.id, 'work'), error => error.code === 'E_SESSION_OFFLINE')
    assert.equal(h.service.get(role.id).state, 'idle')
  } finally {
    h.cleanup()
  }
})

test('assign stores a task before waking and marks it failed when the wake fails', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })
    const task = await h.service.assign(role.id, { title: '写设计文档', body: '支付服务' })
    assert.equal(task.status, 'in_progress')
    assert.equal(h.store.readJson('roles/ada/tasks.json').length, 1)
    assert.equal(h.store.readJsonl('roles/ada/inbox.jsonl').length, 1)

    const agent = h.live.get(role.sessionId)
    agent.failFollowup = true
    await assert.rejects(h.service.assign(role.id, { title: '会失败', body: '' }), error => error.code === 'E_WAKE')
    const tasks = h.store.readJson('roles/ada/tasks.json')
    assert.equal(tasks.length, 2)
    assert.equal(tasks[1].status, 'failed')
    assert.match(tasks[1].error, /followup failed/)
    await assert.rejects(h.service.assign(role.id, { title: '' }), error => error.code === 'E_TASK')
  } finally {
    h.cleanup()
  }
})

test('suspend/resume/retire transition states and release resources', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })
    const events = []
    h.service.on('role:slept', payload => events.push(payload.reason))
    h.service.on('role:retired', payload => events.push('retired'))

    assert.equal(h.service.suspend(role.id).state, 'resting')
    assert.equal(h.service.resume(role.id).state, 'idle')
    const retired = h.service.retire(role.id)
    assert.equal(retired.state, 'offline')
    assert.equal(retired.retired, true)
    assert.deepEqual(events, ['suspend', 'retired'])
    assert.equal(h.service.resolveCaller(role.sessionId), undefined)
    await h.flush()
    assert.deepEqual(h.disposed, [role.sessionId])
  } finally {
    h.cleanup()
  }
})

test('resolveCaller maps every agent/session shape and never maps the hiring parent', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    assert.equal(h.service.resolveCaller(role.sessionId), role.id)
    assert.equal(h.service.resolveCaller({ agent: { id: role.sessionId } }), role.id)
    assert.equal(h.service.resolveCaller({ id: role.sessionId }), role.id)
    assert.equal(h.service.resolveCaller({ session: { header: { id: role.sessionId } } }), role.id)
    assert.equal(h.service.resolveCaller({ sessionId: role.sessionId }), role.id)
    assert.equal(h.service.resolveCaller('session-parent'), undefined)
    assert.equal(h.service.resolveCaller({ agent: { id: 'session-parent' } }), undefined)
    assert.equal(h.service.resolveCaller(undefined), undefined)
    assert.equal(h.service.resolveCaller({}), undefined)
  } finally {
    h.cleanup()
  }
})

test('a hire that cannot start a session is rolled back, not left as an offline colleague', async () => {
  const noSubagents = createHarness({ subagents: false })
  try {
    const role = await noSubagents.service.hire('tester', { name: 'Bob' })
    assert.equal(role.failed, true)
    assert.match(role.warning, /subagents/)
    assert.match(role.archived, /^roles\/_failed\//)
    assert.equal(noSubagents.service.get('bob'), undefined, 'the roster must not keep an unwakeable person')
    assert.deepEqual(noSubagents.service.list(), [])
    assert.equal(noSubagents.store.readJson(`${role.archived}/failure.json`).roleId, 'bob')
  } finally {
    noSubagents.cleanup()
  }

  const noParent = createHarness()
  try {
    noParent.agents.currentInitiator = () => undefined
    const role = await noParent.service.hire('tester', { name: 'Cara' })
    assert.equal(role.failed, true)
    assert.match(role.warning, /招聘方 Agent/)
    assert.deepEqual(noParent.service.list(), [])
  } finally {
    noParent.cleanup()
  }
})

test('hire allocates unique ids and rejects unknown templates', async () => {
  const h = createHarness()
  try {
    const first = await h.service.hire('tester', { name: 'Ada' })
    const second = await h.service.hire('tester', { name: 'Ada' })
    assert.equal(first.id, 'ada')
    assert.equal(second.id, 'ada-2')
    const chinese = await h.service.hire('tester', { name: '小明' })
    assert.equal(chinese.id, 'tester')
    await assert.rejects(h.service.hire('nope'), error => error.code === 'E_TEMPLATE_NOT_FOUND')
    await assert.rejects(h.service.hire('tester', { model: 'x' }), error => error.code === 'E_CONFIG')
  } finally {
    h.cleanup()
  }
})

test('shift-end writes a daily journal, compresses context, and goes offline', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })
    await h.service.wake(role.id, { title: '评审支付拆分', body: '给出结论与风险。' })
    const events = []
    h.service.on('role:slept', payload => events.push(payload))
    h.clock.fire('shift-end', { date: '2026-01-05' })
    await h.flush()

    const current = h.service.get(role.id)
    assert.equal(current.state, 'offline')
    assert.match(current.context, /2026-01-05/)
    assert.match(current.context, /评审支付拆分/)
    assert.match(current.context, /收到 1 条/)
    assert.match(current.context, /唤醒 1 次/)
    assert.ok(current.context.length <= h.settings.contextSummaryChars)

    const journal = readFileSync(path.join(h.dir, 'journals/2026-01-05/ada.md'), 'utf8')
    assert.match(journal, /# ada · 2026-01-05/)
    assert.match(journal, /日终总结/)
    assert.match(journal, /评审支付拆分/)
    assert.match(journal, /自动整理/)
    assert.equal(events.length, 1)
    assert.equal(events[0].reason, 'shift-end')

    h.clock.fire('shift-start', {})
    await h.flush()
    assert.equal(h.service.get(role.id).state, 'idle')
  } finally {
    h.cleanup()
  }
})

test('shift-end skips resting and retired roles', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('tester', { name: 'Bob' })
    h.service.suspend(role.id)
    h.clock.fire('shift-end', { date: '2026-01-05' })
    await h.flush()
    assert.equal(h.service.get(role.id).state, 'resting')
    assert.deepEqual(h.store.list('journals'), [])
  } finally {
    h.cleanup()
  }
})

test('roles installs an occupancy probe and notifies the clock after the day-end wrap', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })
    // Two one-way probes: occupancy ("is anybody busy?") and the task queue
    // ("any upcoming work?") that drives the idle skip / waiting-for-tasks
    // automation.
    assert.equal(h.clock.probes.length, 2, 'roles must register exactly one occupancy and one task-queue probe')
    assert.deepEqual(h.clock.taskQueue(), { pending: 0, total: 0, open: [] })

    let occupancy = h.clock.occupancy()
    assert.equal(occupancy.busy, false)
    assert.equal(occupancy.total, 1)

    await h.service.wake(role.id, 'work')
    occupancy = h.clock.occupancy()
    assert.equal(occupancy.busy, true)
    assert.deepEqual(occupancy.working, ['ada'])

    h.service.suspend(role.id)
    occupancy = h.clock.occupancy()
    assert.equal(occupancy.busy, true)
    assert.deepEqual(occupancy.resting, ['ada'])

    h.service.resume(role.id)
    h.clock.fire('shift-end', { date: '2026-01-05' })
    await h.flush()
    assert.equal(h.clock.wrapNotifications.length, 1, 'the clock must be notified after the wrap')
    assert.equal(h.clock.wrapNotifications[0].date, '2026-01-05')
    assert.equal(h.service.get(role.id).state, 'offline')
    occupancy = h.clock.occupancy()
    assert.equal(occupancy.busy, false, 'offline roles must not block the calendar')

    h.service.retire(role.id)
    occupancy = h.clock.occupancy()
    assert.equal(occupancy.busy, false)
    assert.equal(occupancy.total, 0, 'retired roles are not part of the day cycle')
  } finally {
    h.cleanup()
  }
})

test('hire and wake prompts use the virtual company date, not the host date', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })
    const hirePrompt = h.activations[0].spec.prompt[0].text
    assert.match(hirePrompt, /公司日期：第 1 天（2026-01-05 09:00）/)
    assert.match(hirePrompt, /班次 8:00–18:00 UTC/)

    await h.service.wake(role.id, { title: '评审', body: '看设计。' })
    const wakeText = h.live.get(role.sessionId).calls[0].content[0].text
    assert.match(wakeText, /公司日期：第 1 天（2026-01-05 09:00，working）/)
  } finally {
    h.cleanup()
  }
})

test('panel reports roles, recent wakes, and a recorded-only budget', async () => {
  const h = createHarness({ config: { dailyBudgetUsd: 0.000001 } })
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })
    await h.service.wake(role.id, 'work1')
    await h.service.wake(role.id, 'work2')
    const panel = h.service.panel()
    assert.equal(panel.count, 1)
    assert.equal(panel.roles[0].state, 'working')
    assert.equal(panel.roles[0].wakeCount, 2)
    assert.equal(panel.recentWakes.length, 2)
    assert.equal(panel.budget.dailyLimitUsd, 0.000001)
    assert.equal(panel.budget.wakesToday, 2)
    assert.equal(panel.budget.enforced, false)
    assert.match(panel.budget.note, /不限制/)
    assert.equal(panel.clock.date, '2026-01-05')
    assert.equal(panel.dayCycle.busy, true, 'the working role blocks the automatic day advance')
    assert.deepEqual(panel.dayCycle.working, ['ada'])
    assert.equal(panel.dayCycle.autoAdvance.enabled, true)
  } finally {
    h.cleanup()
  }
})

test('subagent settlement returns a working role to idle', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })
    await h.service.wake(role.id, 'work')
    assert.equal(h.service.get(role.id).state, 'working')
    h.ctx.emit('subagent/end', { id: role.sessionId, stopReason: 'completed' })
    assert.equal(h.service.get(role.id).state, 'idle')
  } finally {
    h.cleanup()
  }
})

test('a cold-started agent receives the restriction through agent/created', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const role = await h.service.hire('architect', { name: 'Ada' })
    const resumedAgent = makeAgent(role.sessionId)
    h.ctx.emit('agent/created', { agent: resumedAgent, source: 'resume' })
    assert.equal(resumedAgent.restrictions.length, 1)
    assert.ok(resumedAgent.restrictions[0].allow.includes('talk'))
  } finally {
    h.cleanup()
  }
})

/**
 * Reject a `user/message` payload that the DSH Session would refuse. Mirrors
 * `assertMessageEventShape` (dsh-session/lib/index.js): the event data of a
 * `user/message` **is** the message and needs a non-empty string `id`, role
 * `"user"`, a non-empty `source.kind`, and an array `content`.
 *
 * @param {any} data candidate event data
 * @returns {string | undefined} rejection reason, undefined when valid
 */
function messageShapeProblem(data) {
  if (typeof data !== 'object' || data === null) return 'message is not an object'
  if (typeof data.id !== 'string' || data.id === '') return 'message lacks an identified id'
  if (data.role !== 'user') return 'message must have role "user"'
  const source = data.source
  if (typeof source !== 'object' || source === null || typeof source.kind !== 'string' || source.kind === '') {
    return 'message has invalid source'
  }
  if (!Array.isArray(data.content)) return 'message has invalid content'
  return undefined
}

/**
 * Load the installed DSH Session validator when available.
 *
 * @returns {Promise<((data: any) => void) | undefined>} DSH adapter
 */
async function loadDshSessionValidator() {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const root = process.env.DSH_INSTALL_ROOT ?? '/usr/lib/node_modules/@deepseek-ai/dsh'
  try {
    const require = createRequire(path.join(root, 'noop.cjs'))
    const entry = require.resolve('@deepseek-ai/dsh-session')
    const session = await import(pathToFileURL(entry).href)
    if (typeof session.adoptSessionEvent !== 'function') return undefined
    // `surfaceOp`/`sourceEventSeqs` are envelope fields the Agent loop adds;
    // supply them so only the message shape itself is under test.
    return data => session.adoptSessionEvent({
      type: 'user/message',
      seq: 1,
      time: Date.now(),
      surfaceOp: 'append',
      sourceEventSeqs: [0],
      data,
    })
  } catch {
    return undefined
  }
}

test('two roles messaging each other emit user/message events with id and role', async () => {
  const h = createHarness()
  try {
    h.registerTool('talk')
    const ada = await h.service.hire('architect', { name: 'Ada' })
    const grace = await h.service.hire('tester', { name: 'Grace' })

    // Ada → Grace, then Grace → Ada: two wakes, i.e. two written messages.
    await h.service.wake(grace.id, { title: '来自 Ada 的消息', body: '评审一下支付拆分。' })
    await h.service.wake(ada.id, { title: '来自 Grace 的消息', body: '收到，先跑一遍回归。' })

    const graceAgent = h.live.get(grace.sessionId)
    const adaAgent = h.live.get(ada.sessionId)
    const written = [...adaAgent.calls, ...graceAgent.calls]
    assert.equal(written.length, 2)

    const validate = await loadDshSessionValidator()
    for (const message of written) {
      const problem = messageShapeProblem(message)
      assert.equal(problem, undefined, `写出的 user/message 不合法：${problem}`)
      assert.match(message.id, /^msg-[0-9a-f-]{36}$/)
      assert.equal(message.role, 'user')
      assert.equal(message.source.kind, 'agent-software-roles')
      assert.equal(message.content[0].type, 'text')
      if (validate !== undefined) validate(structuredClone(message))
    }

    // The two written messages are independently identified, not a shared id.
    assert.notEqual(written[0].id, written[1].id)
  } finally {
    h.cleanup()
  }
})
