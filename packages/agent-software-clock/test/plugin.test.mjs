/**
 * plugin.test.mjs — `apply()` and config validation for the clock.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, inject, name } from '../index.js'
import { readConfig } from '../lib/config.js'
import { fakeContext, fakeStore } from './helpers.mjs'

test('plugin identity and dependency', () => {
  assert.equal(name, 'agent-software-clock')
  assert.deepEqual(inject, ['agentSoftwareStore'])
})

test('invalid clock configuration throws E_CONFIG', () => {
  const cases = [
    [{ tickMs: 10 }, /tickMs/],
    [{ tickMs: 60_001 }, /tickMs/],
    [{ startHour: 24 }, /startHour/],
    [{ endHour: 0 }, /endHour/],
    [{ startHour: 18, endHour: 8 }, /必须大于/],
    [{ timezone: 'Mars/Olympus' }, /IANA/],
    [{ idlePollMs: 10 }, /idlePollMs/],
    [{ idlePollMs: 300_001 }, /idlePollMs/],
    [{ maxWaitMs: 10 }, /maxWaitMs/],
    [{ maxWaitMs: 86_400_001 }, /maxWaitMs/],
  ]
  for (const [overrides, pattern] of cases) {
    assert.throws(() => readConfig(overrides), error => {
      assert.equal(error.code, 'E_CONFIG')
      assert.match(error.message, pattern)
      return true
    }, JSON.stringify(overrides))
  }
  const settings = readConfig({ tickMs: 500, startHour: 9, endHour: 17, timezone: 'Asia/Shanghai', autoStart: false })
  assert.deepEqual(settings, {
    tickMs: 500,
    startHour: 9,
    endHour: 17,
    timezone: 'Asia/Shanghai',
    autoStart: false,
    initializeAtShiftStart: true,
    autoAdvanceDay: true,
    autoSkipIdleDay: true,
    autoPauseWithoutWork: true,
    idlePollMs: 5_000,
    maxWaitMs: 1_800_000,
  })
})

test('apply provides companyClock, honours autoStart: false, and registers no tools', () => {
  const store = fakeStore()
  const ctx = fakeContext({ services: { agentSoftwareStore: store } })
  apply(ctx, { autoStart: false, timezone: 'UTC' })
  const clock = ctx.provided.get('companyClock')
  assert.ok(clock)
  assert.equal(clock.panel().running, false)
  assert.equal(clock.panel().timezone, 'UTC')
  assert.equal(ctx.tools, undefined)
  assert.equal(ctx.effects.length, 1, 'disposal effect must be registered')
})

test('autoStart starts ticking', () => {
  const ctx = fakeContext({ services: { agentSoftwareStore: fakeStore() } })
  apply(ctx, { autoStart: true, timezone: 'UTC' })
  assert.equal(ctx.provided.get('companyClock').panel().running, true)
})

test('a missing store fails clearly instead of half-working', () => {
  const ctx = fakeContext()
  assert.throws(() => apply(ctx, {}), error => error.code === 'E_CONFIG' && /agentSoftwareStore/.test(error.message))
  assert.equal(ctx.provided.has('companyClock'), false)
})

test('a duplicate service reports a clear error', () => {
  const ctx = fakeContext({ services: { agentSoftwareStore: fakeStore(), companyClock: { fake: true } } })
  assert.throws(() => apply(ctx, {}), error => {
    assert.equal(error.code, 'E_SERVICE_EXISTS')
    assert.match(error.message, /已被另一个插件注册/)
    return true
  })

  const rejecting = fakeContext({ services: { agentSoftwareStore: fakeStore() } })
  rejecting.provide = () => { throw new Error('service "companyClock" has been registered at <other>') }
  assert.throws(() => apply(rejecting, {}), error => {
    assert.equal(error.code, 'E_SERVICE_EXISTS')
    assert.match(error.message, /同名服务已存在/)
    return true
  })
})

test('invalid config fails before the service is provided', () => {
  const ctx = fakeContext({ services: { agentSoftwareStore: fakeStore() } })
  assert.throws(() => apply(ctx, { endHour: 8 }), error => error.code === 'E_CONFIG')
  assert.equal(ctx.provided.has('companyClock'), false)
})
