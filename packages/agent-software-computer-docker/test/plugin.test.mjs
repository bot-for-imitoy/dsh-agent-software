/**
 * plugin.test.mjs — package surface, manager registration and degraded
 * activation. Loading `index.js` needs the DSH-shipped schemastery; when this
 * checkout has no DSH installation the tests skip instead of failing.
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
 * @param {any} manager manager double
 * @returns {any} context
 */
function pluginContext(manager) {
  const effects = []
  const logs = []
  return {
    effects,
    logs,
    logger: {
      info: (...args) => logs.push({ level: 'info', args }),
      warn: (...args) => logs.push({ level: 'warn', args }),
      error: (...args) => logs.push({ level: 'error', args }),
    },
    get(name) {
      if (name === 'computerManager') return manager
      return undefined
    },
    effect(execute) {
      effects.push(execute())
    },
  }
}

describe('plugin', () => {
  it('exports the package name, manager injection and a volatile Config', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    assert.equal(plugin.name, 'agent-software-computer-docker')
    assert.deepEqual(plugin.inject, ['computerManager'])
    assert.notEqual(plugin.Config, undefined)
    const schema = plugin.Config.toJSON()
    const root = schema.refs[schema.uid]
    assert.equal(schema.refs[root.dict.image].meta.volatile, true)
    assert.equal(schema.refs[root.dict.memory].meta.volatile, true)
    assert.equal(schema.refs[root.dict.cpus].meta.volatile, true)
  })

  it('registers one docker backend and releases it on unload', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const registered = []
    const manager = {
      register(backend) {
        registered.push(backend)
        return () => registered.splice(registered.indexOf(backend), 1)
      },
    }
    const ctx = pluginContext(manager)
    plugin.apply(ctx, { binary: '__missing_docker_for_unit_test__', probeTimeoutMs: 100 })
    assert.equal(registered.length, 1)
    assert.equal(registered[0].id, 'docker')
    assert.equal(typeof registered[0].exec, 'function')
    assert.equal(typeof registered[0].stop, 'function')
    assert.equal(typeof registered[0].logs, 'function')
    assert.equal(ctx.effects.length, 1)
    ctx.effects[0]()
    assert.equal(registered.length, 0)
  })

  it('does not throw when the manager is missing or already owns docker', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const missing = pluginContext(undefined)
    plugin.apply(missing, {})
    assert.equal(missing.logs.some(entry => entry.level === 'error'), true)

    const manager = {
      register() { throw Object.assign(new Error('backend "docker" exists'), { code: 'E_BACKEND_EXISTS' }) },
    }
    const duplicate = pluginContext(manager)
    plugin.apply(duplicate, { binary: '__missing_docker_for_unit_test__', probeTimeoutMs: 100 })
    assert.equal(duplicate.logs.some(entry => entry.level === 'error'), true)
  })
})
