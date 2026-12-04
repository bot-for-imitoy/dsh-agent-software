/**
 * plugin.test.mjs — package surface, conditional tool registration, and the
 * optional `agentSoftwareHr` service.
 *
 * Loading `index.js` needs the DSH-shipped packages; when this checkout is used
 * without a DSH installation the tests skip instead of failing.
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
 * Build a Cordis-like context with a small but real tool registry.
 *
 * @param {Record<string, any>} services service map
 * @param {string[]} [existingTools] tool names already registered
 * @returns {any} context double
 */
function pluginContext(services, existingTools = []) {
  const tools = new Map(existingTools.map(toolName => [toolName, { name: toolName, execute: async () => ({ ok: true }) }]))
  const logs = []
  const ctx = {
    tools: {
      get(name) {
        return tools.get(name)
      },
      register(tool) {
        if (tools.has(tool.name)) throw new Error(`工具重名：${tool.name}`)
        tools.set(tool.name, tool)
      },
      list() {
        return [...tools.keys()]
      },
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
    assert.equal(plugin.name, 'agent-software-tools-hr')
    assert.deepEqual(plugin.inject, ['tools'])
    assert.notEqual(plugin.Config, undefined)
  })

  it('registers the four tools and the optional service', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = {
      agentSoftwareStore: store,
      agentSoftwareRoles: createFakeRoles({ store, roles: [makeRole()] }),
    }
    const ctx = pluginContext(services)
    plugin.apply(ctx, { protectedTemplates: ['CEO'] })

    assert.deepEqual([...ctx.tools.list()], ['hire_role', 'fire_role', 'list_roster', 'list_job_templates', 'admit_employee', 'remove_employee', 'list_all_employees'])
    assert.notEqual(services.agentSoftwareHr, undefined)
    const panel = services.agentSoftwareHr.panel()
    assert.equal(panel.ok, true)
    assert.equal(panel.count, 1)
    assert.deepEqual(panel.protectedTemplates, ['CEO'])
    assert.equal(services.agentSoftwareHr.canRecruit('ada'), false, 'ada is not a configured recruiter')
  })

  it('reports recruiter templates through canRecruit for the roles bootstrap tool', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = {
      agentSoftwareStore: store,
      agentSoftwareRoles: createFakeRoles({ store, roles: [makeRole()] }),
    }
    const ctx = pluginContext(services)
    plugin.apply(ctx, { recruiterTemplates: ['architect'] })
    assert.equal(services.agentSoftwareHr.canRecruit('ada'), true)
    assert.equal(services.agentSoftwareHr.canRecruit('nobody'), false)
    assert.equal(services.agentSoftwareHr.canRecruit(''), false)
  })

  it('skips hire_role when the P1 roles bootstrap already owns it', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = {
      agentSoftwareStore: store,
      agentSoftwareRoles: createFakeRoles({ store, roles: [makeRole()] }),
    }
    const ctx = pluginContext(services, ['hire_role'])
    plugin.apply(ctx, { protectedTemplates: ['CEO'] })

    assert.deepEqual([...ctx.tools.list()], ['hire_role', 'fire_role', 'list_roster', 'list_job_templates', 'admit_employee', 'remove_employee', 'list_all_employees'])
    assert.equal(ctx.logs.some(entry => String(entry.args[0]).includes('复用现有实现')), true)
  })

  it('runs hire_role through the registered definition', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = {
      agentSoftwareStore: store,
      agentSoftwareRoles: createFakeRoles({ store, roles: [makeRole()] }),
    }
    const ctx = pluginContext(services)
    plugin.apply(ctx, { protectedTemplates: ['CEO'] })
    const result = await ctx.tools.get('hire_role').execute(
      { templateId: 'qa_engineer', name: 'Eve' },
      { agent: { id: 'human-root' } },
    )
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.name, 'Eve')
  })

  it('degrades when store and roles are absent', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const ctx = pluginContext({})
    plugin.apply(ctx, { protectedTemplates: ['CEO'] })
    assert.equal(ctx.tools.get('list_roster') !== undefined, true)
    const warnings = ctx.logs.filter(entry => entry.level === 'warn')
    assert.equal(warnings.length >= 2, true)
  })

  it('exposes compile-clean tool schemas', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const { createTools } = await import('../lib/tools.js')
    const tools = createTools({ ctx: { get: () => undefined }, getConfig: () => ({}), log: () => {} })
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
    assert.deepEqual(Object.keys(byName), ['hire_role', 'fire_role', 'list_roster', 'list_job_templates', 'admit_employee', 'remove_employee', 'list_all_employees'])
    assert.equal(byName.fire_role.parameters.type, 'object')
    assert.deepEqual(byName.fire_role.parameters.required, ['roleId'])
    assert.equal(byName.list_roster.parameters.properties.state.type, 'string')
    assert.equal(byName.list_job_templates.parameters.properties.detail.type, 'boolean')
  })
})
