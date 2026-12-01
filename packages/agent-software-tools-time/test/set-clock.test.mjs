/**
 * set-clock.test.mjs — the human-only `set_clock` tool.
 *
 * The tool exists because simulated time advances 1:1 with real time: without a
 * way to place the company at a known instant and to close the shift, a
 * "one virtual day" run cannot be reproduced. These tests exercise the real
 * `defineTool` definition plus the handler.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createTools } from '../lib/tools.js'
import { CLOCK_ACTIONS, normalizeClockRequest, setClock } from '../lib/time.js'
import { NOW, createFakeClock, createFakeRoles, createCtx, environment } from './helpers.mjs'

/** Roles double where only one session maps to a role; every other agent is the human. */
function rolesWithOneRole() {
  return createFakeRoles({
    roleId: 'dev-1',
    resolveCaller: agent => (agent?.id === 'session-child-1' ? 'dev-1' : undefined),
  })
}

/**
 * Build one tool execution environment.
 *
 * @param {{ clock?: any, roles?: any }} [overrides] service overrides
 * @returns {{ env: any, clock: any, tool: (name: string) => any }} harness
 */
function harness({ clock = createFakeClock(), roles = rolesWithOneRole() } = {}) {
  const env = environment({ clock, roles })
  const tools = createTools({ ctx: env.ctx, getConfig: env.getConfig, log: env.log, state: env.state })
  return { env, clock, tool: name => tools.find(tool => tool.name === name) }
}

test('set_clock is registered next to the other time tools', () => {
  const { tool } = harness()
  assert.ok(tool('set_clock'), 'set_clock was not registered')
  for (const name of ['get_time', 'take_rest', 'set_reminder', 'set_clock']) {
    assert.ok(tool(name), `${name} missing`)
  }
  assert.deepEqual([...CLOCK_ACTIONS], ['set', 'skipToShiftEnd', 'skipToNextShift', 'pause', 'resume'])
})

test('set_clock moves a human session to an explicit instant', async () => {
  const { clock, tool } = harness()
  const result = await tool('set_clock').execute(
    { action: 'set', at: '2026-12-01T08:00:00+08:00' },
    { agent: { id: 'session-human' } },
  )
  assert.equal(result.ok, true)
  assert.equal(result.action, 'set')
  assert.equal(result.before.iso, NOW)
  assert.equal(result.after.iso, '2026-12-01T00:00:00.000Z')
  assert.equal(clock.now().iso, '2026-12-01T00:00:00.000Z')
})

test('set_clock default action is set and rejects unparsable instants', async () => {
  const { tool } = harness()
  const result = await tool('set_clock').execute({ at: '2026-12-01T09:30:00Z' }, { agent: {} })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'set')

  const bad = await tool('set_clock').execute({ action: 'set', at: 'not-a-date' }, { agent: {} })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'E_BAD_ARGS')

  const unknown = await tool('set_clock').execute({ action: 'rewind' }, { agent: {} }).then(
    () => assert.fail('expected the schema to reject an unknown action'),
    error => error,
  )
  assert.equal(unknown.code, 'INVALID_ARGS')
})

test('set_clock supports closing the shift and pausing the clock', async () => {
  const { clock, tool } = harness()
  const end = await tool('set_clock').execute({ action: 'skipToShiftEnd' }, { agent: {} })
  assert.equal(end.ok, true)
  assert.equal(clock.now().iso, '2026-11-27T18:00:00.000Z')

  const paused = await tool('set_clock').execute({ action: 'pause' }, { agent: {} })
  assert.equal(paused.ok, true)
  assert.equal(paused.after.phase, 'paused')

  const resumed = await tool('set_clock').execute({ action: 'resume' }, { agent: {} })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.after.phase, 'working')

  const next = await tool('set_clock').execute({ action: 'skipToNextShift' }, { agent: {} })
  assert.equal(next.ok, true)
  assert.equal(clock.now().iso, '2026-11-28T08:00:00.000Z')
})

test('a role session cannot move the company clock', async () => {
  const { tool } = harness()
  const result = await tool('set_clock').execute(
    { action: 'skipToShiftEnd' },
    { agent: { id: 'session-child-1' } },
  )
  assert.equal(result.ok, false)
  assert.equal(result.code, 'E_ROLE_CALLER')
  assert.match(result.error, /dev-1/)
})

test('set_clock fails cleanly without a clock service', async () => {
  const ctx = createCtx({})
  const result = await setClock({ action: 'set', at: NOW }, { ctx, agent: {} })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'E_NO_CLOCK')
})

test('normalizeClockRequest accepts epoch milliseconds and Date objects', () => {
  assert.equal(normalizeClockRequest({ action: 'set', at: Date.parse(NOW) }).target, NOW)
  assert.equal(normalizeClockRequest({ action: 'set', at: new Date(NOW) }).target, NOW)
  assert.equal(normalizeClockRequest({ action: 'skipToShiftEnd' }).action, 'skipToShiftEnd')
})
