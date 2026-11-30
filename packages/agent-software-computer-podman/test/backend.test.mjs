/**
 * backend.test.mjs — Podman backend contract, lifecycle, exec, logs, copies and
 * every degraded path. No Podman service is required: all CLI calls use fake
 * runners, while role directories are real temporary directories.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createPodmanBackend, containerName, containerPath, requireRoleId, STATE_FILE } from '../lib/backend.js'
import { readConfig } from '../lib/config.js'
import { CODES } from '../lib/errors.js'
import { createFixture, fakeRun, fakeRunSync, settings, silentLogger } from './helpers.mjs'

/** Every fixture created by a test, cleaned once at the end. */
const fixtures = []
after(() => {
  for (const fixture of fixtures) fixture.cleanup()
})

/**
 * Track one fixture.
 *
 * @returns {any} fixture
 */
function fixture() {
  const created = createFixture()
  fixtures.push(created)
  return created
}

/**
 * Build a backend with fake runners and live settings.
 *
 * @param {Record<string, any>} [overrides] settings overrides
 * @param {object} [runners] runner overrides
 * @returns {{ backend: any, config: any, run: any, runSync: any }} harness
 */
function harness(overrides = {}, runners = {}) {
  const config = settings(overrides)
  const run = runners.run ?? fakeRun(() => ({ code: 0 }))
  const runSync = runners.runSync ?? fakeRunSync(() => ({ code: 0, stdout: '26.1.0\n' }))
  const backend = createPodmanBackend({
    getConfig: () => config,
    logger: silentLogger,
    run,
    runSync,
    now: () => 1_700_000_000_000,
  })
  return { backend, config, run, runSync }
}

/**
 * Find one recorded call whose args contain every needle.
 *
 * @param {any[]} calls calls
 * @param {string[]} needles needles
 * @returns {any[]} matching calls
 */
const callsWith = (calls, needles) => calls.filter(call => needles.every(needle => call.argv.includes(needle)))

/**
 * A standard fake lifecycle handler that starts from "nothing exists".
 *
 * @param {Record<string, any>} [overrides] per-for_matched responses
 * @returns {(argv: string[]) => any} handler
 */
function lifecycle(overrides = {}) {
  return argv => {
    const args = argv.slice(1)
    const joined = args.join(' ')
    if (args[0] === 'image' && args[1] === 'inspect') return { code: 1, stderr: 'Error: No such image' }
    if (args[0] === 'pull') return { code: 0 }
    if (args[0] === 'inspect') return { code: 1, stderr: 'Error: No such object' }
    if (args[0] === 'create') return { code: 0, stdout: 'container-id\n' }
    if (args[0] === 'start') return { code: 0 }
    if (args[0] === 'exec' && args.includes('mkdir')) return { code: 0 }
    const key = Object.keys(overrides).find(pattern => joined.includes(pattern))
    if (key !== undefined) return overrides[key]
    return { code: 0 }
  }
}

describe('config', () => {
  it('defaults, unwraps volatile references and rejects bad values', () => {
    const config = readConfig({})
    assert.equal(config.image, 'docker.io/library/debian:bookworm-slim')
    assert.equal(config.memory, '1g')
    assert.equal(config.cpus, 2)
    assert.equal(config.workdir, '/work')

    const ref = value => ({ get: () => value })
    const live = readConfig({ image: ref('alpine:3.20'), memory: ref('256m'), cpus: ref(1.5), disk: ref('2g') })
    assert.equal(live.image, 'alpine:3.20')
    assert.equal(live.memory, '256m')
    assert.equal(live.cpus, 1.5)
    assert.equal(live.disk, '2g')

    assert.throws(() => readConfig({ image: '' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ memory: 'lots' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ cpus: 0 }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ pullPolicy: 'sometimes' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ workdir: 'relative' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ namePrefix: 'bad prefix' }), { code: CODES.BAD_ARGS })
  })
})

describe('names and paths', () => {
  it('builds backend-specific container names', () => {
    assert.equal(containerName({ namePrefix: 'as-podman-' }, 'role-a'), 'as-podman-role-a')
    assert.throws(() => requireRoleId('../evil'), { code: CODES.BAD_ARGS })
    assert.throws(() => containerName({ namePrefix: 'as-' }, 'a/b'), { code: CODES.BAD_ARGS })
  })

  it('keeps copied paths inside the workdir', () => {
    assert.equal(containerPath('/work', 'notes/a.txt'), '/work/notes/a.txt')
    assert.equal(containerPath('/work', '/work/a.txt'), '/work/a.txt')
    assert.throws(() => containerPath('/work', '../etc/passwd'), { code: CODES.PATH })
    assert.throws(() => containerPath('/work', '/etc/passwd'), { code: CODES.PATH })
  })
})

describe('availability', () => {
  it('reports the Podman version and caches the probe', () => {
    let runs = 0
    const runSync = fakeRunSync(() => {
      runs += 1
      return { code: 0, stdout: '26.1.0\n' }
    })
    const { backend } = harness({ probeCacheMs: 60_000 }, { runSync })
    const first = backend.available()
    assert.equal(first.available, true)
    assert.match(first.detail, /Podman 26\.1\.0/)
    backend.available()
    assert.equal(runs, 1, '第二个 backends() 快照应命中缓存')
  })

  it('reports a missing binary, a dead daemon and invalid config', () => {
    const missing = harness({ probeCacheMs: 0 }, {
      runSync: fakeRunSync(() => ({ code: null, error: Object.assign(new Error('spawn podman ENOENT'), { code: 'ENOENT' }) })),
    })
    assert.equal(missing.backend.available().available, false)
    assert.match(missing.backend.available().detail, /找不到 podman/)

    const dead = harness({ probeCacheMs: 0 }, {
      runSync: fakeRunSync(() => ({ code: 1, stderr: 'Cannot connect to the Podman service' })),
    })
    assert.equal(dead.backend.available().available, false)
    assert.match(dead.backend.available().detail, /服务|不可用/)

    const broken = harness({ image: '' })
    assert.equal(broken.backend.available().available, false)
    assert.match(broken.backend.available().detail, /配置无效/)
  })
})

describe('provision and start', () => {
  it('pulls a missing image, creates, starts and writes state', async () => {
    const data = fixture()
    const run = fakeRun(lifecycle())
    const { backend } = harness({ disk: '10g' }, { run })

    const result = await backend.provision(data.ctx)
    assert.equal(result.running, true)
    assert.match(result.detail, /Podman 容器 agent-software-podman-role-a/)

    const created = run.calls.find(call => call.argv[1] === 'create')
    assert.ok(created, '应调用 podman create')
    const line = created.argv.join(' ')
    assert.match(line, /--memory 1g/)
    assert.match(line, /--cpus 2/)
    assert.match(line, /--storage-opt size=10g/)
    assert.match(line, /--network podman/)
    assert.match(line, /--mount type=bind,source=.*target=\/work/)
    assert.match(line, /--entrypoint \/bin\/sh/)
    assert.ok(run.calls.some(call => call.argv.includes('pull')))
    assert.ok(run.calls.some(call => call.argv[1] === 'start'))

    const state = JSON.parse(readFileSync(path.join(data.ctx.dir, STATE_FILE), 'utf8'))
    assert.equal(state.backend, 'podman')
    assert.equal(state.name, 'agent-software-podman-role-a')
    assert.equal(state.memory, '1g')
    assert.equal(state.disk, '10g')
    assert.equal(state.provisionedAt, '2023-11-14T22:13:20.000Z')
  })

  it('reuses a running container and respects a persisted custom name', async () => {
    const data = fixture()
    writeFileSync(path.join(data.ctx.dir, 'podman.json'), JSON.stringify({
      backend: 'podman', name: 'custom-name', image: 'alpine:3.20', provisionedAt: '2024-01-01T00:00:00.000Z',
    }))
    const run = fakeRun(argv => {
      const args = argv.slice(1)
      if (args[0] === 'image' && args[1] === 'inspect') return { code: 0 }
      if (args[0] === 'inspect') return { code: 0, stdout: 'running|alpine:3.20\n' }
      return { code: 0 }
    })
    const { backend } = harness({}, { run })
    const result = await backend.provision(data.ctx)
    assert.match(result.detail, /custom-name/)
    assert.equal(run.calls.some(call => call.argv[1] === 'create'), false)
    assert.equal(run.calls.some(call => call.argv[1] === 'start'), false, '已在运行的容器不再 start')
  })

  it('fails clearly with pullPolicy=never or a broken create', async () => {
    const data = fixture()
    const never = harness({ pullPolicy: 'never' }, {
      run: fakeRun(argv => {
        const args = argv.slice(1)
        if (args[0] === 'image') return { code: 1, stderr: 'No such image' }
        return { code: 0 }
      }),
    })
    await assert.rejects(never.backend.provision(data.ctx), { code: CODES.PULL })

    const broken = harness({}, {
      run: fakeRun(argv => {
        const args = argv.slice(1)
        if (args[0] === 'image') return { code: 0 }
        if (args[0] === 'inspect') return { code: 1, stderr: 'No such object' }
        if (args[0] === 'create') return { code: 125, stderr: 'invalid reference format' }
        return { code: 0 }
      }),
    })
    await assert.rejects(broken.backend.provision(data.ctx), error => {
      assert.equal(error.code, CODES.PODMAN)
      assert.match(error.message, /invalid reference format/)
      return true
    })
  })

  it('starts an existing stopped container', async () => {
    const data = fixture()
    const run = fakeRun(argv => {
      const args = argv.slice(1)
      if (args[0] === 'image') return { code: 0 }
      if (args[0] === 'inspect') return { code: 0, stdout: 'exited|debian:bookworm-slim\n' }
      return { code: 0 }
    })
    const { backend } = harness({}, { run })
    const result = await backend.start(data.ctx)
    assert.equal(result.running, true)
    assert.ok(run.calls.some(call => call.argv[1] === 'start'))
  })
})

describe('status / stop / destroy', () => {
  it('reports running, stopped and absent containers', async () => {
    const data = fixture()
    let status = 'running'
    const run = fakeRun(argv => {
      const args = argv.slice(1)
      if (args[0] === 'inspect') {
        return status === 'absent' ? { code: 1, stderr: 'No such object' } : { code: 0, stdout: `${status}|img\n` }
      }
      return { code: 0 }
    })
    const { backend } = harness({}, { run })

    const running = await backend.status(data.ctx)
    assert.equal(running.ready, true)
    status = 'exited'
    const stopped = await backend.status(data.ctx)
    assert.equal(stopped.ready, false)
    assert.match(stopped.detail, /exited/)
    status = 'absent'
    const absent = await backend.status(data.ctx)
    assert.equal(absent.ready, false)
    assert.match(absent.detail, /不存在/)
  })

  it('stops a running container and is idempotent', async () => {
    const data = fixture()
    writeFileSync(path.join(data.ctx.dir, 'podman.json'), JSON.stringify({ backend: 'podman', name: 'as-x' }))
    let status = 'running'
    const run = fakeRun(argv => {
      const args = argv.slice(1)
      if (args[0] === 'inspect') return { code: 0, stdout: `${status}|img\n` }
      if (args[0] === 'stop') {
        status = 'exited'
        return { code: 0 }
      }
      return { code: 0 }
    })
    const { backend } = harness({}, { run })
    const stopped = await backend.stop(data.ctx)
    assert.equal(stopped.running, false)
    assert.equal(stopped.changed, true)
    assert.ok(run.calls.some(call => call.argv[1] === 'stop'))

    const again = await backend.stop(data.ctx)
    assert.equal(again.changed, false)
  })

  it('destroys the container and removes backend state', async () => {
    const data = fixture()
    writeFileSync(path.join(data.ctx.dir, 'podman.json'), JSON.stringify({ backend: 'podman', name: 'as-x' }))
    const run = fakeRun(() => ({ code: 0 }))
    const { backend } = harness({}, { run })
    await backend.destroy(data.ctx)
    assert.ok(run.calls.some(call => call.argv.join(' ').includes('rm -f as-x')))
    assert.equal(existsSync(path.join(data.ctx.dir, STATE_FILE)), false)
  })
})

describe('exec', () => {
  it('runs the shell in the role workdir and returns streams', async () => {
    const data = fixture()
    const run = fakeRun(argv => {
      const args = argv.slice(1)
      if (args[0] === 'inspect') return { code: 0, stdout: 'running|img\n' }
      if (args[0] === 'exec') return { code: 3, stdout: 'out', stderr: 'err' }
      return { code: 0 }
    })
    const { backend } = harness({}, { run })
    const result = await backend.exec(data.ctx, 'printf out; printf err >&2; exit 3')
    assert.deepEqual(result, { code: 3, stdout: 'out', stderr: 'err' })
    const exec = run.calls.find(call => call.argv[1] === 'exec')
    assert.ok(exec)
    const line = exec.argv.join(' ')
    assert.match(line, /exec --workdir \/work agent-software-podman-role-a \/bin\/sh -c/)
  })

  it('autostarts a stopped container unless autoStart is false', async () => {
    const data = fixture()
    let status = 'exited'
    const run = fakeRun(argv => {
      const args = argv.slice(1)
      if (args[0] === 'inspect') return { code: 0, stdout: `${status}|img\n` }
      if (args[0] === 'start') {
        status = 'running'
        return { code: 0 }
      }
      if (args[0] === 'exec') return { code: 0, stdout: 'ok' }
      return { code: 0 }
    })
    const auto = harness({}, { run })
    assert.equal((await auto.backend.exec(data.ctx, 'true')).stdout, 'ok')

    status = 'exited'
    const manual = harness({ autoStart: false }, { run })
    await assert.rejects(manual.backend.exec(data.ctx, 'true'), { code: CODES.NOT_READY })
  })

  it('maps a timed-out podman exec to code 124', async () => {
    const data = fixture()
    const run = fakeRun(argv => {
      const args = argv.slice(1)
      if (args[0] === 'inspect') return { code: 0, stdout: 'running|img\n' }
      if (args[0] === 'exec') return { code: 124, timedOut: true, stdout: '', stderr: '' }
      return { code: 0 }
    })
    const { backend } = harness({}, { run })
    const result = await backend.exec(data.ctx, 'sleep 9', { timeoutMs: 50 })
    assert.equal(result.code, 124)
    assert.equal(result.timedOut, true)
    assert.match(result.stderr, /timeout after 50ms/)
  })

  it('rejects an empty command and surfaces a spawn failure', async () => {
    const data = fixture()
    const { backend } = harness({}, { run: fakeRun(() => ({ code: 0 })) })
    await assert.rejects(backend.exec(data.ctx, '  '), { code: CODES.BAD_ARGS })

    const spawnFail = harness({}, { run: async () => { throw Object.assign(new Error('boom'), { code: 'E_SPAWN' }) } })
    await assert.rejects(spawnFail.backend.exec(data.ctx, 'true'), { code: CODES.SPAWN })
  })
})

describe('logs', () => {
  it('combines stdout and stderr and clamps the tail', async () => {
    const data = fixture()
    writeFileSync(path.join(data.ctx.dir, 'podman.json'), JSON.stringify({ backend: 'podman', name: 'as-x' }))
    const run = fakeRun(argv => {
      const args = argv.slice(1)
      if (args[0] === 'inspect') return { code: 0, stdout: 'running|img\n' }
      if (args[0] === 'logs') return { code: 0, stdout: 'one\n', stderr: 'two\n' }
      return { code: 0 }
    })
    const { backend } = harness({}, { run })
    const result = await backend.logs(data.ctx, { tail: 999_999 })
    assert.equal(result.logs, 'one\ntwo\n')
    const logs = run.calls.find(call => call.argv[1] === 'logs')
    assert.ok(logs.argv.includes(String(10_000)))
    assert.equal(result.truncated, undefined)
  })

  it('fails clearly for a missing container', async () => {
    const data = fixture()
    const { backend } = harness({}, { run: fakeRun(() => ({ code: 1, stderr: 'No such object' })) })
    await assert.rejects(backend.logs(data.ctx), { code: CODES.NOT_READY })
  })
})

describe('copyIn / copyOut', () => {
  it('copies through podman cp and rejects escapes', async () => {
    const data = fixture()
    const source = path.join(data.root, 'source.txt')
    writeFileSync(source, 'hello')
    const run = fakeRun(() => ({ code: 0 }))
    const { backend } = harness({}, { run })
    await backend.copyIn(data.ctx, source, 'inbox/source.txt')
    assert.ok(run.calls.some(call => call.argv.join(' ').includes('cp') && call.argv.join(' ').includes('inbox/source.txt')))

    await assert.rejects(backend.copyIn(data.ctx, source, '../../etc/passwd'), { code: CODES.PATH })
    await assert.rejects(backend.copyIn(data.ctx, 'relative.txt', 'x.txt'), { code: CODES.BAD_ARGS })
    await assert.rejects(backend.copyIn(data.ctx, path.join(data.root, 'missing.txt'), 'x.txt'), { code: CODES.BAD_ARGS })
    await assert.rejects(backend.copyOut(data.ctx, '../../outside', path.join(data.root, 'out')), { code: CODES.PATH })
  })
})
