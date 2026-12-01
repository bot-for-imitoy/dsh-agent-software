/**
 * plugin.test.mjs — package surface, tool registration, provider service and
 * the degraded activation paths.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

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
function pluginContext(services = {}) {
  const tools = []
  const provided = new Map()
  const logs = []
  const ctx = {
    tools,
    provided,
    logs,
    logger: {
      info: (...args) => logs.push({ level: 'info', args }),
      warn: (...args) => logs.push({ level: 'warn', args }),
      error: (...args) => logs.push({ level: 'error', args }),
    },
    get(name) {
      if (name === 'tools') return { register: tool => tools.push(tool) }
      return services[name]
    },
    provide(name, value) {
      if (provided.has(name)) throw new Error(`service exists: ${name}`)
      provided.set(name, value)
    },
  }
  return ctx
}

describe('plugin', () => {
  it('exports the package name, tools injection and a volatile Config', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    assert.equal(plugin.name, 'agent-software-tools-pc')
    assert.deepEqual(plugin.inject, ['tools'])
    const schema = plugin.Config.toJSON()
    const root = schema.refs[schema.uid]
    for (const field of ['dangerPolicy', 'allowlist', 'denylist', 'defaultTimeoutMs', 'maxOutputBytes']) {
      assert.equal(schema.refs[root.dict[field]].meta.volatile, true, field)
    }
  })

  it('registers six tools and the agentSoftwarePc provider', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const ctx = pluginContext({
      agentSoftwareStore: {},
      agentSoftwareRoles: { resolveCaller() { return 'role-a' } },
      computerManager: {
        backends: () => [{ id: 'local', available: true, detail: 'local' }],
        exec: async () => ({ code: 0, stdout: '', stderr: '', backend: 'local' }),
      },
    })
    plugin.apply(ctx, {})
    assert.deepEqual(ctx.tools.map(tool => tool.name).sort(), [
      'pc_destroy', 'pc_exec', 'pc_logs', 'pc_start', 'pc_status', 'pc_stop',
    ])
    assert.ok(ctx.provided.has('agentSoftwarePc'))
    const policy = ctx.provided.get('agentSoftwarePc').policy()
    assert.equal(policy.dangerPolicy, 'deny')
    assert.equal(policy.allowDestroy, true)
  })

  it('keeps activating without computerManager and returns E_NO_COMPUTER', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const ctx = pluginContext({ agentSoftwareRoles: { resolveCaller() { return 'role-a' } } })
    plugin.apply(ctx, {})
    assert.equal(ctx.tools.length, 6)
    assert.equal(ctx.logs.some(entry => entry.level === 'warn' && String(entry.args[0]).includes('E_NO_COMPUTER')), true)

    return ctx.tools.find(tool => tool.name === 'pc_exec').execute({ command: 'ls' }, { agent: { id: 'role-session' } }).then(result => {
      assert.equal(result.ok, false)
      assert.equal(result.code, 'E_NO_COMPUTER')
    })
  })

  it('does not throw when the tools registry is missing', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const ctx = pluginContext()
    ctx.get = () => undefined
    plugin.apply(ctx, {})
    assert.equal(ctx.logs.some(entry => entry.level === 'error'), true)
  })

  it('exposes compile-clean tool schemas', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const { createTools } = await import('../lib/tools.js')
    const tools = createTools({ ctx: { get: () => undefined }, getConfig: () => plugin.Config({}) })
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
    assert.deepEqual(Object.keys(byName), ['pc_exec', 'pc_status', 'pc_start', 'pc_stop', 'pc_logs', 'pc_destroy'])
    assert.deepEqual(byName.pc_exec.parameters.required, ['command'])
    assert.deepEqual(byName.pc_destroy.parameters.required, ['confirm'])
    assert.equal(byName.pc_status.parameters.type, 'object')
  })

  it('never spells out the destroy confirmation word in a tool description', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    // PC-2: a description (or parameter help, or error text) that names the
    // confirmation word hands the model the answer, so `confirm` stops being a
    // check at all. The word is operator configuration; the tool surface must
    // only say that it comes from configuration.
    const { createTools } = await import('../lib/tools.js')
    const config = plugin.Config({})
    const word = typeof config.destroyConfirmation?.get === 'function'
      ? config.destroyConfirmation.get()
      : config.destroyConfirmation
    assert.equal(typeof word, 'string')
    assert.notEqual(word, '')
    const tools = createTools({ ctx: { get: () => undefined }, getConfig: () => config })
    const destroy = tools.find(tool => tool.name === 'pc_destroy')
    const surface = JSON.stringify({
      description: destroy.description,
      parameters: destroy.parameters,
    })
    assert.equal(surface.includes(word), false, `pc_destroy schema leaks the confirmation word ${JSON.stringify(word)}`)
    assert.match(destroy.description, /运维/, 'the description should point at operator configuration')

    // The default must not be reachable by guessing either: a wrong word is
    // rejected without echoing the expected one.
    const { createHarness, createManager } = await import('./helpers.mjs')
    const { handlers } = createHarness({ manager: createManager() })
    const result = await handlers.pcDestroy({ confirm: 'definitely-wrong' }, { agent: { id: 'role-session' } })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_PC_DESTROY_CONFIRM')
    assert.equal(String(result.error).includes(word), false, 'the error must not echo the confirmation word')
  })
})
