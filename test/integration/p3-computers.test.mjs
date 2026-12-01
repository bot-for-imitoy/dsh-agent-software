/**
 * p3-computers.test.mjs — real-daemon checks for the P3-0 computer fixes.
 *
 * The unit tests for COMP-1 and COMP-6 use fake backends, and the audit's LXC-1
 * finding is exactly why that is not enough: a fake runner reported
 * `container not found` where the real daemon says `doesn't exist`, so a
 * message-matching bug stayed invisible. These tests talk to the actual Docker
 * daemon through the real `agent-software-computer-docker` backend and skip
 * cleanly when no daemon is reachable, so they are safe on any machine.
 *
 *   node --test test/integration/*.test.mjs
 *
 * @module dsh-agent-software/integration/p3-computers
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')

/**
 * Import one package module by directory name.
 *
 * @param {string} name package directory
 * @returns {Promise<any>} module
 */
function load(name) {
  return import(pathToFileURL(path.join(repo, 'packages', name, 'index.js')).href)
}

/**
 * Load the real Docker backend factory.
 *
 * @returns {Promise<Function>} `createDockerBackend`
 */
async function dockerBackendFactory() {
  const module = await import(
    pathToFileURL(path.join(repo, 'packages', 'agent-software-computer-docker', 'lib', 'backend.js')).href
  )
  return module.createDockerBackend
}

/**
 * Whether a Docker daemon answers right now.
 *
 * The backend's own `available()` probe is the same check `provision` uses, so
 * a skip here means the tests below would have nothing real to talk to.
 *
 * @returns {Promise<boolean>} reachable
 */
async function dockerAvailable() {
  try {
    const create = await dockerBackendFactory()
    const backend = create({ getConfig: () => ({}), logger: { info() {}, warn() {}, error() {} } })
    const availability = typeof backend.available === 'function' ? backend.available() : backend.available
    if (availability !== null && typeof availability?.then === 'function') return (await availability) !== false
    return availability !== false
  } catch {
    return false
  }
}

/**
 * Build a temporary store double with a real directory root.
 *
 * @returns {{ store: any, cleanup: () => void }} store and cleanup
 */
function tempStore() {
  const root = mkdtempSync(path.join(tmpdir(), 'p3-computers-'))
  /** @type {Map<string, string>} */
  const files = new Map()
  return {
    store: {
      root,
      path(...segments) {
        return path.join(root, ...segments)
      },
      readJson(rel, fallback) {
        const text = files.get(rel)
        return text === undefined ? fallback : JSON.parse(text)
      },
      writeJson(rel, value) {
        files.set(rel, JSON.stringify(value))
      },
      files,
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test('COMP-6: a real daemon makes docker the default backend, not local', async t => {
  if (!(await dockerAvailable())) return t.skip('docker 守护进程不可用，跳过真机检查')
  const createDockerBackend = await dockerBackendFactory()
  const computers = await load('agent-software-computers')
  const { createComputerManager } = await import(
    pathToFileURL(path.join(repo, 'packages', 'agent-software-computers', 'lib', 'manager.js')).href
  )
  const { store, cleanup } = tempStore()
  t.after(cleanup)

  // The plugin's real defaults, so this is the configuration a user gets.
  const live = computers.Config({})
  const manager = createComputerManager({
    getStore: () => store,
    getSettings: () => live,
    logger: { info() {}, warn() {}, error() {} },
  })
  manager.register(createDockerBackend({ getConfig: () => live, logger: { info() {}, warn() {}, error() {} } }))

  const backends = manager.backends().map(row => row.id)
  assert.ok(backends.includes('docker'), `docker must register: ${backends.join(',')}`)

  // A second, always-available container backend named `podman`, and a
  // `backendPriority` that names it first. Without `defaultBackend` the old
  // code would pick podman here; with it, docker must still win. (Relying on
  // the shipped `backendPriority: ['local']` would not discriminate: `local` is
  // moved to the end, so docker happened to come first anyway.)
  live.backendPriority = ['podman']
  manager.register({
    id: 'podman',
    available: true,
    detail: 'fake podman (ordering probe only)',
    async provision() {
      return { detail: 'fake podman container' }
    },
    async exec() {
      return { code: 0, stdout: 'fake-podman', stderr: '' }
    },
  })

  // No explicit backend: `defaultBackend: docker` decides.
  const provisioned = await manager.provision('p3-default')
  t.after(async () => {
    try {
      await manager.destroy('p3-default')
    } catch {}
  })
  assert.equal(provisioned.backend, 'docker', `expected docker, got ${provisioned.backend} (${provisioned.detail})`)
  const doc = JSON.parse(store.files.get('computers.json'))
  assert.equal(doc.instances['p3-default'].backend, 'docker')

  // The instance really exists on the daemon, not just in the record.
  const status = await manager.status('p3-default')
  assert.equal(status.ready, true, JSON.stringify(status))
})

test('COMP-1: a real destroy failure keeps the record, and a retry removes it', async t => {
  if (!(await dockerAvailable())) return t.skip('docker 守护进程不可用，跳过真机检查')
  const createDockerBackend = await dockerBackendFactory()
  const computers = await load('agent-software-computers')
  const { createComputerManager } = await import(
    pathToFileURL(path.join(repo, 'packages', 'agent-software-computers', 'lib', 'manager.js')).href
  )
  const { store, cleanup } = tempStore()
  t.after(cleanup)
  const live = computers.Config({})
  const quiet = { info() {}, warn() {}, error() {} }
  const manager = createComputerManager({ getStore: () => store, getSettings: () => live, logger: quiet })
  const real = createDockerBackend({ getConfig: () => live, logger: quiet })
  // Wrap the real backend so `destroy` can be made to fail the way a stuck
  // daemon does (a throw, not a non-zero exit), while provision/exec/status all
  // still hit the actual daemon. Re-registering `docker` is refused by the
  // manager, so the wrapper has to be registered once, up front.
  // `Object.create` rather than a spread: a spread copies only enumerable own
  // properties and the backend's methods are not all enumerable, which silently
  // produced a half-backend that `available()` rejected (the manager then fell
  // back to local and this test measured the wrong path).
  let fail = true
  const wrapped = Object.create(real)
  wrapped.destroy = async ctx => {
    if (fail) {
      const error = new Error('docker daemon busy')
      error.code = 'E_DOCKER'
      throw error
    }
    return await real.destroy(ctx)
  }
  manager.register(wrapped)

  await manager.provision('p3-destroy')
  const before = JSON.parse(store.files.get('computers.json'))
  assert.equal(before.instances['p3-destroy'].backend, 'docker')

  await assert.rejects(() => manager.destroy('p3-destroy'), /docker daemon busy/)
  const afterFailure = JSON.parse(store.files.get('computers.json'))
  assert.notEqual(
    afterFailure.instances['p3-destroy'],
    undefined,
    'the record must survive a failed destroy, or the container leaks untracked',
  )

  fail = false
  await manager.destroy('p3-destroy')
  const afterRetry = JSON.parse(store.files.get('computers.json'))
  assert.equal(afterRetry.instances['p3-destroy'], undefined)

  // And the container is really gone from the daemon.
  const status = await manager.status('p3-destroy')
  assert.equal(status.ready, false, JSON.stringify(status))
})

test('PANEL-5: a real stopped container reports live/not-ready, not "provisioned"', async t => {
  // The audit's 3912 case: a Docker container had exited while the panel still
  // showed "provisioned", because the panel derived state from backend
  // availability. This drives the real daemon: provision, then stop the
  // container out of band, and require the panel to notice.
  if (!(await dockerAvailable())) return t.skip('docker 守护进程不可用，跳过真机检查')
  const createDockerBackend = await dockerBackendFactory()
  const computers = await load('agent-software-computers')
  const { createComputerManager } = await import(
    pathToFileURL(path.join(repo, 'packages', 'agent-software-computers', 'lib', 'manager.js')).href
  )
  const { execFileSync } = await import('node:child_process')
  const { store, cleanup } = tempStore()
  t.after(cleanup)
  const live = computers.Config({})
  const quiet = { info() {}, warn() {}, error() {} }
  const manager = createComputerManager({ getStore: () => store, getSettings: () => live, logger: quiet })
  manager.register(createDockerBackend({ getConfig: () => live, logger: quiet }))

  await manager.provision('p5-real')
  t.after(async () => {
    try {
      await manager.destroy('p5-real')
    } catch {}
  })

  const running = await manager.panel()
  const before = running.instances.find(instance => instance.roleId === 'p5-real')
  assert.equal(before.live.state, 'live')
  assert.equal(before.live.ready, true, JSON.stringify(before.live))

  // Stop it behind the manager's back: this is what a crashed/OOM-killed
  // container looks like from the record's point of view.
  const name = 'agent-software-docker-p5-real'
  execFileSync('docker', ['stop', name], { stdio: 'ignore' })

  const stopped = await manager.panel()
  const after = stopped.instances.find(instance => instance.roleId === 'p5-real')
  assert.equal(after.live.state, 'live', 'the daemon answered, so this is not "recorded"')
  assert.equal(after.live.ready, false, `a stopped container must not look ready: ${JSON.stringify(after.live)}`)
  // And the record is untouched — the panel never writes back.
  const doc = JSON.parse(store.files.get('computers.json'))
  assert.equal(doc.instances['p5-real'].backend, 'docker')
})
