/**
 * panel-registry.test.mjs — R4 panel entry self-registration.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { CATALOG, SNAPSHOT_TARGETS, WHITELIST } from '../lib/catalog.js'
import { createPanelRegistry } from '../lib/registry.js'

const CUSTOM = Object.freeze({
  entryId: 'agent-software-tools-custom',
  service: 'agentSoftwareCustom',
  page: 'tools',
  method: 'panel',
  takesRole: false,
  packageName: 'agent-software-tools-custom',
  zh: '自定义工具',
  en: 'Custom tools',
})

test('the seed keeps every derived list unchanged', () => {
  const registry = createPanelRegistry()
  assert.deepEqual(registry.whitelist().sort(), [...WHITELIST].sort())
  assert.deepEqual(registry.snapshotTargets().map(entry => entry.entryId).sort(), SNAPSHOT_TARGETS.map(entry => entry.entryId).sort())
  assert.equal(registry.list().length, CATALOG.length)
})

test('identical re-registration is a no-op and a new entry is derived everywhere', () => {
  const registry = createPanelRegistry()
  const first = registry.register(CATALOG[0])
  const second = registry.register(CATALOG[0])
  assert.deepEqual(first, { ok: true, added: false, changed: false, entryId: CATALOG[0].entryId })
  assert.deepEqual(second, first)
  assert.equal(registry.list().length, CATALOG.length)

  const added = registry.register(CUSTOM)
  assert.deepEqual(added, { ok: true, added: true, changed: false, entryId: CUSTOM.entryId })
  assert.ok(registry.whitelist().includes(CUSTOM.entryId))
  assert.ok(registry.snapshotTargets().some(entry => entry.entryId === CUSTOM.entryId))
  assert.ok(registry.serviceKeys().includes(CUSTOM.service))
})

test('conflicting descriptors for the same entryId are refused', () => {
  const registry = createPanelRegistry()
  registry.register(CUSTOM)
  assert.throws(() => registry.register({ ...CUSTOM, service: 'agentSoftwareOther' }), /already registered/)
})

test('two contexts have isolated panel registries', () => {
  const a = createPanelRegistry()
  const b = createPanelRegistry()
  a.register(CUSTOM)
  assert.ok(a.whitelist().includes(CUSTOM.entryId))
  assert.equal(b.whitelist().includes(CUSTOM.entryId), false)
})

test('malformed entries are rejected', () => {
  const registry = createPanelRegistry()
  assert.throws(() => registry.register({ entryId: '', service: 's', page: 'tools' }), /entryId is required/)
  assert.throws(() => registry.register({ entryId: 'x', service: '', page: 'tools' }), /service is required/)
  assert.throws(() => registry.register({ entryId: 'x', service: 's', page: '' }), /page is required/)
})
