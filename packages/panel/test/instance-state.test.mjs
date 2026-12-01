/**
 * instance-state.test.mjs — PANEL-5: per-instance live state.
 *
 * The audit's 3912 case: a Docker container had exited while the panel still
 * showed "provisioned", because the panel derived an instance's state from
 * whether its *backend* was available. These tests pin the three states and,
 * just as importantly, that probing never writes the record back — an
 * optimistic write-back would create the next staleness bug.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createComputerManager } from '../../agent-software-computers/lib/manager.js'
import { createCompanyReader } from '../lib/company.js'
import { fakeCtx } from './helpers.mjs'

/**
 * Build a manager over an in-memory store with one registered backend.
 *
 * @param {object} backend backend implementation
 * @param {object} [record] instance record to seed
 * @returns {{ manager: any, files: Map<string, string>, ctx: any }} harness
 */
function harness(backend, record = { backend: 'fake', detail: 'recorded detail' }) {
  const files = new Map([['computers.json', JSON.stringify({ instances: { alice: record } })]])
  const store = {
    root: '/tmp/p3-instance-state',
    path: (...segments) => ['/tmp/p3-instance-state', ...segments].join('/'),
    readJson(rel, fallback) {
      const text = files.get(rel)
      return text === undefined ? fallback : JSON.parse(text)
    },
    writeJson(rel, value) {
      files.set(rel, JSON.stringify(value))
    },
  }
  const manager = createComputerManager({
    getStore: () => store,
    getSettings: () => ({ defaultBackend: 'fake', backendPriority: ['fake'], allowFallback: false }),
    logger: { info() {}, warn() {}, error() {} },
  })
  manager.register({
    id: 'fake',
    available: true,
    detail: 'fake backend available',
    async provision() {
      return { detail: 'provisioned' }
    },
    async exec() {
      return { code: 0, stdout: '', stderr: '' }
    },
    ...backend,
  })
  return { manager, files, ctx: fakeCtx({ computerManager: manager }) }
}

/**
 * Read one instance view out of a manager panel through the company reader.
 *
 * @param {any} manager computer manager
 * @returns {Promise<object>} instance view
 */
async function instanceView(manager) {
  const reader = createCompanyReader(fakeCtx({ computerManager: manager }))
  const panel = await manager.panel()
  const row = { present: true, ok: true, value: panel }
  const view = reader.build({
    roleRows: [{ id: 'alice', name: 'Alice' }],
    services: [{ service: 'computerManager', ...row }],
    generatedAt: '2026-03-04T09:20:00.000Z',
  })
  return view.computers.instances.find(instance => instance.roleId === 'alice')
}

test('a running instance is live/provisioned even when its backend looks unavailable', async () => {
  // The 3912 shape: backend available === false, but the instance is running.
  // The old code said "degraded" here purely from backend availability.
  const { manager } = harness({
    available: false,
    detail: 'daemon socket missing',
    async status() {
      return { ready: true, detail: 'container running' }
    },
  })
  const view = await instanceView(manager)
  assert.equal(view.state, 'live')
  assert.equal(view.status, 'provisioned')
  assert.equal(view.ready, true)
  assert.equal(view.degraded, true, 'the backend really is unavailable, and that is reported separately')
})

test('an exited container is live/stopped, not provisioned', async () => {
  const { manager } = harness({
    async status() {
      return { ready: false, detail: '容器已退出（Exited 137）' }
    },
  })
  const view = await instanceView(manager)
  assert.equal(view.state, 'live')
  assert.equal(view.status, 'stopped')
  assert.equal(view.ready, false)
})

test('a backend that cannot answer reports recorded, never a guess', async () => {
  const { manager } = harness({
    // No `status()` at all. The backend id must be the registered one, not
    // `local`: the manager falls back to `local` for unknown ids, and `local`
    // does have a status().
    id: 'fake',
  })
  const view = await instanceView(manager)
  assert.equal(view.state, 'recorded')
  assert.equal(view.status, 'recorded')
  assert.equal(view.ready, null, 'no live answer means no claim about readiness')
  assert.equal(view.code, 'E_NO_STATUS')
})

test('a status() that throws reports stale', async () => {
  const { manager } = harness({
    async status() {
      const error = new Error('docker daemon went away')
      error.code = 'E_DOCKER'
      throw error
    },
  })
  const view = await instanceView(manager)
  assert.equal(view.state, 'stale')
  assert.equal(view.status, 'stale')
  assert.equal(view.code, 'E_DOCKER')
})

test('a slow status() times out into recorded instead of stalling the panel', async () => {
  const { manager } = harness({
    status() {
      return new Promise(() => {}) // never settles
    },
  })
  const started = Date.now()
  const view = await instanceView(manager)
  assert.ok(Date.now() - started < 5_000, 'the probe must not hang the panel')
  assert.equal(view.state, 'recorded')
  assert.equal(view.code, 'E_TIMEOUT')
})

test('probing an instance never writes the record back', async () => {
  // PANEL-5's trap: an optimistic write-back would make the panel the source of
  // the staleness it is supposed to expose. Only the read path runs here.
  const { manager, files } = harness({
    async status() {
      return { ready: false, detail: '容器已退出' }
    },
  })
  const before = files.get('computers.json')
  await manager.panel()
  await instanceView(manager)
  assert.equal(files.get('computers.json'), before, 'panel() must not rewrite computers.json')
})

test('status() itself is read-only too', async () => {
  const { manager, files } = harness({
    async status() {
      return { ready: false, detail: '容器已退出' }
    },
  })
  const before = files.get('computers.json')
  await manager.status('alice')
  assert.equal(files.get('computers.json'), before)
})

test('the client labels all five states', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  for (const key of ['provisioned', 'stopped', 'recorded', 'stale', 'degraded']) {
    assert.match(source, new RegExp(`\\b${key}:`), `missing ${key} label`)
  }
})
