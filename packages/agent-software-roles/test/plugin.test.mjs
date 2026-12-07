/**
 * plugin.test.mjs — `apply()` for roles: fail-fast config, service conflicts,
 * and graceful absence of the clock.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, inject, name } from '../index.js'
import { readConfig } from '../lib/config.js'
import { fakeContext } from './helpers.mjs'

/**
 * Minimal store double for apply tests.
 *
 * @returns {object} store
 */
function fakeStore() {
  return {
    panel: () => ({ language: 'zh-CN' }),
    list: () => [],
    readJson: () => undefined,
    writeJson: () => {},
    readJsonl: () => [],
    appendJsonl: () => {},
    journal: () => {},
    template: () => undefined,
  }
}

test('plugin identity and dependency', () => {
  assert.equal(name, 'agent-software-roles')
  assert.deepEqual(inject, ['agentSoftwareStore'])
})

test('invalid role configuration throws E_CONFIG', () => {
  const cases = [
    [{ model: 'deepseek-chat' }, /成对设置/],
    [{ modelProvider: 'deepseek' }, /成对设置/],
    [{ dailyBudgetUsd: -1 }, /dailyBudgetUsd/],
    [{ contextSummaryChars: 10 }, /contextSummaryChars/],
    [{ hireTimeoutMs: 10 }, /hireTimeoutMs/],
  ]
  for (const [overrides, pattern] of cases) {
    assert.throws(() => readConfig(overrides), error => {
      assert.equal(error.code, 'E_CONFIG')
      assert.match(error.message, pattern)
      return true
    }, JSON.stringify(overrides))
  }
  const settings = readConfig({ model: 'm', modelProvider: 'p', contextSummaryChars: 500, dailyBudgetUsd: 3 })
  assert.equal(settings.model, 'm')
  assert.equal(settings.modelProvider, 'p')
  assert.equal(settings.contextSummaryChars, 500)
  assert.equal(settings.dailyBudgetUsd, 3)
  assert.equal(settings.autoDailyWrap, true)
})

test('apply provides agentSoftwareRoles even without a clock', () => {
  const ctx = fakeContext({ services: { agentSoftwareStore: fakeStore() } })
  apply(ctx, {})
  const service = ctx.provided.get('agentSoftwareRoles')
  assert.ok(service)
  assert.deepEqual(service.list(), [])
  assert.equal(ctx.tools, undefined)
  assert.equal(ctx.effects.length >= 1, true)
  assert.ok(
    ctx.logs.some(entry => entry.level === 'warn' && /tools 服务不可用/.test(entry.message)),
    'a profile without tools must warn about the unregistered bootstrap tools',
  )
})

test('apply registers hire_role and list_templates when tools is present', () => {
  const registered = new Map()
  const tools = {
    register(definition) {
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
    get: name => registered.get(name),
    definitions: () => [...registered.values()],
  }
  const ctx = fakeContext({ services: { agentSoftwareStore: fakeStore(), tools } })
  apply(ctx, {})
  assert.ok(ctx.provided.get('agentSoftwareRoles'))
  assert.deepEqual([...registered.keys()].sort(), ['approve_recruitment', 'assign_task', 'complete_task', 'create_task', 'delete_task', 'hire_role', 'list_tasks', 'list_templates', 'my_tasks', 'reject_recruitment', 'reply_to_role', 'request_recruitment', 'seed_default_roles', 'start_episode', 'update_task'])
  assert.equal(typeof registered.get('hire_role').execute, 'function')
  const schema = registered.get('hire_role').parameters
  assert.equal(schema.type, 'object')
  assert.deepEqual(Object.keys(schema.properties).sort(), ['model', 'modelProvider', 'name', 'templateId'])
  assert.deepEqual(schema.required, ['templateId'])
})

test('a missing store fails clearly', () => {
  const ctx = fakeContext()
  assert.throws(() => apply(ctx, {}), error => error.code === 'E_CONFIG' && /agentSoftwareStore/.test(error.message))
  assert.equal(ctx.provided.has('agentSoftwareRoles'), false)
})

test('a duplicate service reports a clear error', () => {
  const ctx = fakeContext({ services: { agentSoftwareStore: fakeStore(), agentSoftwareRoles: { fake: true } } })
  assert.throws(() => apply(ctx, {}), error => {
    assert.equal(error.code, 'E_SERVICE_EXISTS')
    assert.match(error.message, /已被另一个插件注册/)
    return true
  })

  const rejecting = fakeContext({ services: { agentSoftwareStore: fakeStore() } })
  rejecting.provide = () => { throw new Error('service "agentSoftwareRoles" has been registered at <other>') }
  assert.throws(() => apply(rejecting, {}), error => {
    assert.equal(error.code, 'E_SERVICE_EXISTS')
    assert.match(error.message, /同名服务已存在/)
    return true
  })
  assert.equal(rejecting.provided.has('agentSoftwareRoles'), false)
})

test('invalid config fails before the service is provided', () => {
  const ctx = fakeContext({ services: { agentSoftwareStore: fakeStore() } })
  assert.throws(() => apply(ctx, { dailyBudgetUsd: -5 }), error => error.code === 'E_CONFIG')
  assert.equal(ctx.provided.has('agentSoftwareRoles'), false)
})
