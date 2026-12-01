/**
 * delivery-steer.test.mjs — a wake must reach a role that is parked in a wait.
 *
 * Observed in the first real trial: a role that received a peer message called
 * `wait_agent { timeout_ms: 600000 }`; the human's task was delivered with
 * `followup()` (next-turn), so it sat in the queue until the 10-minute wait
 * expired. `steer()` is injected at the next step boundary and explicitly
 * releases `wait_agent`, so a running session must be steered, not followed up.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness, makeAgent } from './helpers.mjs'

test('an idle role is woken with followup', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const agent = h.live.get(role.sessionId)
    agent.status = 'idle'
    await h.service.assign(role.id, { title: '写代码' })
    assert.equal(agent.calls.length, 1, 'idle session must get followup')
    assert.equal(agent.steers.length, 0)
    const message = agent.calls[0]
    assert.match(message.id, /^msg-/)
    assert.equal(message.role, 'user')
    assert.equal(message.source.kind, 'agent-software-roles')
  } finally {
    h.cleanup()
  }
})

test('a running role (parked in wait_agent) is steered instead of queued', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const agent = h.live.get(role.sessionId)
    agent.status = 'running'
    await h.service.assign(role.id, { title: '实现贪吃蛇', body: '直接写文件' })
    assert.equal(agent.steers.length, 1, 'running session must be steered')
    assert.equal(agent.calls.length, 0, 'followup would only land in next-turn')
    assert.match(agent.steers[0].content[0].text, /实现贪吃蛇/)
    assert.equal(h.store.readJson('roles/ada/tasks.json').length, 1)
    assert.equal(h.service.get('ada').state, 'working')
  } finally {
    h.cleanup()
  }
})

test('an agent without a steer method still falls back to followup', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const agent = h.live.get(role.sessionId)
    agent.status = 'running'
    delete agent.steer
    await h.service.assign(role.id, { title: '兜底' })
    assert.equal(agent.calls.length, 1)
    assert.equal(agent.steers.length, 0)
    assert.equal(makeAgent('x').status, 'idle', 'the harness default stays idle')
  } finally {
    h.cleanup()
  }
})

test('a task stops being queued when the role turn ends', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    await h.service.assign(role.id, { title: '写代码' })
    const before = h.store.readJson('roles/ada/tasks.json')
    assert.equal(before[0].status, 'queued')

    h.ctx.emit('subagent/end', { id: role.sessionId })
    const after = h.store.readJson('roles/ada/tasks.json')
    assert.equal(after[0].status, 'done')
    assert.equal(typeof after[0].completedAt, 'string')
    assert.match(after[0].completedAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(h.service.get('ada').state, 'idle')
  } finally {
    h.cleanup()
  }
})
