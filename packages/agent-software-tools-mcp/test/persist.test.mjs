/**
 * persist.test.mjs — attachments survive a reload, and accumulate.
 *
 * `attach()` registers for this process lifetime only. `roles/<id>/mcp.json` is
 * what `toolset.js` consults after a restart, so it has to be written — and it
 * has to **merge**, because attaching a second server must not silently forget
 * the first.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { attachmentsPath, readAttachments, writeAttachments } from '../lib/mcp.js'
import { configWith, harness } from './helpers.mjs'

describe('attachment document', () => {
  it('round-trips through the store', () => {
    const { manager, store } = harness({ config: configWith() })
    const result = manager.persist(store, 'role-a', ['github'])
    assert.equal(result.ok, true)
    assert.deepEqual(readAttachments(store, 'role-a').servers, ['github'])
    assert.ok(store.files.has(attachmentsPath('role-a')))
  })

  it('merges instead of overwriting', () => {
    // The bug this prevents: attach github, then attach web, and lose github.
    const { manager, store } = harness({ config: configWith() })
    manager.persist(store, 'role-a', ['github'])
    manager.persist(store, 'role-a', ['web'])
    assert.deepEqual(readAttachments(store, 'role-a').servers.sort(), ['github', 'web'])
  })

  it('deduplicates repeated attaches', () => {
    const { manager, store } = harness({ config: configWith() })
    manager.persist(store, 'role-a', ['github'])
    manager.persist(store, 'role-a', ['github'])
    assert.deepEqual(readAttachments(store, 'role-a').servers, ['github'])
  })

  it('a missing document reads as an empty list', () => {
    const { store } = harness({ config: configWith() })
    assert.deepEqual(readAttachments(store, 'role-a'), { ok: true, servers: [] })
  })

  it('a corrupt document is an error, not an empty list', () => {
    const { store } = harness({ config: configWith() })
    store.files.set(attachmentsPath('role-a'), '"not an object"')
    const read = readAttachments(store, 'role-a')
    assert.equal(read.ok, false)
    assert.equal(read.code, 'E_STORE')
  })

  it('reports a store failure instead of throwing', () => {
    const read = readAttachments(undefined, 'role-a')
    assert.equal(read.ok, false)
    assert.equal(read.code, 'E_NO_STORE')
    const written = writeAttachments(undefined, 'role-a', ['x'])
    assert.equal(written.ok, false)
  })

  it('does not leak a persisted server into another role', () => {
    const { manager, store } = harness({ config: configWith() })
    manager.persist(store, 'role-a', ['github'])
    assert.deepEqual(readAttachments(store, 'role-b').servers, [])
  })
})
