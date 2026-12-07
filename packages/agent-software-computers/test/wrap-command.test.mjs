/**
 * wrap-command.test.mjs — B3 manager/backend command prefix.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createComputerManager } from '../lib/manager.js'
import { createTempStore, settings } from './helpers.mjs'

test('wrapCommand returns the backend prefix and refuses unprovisioned roles', () => {
  const store = createTempStore()
  try {
    const manager = createComputerManager({
      getStore: () => store,
      getSettings: () => settings({ defaultBackend: 'fake', allowFallback: false }),
      getRoles: () => ({ isAdmitted: () => true }),
      logger: { info() {}, warn() {}, error() {} },
    })
    manager.register({
      id: 'fake', available: () => true, detail: 'fake',
      async provision() { return { detail: 'ok' } },
      async exec() { return { code: 0, stdout: '', stderr: '' } },
      async status() { return { ready: true, detail: '' } },
      async destroy() {},
      wrapCommand(ctx, argv) { return { command: 'fake-exec', args: [ctx.roleId, ...argv] } },
    })
    assert.equal(manager.wrapCommand('CEO', ['node', 'mcp.js']), undefined)
    return manager.provision('CEO').then(() => {
      assert.deepEqual(manager.wrapCommand('CEO', ['node', 'mcp.js']), { command: 'fake-exec', args: ['CEO', 'node', 'mcp.js'] })
    })
  } finally {
    // cleanup after promise settles
    setTimeout(() => store.cleanup(), 50)
  }
})
