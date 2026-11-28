/**
 * plugin.test.mjs — package surface, five-tool registration, and the
 * `agentSoftwareMemory` service (role-id based, no model call needed).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createFakeRoles, createFakeStore, makeRole } from './helpers.mjs'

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
    assert.equal(plugin.name, 'agent-software-tools-memory')
    assert.deepEqual(plugin.inject, ['tools'])
    assert.notEqual(plugin.Config, undefined)
  })

  it('registers the five tools and agentSoftwareMemory', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = { agentSoftwareStore: store, agentSoftwareRoles: createFakeRoles() }
    const ctx = pluginContext(services)
    plugin.apply(ctx, {})
    assert.deepEqual([...ctx.tools.list()], ['remember', 'recall', 'memory_list', 'memory_export', 'forget'])
    assert.notEqual(services.agentSoftwareMemory, undefined)
    assert.equal(services.agentSoftwareMemory.panel().ok, true)
  })

  it('runs the service by role id without a model call', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = {
      agentSoftwareStore: store,
      agentSoftwareRoles: createFakeRoles({ roles: [makeRole()] }),
    }
    const ctx = pluginContext(services)
    plugin.apply(ctx, {})
    const service = services.agentSoftwareMemory

    const remembered = await service.remember('ada', { text: '部署前先备份', tags: ['部署'] })
    assert.equal(remembered.ok, true, JSON.stringify(remembered))
    const recalled = await service.recall('ada', '部署')
    assert.equal(recalled.ok, true, JSON.stringify(recalled))
    assert.equal(recalled.count, 1)
    const listed = service.forRole('ada')
    assert.equal(listed.count, 1)
    const exported = service.exportForRole('ada', { format: 'jsonl' })
    assert.equal(exported.ok, true)
    assert.match(exported.content, /部署前先备份/)
    assert.equal(service.panel().roles[0].count, 1)
  })

  it('runs remember/recall through the registered definitions', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = { agentSoftwareStore: store, agentSoftwareRoles: createFakeRoles() }
    const ctx = pluginContext(services)
    plugin.apply(ctx, {})
    const remembered = await ctx.tools.get('remember').execute(
      { text: '客户喜欢邮件沟通' },
      { agent: { id: 'session-ada' } },
    )
    assert.equal(remembered.ok, true, JSON.stringify(remembered))
    const recalled = await ctx.tools.get('recall').execute(
      { query: '邮件' },
      { agent: { id: 'session-ada' } },
    )
    assert.equal(recalled.ok, true)
    assert.equal(recalled.count, 1)
  })

  it('degrades when store and roles are absent', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const ctx = pluginContext({})
    plugin.apply(ctx, {})
    assert.equal(ctx.tools.get('remember') !== undefined, true)
    assert.equal(ctx.logs.filter(entry => entry.level === 'warn').length >= 2, true)
  })

  it('exposes compile-clean tool schemas', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const { createTools } = await import('../lib/tools.js')
    const tools = createTools({ ctx: { get: () => undefined }, getConfig: () => ({}), log: () => {} })
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
    assert.deepEqual(Object.keys(byName), ['remember', 'recall', 'memory_list', 'memory_export', 'forget'])
    assert.deepEqual(byName.remember.parameters.required, ['text'])
    assert.deepEqual(byName.recall.parameters.required, ['query'])
    assert.equal(byName.memory_export.parameters.properties.format.type, 'string')
    assert.deepEqual(byName.forget.parameters.required, ['id'])
  })
})
