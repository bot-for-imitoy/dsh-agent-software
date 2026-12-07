/**
 * drive.test.mjs — B2: host drive directories + backend context mount.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { createComputerManager } from '../lib/manager.js'
import { createTempStore, settings } from './helpers.mjs'

test('manager creates the shared drive and passes it to docker/podman/lxc provision', async () => {
  const store = createTempStore()
  try {
    let seen
    const manager = createComputerManager({
      getStore: () => store,
      getSettings: () => settings({ defaultBackend: 'docker', allowFallback: false }),
      getRoles: () => ({ isAdmitted: () => true }),
      getIdentity: () => ({ ensure: () => ({ ok: true, identity: { username: 'ceo', uid: 1101 } }) }),
      logger: { info() {}, warn() {}, error() {} },
    })
    manager.register({
      id: 'docker', available: () => true, detail: 'fake',
      async provision(ctx) { seen = ctx.drive; return { detail: 'ok' } },
      async exec() { return { code: 0, stdout: '', stderr: '' } },
      async status() { return { ready: true, detail: '' } },
      async destroy() {},
    })
    const result = await manager.provision('CEO', { backend: 'docker' })
    assert.equal(result.backend, 'docker')
    assert.ok(seen)
    assert.equal(seen.guestPath, '/mnt/drive')
    assert.equal(seen.username, 'ceo')
    assert.ok(existsSync(store.path('drive', 'Public')))
    assert.ok(existsSync(store.path('drive', 'ceo')))
  } finally {
    store.cleanup()
  }
})
