/**
 * tool-provider-registry.test.mjs — R3 self-registration contract.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './helpers.mjs'
import { TOOL_PROVIDERS } from '../lib/toolset.js'

const CUSTOM = Object.freeze({
  service: 'agentSoftwareCustom',
  plugin: 'agent-software-tools-custom',
  tools: ['custom_tool'],
})

test('the seed is the fallback and identical registration is a no-op', () => {
  const h = createHarness()
  try {
    const before = h.service.listToolProviders()
    assert.equal(before.length, TOOL_PROVIDERS.length)
    const seed = before.find(provider => provider.plugin === 'agent-software-tools-talk')
    const first = h.service.registerToolProvider(seed)
    const second = h.service.registerToolProvider(seed)
    assert.deepEqual(first, { ok: true, added: false, changed: false, plugin: 'agent-software-tools-talk' })
    assert.deepEqual(second, first)
    assert.equal(h.service.listToolProviders().length, before.length)
  } finally {
    h.cleanup()
  }
})

test('a self-registered provider is visible and idempotent', () => {
  const h = createHarness()
  try {
    const before = h.service.listToolProviders().length
    const first = h.service.registerToolProvider(CUSTOM)
    const second = h.service.registerToolProvider(CUSTOM)
    assert.deepEqual(first, { ok: true, added: true, changed: false, plugin: CUSTOM.plugin })
    assert.deepEqual(second, { ok: true, added: false, changed: false, plugin: CUSTOM.plugin })
    const after = h.service.listToolProviders()
    assert.equal(after.length, before + 1)
    assert.deepEqual(after.at(-1), { ...CUSTOM, always: false, tools: [...CUSTOM.tools] })
  } finally {
    h.cleanup()
  }
})

test('two contexts have isolated registries', () => {
  const a = createHarness()
  const b = createHarness()
  try {
    a.service.registerToolProvider(CUSTOM)
    assert.equal(a.service.listToolProviders().some(provider => provider.plugin === CUSTOM.plugin), true)
    assert.equal(b.service.listToolProviders().some(provider => provider.plugin === CUSTOM.plugin), false)
  } finally {
    a.cleanup()
    b.cleanup()
  }
})

test('malformed descriptors are rejected', () => {
  const h = createHarness()
  try {
    assert.throws(() => h.service.registerToolProvider({ service: 'x', plugin: 'p', tools: [] }), /at least one tool/)
    assert.throws(() => h.service.registerToolProvider({ service: '', plugin: 'p', tools: ['t'] }), /service is required/)
  } finally {
    h.cleanup()
  }
})
