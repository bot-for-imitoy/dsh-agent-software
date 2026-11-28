/**
 * plugin.test.mjs — package surface, tool registration, and the optional
 * `agentSoftwareEmail` service.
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
    assert.equal(plugin.name, 'agent-software-tools-email')
    assert.deepEqual(plugin.inject, ['tools'])
    assert.notEqual(plugin.Config, undefined)
  })

  it('registers the four tools and agentSoftwareEmail', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = { agentSoftwareStore: store, agentSoftwareRoles: createFakeRoles() }
    const ctx = pluginContext(services)
    plugin.apply(ctx, {})
    assert.deepEqual([...ctx.tools.list()], ['send_email', 'list_email', 'read_email', 'fetch_email'])
    assert.notEqual(services.agentSoftwareEmail, undefined)
    assert.deepEqual(services.agentSoftwareEmail.tools, ['send_email', 'list_email', 'read_email', 'fetch_email'])
    assert.equal(services.agentSoftwareEmail.status().mode, 'local')
  })

  it('runs send_email through the registered definition', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = { agentSoftwareStore: store, agentSoftwareRoles: createFakeRoles() }
    const ctx = pluginContext(services)
    plugin.apply(ctx, {})
    const result = await ctx.tools.get('send_email').execute(
      { to: 'bob', subject: '来自插件', body: '正文' },
      { agent: { id: 'session-ada' } },
    )
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.from.address, 'ada@agent-software.local')
  })

  it('activates with explicit SMTP/IMAP settings without connecting', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const store = createFakeStore()
    t.after(() => store.dispose())
    const services = { agentSoftwareStore: store, agentSoftwareRoles: createFakeRoles() }
    const ctx = pluginContext(services)
    plugin.apply(ctx, {
      smtpHost: 'smtp.example.com',
      imapHost: 'imap.example.com',
      imapUser: 'ada',
    })
    const status = services.agentSoftwareEmail.status()
    assert.equal(status.mode, 'smtp')
    assert.equal(status.imap.configured, true)
    assert.equal(ctx.logs.some(entry => String(entry.args[0]).includes('SMTP smtp.example.com')), true)
  })

  it('degrades when store and roles are absent', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const ctx = pluginContext({})
    plugin.apply(ctx, {})
    assert.equal(ctx.tools.get('send_email') !== undefined, true)
    assert.equal(ctx.logs.filter(entry => entry.level === 'warn').length >= 2, true)
  })

  it('exposes compile-clean tool schemas', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const { createTools } = await import('../lib/tools.js')
    const tools = createTools({ ctx: { get: () => undefined }, getConfig: () => ({}), log: () => {} })
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
    assert.deepEqual(Object.keys(byName), ['send_email', 'list_email', 'read_email', 'fetch_email'])
    assert.deepEqual(byName.send_email.parameters.required.sort(), ['body', 'subject', 'to'])
    assert.equal(byName.list_email.parameters.properties.box.type, 'string')
    assert.deepEqual(byName.read_email.parameters.required, ['id'])
    assert.equal(byName.fetch_email.parameters.properties.limit.type, 'integer')
  })
})
