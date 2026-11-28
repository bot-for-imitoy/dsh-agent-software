/**
 * plugin.test.mjs — package surface, six-tool registration, and the optional
 * `agentSoftwareSkill` service.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createFakeRoles, createFakeStore } from './helpers.mjs'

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
    assert.equal(plugin.name, 'agent-software-tools-skill')
    assert.deepEqual(plugin.inject, ['tools'])
    assert.notEqual(plugin.Config, undefined)
  })

  it('registers the six tools and agentSoftwareSkill', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = { agentSoftwareStore: store, agentSoftwareRoles: createFakeRoles() }
    const ctx = pluginContext(services)
    plugin.apply(ctx, {})
    assert.deepEqual([...ctx.tools.list()], [
      'skill_write', 'skill_read', 'skill_list', 'skill_search', 'skill_attach', 'skill_detach',
    ])
    assert.notEqual(services.agentSoftwareSkill, undefined)
    assert.equal(services.agentSoftwareSkill.panel().ok, true)
  })

  it('writes and reads a skill through the registered definitions', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = { agentSoftwareStore: store, agentSoftwareRoles: createFakeRoles() }
    const ctx = pluginContext(services)
    plugin.apply(ctx, {})
    const written = await ctx.tools.get('skill_write').execute(
      { name: '发布检查', description: '上线检查', content: '步骤', id: 'release-check' },
      { agent: { id: 'human-root' } },
    )
    assert.equal(written.ok, true, JSON.stringify(written))
    const read = await ctx.tools.get('skill_read').execute({ id: 'release-check' }, { agent: { id: 'human-root' } })
    assert.equal(read.ok, true)
    assert.equal(read.content, '步骤')
    const list = services.agentSoftwareSkill.list({})
    assert.deepEqual(list.skills.map(skill => skill.id), ['release-check'])
  })

  it('degrades when the store and roles are absent', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const ctx = pluginContext({})
    plugin.apply(ctx, {})
    assert.equal(ctx.tools.get('skill_write') !== undefined, true)
    assert.equal(ctx.logs.filter(entry => entry.level === 'warn').length >= 2, true)
  })

  it('exposes compile-clean tool schemas', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const { createTools } = await import('../lib/tools.js')
    const tools = createTools({ ctx: { get: () => undefined }, getConfig: () => ({}), log: () => {} })
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
    assert.deepEqual(Object.keys(byName), [
      'skill_write', 'skill_read', 'skill_list', 'skill_search', 'skill_attach', 'skill_detach',
    ])
    assert.deepEqual(byName.skill_write.parameters.required.sort(), ['content', 'description', 'name'])
    assert.deepEqual(byName.skill_read.parameters.required, ['id'])
    assert.equal(byName.skill_search.parameters.properties.query.type, 'string')
    assert.deepEqual(byName.skill_attach.parameters.required, ['skillId'])
  })
})
