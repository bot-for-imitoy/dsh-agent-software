/**
 * backend.test.mjs — LXC/LXD lifecycle, driver probing, exec, logs, copies and
 * remote capability errors. All commands use fake runners.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import {
  bytesOf, containerName, createLxcBackend, guestPath, requireRoleId, STATE_FILE, tailLines,
} from '../lib/backend.js'
import { lxdMemoryOf, readConfig } from '../lib/config.js'
import { CODES } from '../lib/errors.js'
import { createFixture, fakeHost, fakeRunSync, settings, silentLogger } from './helpers.mjs'

/** Fixtures cleaned at the end. */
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
 * Build a backend harness.
 *
 * @param {any} data fixture
 * @param {object} [options] options
 * @returns {{ backend: any, config: any, host: any }} harness
 */
function harness(data, options = {}) {
  const config = settings(data, options.config)
  const host = options.host ?? fakeHost(options.fake)
  const backend = createLxcBackend({
    getConfig: () => config,
    logger: silentLogger,
    run: host.run,
    runSync: host.sync,
    sleep: async () => {},
    now: () => 1_700_000_000_000,
  })
  return { backend, config, host }
}

describe('config and helpers', () => {
  it('validates settings and converts sizes', () => {
    const config = readConfig({})
    assert.equal(config.driver, 'auto')
    assert.equal(config.memory, '1G')
    assert.equal(config.cpus, 2)
    assert.equal(bytesOf('1G'), 1024 * 1024 * 1024)
    assert.equal(bytesOf('512M'), 512 * 1024 * 1024)
    assert.equal(bytesOf('1GiB'), 1024 * 1024 * 1024)
    assert.equal(bytesOf('512MiB'), 512 * 1024 * 1024)
    assert.equal(bytesOf('1GB'), 1000 * 1000 * 1000)
    assert.equal(lxdMemoryOf('512M'), '512MiB')
    assert.equal(lxdMemoryOf('1G'), '1GiB')
    assert.equal(lxdMemoryOf('10G'), '10GiB')
    assert.equal(lxdMemoryOf('0.5G'), '0.5GiB')
    assert.equal(lxdMemoryOf('512MiB'), '512MiB')
    assert.equal(lxdMemoryOf('1GB'), '1GB')
    assert.throws(() => readConfig({ driver: 'vm' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ connection: 'ssh' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ memory: 'lots' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ disk: '' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ namePrefix: 'bad prefix' }), { code: CODES.BAD_ARGS })
  })

  it('builds names, guest paths and tails', () => {
    assert.equal(containerName({ namePrefix: 'as-lxc-' }, 'role-a'), 'as-lxc-role-a')
    assert.throws(() => requireRoleId('../x'), { code: CODES.BAD_ARGS })
    assert.equal(guestPath('/root', 'notes/a.txt'), '/root/notes/a.txt')
    assert.throws(() => guestPath('/root', '/etc/passwd'), { code: CODES.PATH })
    assert.equal(tailLines('a\nb\nc\n', 2), 'b\nc\n')
  })
})

describe('availability', () => {
  it('detects LXD first in auto mode, then classic', () => {
    const data = fixture()
    const lxd = harness(data)
    assert.equal(lxd.backend.available().available, true)
    assert.match(lxd.backend.available().detail, /LXD/)

    const classicHost = fakeHost({ driver: 'classic' })
    classicHost.sync = fakeRunSync((tool, args) => {
      if (tool === 'lxc' && args[0] === 'list') return { code: 1, stderr: 'not lxd' }
      if (tool === 'lxc-create') return { code: 0, stdout: '5.0.0' }
      return { code: 1 }
    })
    const classic = harness(data, { config: { driver: 'auto' }, host: classicHost })
    const state = classic.backend.available()
    assert.equal(state.available, true)
    assert.match(state.detail, /classic/)
  })

  it('reports unavailable LXD and missing SSH host configuration', () => {
    const data = fixture()
    const unavailable = harness(data, { fake: { unavailable: true } })
    assert.equal(unavailable.backend.available().available, false)
    assert.match(unavailable.backend.available().detail, /LXD|不可用/)

    const ssh = harness(data, { config: { connection: 'ssh', sshHost: 'lxc1' } })
    assert.equal(ssh.backend.available().available, true)
    assert.match(ssh.backend.available().detail, /lxc1/)
    assert.throws(() => readConfig({ connection: 'ssh' }), { code: CODES.BAD_ARGS })
  })
})

describe('LXD lifecycle', () => {
  it('launches with normalized memory, the profile, and no limits.disk', async () => {
    const data = fixture()
    const { backend, host } = harness(data, {
      config: {
        driver: 'lxd',
        image: 'images:alpine/edge',
        profile: 'nonet',
        memory: '512M',
        cpus: 1,
      },
    })
    const result = await backend.provision(data.ctx)
    assert.equal(result.running, true)
    assert.equal(result.changed, true)
    assert.equal(host.state.launched, true)
    const launch = host.calls.find(call => call.argv.includes('launch'))
    assert.ok(launch)
    const line = launch.argv.join(' ')
    assert.match(line, /limits.memory=512MiB/)
    assert.match(line, /limits.cpu=1/)
    assert.match(line, /--profile nonet/)
    assert.equal(line.includes('limits.disk'), false, 'LXD 容器不支持 limits.disk')
    assert.match(result.detail, /512MiB\/1 CPU/)
    assert.match(result.detail, /不做磁盘限额/)
    const state = JSON.parse(readFileSync(path.join(data.ctx.dir, STATE_FILE), 'utf8'))
    assert.equal(state.driver, 'lxd')
    assert.equal(state.name, 'agent-software-lxc-role-a')
    assert.equal(state.memory, '512MiB')
    assert.equal(state.backend, 'lxc')
  })

  it('reuses a running LXD container', async () => {
    const data = fixture()
    const { backend, host } = harness(data, { config: { driver: 'lxd' }, fake: { initialState: 'running' } })
    const result = await backend.provision(data.ctx)
    assert.equal(result.changed, false)
    assert.equal(host.state.launched, false)
  })

  it('starts a stopped LXD container', async () => {
    const data = fixture()
    const { backend, host } = harness(data, { config: { driver: 'lxd' }, fake: { initialState: 'stopped' } })
    const result = await backend.start(data.ctx)
    assert.equal(result.running, true)
    assert.ok(host.calls.some(call => call.argv.includes('start')))
  })
})

describe('LXC-1: real not-found wording', () => {
  it("treats `doesn't exist` from a real lxc-info as \"no container\", not as a failure", async () => {
    // The audit's finding: the backend matched `container not found` (what the
    // fake runner said) but the real tool says `doesn't exist`. The apostrophe
    // is the whole bug — `does not exist` does not match `doesn't exist` — so
    // first provision raised E_LXC and the manager silently fell back to local.
    // These strings are copied verbatim from a real host.
    const realMessages = [
      "lxc-info: 'agent-software-lxc-role-a' doesn't exist",
      'Error: Instance "agent-software-lxc-role-a" does not exist',
      'lxc-info: container agent-software-lxc-role-a not found',
    ]
    for (const stderr of realMessages) {
      const fixture = createFixture();
      try {
        const config = settings(fixture, { driver: 'classic', connection: 'local', sudo: false })
        const backend = createLxcBackend({
          getConfig: () => config,
          logger: silentLogger,
          run: async argv => {
            if (argv[0] === 'lxc-info') return { code: 1, stdout: '', stderr }
            return { code: 0, stdout: '', stderr: '' }
          },
          runSync: () => ({ code: 0, stdout: '', stderr: '' }),
          sleep: async () => {},
          now: () => 1_700_000_000_000,
        })
        const status = await backend.status(fixture.ctx)
        assert.equal(status.ready, false, `should be "not running" for ${JSON.stringify(stderr)}, got ${JSON.stringify(status)}`)
      } finally {
        fixture.cleanup()
      }
    }
  })
})

describe('classic lifecycle', () => {
  it('creates, starts and applies cgroup limits', async () => {
    const data = fixture()
    const { backend, host } = harness(data, { config: { driver: 'classic' }, fake: { driver: 'classic' } })
    const result = await backend.provision(data.ctx)
    assert.equal(result.running, true)
    assert.equal(host.state.created, true)
    const create = host.calls.find(call => call.argv[0] === 'lxc-create')
    assert.ok(create)
    assert.match(create.argv.join(' '), /-d debian -r bookworm -a amd64/)
    assert.equal(host.state.limits.length, 2)
    assert.equal(host.state.limits[0][0], 'memory.max')
    assert.equal(host.state.limits[0][1], String(1024 * 1024 * 1024))
    assert.equal(host.state.limits[1][0], 'cpu.max')
    assert.equal(host.state.limits[1][1], '200000 100000')
  })

  it('keeps classic create/cgroup arguments unchanged with 512M memory', async () => {
    const data = fixture()
    const { backend, host } = harness(data, {
      config: { driver: 'classic', memory: '512M', backingStore: 'lvm' },
      fake: { driver: 'classic' },
    })
    await backend.provision(data.ctx)
    const create = host.calls.find(call => call.argv[0] === 'lxc-create')
    assert.ok(create)
    assert.match(create.argv.join(' '), /-B lvm --fssize 10G/)
    assert.equal(host.state.limits[0][0], 'memory.max')
    assert.equal(host.state.limits[0][1], String(512 * 1024 * 1024))
    assert.equal(host.state.limits[1][1], '200000 100000')
  })

  it('passes an optional backing store and fssize', async () => {
    const data = fixture()
    const { backend, host } = harness(data, {
      config: { driver: 'classic' },
      fake: { driver: 'classic', initialState: 'running' },
    })
    await backend.provision(data.ctx)
    assert.equal(host.state.created, false)
    const second = harness(data, {
      config: { driver: 'classic', backingStore: 'lvm' },
      fake: { driver: 'classic' },
    })
    await second.backend.provision(data.ctx)
    const create = second.host.calls.find(call => call.argv[0] === 'lxc-create')
    assert.ok(create)
    assert.match(create.argv.join(' '), /-B lvm --fssize 10G/)
  })
})

describe('status / stop / destroy', () => {
  it('reports LXD and classic states', async () => {
    const data = fixture()
    const lxd = harness(data, { config: { driver: 'lxd' } })
    assert.equal((await lxd.backend.status(data.ctx)).ready, false)
    lxd.host.state.state = 'running'
    assert.equal((await lxd.backend.status(data.ctx)).ready, true)

    const classic = harness(data, { config: { driver: 'classic' }, fake: { driver: 'classic', initialState: 'stopped' } })
    const state = await classic.backend.status(data.ctx)
    assert.equal(state.ready, false)
    assert.match(state.detail, /stopped/)
  })

  it('stops LXD and classic containers', async () => {
    const data = fixture()
    const lxd = harness(data, { config: { driver: 'lxd' }, fake: { initialState: 'running' } })
    const lxdStop = await lxd.backend.stop(data.ctx)
    assert.equal(lxdStop.running, false)
    assert.equal(lxd.host.state.state, 'stopped')

    const classic = harness(data, { config: { driver: 'classic' }, fake: { driver: 'classic', initialState: 'running' } })
    const stopped = await classic.backend.stop(data.ctx)
    assert.equal(stopped.running, false)
    assert.equal(classic.host.state.state, 'stopped')
  })

  it('destroys LXD and classic containers and removes state', async () => {
    const data = fixture()
    const lxd = harness(data, { config: { driver: 'lxd' }, fake: { initialState: 'running' } })
    await lxd.backend.destroy(data.ctx)
    assert.equal(lxd.host.state.destroyed, true)
    assert.equal(existsSync(path.join(data.ctx.dir, STATE_FILE)), false)

    const classic = harness(data, { config: { driver: 'classic' }, fake: { driver: 'classic', initialState: 'running' } })
    await classic.backend.destroy(data.ctx)
    assert.equal(classic.host.state.destroyed, true)
  })
})

describe('exec', () => {
  it('runs LXD and classic commands in the workdir', async () => {
    const data = fixture()
    const lxd = harness(data, { config: { driver: 'lxd' }, fake: { initialState: 'running', execOut: 'lxd out\n', exitCode: 4 } })
    const lxdResult = await lxd.backend.exec(data.ctx, 'printf out')
    assert.equal(lxdResult.code, 4)
    assert.equal(lxdResult.stdout, 'lxd out\n')
    assert.equal(lxd.host.state.execCommand, 'cd /root && printf out')

    const classic = harness(data, { config: { driver: 'classic' }, fake: { driver: 'classic', initialState: 'running', execOut: 'classic out\n' } })
    const classicResult = await classic.backend.exec(data.ctx, 'uname -a')
    assert.equal(classicResult.stdout, 'classic out\n')
    assert.equal(classic.host.state.execCommand, 'cd /root && uname -a')
  })

  it('maps a timeout, autostarts, and rejects an empty command', async () => {
    const data = fixture()
    const timeoutHost = fakeHost({ initialState: 'running' })
    const originalRun = timeoutHost.run
    timeoutHost.run = async (argv, options) => (argv.includes('exec')
      ? { code: 124, timedOut: true, stdout: '', stderr: '' }
      : originalRun(argv, options))
    const timeout = harness(data, { config: { driver: 'lxd' }, host: timeoutHost })
    const result = await timeout.backend.exec(data.ctx, 'sleep 9', { timeoutMs: 50 })
    assert.equal(result.code, 124)
    assert.equal(result.timedOut, true)

    const stopped = harness(data, { config: { driver: 'lxd' }, fake: { initialState: 'stopped' } })
    const started = await stopped.backend.exec(data.ctx, 'ls')
    assert.equal(started.code, 0)
    assert.ok(stopped.host.calls.some(call => call.argv.includes('start')))

    const disabled = harness(data, { config: { driver: 'lxd', autoStart: false }, fake: { initialState: 'stopped' } })
    await assert.rejects(disabled.backend.exec(data.ctx, 'ls'), { code: CODES.NOT_READY })
    await assert.rejects(disabled.backend.exec(data.ctx, '  '), { code: CODES.BAD_ARGS })
  })
})

describe('logs', () => {
  it('reads LXD show-log and classic local/remote logs', async () => {
    const data = fixture()
    const lxd = harness(data, { config: { driver: 'lxd' }, fake: { initialState: 'running' } })
    assert.equal((await lxd.backend.logs(data.ctx)).logs, 'serial log one\nserial log two\n')

    const classic = harness(data, { config: { driver: 'classic' }, fake: { driver: 'classic', initialState: 'running' } })
    mkdirSync(classic.config.logDir, { recursive: true })
    writeFileSync(path.join(classic.config.logDir, 'agent-software-lxc-role-a.log'), 'one\ntwo\n')
    assert.equal((await classic.backend.logs(data.ctx, { tail: 1 })).logs, 'two\n')

    const remote = harness(data, { config: { driver: 'classic', connection: 'ssh', sshHost: 'lxc1' }, fake: { driver: 'classic', initialState: 'running' } })
    assert.equal((await remote.backend.logs(data.ctx)).logs, 'remote log\n')
  })
})

describe('copyIn / copyOut', () => {
  it('uses lxc file push/pull for LXD', async () => {
    const data = fixture()
    const lxd = harness(data, { config: { driver: 'lxd' }, fake: { initialState: 'running' } })
    const source = path.join(data.root, 'source.txt')
    writeFileSync(source, 'hello')
    await lxd.backend.copyIn(data.ctx, source, 'notes/source.txt')
    assert.equal(lxd.host.state.files.get('agent-software-lxc-role-a/root/notes/source.txt'), source)
    await lxd.backend.copyOut(data.ctx, 'notes/source.txt', path.join(data.root, 'out.txt'))
    await assert.rejects(lxd.backend.copyIn(data.ctx, source, '../../etc/passwd'), { code: CODES.PATH })
  })

  it('copies through a local classic rootfs and rejects remote classic copy', async () => {
    const data = fixture()
    const classic = harness(data, { config: { driver: 'classic' }, fake: { driver: 'classic', initialState: 'running' } })
    const rootfs = path.join(classic.config.lxcRoot, 'agent-software-lxc-role-a', 'rootfs')
    mkdirSync(rootfs, { recursive: true })
    const source = path.join(data.root, 'source.txt')
    writeFileSync(source, 'hello')
    await classic.backend.copyIn(data.ctx, source, 'notes/source.txt')
    assert.equal(readFileSync(path.join(rootfs, 'root/notes/source.txt'), 'utf8'), 'hello')
    writeFileSync(path.join(rootfs, 'root/notes/inbox.txt'), 'inbox')
    await classic.backend.copyOut(data.ctx, 'notes/inbox.txt', path.join(data.root, 'inbox.txt'))
    assert.equal(readFileSync(path.join(data.root, 'inbox.txt'), 'utf8'), 'inbox')

    const remote = harness(data, { config: { driver: 'classic', connection: 'ssh', sshHost: 'lxc1' }, fake: { driver: 'classic', initialState: 'running' } })
    await assert.rejects(remote.backend.copyIn(data.ctx, source, 'x.txt'), { code: CODES.UNSUPPORTED })
  })
})
