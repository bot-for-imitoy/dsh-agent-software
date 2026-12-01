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
  flush,
  NOW,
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
    services,
    get(name) {
      return services[name]
    },
    provide(name, value) {
      services[name] = value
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

    assert.deepEqual(ctx.registered.map(tool => tool.name), ['get_time', 'take_rest', 'set_reminder', 'set_clock'])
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

    assert.deepEqual(Object.keys(byName), ['get_time', 'take_rest', 'set_reminder', 'set_clock'])
    assert.equal(byName.get_time.description.length > 0, true)
    assert.equal(byName.get_time.parameters.type, 'object')
    assert.deepEqual(byName.take_rest.parameters.required, ['minutes'])
    assert.equal(byName.take_rest.parameters.properties.minutes.type, 'number')
    assert.deepEqual(byName.set_reminder.parameters.required.sort(), ['at', 'text'])
    assert.equal(byName.set_reminder.parameters.properties.at.type, 'string')
    assert.equal(byName.set_reminder.parameters.properties.text.type, 'string')
  })
})

describe('startup re-arm (TIME-2)', () => {
  it('re-arms future reminders and marks past ones E_MISSED instead of dropping them', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    // Regression: timers live only in the clock's memory. Before the fix,
    // `apply()` re-armed nothing, so a future reminder never fired after a
    // reload, and `pendingReminders` filtered `at < now` away — a reminder that
    // came due during downtime was neither delivered nor listed (TIME-2).
    const store = createFakeStore()
    const clock = createFakeClock({ nowIso: NOW })
    const roles = createFakeRoles()
    store.writeJson('roles/role-a/reminders.json', {
      roleId: 'role-a',
      updatedAt: NOW,
      items: [
        // Came due 5 minutes before "now" — i.e. while the plugin was down.
        { id: 'rem-missed', at: '2026-11-27T14:00:00.000Z', text: '停机期间过期', createdAt: NOW, timerId: 'timer-stale', firedAt: null },
        // Still in the future: must be armed by apply().
        { id: 'rem-future', at: '2026-11-27T15:00:00.000Z', text: '未来提醒', createdAt: NOW, timerId: null, firedAt: null },
        // Already delivered: must be left alone.
        { id: 'rem-done', at: '2026-11-27T13:00:00.000Z', text: '已触发', createdAt: NOW, timerId: null, firedAt: '2026-11-27T13:00:01.000Z' },
      ],
    })

    const ctx = pluginContext({
      agentSoftwareStore: store,
      agentSoftwareRoles: roles,
      companyClock: clock,
    })
    plugin.apply(ctx, testConfig())

    // The future item is armed: exactly one live timer, pointing at 15:00.
    assert.equal(clock.timers.size, 1)
    const armed = [...clock.timers.values()][0]
    assert.equal(new Date(armed.atMs).toISOString(), '2026-11-27T15:00:00.000Z')

    const doc = store.readJson('roles/role-a/reminders.json')
    const missed = doc.items.find(item => item.id === 'rem-missed')
    assert.equal(missed.firedAt, null, 'a missed reminder is marked, not delivered')
    assert.equal(missed.code, 'E_MISSED')
    const future = doc.items.find(item => item.id === 'rem-future')
    assert.equal(future.code, undefined)
    assert.notEqual(future.timerId, null, 'the armed timer id is written back')
    assert.equal(doc.items.find(item => item.id === 'rem-done').firedAt, '2026-11-27T13:00:01.000Z')

    // Advancing the clock fires the armed reminder into the inbox.
    clock.setTime('2026-11-27T15:00:00.000Z')
    await flush()
    const inbox = store.readJsonl('roles/role-a/inbox.jsonl')
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].reminderId, 'rem-future')
  })

  it('reports missed reminders in get_time and panel(), with E_MISSED', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    const clock = createFakeClock({ nowIso: NOW })
    const roles = createFakeRoles()
    store.writeJson('roles/role-a/reminders.json', {
      roleId: 'role-a',
      updatedAt: NOW,
      items: [
        { id: 'rem-missed', at: '2026-11-27T14:00:00.000Z', text: '停机期间过期', createdAt: NOW, timerId: null, firedAt: null },
        { id: 'rem-future', at: '2026-11-27T15:00:00.000Z', text: '未来提醒', createdAt: NOW, timerId: null, firedAt: null },
      ],
    })
    const ctx = pluginContext({
      agentSoftwareStore: store,
      agentSoftwareRoles: roles,
      companyClock: clock,
    })
    plugin.apply(ctx, testConfig())

    const getTime = ctx.registered.find(tool => tool.name === 'get_time')
    const result = await getTime.execute({}, { agent: { id: 'session-1' } })
    assert.deepEqual(result.reminders.map(item => item.id), ['rem-future'])
    assert.deepEqual(result.missed.map(item => item.id), ['rem-missed'])
    assert.equal(result.missed[0].code, 'E_MISSED')

    const snapshot = ctx.services.agentSoftwareTime.panel('role-a')
    assert.equal(snapshot.missedCount, 1)
    assert.equal(snapshot.missed[0].code, 'E_MISSED')
    assert.deepEqual(snapshot.reminders.map(item => item.id), ['rem-future'])
  })
})
