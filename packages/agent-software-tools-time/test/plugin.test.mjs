/**
 * plugin.test.mjs — package surface, timer cleanup on unload, and tool schemas.
 *
 * Loading `index.js` needs the DSH-shipped packages; when this checkout is used
 * without a DSH installation the tests skip instead of failing.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createFakeClock,
  createFakeRoles,
  createFakeStore,
  environment,
  testConfig,
} from './helpers.mjs'

let plugin
let pluginError
try {
  plugin = await import('../index.js')
} catch (error) {
  pluginError = error
}

const skipMessage = `DSH 内置包不可用：${pluginError?.message ?? '未知原因'}`

/**
 * Build a Cordis-like context for `apply()`.
 *
 * @param {Record<string, any>} services service map
 * @returns {any} context double with registered tools and effects
 */
function pluginContext(services) {
  const registered = []
  const cleanups = []
  const logs = []
  return {
    registered,
    cleanups,
    logs,
    logger: {
      info: (...args) => logs.push({ level: 'info', args }),
      warn: (...args) => logs.push({ level: 'warn', args }),
      error: (...args) => logs.push({ level: 'error', args }),
    },
    get(name) {
      return services[name]
    },
    tools: {
      register(tool) {
        registered.push(tool)
      },
    },
    effect(execute) {
      const dispose = execute()
      cleanups.push(dispose)
      return () => dispose?.()
    },
  }
}

describe('plugin', () => {
  it('exports the package name and tool injection', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    assert.equal(plugin.name, 'agent-software-tools-time')
    assert.deepEqual(plugin.inject, ['tools'])
    assert.notEqual(plugin.Config, undefined)
  })

  it('registers the three tools and cancels its timers on unload', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    const clock = createFakeClock()
    const roles = createFakeRoles()
    const ctx = pluginContext({
      agentSoftwareStore: store,
      agentSoftwareRoles: roles,
      companyClock: clock,
    })

    plugin.apply(ctx, testConfig())

    assert.deepEqual(ctx.registered.map(tool => tool.name), ['get_time', 'take_rest', 'set_reminder'])
    assert.equal(ctx.cleanups.length, 1)

    const setReminder = ctx.registered.find(tool => tool.name === 'set_reminder')
    const result = await setReminder.execute(
      { at: '2026-11-27T15:00:00.000Z', text: '喝水' },
      { agent: { id: 'session-1' } },
    )
    assert.equal(result.ok, true)
    assert.equal(clock.timers.size, 1)
    const timerId = store.readJson('roles/role-a/reminders.json').items[0].timerId
    assert.equal(clock.timers.has(timerId), true)

    for (const cleanup of ctx.cleanups) cleanup()

    assert.equal(clock.timers.size, 0)
    assert.equal(clock.cancelled.includes(timerId), true)
  })

  it('exposes compile-clean tool schemas', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const { createTools } = await import('../lib/tools.js')
    const env = environment()
    const tools = createTools(env)
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))

    assert.deepEqual(Object.keys(byName), ['get_time', 'take_rest', 'set_reminder'])
    assert.equal(byName.get_time.description.length > 0, true)
    assert.equal(byName.get_time.parameters.type, 'object')
    assert.deepEqual(byName.take_rest.parameters.required, ['minutes'])
    assert.equal(byName.take_rest.parameters.properties.minutes.type, 'number')
    assert.deepEqual(byName.set_reminder.parameters.required.sort(), ['at', 'text'])
    assert.equal(byName.set_reminder.parameters.properties.at.type, 'string')
    assert.equal(byName.set_reminder.parameters.properties.text.type, 'string')
  })
})
