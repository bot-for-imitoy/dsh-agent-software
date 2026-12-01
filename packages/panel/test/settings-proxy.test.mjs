/**
 * settings-proxy.test.mjs — the Host settings proxy.
 *
 * Covers the non-volatile Loader path (the ten family packages), the volatile
 * `ctx.settings` path (the panel itself), revision conflicts, whitelist and
 * path refusals, and secret redaction on the wire.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { CATALOG } from '../lib/catalog.js'
import { PANEL_PAGES } from '../lib/config.js'
import { createSettingsProxy } from '../lib/describe.js'
import { fakeCtx, fixtureOf, makeEditor, makeSettings, realConfig, realSpecs, secretConfig } from './helpers.mjs'

/**
 * Build a proxy over a fake context.
 *
 * @param {{ services?: object }} [options] context services
 * @returns {{ proxy: object, editor: object, rows: object[], writes: object[] }} fixture
 */
function proxyFixture(options = {}) {
  const services = options.services ?? {}
  const proxy = createSettingsProxy(fakeCtx(services))
  return { proxy, ...services }
}

test('describe reads every non-volatile namespace from the live Loader entry', async () => {
  const specs = await realSpecs()
  const { editor } = makeEditor(specs.filter(spec => spec.id !== 'agent-software-panel'))
  const { proxy } = proxyFixture({ services: { configEditor: editor } })
  const description = proxy.describe()
  assert.equal(description.writable, true)
  assert.equal(description.settingsAvailable, false)
  const byNs = new Map(description.namespaces.map(row => [row.ns, row]))
  assert.equal(byNs.size, 17)
  for (const spec of specs.filter(spec => spec.id !== 'agent-software-panel')) {
    const view = byNs.get(spec.id)
    assert.equal(view.available, true, `${spec.id} should be available`)
    assert.equal(view.source, 'config')
    assert.equal(view.applies, 'restart')
    assert.equal(view.revision, 0)
    assert.deepEqual(view.value, spec.value)
    assert.ok(view.schema && view.schema.refs, `${spec.id} schema envelope`)
    assert.ok(view.title.zh && view.title.en, `${spec.id} title labels`)
  }
  assert.equal(byNs.get('agent-software-panel').available, false)
})

test('every described namespace carries the catalogue page (PANEL-9)', async () => {
  // The client routes a namespace's "go to page" button from the server-sent
  // `page`, so the catalogue stays the single source of truth: adding a package
  // to `catalog.js` must be enough, with no second table in `client.js`.
  const specs = await realSpecs()
  const { editor } = makeEditor(specs.filter(spec => spec.id !== 'agent-software-panel'))
  const { proxy } = proxyFixture({ services: { configEditor: editor } })
  const description = proxy.describe()
  const expected = new Map(CATALOG.map(row => [row.entryId, row.page]))
  for (const view of description.namespaces) {
    assert.equal(typeof view.page, 'string', `${view.ns}: no page`)
    assert.notEqual(view.page, '', `${view.ns}: empty page`)
    assert.equal(view.page, expected.get(view.ns), `${view.ns}: page drifted from the catalogue`)
  }
  // A page id the client knows how to render.
  const known = new Set(PANEL_PAGES.map(page => page.id))
  for (const view of description.namespaces) {
    assert.ok(known.has(view.page), `${view.ns}: unknown page ${view.page}`)
  }
})

test('mutate writes through configEditor and bumps the revision', async () => {
  const { editor, writes } = makeEditor([{ id: 'agent-software-clock', Config: await realConfig('agent-software-clock'), value: fixtureOf('agent-software-clock').value }])
  const { proxy } = proxyFixture({ services: { configEditor: editor } })
  const before = proxy.describe().namespaces[0]
  const view = await proxy.mutate('agent-software-clock', [{ op: 'set', path: ['tickMs'], value: 2000 }], before.revision)
  assert.equal(view.value.tickMs, 2000)
  assert.equal(view.revision, 1)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].next.tickMs, 2000)
  assert.equal(writes[0].next.startHour, 8, 'untouched fields stay')
})

test('a stale expected revision is refused as settings/conflict', async () => {
  const { editor, rows } = makeEditor([{ id: 'agent-software-clock', Config: await realConfig('agent-software-clock'), value: fixtureOf('agent-software-clock').value }])
  const { proxy } = proxyFixture({ services: { configEditor: editor } })
  const before = proxy.describe().namespaces[0]
  // Someone else changes the profile row between read and write.
  rows[0].entry.options.config.tickMs = 1500
  await assert.rejects(
    () => proxy.mutate('agent-software-clock', [{ op: 'set', path: ['tickMs'], value: 2000 }], before.revision),
    error => {
      assert.equal(error.code, 'settings/conflict')
      assert.equal(error.details.ns, 'agent-software-clock')
      assert.equal(error.details.expected, before.revision)
      assert.equal(error.details.actual, before.revision + 1)
      return true
    },
  )
  assert.equal(rows[0].entry.options.config.tickMs, 1500, 'a refused write leaves the value untouched')
})

test('update merges top-level fields and keeps the rest', async () => {
  const { editor } = makeEditor([{ id: 'agent-software-clock', Config: await realConfig('agent-software-clock'), value: fixtureOf('agent-software-clock').value }])
  const { proxy } = proxyFixture({ services: { configEditor: editor } })
  const view = await proxy.update('agent-software-clock', { startHour: 9, endHour: 17 }, 0)
  assert.equal(view.value.startHour, 9)
  assert.equal(view.value.endHour, 17)
  assert.equal(view.value.tickMs, 1000)
})

test('replace swaps the whole section; reset restores inherited defaults', async () => {
  const { editor } = makeEditor([{ id: 'agent-software-clock', Config: await realConfig('agent-software-clock'), value: fixtureOf('agent-software-clock').value }])
  const { proxy } = proxyFixture({ services: { configEditor: editor } })
  const replaced = await proxy.replace('agent-software-clock', { tickMs: 500 }, 0)
  assert.equal(replaced.value.tickMs, 500)
  assert.equal(replaced.value.autoStart, true, 'defaults fill the rest')
  const reset = await proxy.reset('agent-software-clock', replaced.revision)
  assert.equal(reset.value.tickMs, 1000)
})

test('namespaces outside the whitelist are refused', async () => {
  const { editor } = makeEditor([])
  const { proxy } = proxyFixture({ services: { configEditor: editor } })
  await assert.rejects(() => proxy.mutate('some-other-plugin', [{ op: 'set', path: ['x'], value: 1 }], 0), error => {
    assert.equal(error.code, 'agentSoftware/unknown-namespace')
    return true
  })
})

test('unknown config paths are refused before the editor runs', async () => {
  const { editor, writes } = makeEditor([{ id: 'agent-software-clock', Config: await realConfig('agent-software-clock'), value: fixtureOf('agent-software-clock').value }])
  const { proxy } = proxyFixture({ services: { configEditor: editor } })
  await assert.rejects(() => proxy.mutate('agent-software-clock', [{ op: 'set', path: ['nope'], value: 1 }], 0), error => {
    assert.equal(error.code, 'agentSoftware/rejected')
    return true
  })
  assert.equal(writes.length, 0)
})

test('secret values never cross describe, and unrelated writes keep them', async () => {
  const Config = secretConfig()
  const { editor, rows } = makeEditor([{ id: 'agent-software-app', Config, value: { name: 'demo', password: 'hunter2', token: 'tok-123', enabled: false } }])
  const { proxy } = proxyFixture({ services: { configEditor: editor } })
  const view = proxy.describe().namespaces.find(row => row.ns === 'agent-software-app')
  assert.equal(view.value.name, 'demo')
  assert.equal(Object.hasOwn(view.value, 'password'), false)
  assert.equal(Object.hasOwn(view.value, 'token'), false)
  assert.deepEqual(view.secrets.sort((a, b) => a.path.join('.').localeCompare(b.path.join('.'))),
    [{ path: ['password'], set: true }, { path: ['token'], set: true }])
  assert.equal(JSON.stringify(view).includes('hunter2'), false)

  const after = await proxy.mutate('agent-software-app', [{ op: 'set', path: ['name'], value: 'renamed' }], view.revision)
  assert.equal(after.value.name, 'renamed')
  assert.equal(rows[0].entry.options.config.password, 'hunter2', 'an untouched secret stays in the raw config')
  assert.equal(JSON.stringify(after).includes('hunter2'), false)

  const written = await proxy.mutate('agent-software-app', [{ op: 'set', path: ['password'], value: 'new-secret' }], after.revision)
  assert.equal(rows[0].entry.options.config.password, 'new-secret')
  assert.equal(JSON.stringify(written).includes('new-secret'), false)
})

test('volatile namespaces route through ctx.settings and share its revision', async () => {
  const settings = makeSettings({
    descriptors: [{
      ns: 'agent-software-panel',
      autoGenerate: true,
      schema: { uid: 1, refs: { 1: { type: 'object', dict: { devMode: 2 }, meta: {} }, 2: { type: 'boolean', meta: { volatile: true } } } },
      value: { devMode: false },
      revision: 5,
      secrets: [],
    }],
  })
  const { editor } = makeEditor([])
  const { proxy } = proxyFixture({ services: { settings, configEditor: editor } })
  const description = proxy.describe()
  const panel = description.namespaces.find(row => row.ns === 'agent-software-panel')
  assert.equal(description.settingsAvailable, true)
  assert.equal(panel.source, 'settings')
  assert.equal(panel.applies, 'live')
  assert.equal(panel.revision, 5)
  assert.equal(panel.autoGenerate, true)

  await proxy.mutate('agent-software-panel', [{ op: 'set', path: ['devMode'], value: true }], 5)
  assert.deepEqual(settings.calls.find(call => call.method === 'mutate'), {
    method: 'mutate', ns: 'agent-software-panel',
    ops: [{ op: 'set', path: ['devMode'], value: true }], revision: 5,
  })
})

test('without configEditor the description is read-only and unavailable', async () => {
  const { proxy } = proxyFixture({ services: {} })
  const description = proxy.describe()
  assert.equal(description.writable, false)
  assert.equal(description.editorAvailable, false)
  assert.ok(description.namespaces.every(row => row.available === false))
})

test('a volatile settings conflict is normalized to settings/conflict', async () => {
  const settings = makeSettings({
    descriptors: [{
      ns: 'agent-software-panel',
      autoGenerate: true,
      schema: { uid: 1, refs: { 1: { type: 'object', dict: { devMode: 2 }, meta: {} }, 2: { type: 'boolean', meta: { volatile: true } } } },
      value: { devMode: false },
      revision: 7,
      secrets: [],
    }],
  })
  settings.mutate = async () => {
    const error = new Error('stale revision')
    error.code = 'SETTINGS_CONFLICT'
    error.expected = 7
    error.actual = 8
    throw error
  }
  const { editor } = makeEditor([])
  const { proxy } = proxyFixture({ services: { settings, configEditor: editor } })
  await assert.rejects(() => proxy.mutate('agent-software-panel', [{ op: 'set', path: ['devMode'], value: true }], 7), error => {
    assert.equal(error.code, 'settings/conflict')
    assert.equal(error.details.ns, 'agent-software-panel')
    assert.equal(error.details.actual, 8)
    return true
  })
})
