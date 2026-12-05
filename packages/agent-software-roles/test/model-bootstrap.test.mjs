/**
 * model-bootstrap.test.mjs — regression: a fresh company must route its first
 * role turn without manual model config.
 *
 * The company root and every role session must carry AgentOptions. Relying on
 * inheritance from a provider-less company root produced
 * `agent "…" has no provider/model` on the first turn.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './helpers.mjs'

const T = [
  { id: 'CEO', title: 'CEO', titleZh: '首席执行官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'COO', title: 'COO', titleZh: '首席运营官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'HR', title: 'HR', titleZh: '人力资源', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'CTO', title: 'CTO', titleZh: '首席技术官', group: 'Leadership Group', isDefault: false, skills: [], defaultTools: [] },
  { id: 'business_analyst', title: 'BA', titleZh: '业务分析师', group: 'Leadership Group', isDefault: false, skills: [], defaultTools: [] },
]

const DEFAULT = { provider: 'test-provider', model: 'test-model' }

test('fresh bootstrap creates company root and role sessions with the default model route', async () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    const outcome = await h.service.bootstrapSessions()
    assert.deepEqual(outcome.created.sort(), ['CEO', 'COO', 'CTO', 'HR', 'business_analyst'])
    assert.equal(h.created.length, 1, 'exactly one company root')
    assert.deepEqual(h.created[0].options.agentOptions, DEFAULT)
    assert.equal(h.activations.length, 5, 'five resident role sessions')
    for (const activation of h.activations) {
      assert.deepEqual(activation.spec.agentOptions, DEFAULT, `${activation.spec.label} inherits a model route`)
    }
    // The first role turn needs an agent with a provider/model; the fake
    // activation stores that contract, so waking must not throw E_CONFIG.
    await h.service.wake('CEO', 'first turn')
  } finally {
    h.cleanup()
  }
})

test('direct hire and remove→admit reactivation carry the same route', async () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    const hired = await h.service.hire('CEO', { name: 'Ada' })
    assert.deepEqual(h.activations.at(-1).spec.agentOptions, DEFAULT)
    await h.service.remove(hired.id, { by: 'HR', reason: 'test' })
    const again = await h.service.admit(hired.id, { parent: h.parent, by: 'HR' })
    assert.equal(again.membership, 'in')
    assert.deepEqual(h.activations.at(-1).spec.agentOptions, DEFAULT)
  } finally {
    h.cleanup()
  }
})

test('explicit modelProvider/model wins over the DSH default', async () => {
  const h = createHarness({ templates: T, config: { modelProvider: 'custom-provider', model: 'custom-model' } })
  try {
    h.service.registerDefaultRoles()
    await h.service.bootstrapSessions()
    assert.deepEqual(h.created[0].options.agentOptions, { provider: 'custom-provider', model: 'custom-model' })
    for (const activation of h.activations) {
      assert.deepEqual(activation.spec.agentOptions, { provider: 'custom-provider', model: 'custom-model' })
    }
  } finally {
    h.cleanup()
  }
})

test('a half-configured route is refused instead of creating a broken session', () => {
  assert.throws(
    () => createHarness({ templates: T, config: { modelProvider: 'only-provider' } }),
    error => error.code === 'E_CONFIG',
  )
})

test('no default and no config refuses to create a provider-less session', async () => {
  const h = createHarness({ templates: T, defaultModel: null })
  try {
    h.service.registerDefaultRoles()
    await assert.rejects(h.service.hire('CEO', { parent: h.parent, strictSession: true }), error => error.code === 'E_CONFIG')
    assert.equal(h.created.length, 0)
    assert.equal(h.activations.length, 0)
  } finally {
    h.cleanup()
  }
})
