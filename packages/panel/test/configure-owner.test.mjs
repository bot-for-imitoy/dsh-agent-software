/**
 * configure-owner.test.mjs — S0 evidence for `ctx.settings.configure()`.
 *
 * DSH's `SettingsForms.configure(presentation, owner = this.ctx.fiber)` must
 * attribute the policy to the *calling* plugin instance. This test uses the
 * same default-parameter shape over a real Cordis tree and proves that Cordis
 * rebinds `this.ctx` to the accessing context, so each family package can turn
 * off its own automatic page with one line and cannot affect a sibling.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadShipped } from '../lib/shipped.js'
import { FakeSettings, mountConsumer } from './helpers.mjs'

const cordis = await loadShipped('@deepseek-ai/cordis')
const { Context } = cordis

test('configure() attributes the policy to the calling plugin fiber', async () => {
  const root = new Context()
  new FakeSettings(root)
  const owners = []
  await mountConsumer(root, 'consumer-a', owners)
  await mountConsumer(root, 'consumer-b', owners)
  assert.equal(owners.length, 2)
  assert.notEqual(owners[0].fiber, owners[1].fiber, 'each instance owns a distinct fiber')
  for (const owner of owners) {
    assert.notEqual(owner.fiber, root.fiber, `${owner.label} must not attribute the policy to the root/settings fiber`)
    assert.equal(owner.fiber.state, 2, `${owner.label} fiber must be active`)
  }
  await root.fiber.dispose()
})

test('configure() without a settings service is a safe optional call', async () => {
  const root = new Context()
  let called = false
  await root.plugin({
    name: 'consumer-without-settings',
    apply(ctx) {
      const settings = ctx.get('settings')
      settings?.configure?.({ auto: false })
      called = true
    },
  })
  assert.equal(called, true, 'optional chaining keeps profiles without settings alive')
  await root.fiber.dispose()
})
