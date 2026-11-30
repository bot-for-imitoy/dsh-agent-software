/**
 * actions.test.mjs — safe Host actions.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createActions } from '../lib/actions.js'
import { createAudit } from '../lib/audit.js'
import { fakeCtx } from './helpers.mjs'

/**
 * Build a fake store.
 *
 * @returns {object} store
 */
function fakeStore() {
  return {
    panel: () => ({ dataDir: '/tmp/company', templateCount: 55, roles: 0 }),
    appendJsonl() {},
    readJsonl() { return [] },
  }
}

/**
 * Build the action dispatcher fixture.
 *
 * @param {object} [overrides] service overrides
 * @returns {{ actions: object, calls: object[], services: object }} fixture
 */
function fixture(overrides = {}) {
  const calls = { pause: 0, resume: 0 }
  const clock = {
    panel: () => ({ now: { iso: '2026-01-05T09:00:00.000Z' }, running: true, paused: false }),
    pause() { calls.pause += 1 },
    resume() { calls.resume += 1 },
  }
  const roles = { panel: () => ({ count: 0, roles: [] }) }
  const services = {
    agentSoftwareStore: fakeStore(),
    companyClock: clock,
    agentSoftwareRoles: roles,
    configEditor: { entries: () => [] },
    settings: { writable: true },
    ...overrides,
  }
  const ctx = fakeCtx(services)
  const audit = createAudit({ getStore: () => services.agentSoftwareStore })
  const describe = () => ({
    writable: true,
    namespaces: [
      {
        ns: 'agent-software-clock', available: true, source: 'config', applies: 'restart', revision: 0,
        value: { tickMs: 1000 }, user: { tickMs: 1000 },
        secrets: [{ path: ['password'], set: true }],
      },
    ],
  })
  const actions = createActions(ctx, {
    snapshot: () => ({ panel: { hiddenPanels: [], devMode: false }, services: [] }),
    describe,
    audit,
    timeline: { push() {} },
    getConfig: () => ({}),
  })
  return { actions, calls, services }
}

test('health reports every check and does not fail on a missing service', async () => {
  const { actions } = fixture()
  const result = await actions.dispatch('health')
  assert.equal(result.health.ok, true)
  assert.equal(result.health.checks.length, 7)
  assert.ok(result.health.checks.every(check => typeof check.level === 'string'))
  assert.match(result.health.summary, /正常/)

  const missing = fixture({ configEditor: undefined })
  const degraded = await missing.actions.dispatch('health')
  assert.equal(degraded.health.ok, false)
  assert.equal(degraded.health.checks.find(check => check.id === 'config-editor').level, 'fail')
})

test('export carries redacted values and secret positions only', async () => {
  const { actions } = fixture()
  const result = await actions.dispatch('export')
  assert.match(result.filename, /^agent-software-config-.*\.json$/)
  const document = JSON.parse(result.json)
  assert.equal(document.schema, 'agent-software-config-export@1')
  const clock = document.namespaces.find(row => row.ns === 'agent-software-clock')
  assert.deepEqual(clock.value, { tickMs: 1000 })
  assert.deepEqual(clock.secrets, [{ path: ['password'], set: true }])
  assert.equal(result.json.includes('hunter2'), false)
})

test('clock.pause and clock.resume call the service', async () => {
  const { actions, calls } = fixture()
  const paused = await actions.dispatch('clock.pause')
  assert.equal(calls.pause, 1)
  assert.ok(paused.snapshot)
  await actions.dispatch('clock.resume')
  assert.equal(calls.resume, 1)
})

test('an unknown safe action is refused with a stable code', async () => {
  const { actions } = fixture()
  await assert.rejects(() => actions.dispatch('rm -rf'), error => {
    assert.equal(error.code, 'agentSoftware/unknown-action')
    return true
  })
})

test('clock actions fail clearly when the clock is absent', async () => {
  const { actions } = fixture({ companyClock: undefined })
  await assert.rejects(() => actions.dispatch('clock.pause'), error => {
    assert.equal(error.code, 'agentSoftware/not-available')
    return true
  })
})
