/**
 * computers.test.mjs — the manager contract (SPEC-P1 §2.4), the local backend,
 * backend priority/fallback, and every degraded path.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, writeFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createManager, createTempStore } from './helpers.mjs'
import { CODES } from '../lib/errors.js'
import { createComputerManager, normalizeExec, requireRoleId } from '../lib/manager.js'

/** Every store created by a test, cleaned once at the end. */
const stores = []
after(() => {
  for (const store of stores) store.cleanup()
})

/**
 * Make and track one temporary store.
 *
 * @returns {any} store double
 */
function store() {
  const created = createTempStore()
  stores.push(created)
  return created
}

describe('backends', () => {
  it('always exposes local, last in priority order', () => {
    const { manager } = createManager(store())
    const list = manager.backends()
    assert.equal(list.length, 1)
    assert.equal(list[0].id, 'local')
    assert.equal(list[0].available, true)
    assert.match(list[0].detail, /\/bin\/sh/)
  })

  it('registers a backend and removes it through the disposer', () => {
    const { manager } = createManager(store())
    const dispose = manager.register({ id: 'fake', detail: '测试后端', exec: async () => ({ code: 0 }) })
    assert.deepEqual(manager.backends().map(backend => backend.id).sort(), ['fake', 'local'])
    dispose()
    assert.deepEqual(manager.backends().map(backend => backend.id), ['local'])
  })

  it('orders configured backends first and local last', () => {
    const { manager } = createManager(store(), { backendPriority: ['fake', 'local'] })
    manager.register({ id: 'fake', exec: async () => ({ code: 0 }) })
    assert.deepEqual(manager.backends().map(backend => backend.id), ['fake', 'local'])
  })

  it('rejects duplicate, malformed and method-less registrations', () => {
    const { manager } = createManager(store())
    assert.throws(() => manager.register({ id: 'local', exec: async () => ({}) }), { code: CODES.BACKEND_EXISTS })
    assert.throws(() => manager.register({ id: 'Bad Id', exec: async () => ({}) }), { code: CODES.BAD_ARGS })
    assert.throws(() => manager.register({ id: 'noexec' }), { code: CODES.BAD_ARGS })
  })

  it('treats a throwing availability check as unavailable', () => {
    const { manager } = createManager(store())
    manager.register({ id: 'broken', available: () => { throw new Error('no socket') }, exec: async () => ({}) })
    const backend = manager.backends().find(entry => entry.id === 'broken')
    assert.equal(backend.available, false)
    assert.match(backend.detail, /no socket/)
  })
})

describe('provision', () => {
  it('creates the role computer directory and records the instance', async () => {
    const data = store()
    const { manager } = createManager(data)
    const result = await manager.provision('role-a')

    assert.equal(result.backend, 'local')
    assert.match(result.detail, /本地目录/)
    assert.equal(existsSync(path.join(data.root, 'roles', 'role-a', 'computer')), true)
    const doc = JSON.parse(data.files.get('computers.json'))
    assert.equal(doc.instances['role-a'].backend, 'local')
  })

  it('rejects an unknown backend with the available ids', async () => {
    const { manager } = createManager(store())
    await assert.rejects(manager.provision('role-a', { backend: 'docker' }), error => {
      assert.equal(error.code, CODES.NO_BACKEND)
      assert.deepEqual(error.details.available, ['local'])
      return true
    })
  })

  it('falls back to local with a warning when the requested backend is unavailable', async () => {
    const { manager } = createManager(store(), { backendPriority: ['docker'] })
    manager.register({ id: 'docker', available: false, detail: 'dockerd 未运行', exec: async () => ({ code: 0 }) })

    const result = await manager.provision('role-a', { backend: 'docker' })
    assert.equal(result.backend, 'local')
    assert.equal(result.fallback, true)
    assert.match(result.warning, /dockerd 未运行/)
  })

  it('refuses to fall back when allowFallback is false', async () => {
    const { manager } = createManager(store(), { allowFallback: false })
    manager.register({ id: 'docker', available: false, detail: 'missing', exec: async () => ({ code: 0 }) })
    await assert.rejects(manager.provision('role-a', { backend: 'docker' }), { code: CODES.BACKEND_UNAVAILABLE })
  })

  it('falls back when a backend provision throws', async () => {
    const { manager } = createManager(store())
    manager.register({
      id: 'podman',
      async provision() {
        throw new Error('image pull failed')
      },
      async exec() {
        return { code: 0 }
      },
    })
    const result = await manager.provision('role-a', { backend: 'podman' })
    assert.equal(result.backend, 'local')
    assert.equal(result.fallback, true)
    assert.match(result.warning, /image pull failed/)
  })

  it('degrades with E_NO_STORE without a store', async () => {
    const manager = createComputerManager({ getStore: () => undefined, getSettings: () => ({}) })
    await assert.rejects(manager.provision('role-a'), { code: CODES.NO_STORE })
  })

  it('rejects path-like role ids', async () => {
    const { manager } = createManager(store())
    await assert.rejects(manager.provision('../evil'), { code: CODES.BAD_ROLE_ID })
    await assert.rejects(manager.provision('..'), { code: CODES.BAD_ROLE_ID })
    assert.throws(() => requireRoleId('a/b'), { code: CODES.BAD_ROLE_ID })
  })
})

describe('exec', () => {
  it('runs a command in the role directory and returns stdout', async () => {
    const data = store()
    const { manager } = createManager(data)
    const result = await manager.exec('role-a', 'pwd; printf hello')

    assert.equal(result.code, 0)
    assert.equal(result.stdout, '/work\nhello')
    assert.equal(result.stderr, '')
    assert.equal(data.files.has('computers.json'), true)
  })

  it('points HOME into the per-run sandbox home, not the Host home', async () => {
    const data = store()
    const { manager } = createManager(data)
    const result = await manager.exec('role-a', 'printf %s "$HOME"')
    assert.equal(result.stdout, '/home/agent')
    assert.notEqual(result.stdout, path.join(data.root, 'roles', 'role-a', 'computer'))
  })

  it('returns the command exit code and stderr', async () => {
    const { manager } = createManager(store())
    const result = await manager.exec('role-a', 'echo oops >&2; exit 3')
    assert.equal(result.code, 3)
    assert.equal(result.stderr, 'oops\n')
  })

  it('kills a command at the timeout with code 124', async () => {
    const { manager } = createManager(store(), { localTimeoutMs: 100 })
    const started = Date.now()
    const result = await manager.exec('role-a', 'sleep 5')
    assert.equal(result.code, 124)
    assert.equal(result.timedOut, true)
    assert.match(result.stderr, /timeout after 100ms/)
    assert.ok(Date.now() - started < 2_000)
  })

  it('a timeout kills the whole process group, not just the direct child', async () => {
    // COMP-3 regression: `sh -c 'sleep 30 & echo hi'` prints and exits at once,
    // so the direct child is already gone when the timeout fires. `child.kill`
    // alone then signals a reaped pid while the background `sleep 30` keeps
    // running *and* holds the stdout pipe open, so `close` never fires and the
    // exec hangs for the full 30s. The fix is `detached: true` plus
    // `process.kill(-pid)`, and the proof is a short wall clock *and* an empty
    // `pgrep`.
    // `isolation: 'none'` is deliberate: under bwrap `--die-with-parent` masks
    // the bug, so only the bare-`/bin/sh` path actually exercises the group
    // kill. This is the same degraded mode the sandbox fail-open uses.
    // A distinctive duration keeps `pgrep` from matching unrelated `sleep`s.
    const marker = 'sleep 3.987'
    const { manager } = createManager(store(), { localTimeoutMs: 200, local: { isolation: 'none' } })
    const started = Date.now()
    const result = await manager.exec('role-a', `${marker} & echo hi`, { timeoutMs: 200 })
    const elapsed = Date.now() - started
    assert.equal(result.code, 124)
    assert.equal(result.timedOut, true)
    assert.ok(elapsed < 500, `expected < 500ms, took ${elapsed}ms`)
    const leftovers = spawnSync('pgrep', ['-f', marker], { encoding: 'utf8' })
    assert.equal(leftovers.stdout.trim(), '', `grandchild survived the timeout: ${leftovers.stdout}`)
  })

  it('caps each output stream and marks the truncation', async () => {
    const { manager } = createManager(store(), { maxOutputBytes: 32 })
    const result = await manager.exec('role-a', "printf '%100s' x | tr ' ' y")
    assert.equal(result.code, 0)
    assert.equal(result.stdout.length, 32)
    assert.equal(result.truncated, true)
  })

  it('rejects empty and oversized commands', async () => {
    const { manager } = createManager(store(), { maxCommandChars: 10 })
    await assert.rejects(manager.exec('role-a', '   '), { code: CODES.BAD_ARGS })
    await assert.rejects(manager.exec('role-a', 'printf 0123456789'), { code: CODES.BAD_ARGS })
  })

  it('falls back to local when a backend exec throws', async () => {
    const data = store()
    const { manager } = createManager(data)
    manager.register({
      id: 'flaky',
      async provision() {
        return { detail: 'fake container' }
      },
      async exec() {
        throw new Error('container died')
      },
    })
    const provisioned = await manager.provision('role-a', { backend: 'flaky' })
    assert.equal(provisioned.backend, 'flaky')

    const result = await manager.exec('role-a', 'printf fallback-ok')
    assert.equal(result.code, 0)
    assert.equal(result.stdout, 'fallback-ok')
    assert.equal(result.fallback, true)
    const doc = JSON.parse(data.files.get('computers.json'))
    assert.equal(doc.instances['role-a'].backend, 'local')
  })

  it('prefers defaultBackend (docker) over the priority list, with local only as fallback', async () => {
    // COMP-6: `local` is the escape hatch, the container backends are the
    // mainline. With no explicit backend the manager must pick `docker`, not
    // the first entry of `backendPriority` (which is `local` for compatibility).
    //
    // Two container backends are registered and the priority list names
    // `podman` first. Ignoring `defaultBackend` would pick podman here, so this
    // case cannot be satisfied by the old ordering logic (note that listing
    // `local` first would not work: `orderedIds()` always moves it last).
    const data = store()
    const { manager } = createManager(data, { backendPriority: ['podman'] })
    const started = []
    manager.register({
      id: 'podman',
      async provision() {
        started.push('podman')
        return { detail: 'podman container' }
      },
      async exec() {
        return { code: 0, stdout: 'from-podman', stderr: '' }
      },
    })
    manager.register({
      id: 'docker',
      async provision() {
        started.push('docker')
        return { detail: 'docker container' }
      },
      async exec() {
        return { code: 0, stdout: 'from-docker', stderr: '' }
      },
    })

    const provisioned = await manager.provision('role-a')
    assert.equal(provisioned.backend, 'docker')
    assert.equal(provisioned.fallback, undefined)
    assert.deepEqual(started, ['docker'])
    const doc = JSON.parse(data.files.get('computers.json'))
    assert.equal(doc.instances['role-a'].backend, 'docker')

    // An explicit `local` still wins: the escape hatch stays usable.
    await manager.provision('role-b', { backend: 'local' })
    const after = JSON.parse(data.files.get('computers.json'))
    assert.equal(after.instances['role-b'].backend, 'local')
  })

  it('falls back to local when defaultBackend is unavailable, and refuses when allowFallback is off', async () => {
    const data = store()
    const { manager } = createManager(data)
    manager.register({
      id: 'docker',
      available: false,
      detail: 'docker daemon not running',
      async provision() {
        throw new Error('should not be reached')
      },
      async exec() {
        throw new Error('should not be reached')
      },
    })
    const degraded = await manager.provision('role-a')
    assert.equal(degraded.backend, 'local')
    assert.equal(degraded.fallback, true)
    assert.match(degraded.warning, /docker/)

    const strict = createManager(store(), { allowFallback: false })
    strict.manager.register({
      id: 'docker',
      available: false,
      detail: 'docker daemon not running',
      async provision() { throw new Error('unavailable') },
      async exec() { throw new Error('unavailable') },
    })
    await assert.rejects(strict.manager.provision('role-b'), { code: CODES.BACKEND_UNAVAILABLE })
  })

  it('keeps the old priority order when defaultBackend is empty', async () => {
    const data = store()
    const { manager } = createManager(data, { defaultBackend: '', backendPriority: ['podman', 'local'] })
    manager.register({
      id: 'podman',
      async provision() { return { detail: 'podman container' } },
      async exec() { return { code: 0, stdout: '', stderr: '' } },
    })
    const provisioned = await manager.provision('role-a')
    assert.equal(provisioned.backend, 'podman')
  })

  it('degrades with E_NO_STORE and rejects bad role ids', async () => {
    const manager = createComputerManager({ getStore: () => undefined, getSettings: () => ({}) })
    await assert.rejects(manager.exec('role-a', 'true'), { code: CODES.NO_STORE })

    const { manager: real } = createManager(store())
    await assert.rejects(real.exec('a/b', 'true'), { code: CODES.BAD_ROLE_ID })
  })
})

describe('status / destroy', () => {
  it('reports ready:false before provisioning', async () => {
    const { manager } = createManager(store())
    const status = await manager.status('role-a')
    assert.equal(status.ready, false)
    assert.equal(status.backend, 'local')
  })

  it('reports ready:true after provisioning', async () => {
    const data = store()
    const { manager } = createManager(data)
    await manager.provision('role-a')
    const status = await manager.status('role-a')
    assert.equal(status.ready, true)
    assert.equal(status.backend, 'local')
    assert.match(status.detail, /本地目录/)
  })

  it('destroy drops the record but keeps local files', async () => {
    const data = store()
    const { manager } = createManager(data)
    await manager.provision('role-a')
    const roleDir = path.join(data.root, 'roles', 'role-a', 'computer')
    writeFileSync(path.join(roleDir, 'keep.txt'), 'keep')

    await manager.destroy('role-a')
    const doc = JSON.parse(data.files.get('computers.json'))
    assert.equal(doc.instances['role-a'], undefined)
    assert.equal(existsSync(path.join(roleDir, 'keep.txt')), true)
    assert.equal(existsSync(roleDir), true)
  })

  it('destroy is idempotent for unknown roles', async () => {
    const { manager } = createManager(store())
    await manager.destroy('role-z')
  })

  it('a failed destroy keeps the record so the instance is not orphaned', async () => {
    // COMP-1 regression: `destroy` used to drop the record in a `finally`, so a
    // backend that refused left a live container behind a record that no longer
    // existed. The next `provision` then built a second one and the first
    // leaked with no way to find it. The record must survive the failure and
    // disappear only once the backend confirms.
    const data = store()
    const { manager } = createManager(data)
    let fail = true
    let attempts = 0
    manager.register({
      id: 'stubborn',
      async provision() {
        return { detail: 'fake container' }
      },
      async exec() {
        return { code: 0, stdout: '', stderr: '' }
      },
      async destroy() {
        attempts += 1
        if (fail) throw new Error('docker daemon busy')
      },
    })
    await manager.provision('role-a', { backend: 'stubborn' })

    await assert.rejects(manager.destroy('role-a'), /docker daemon busy/)
    const afterFailure = JSON.parse(data.files.get('computers.json'))
    assert.equal(attempts, 1)
    assert.notEqual(afterFailure.instances['role-a'], undefined, 'record must survive a failed destroy')
    assert.equal(afterFailure.instances['role-a'].backend, 'stubborn')

    fail = false
    await manager.destroy('role-a')
    const afterRetry = JSON.parse(data.files.get('computers.json'))
    assert.equal(attempts, 2)
    assert.equal(afterRetry.instances['role-a'], undefined, 'record must go once destroy succeeds')
  })

  it('surfaces a broken computers.json as E_STORE', async () => {
    const data = store()
    data.readJson = () => {
      throw new Error('corrupt json')
    }
    const { manager } = createManager(data)
    await assert.rejects(manager.provision('role-a'), { code: CODES.STORE })
    await assert.rejects(manager.status('role-a'), { code: CODES.STORE })
  })
})

describe('copyIn / copyOut', () => {
  it('copies files in and out of the role computer', async () => {
    const data = store()
    data.writeJson('computers.json', { instances: {} })
    const { manager } = createManager(data)
    const hostSource = path.join(data.root, 'source.txt')
    writeFileSync(hostSource, 'hello copy')

    await manager.copyIn('role-a', hostSource, 'inbox/source.txt')
    const inside = path.join(data.root, 'roles', 'role-a', 'computer', 'inbox', 'source.txt')
    assert.equal(readFileSync(inside, 'utf8'), 'hello copy')

    const hostTarget = path.join(data.root, 'out.txt')
    await manager.copyOut('role-a', 'inbox/source.txt', hostTarget)
    assert.equal(readFileSync(hostTarget, 'utf8'), 'hello copy')
  })

  it('rejects a missing Host source and paths that escape the computer', async () => {
    const data = store()
    data.writeJson('computers.json', { instances: {} })
    const { manager } = createManager(data)
    await assert.rejects(manager.copyIn('role-a', 'relative.txt', 'x.txt'), { code: CODES.BAD_ARGS })
    await assert.rejects(manager.copyIn('role-a', path.join(data.root, 'missing.txt'), 'x.txt'), { code: CODES.BAD_ARGS })
    await assert.rejects(manager.copyOut('role-a', '../../outside.txt', path.join(data.root, 'out.txt')), { code: CODES.PATH })
  })

  it('reports E_UNSUPPORTED for backends without copy methods', async () => {
    const data = store()
    const { manager } = createManager(data)
    manager.register({ id: 'thin', async provision() { return { detail: 'thin' } }, exec: async () => ({ code: 0 }) })
    data.writeJson('computers.json', { instances: { 'role-a': { backend: 'thin', detail: 'thin' } } })
    await assert.rejects(manager.copyIn('role-a', '/etc/hostname', 'x.txt'), { code: CODES.UNSUPPORTED })
  })

  it('degrades with E_NO_STORE', async () => {
    const manager = createComputerManager({ getStore: () => undefined, getSettings: () => ({}) })
    await assert.rejects(manager.copyIn('role-a', '/etc/hostname', 'x'), { code: CODES.NO_STORE })
    await assert.rejects(manager.copyOut('role-a', 'x', '/tmp/x'), { code: CODES.NO_STORE })
  })
})

describe('panel', () => {
  it('lists backends and provisioned instances', async () => {
    const data = store()
    const { manager } = createManager(data)
    await manager.provision('role-a')
    const panel = await manager.panel()
    assert.equal(panel.ok, true)
    assert.deepEqual(panel.backends.map(backend => backend.id), ['local'])
    assert.equal(panel.instances.length, 1)
    assert.equal(panel.instances[0].roleId, 'role-a')
    assert.deepEqual(panel.priority, ['local'])
  })

  it('degrades to ok:false with E_NO_STORE but still lists backends', async () => {
    const manager = createComputerManager({ getStore: () => undefined, getSettings: () => ({}) })
    const panel = await manager.panel()
    assert.equal(panel.ok, false)
    assert.equal(panel.code, CODES.NO_STORE)
    assert.equal(panel.backends.length, 1)
    assert.equal(panel.backends[0].available, false)
    assert.match(panel.backends[0].detail, /E_NO_STORE|agentSoftwareStore/)
    assert.deepEqual(panel.instances, [])
  })
})

describe('normalizeExec', () => {
  it('coerces missing and string fields', () => {
    assert.deepEqual(normalizeExec({}), { code: 1, stdout: '', stderr: '' })
    assert.deepEqual(normalizeExec({ code: '0', stdout: 5, stderr: null, timedOut: true }), {
      code: 0, stdout: '5', stderr: '', timedOut: true,
    })
  })
})

describe('lifecycle (start / stop / logs)', () => {
  it('provisions and starts a role that has no instance yet', async () => {
    const data = store()
    const { manager } = createManager(data)
    const started = await manager.start('role-a')
    assert.equal(started.backend, 'local')
    assert.equal(started.running, true)
    assert.equal(started.changed, true)
    assert.equal(started.provisioned, true)
    assert.equal(existsSync(path.join(data.root, 'roles', 'role-a', 'computer')), true)
  })

  it('calls the backend start/stop hooks and records detail', async () => {
    const data = store()
    const calls = []
    const { manager } = createManager(data)
    manager.register({
      id: 'fake',
      available: true,
      async provision() { return { detail: 'fake provisioned' } },
      async start() { calls.push('start'); return { detail: 'fake started', running: true, changed: true } },
      async stop() { calls.push('stop'); return { detail: 'fake stopped' } },
      async logs() { return { logs: 'line-1\nline-2\n', truncated: true, detail: 'fake logs' } },
      async exec() { return { code: 0 } },
    })
    data.writeJson('computers.json', { instances: { 'role-a': { backend: 'fake', detail: 'fake provisioned' } } })

    const started = await manager.start('role-a')
    assert.deepEqual(calls, ['start'])
    assert.equal(started.detail, 'fake started')
    const stopped = await manager.stop('role-a')
    assert.deepEqual(calls, ['start', 'stop'])
    assert.equal(stopped.stopped, true)
    const logs = await manager.logs('role-a', { tail: 5 })
    assert.equal(logs.backend, 'fake')
    assert.equal(logs.logs, 'line-1\nline-2\n')
    assert.equal(logs.truncated, true)
  })

  it('rejects stop/logs for local and unknown instances', async () => {
    const data = store()
    const { manager } = createManager(data)
    await manager.provision('role-a')
    await assert.rejects(manager.stop('role-a'), { code: CODES.UNSUPPORTED })
    await assert.rejects(manager.logs('role-a'), { code: CODES.UNSUPPORTED })
    await assert.rejects(manager.logs('role-z'), { code: CODES.NOT_PROVISIONED })
    assert.deepEqual(await manager.stop('role-z'), { backend: 'local', stopped: false, detail: '未创建（没有需要停止的电脑）' })
  })

  it('passes per-call exec limits to the backend', async () => {
    const data = store()
    const seen = []
    const { manager } = createManager(data)
    manager.register({
      id: 'fake',
      available: true,
      async provision() { return { detail: 'fake' } },
      async exec(_ctx, _command, limits) { seen.push(limits); return { code: 0 } },
    })
    await manager.provision('role-a', { backend: 'fake' })
    await manager.exec('role-a', 'true', { timeoutMs: 1234, maxBytes: 50 })
    assert.deepEqual(seen, [{ timeoutMs: 1234, maxBytes: 50 }])
  })
})
