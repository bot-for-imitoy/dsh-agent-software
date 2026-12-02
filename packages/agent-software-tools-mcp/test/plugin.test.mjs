/**
 * plugin.test.mjs — activation, the unload hook, and the provider service.
 *
 * The unload hook is the one place the "kill every child" rule is wired into
 * the plugin lifecycle, so it is asserted end to end: apply, attach a real
 * child, dispose, and require the pid to be gone.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { pidAlive, spawnRealSleeper } from './helpers.mjs'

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
 * @param {Record<string, any>} services service map
 * @returns {any} context double
 */
function pluginContext(services) {
  const registered = []
  const cleanups = []
  const logs = []
  const provided = {}
  return {
    registered,
    cleanups,
    logs,
    provided,
    logger: {
      info: (...args) => logs.push({ level: 'info', args }),
      warn: (...args) => logs.push({ level: 'warn', args }),
      error: (...args) => logs.push({ level: 'error', args }),
    },
    get(name) {
      return services[name]
    },
    provide(name, value) {
      provided[name] = value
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
    inject() {},
  }
}

describe('plugin surface', () => {
  it('exports the package name, tool injection and a Config', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    assert.equal(plugin.name, 'agent-software-tools-mcp')
    assert.deepEqual(plugin.inject, ['tools'])
    const config = plugin.Config({})
    assert.equal(typeof config.servers, 'object')
    assert.equal(typeof config.roleAllowlist, 'object')
  })

  it('ships closed by default', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const config = plugin.Config({})
    // Every one of these being "off" is the security posture, not a gap.
    assert.deepEqual(Object.keys(config.servers ?? {}), [])
    assert.deepEqual([...config.roleAllowlist], [])
    assert.equal(config.autoApproveWrite, false)
  })

  it('registers the three tools and the provider service', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const ctx = pluginContext({})
    plugin.apply(ctx, plugin.Config({}))
    assert.deepEqual(ctx.registered.map(tool => tool.name), ['mcp_attach', 'mcp_list', 'mcp_call'])
    assert.notEqual(ctx.provided.agentSoftwareMcp, undefined)
    assert.deepEqual(ctx.provided.agentSoftwareMcp.tools, ['mcp_attach', 'mcp_list', 'mcp_call'])
  })

  it('warns when roleAllowlist is empty instead of silently doing nothing', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const ctx = pluginContext({})
    plugin.apply(ctx, plugin.Config({}))
    assert.ok(ctx.logs.some(entry => entry.level === 'warn' && /roleAllowlist 为空/.test(String(entry.args[0]))),
      'an inert MCP plugin must say so')
  })

  it('the provider panel exposes no credentials or env values', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const ctx = pluginContext({})
    plugin.apply(ctx, plugin.Config({
      servers: { github: { transport: 'stdio', argv: ['node', 's.js'], envAllowlist: ['PATH'] } },
      roleAllowlist: ['role-a'],
    }))
    const panel = ctx.provided.agentSoftwareMcp.panel()
    assert.equal(panel.ok, true)
    assert.deepEqual(panel.servers.map(entry => entry.name), ['github'])
    assert.deepEqual(panel.servers[0].envAllowlist, ['PATH'])
    // Only names and counts — never argv contents or env values.
    // Exact argv pair, not the bare "s.js" substring: `mcp_group_rules.json`
    // legitimately contains "s.js".
    assert.equal(JSON.stringify(panel).includes('node s.js'), false)
    assert.equal(JSON.stringify(panel).includes('"s.js"'), false)
    assert.equal(JSON.stringify(panel).includes('/usr/bin'), false)
  })
})

describe('unload', () => {
  it('disposing the plugin kills the children it started', async t => {
    if (plugin === undefined) return t.skip(skipMessage)
    // Drive a real child through the plugin's own attach path: a fake
    // mcpManager is enough because the child is spawned by the plugin itself.
    const store = {
      files: new Map(),
      readJson(rel, fallback) { const text = this.files.get(rel); return text === undefined ? fallback : JSON.parse(text) },
      writeJson(rel, value) { this.files.set(rel, JSON.stringify(value)) },
      appendJsonl() {},
    }
    const ctx = pluginContext({
      agentSoftwareStore: store,
      mcpManager: { register() { return () => {} } },
      agentSoftwareRoles: { resolveCaller: () => 'role-a' },
    })
    plugin.apply(ctx, plugin.Config({
      servers: { sleeper: { transport: 'stdio', argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] } },
      roleAllowlist: ['role-a'],
    }))
    const attach = ctx.registered.find(tool => tool.name === 'mcp_attach')
    const result = await attach.execute({ servers: ['sleeper'] }, { agent: { id: 'role-a' } })
    assert.equal(result.ok, true, JSON.stringify(result))

    // Find the spawned child through the process table: it is the only direct
    // child of this process running the marker script.
    const { execFileSync } = await import('node:child_process')
    const pidsOf = () => {
      try {
        return execFileSync('pgrep', ['-P', String(process.pid), '-f', 'setInterval'], { encoding: 'utf8' })
          .trim().split('\n').filter(Boolean).map(Number)
      } catch {
        return []
      }
    }
    const before = pidsOf()
    assert.ok(before.length > 0, 'the plugin should have spawned a real child')
    assert.ok(before.some(pid => pidAlive(pid)), 'the child should be alive')

    for (const cleanup of ctx.cleanups) cleanup()
    const deadline = Date.now() + 5_000
    while (pidsOf().some(pid => pidAlive(pid)) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const survivors = pidsOf().filter(pid => pidAlive(pid))
    assert.deepEqual(survivors, [], `children survived unload: ${survivors.join(',')}`)

    // A second dispose must be harmless.
    for (const cleanup of ctx.cleanups) assert.doesNotThrow(() => cleanup())
  })
})
