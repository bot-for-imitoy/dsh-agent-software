/**
 * plugin.test.mjs — package surface, manager registration and degraded
 * activation for the QEMU backend.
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
      return name === 'computerManager' ? manager : undefined
    },
    effect(execute) {
      effects.push(execute())
    },
  }
}

describe('plugin', () => {
  it('exports the package name, manager injection and volatile settings', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    assert.equal(plugin.name, 'agent-software-computer-qemu')
    assert.deepEqual(plugin.inject, ['computerManager'])
    const schema = plugin.Config.toJSON()
    const root = schema.refs[schema.uid]
    for (const field of ['enabled', 'connection', 'libvirtUri', 'sshHost', 'image', 'baseVolume', 'memory', 'cpus', 'disk']) {
      assert.equal(schema.refs[root.dict[field]].meta.volatile, true, field)
    }
  })

  it('registers and releases the qemu backend', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const registered = []
    const manager = {
      register(backend) {
        registered.push(backend)
        return () => registered.splice(registered.indexOf(backend), 1)
      },
    }
    const ctx = pluginContext(manager)
    plugin.apply(ctx, { binary: '__missing_virsh_for_unit_test__', probeTimeoutMs: 100, probeCacheMs: 0 })
    assert.equal(registered.length, 1)
    assert.equal(registered[0].id, 'qemu')
    for (const method of ['provision', 'exec', 'status', 'start', 'stop', 'logs', 'destroy', 'copyIn', 'copyOut']) {
      assert.equal(typeof registered[0][method], 'function', method)
    }
    ctx.effects[0]()
    assert.equal(registered.length, 0)
  })

  it('logs an error without throwing when the manager is missing or duplicate', t => {
    if (plugin === undefined) return t.skip(skipMessage)
    const missing = pluginContext(undefined)
    plugin.apply(missing, {})
    assert.equal(missing.logs.some(entry => entry.level === 'error'), true)

    const duplicate = pluginContext({ register() { throw new Error('exists') } })
    plugin.apply(duplicate, { binary: '__missing_virsh_for_unit_test__', probeTimeoutMs: 100 })
    assert.equal(duplicate.logs.some(entry => entry.level === 'error'), true)
  })
})
