/**
 * plugin.test.mjs — package surface, four-tool registration, and the
 * `agentSoftwareTaskview` service.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createFakeStore, seedRole } from './helpers.mjs'

let plugin
let pluginError
try {
  plugin = await import('../index.js')
} catch (error) {
  pluginError = error
}

const skipMessage = `DSH 内置包不可用：${pluginError?.message ?? '未知原因'}`

/**
 * Build a Cordis-like context.
 *
 * @param {Record<string, any>} services services
 * @returns {any} context
 */
function pluginContext(services) {
  const tools = new Map()
  const logs = []
  const ctx = {
    tools: {
      get: name => tools.get(name),
      register(tool) {
        if (tools.has(tool.name)) throw new Error(`工具重名：${tool.name}`)
        tools.set(tool.name, tool)
      },
      list: () => [...tools.keys()],
    },
    logger: {
      info: (...args) => logs.push({ level: 'info', args }),
      warn: (...args) => logs.push({ level: 'warn', args }),
      error: (...args) => logs.push({ level: 'error', args }),
    },
    get(name) {
      if (name === 'tools') return ctx.tools
      return services[name]
    },
    provide(name, value) {
      if (services[name] !== undefined) throw new Error(`服务重名：${name}`)
      services[name] = value
      return () => delete services[name]
    },
    effect(execute) {
      const dispose = execute()
      return () => dispose?.()
    },
    logs,
  }
  return ctx
}

describe('plugin', () => {
  it('exports the package name, tool injection, and Config', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    assert.equal(plugin.name, 'agent-software-tools-taskview')
    assert.deepEqual(plugin.inject, ['tools'])
    assert.notEqual(plugin.Config, undefined)
  })

  it('registers the four tools and the service', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    seedRole(store, { id: 'ada', name: 'Ada', state: 'idle' })
    const ctx = pluginContext({ agentSoftwareStore: store })
    plugin.apply(ctx, {})
    assert.deepEqual([...ctx.tools.list()], ['company_overview', 'company_roster', 'company_todos', 'company_tasks'])
    assert.notEqual(ctx.get('agentSoftwareTaskview'), undefined)
    assert.equal(ctx.get('agentSoftwareTaskview').panel().readOnly, true)
  })

  it('reads through the registered definitions without a role identity', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    seedRole(store, { id: 'ada', name: 'Ada', state: 'idle' })
    const ctx = pluginContext({ agentSoftwareStore: store })
    plugin.apply(ctx, {})
    const overview = await ctx.tools.get('company_overview').execute({}, { agent: { id: 'human-root' } })
    assert.equal(overview.ok, true, JSON.stringify(overview))
    assert.equal(overview.roles.total, 1)
    const roster = await ctx.tools.get('company_roster').execute({}, { agent: { id: 'session-ada' } })
    assert.equal(roster.ok, true)
    assert.equal(roster.roles[0].id, 'ada')
  })

  it('degrades when the store is absent and warns about missing roles', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const ctx = pluginContext({})
    plugin.apply(ctx, {})
    assert.equal(ctx.tools.get('company_overview') !== undefined, true)
    const warnings = ctx.logs.filter(entry => entry.level === 'warn')
    assert.equal(warnings.length >= 2, true)
  })

  it('exposes compile-clean tool schemas', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const { createTools } = await import('../lib/tools.js')
    const tools = createTools({ ctx: { get: () => undefined }, getConfig: () => ({}), log: () => {} })
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
    assert.deepEqual(Object.keys(byName), ['company_overview', 'company_roster', 'company_todos', 'company_tasks'])
    assert.deepEqual(byName.company_overview.parameters.required, undefined)
    assert.equal(byName.company_roster.parameters.properties.state.type, 'string')
    assert.equal(byName.company_todos.parameters.properties.status.type, 'string')
    assert.equal(byName.company_tasks.parameters.properties.roleId.type, 'string')
  })
})
