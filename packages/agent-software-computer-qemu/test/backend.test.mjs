/**
 * backend.test.mjs — QEMU/libvirt lifecycle, guest-agent exec, console logs,
 * copies, baseVolume mode and remote capability errors. No libvirt/QEMU is
 * required: every command goes through fake runners.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import {
  createQemuBackend, domainName, domainXml, guestPath, requireRoleId, sshTarget, STATE_FILE, tailLines, xmlEscape,
} from '../lib/backend.js'
import { readConfig } from '../lib/config.js'
import { CODES } from '../lib/errors.js'
import { createFixture, fakeHost, fakeRun, fakeRunSync, settings, silentLogger } from './helpers.mjs'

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
  const runSync = options.runSync ?? fakeRunSync(() => ({ code: 0, stdout: 'Virsh command line tool of libvirt 10.0.0\n' }))
  const backend = createQemuBackend({
    getConfig: () => config,
    logger: silentLogger,
    run: host.run,
    runSync,
    sleep: async () => {},
    now: () => 1_700_000_000_000,
  })
  return { backend, config, host }
}

describe('config and names', () => {
  it('validates defaults, paths and remote settings', () => {
    const config = readConfig({})
    assert.equal(config.enabled, true)
    assert.equal(config.connection, 'local')
    assert.equal(config.domainPrefix, 'agent-software-qemu-')
    assert.equal(config.memory, '2048')
    assert.equal(config.cpus, 2)

    const ref = value => ({ get: () => value })
    assert.equal(readConfig({ memory: ref('4096'), connection: ref('ssh'), sshHost: ref('kvm1') }).sshHost, 'kvm1')
    assert.throws(() => readConfig({ connection: 'ssh' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ memory: '2g' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ disk: '20' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ baseVolume: 'base' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ dataDir: 'relative' }), { code: CODES.BAD_ARGS })
    assert.throws(() => readConfig({ domainPrefix: 'bad prefix' }), { code: CODES.BAD_ARGS })
  })

  it('builds domain names, guest paths and XML', () => {
    assert.equal(domainName({ domainPrefix: 'as-qemu-' }, 'role-a'), 'as-qemu-role-a')
    assert.throws(() => requireRoleId('../x'), { code: CODES.BAD_ARGS })
    assert.equal(guestPath('/root', 'notes/a.txt'), '/root/notes/a.txt')
    assert.throws(() => guestPath('/root', '../../etc/passwd'), { code: CODES.PATH })
    assert.equal(sshTarget({ sshHost: 'kvm1', sshUser: 'agent' }), 'agent@kvm1')
    assert.equal(sshTarget({ sshHost: 'agent@kvm1', sshUser: 'other' }), 'agent@kvm1')
    assert.equal(xmlEscape('a<b&"c"'), 'a&lt;b&amp;&quot;c&quot;')
    assert.equal(tailLines('1\n2\n3\n', 2), '2\n3\n')

    const xml = domainXml({
      domainType: 'kvm', memory: '2048', cpus: 2, network: 'default', guestAgent: true,
    }, 'as-qemu-role-a', '/images/a.qcow2', '/images/a.log')
    assert.match(xml, /<memory unit='MiB'>2048<\/memory>/)
    assert.match(xml, /<vcpu>2<\/vcpu>/)
    assert.match(xml, /source file='\/images\/a.qcow2'/)
    assert.match(xml, /source network='default'/)
    assert.match(xml, /org.qemu.guest_agent.0/)
  })
})

describe('availability', () => {
  it('reports local libvirt and caches the probe', () => {
    let calls = 0
    const runSync = fakeRunSync(() => {
      calls += 1
      return { code: 0, stdout: 'Virsh command line tool of libvirt 10.0.0\n' }
    })
    const data = fixture()
    const { backend } = harness(data, { config: { probeCacheMs: 60_000 }, runSync })
    const first = backend.available()
    assert.equal(first.available, true)
    assert.match(first.detail, /10\.0\.0/)
    backend.available()
    assert.equal(calls, 1)
  })

  it('reports disabled QEMU and refuses explicit operations', async () => {
    const data = fixture()
    const { backend } = harness(data, { config: { enabled: false } })
    const state = backend.available()
    assert.equal(state.available, false)
    assert.match(state.detail, /未启用/)
    await assert.rejects(backend.provision(data.ctx), { code: CODES.QEMU })
  })

  it('reports missing binaries, failed connections and remote hints', () => {
    const data = fixture()
    const missing = harness(data, {
      runSync: fakeRunSync(() => ({ code: null, error: Object.assign(new Error('spawn virsh ENOENT'), { code: 'ENOENT' }) })),
    })
    assert.equal(missing.backend.available().available, false)
    assert.match(missing.backend.available().detail, /找不到 virsh/)

    const dead = harness(data, { runSync: fakeRunSync(() => ({ code: 1, stderr: 'Failed to connect socket' })) })
    assert.equal(dead.backend.available().available, false)
    assert.match(dead.backend.available().detail, /libvirt.*不可用/)

    const remote = harness(data, { config: { connection: 'libvirt', libvirtUri: 'qemu+ssh://kvm/system' } })
    assert.match(remote.backend.available().detail, /sshHost/)
  })

  it('probes through SSH and includes the host in detail', () => {
    const data = fixture()
    let seen
    const runSync = fakeRunSync(argv => {
      seen = argv
      return { code: 0, stdout: 'Virsh command line tool of libvirt 10.0.0\n' }
    })
    const { backend } = harness(data, { config: { connection: 'ssh', sshHost: 'kvm1' }, runSync })
    const state = backend.available()
    assert.equal(state.available, true)
    assert.match(state.detail, /kvm1/)
    assert.equal(seen[0], 'ssh')
    assert.ok(seen.includes('kvm1'))
  })
})

describe('QEMU-1: locale independence', () => {
  it('forces LC_ALL=C on every virsh call so messages stay English', async () => {
    // The operator's shell here is Chinese; without LC_ALL the remote/local
    // `virsh` localizes its errors and the English regexes below miss.
    const data = createFixture()
    fixtures.push(data)
    // `fakeRun` calls the handler as `(tool, args, argv, options)`.
    const run = fakeRun(tool => {
      if (tool === 'virsh') return { code: 1, stdout: '', stderr: 'failed to get domain' }
      return { code: 0, stdout: '', stderr: '' }
    })
    // `harness` wants `{ run, calls }`; `fakeRun()` already returns the run fn
    // with a `calls` array attached, so wrap it under `run`.
    const { backend } = harness(data, { host: { run, calls: run.calls } })
    await backend.status(data.ctx).catch(() => {})
    const virshCall = run.calls.find(call => path.basename(call.argv[0] ?? '') === 'virsh')
    assert.notEqual(virshCall, undefined, 'status() must have called virsh')
    assert.equal(virshCall.options.env.LC_ALL, 'C')
    assert.equal(virshCall.options.env.LANG, 'C')
  })

  it('reports a missing domain as "not running" for Chinese virsh text too', async () => {
    // The audit measured this exact string on the host:
    //   virsh domstate -> 错误：无法获得域 …
    // LC_ALL=C prevents it, but the libvirt path can run `virsh` on a remote
    // host with its own locale, so the parser keeps a Chinese fallback.
    const chineseMessages = [
      '错误：无法获得域 agent-software-qemu-role-a',
      '错误：找不到域 agent-software-qemu-role-a',
      '错误：没有匹配的域 agent-software-qemu-role-a',
    ]
    for (const stderr of chineseMessages) {
      const data = createFixture()
      fixtures.push(data)
      const run = fakeRun(tool => {
        if (tool === 'virsh') return { code: 1, stdout: '', stderr }
        return { code: 0, stdout: '', stderr: '' }
      })
      const { backend } = harness(data, { host: { run, calls: run.calls } })
      const status = await backend.status(data.ctx)
      assert.equal(status.ready, false, `expected "not running" for ${JSON.stringify(stderr)}, got ${JSON.stringify(status)}`)
    }
  })

  it('still treats an unrecognized virsh failure as an error, not as "absent"', async () => {
    // The fallback must not swallow genuine failures.
    const data = createFixture()
    fixtures.push(data)
    const run = fakeRun(tool => {
      if (tool === 'virsh') return { code: 1, stdout: '', stderr: 'error: Failed to connect socket to /run/libvirt/libvirt-sock' }
      return { code: 0, stdout: '', stderr: '' }
    })
    const { backend } = harness(data, { host: { run, calls: run.calls } })
    await assert.rejects(() => backend.status(data.ctx), error => {
      assert.equal(error.code, CODES.QEMU)
      return true
    })
  })
})

describe('provision and start', () => {
  it('creates an overlay disk, defines and starts a domain', async () => {
    const data = fixture()
    const { backend, host } = harness(data)
    const result = await backend.provision(data.ctx)
    assert.equal(result.running, true)
    assert.equal(result.changed, true)
    assert.match(result.detail, /QEMU 域 agent-software-qemu-role-a/)
    assert.equal(host.state.diskCreated, true)
    assert.equal(host.state.defined, true)
    assert.match(host.state.xml, /<memory unit='MiB'>2048<\/memory>/)
    assert.match(host.state.xml, /agent-software-qemu-role-a/)
    assert.equal(host.state.started, true)

    const created = host.calls.find(call => call.argv[0] === 'qemu-img')
    assert.ok(created)
    assert.ok(created.argv.includes('-b'))
    assert.ok(created.argv.includes(data.image))
    assert.ok(created.argv.includes('20G'))

    const state = JSON.parse(readFileSync(path.join(data.ctx.dir, STATE_FILE), 'utf8'))
    assert.equal(state.domain, 'agent-software-qemu-role-a')
    assert.equal(state.diskPath, `${data.dataDir}/role-a.qcow2`)
    assert.equal(state.backend, 'qemu')
  })

  it('reuses a running domain without redefining it', async () => {
    const data = fixture()
    const { backend, host } = harness(data, { fake: { initialState: 'running' } })
    const result = await backend.provision(data.ctx)
    assert.equal(result.changed, false)
    assert.equal(host.state.defined, false)
    assert.equal(host.state.diskCreated, false)
    assert.equal(host.state.started, false)
  })

  it('resumes a paused domain', async () => {
    const data = fixture()
    const { backend, host } = harness(data, { fake: { initialState: 'paused' } })
    const result = await backend.provision(data.ctx)
    assert.equal(result.running, true)
    assert.ok(host.calls.some(call => call.argv.includes('resume')))
  })

  it('clones a libvirt volume when baseVolume is configured', async () => {
    const data = fixture()
    const { backend, host } = harness(data, { config: { image: '', baseVolume: 'base', pool: 'default' } })
    const result = await backend.provision(data.ctx)
    assert.equal(result.running, true)
    assert.equal(host.state.volumeCloned, true)
    assert.match(host.state.xml, /\/var\/lib\/libvirt\/images\/role-a\.qcow2/)
    const state = JSON.parse(readFileSync(path.join(data.ctx.dir, STATE_FILE), 'utf8'))
    assert.equal(state.volumeName, 'role-a.qcow2')
    assert.equal(state.pool, 'default')
  })

  it('fails clearly for a missing image, existing disk and remote libvirt file mode', async () => {
    const data = fixture()
    const missing = harness(data, { config: { image: path.join(data.root, 'missing.qcow2') } })
    await assert.rejects(missing.backend.provision(data.ctx), { code: CODES.IMAGE })

    writeFileSync(`${data.dataDir}/role-a.qcow2`, 'existing')
    const existing = harness(data)
    await assert.rejects(existing.backend.provision(data.ctx), error => {
      assert.equal(error.code, CODES.IMAGE)
      assert.match(error.message, /已存在/)
      return true
    })

    const remote = harness(data, { config: { connection: 'libvirt', libvirtUri: 'qemu:///system', image: '/images/base.qcow2' } })
    await assert.rejects(remote.backend.provision(data.ctx), { code: CODES.REMOTE_FILE })
  })

  it('reports a not-ready guest agent without failing the provision', async () => {
    const data = fixture()
    const { backend } = harness(data, { fake: { agentReady: false }, config: { bootTimeoutMs: 100 } })
    const result = await backend.provision(data.ctx)
    assert.equal(result.running, true)
    assert.match(result.detail, /guest agent 未就绪/)
  })
})

describe('status / stop / destroy', () => {
  it('reports absent, stopped and running states', async () => {
    const data = fixture()
    const { backend, host } = harness(data)
    assert.equal((await backend.status(data.ctx)).ready, false)
    host.state.domain = 'shut off'
    const stopped = await backend.status(data.ctx)
    assert.equal(stopped.ready, false)
    assert.match(stopped.detail, /shut off/)
    host.state.domain = 'running'
    assert.equal((await backend.status(data.ctx)).ready, true)
  })

  it('stops gracefully and is idempotent', async () => {
    const data = fixture()
    const { backend, host } = harness(data, { fake: { initialState: 'running' } })
    const stopped = await backend.stop(data.ctx)
    assert.equal(stopped.running, false)
    assert.equal(stopped.changed, true)
    assert.ok(host.calls.some(call => call.argv.includes('shutdown')))
    const again = await backend.stop(data.ctx)
    assert.equal(again.changed, false)
  })

  it('destroys the domain, disk and state', async () => {
    const data = fixture()
    const { backend, host } = harness(data)
    await backend.provision(data.ctx)
    const diskPath = path.join(data.dataDir, 'role-a.qcow2')
    writeFileSync(diskPath, 'disk')
    await backend.destroy(data.ctx)
    assert.ok(host.calls.some(call => call.argv.includes('undefine')))
    assert.equal(existsSync(diskPath), false)
    assert.equal(existsSync(path.join(data.ctx.dir, STATE_FILE)), false)
  })
})

describe('exec', () => {
  it('runs a command through the guest agent in the configured workdir', async () => {
    const data = fixture()
    const { backend, host } = harness(data, { fake: { initialState: 'running', execOut: 'hello\n', exitCode: 0 } })
    const result = await backend.exec(data.ctx, 'printf hello')
    assert.equal(result.code, 0)
    assert.equal(result.stdout, 'hello\n')
    assert.equal(host.state.execCommand, 'cd /root && printf hello')
  })

  it('maps a guest exit code and truncates streams', async () => {
    const data = fixture()
    const { backend } = harness(data, { fake: { initialState: 'running', execOut: 'x'.repeat(100), exitCode: 7 } })
    const result = await backend.exec(data.ctx, 'false', { maxBytes: 10 })
    assert.equal(result.code, 7)
    assert.equal(result.stdout.length, 10)
    assert.equal(result.truncated, true)
  })

  it('returns 124 when the guest process outlives the call', async () => {
    const data = fixture()
    const { backend } = harness(data, { fake: { initialState: 'running', hangExec: true } })
    const result = await backend.exec(data.ctx, 'sleep 9', { timeoutMs: 60 })
    assert.equal(result.code, 124)
    assert.equal(result.timedOut, true)
  })

  it('rejects empty commands and a disabled guest agent', async () => {
    const data = fixture()
    const { backend } = harness(data, { fake: { initialState: 'running' } })
    await assert.rejects(backend.exec(data.ctx, '  '), { code: CODES.BAD_ARGS })
    const disabled = harness(data, { config: { guestAgent: false }, fake: { initialState: 'running' } })
    await assert.rejects(disabled.backend.exec(data.ctx, 'ls'), { code: CODES.AGENT })
  })
})

describe('logs', () => {
  it('reads the local console log and applies the tail', async () => {
    const data = fixture()
    const { backend } = harness(data, { fake: { initialState: 'running' } })
    writeFileSync(`${data.dataDir}/role-a.console.log`, 'one\ntwo\nthree\n')
    const result = await backend.logs(data.ctx, { tail: 2 })
    assert.equal(result.logs, 'two\nthree\n')
  })

  it('reads a remote console log over SSH and rejects libvirt-only file access', async () => {
    const data = fixture()
    const ssh = harness(data, { config: { connection: 'ssh', sshHost: 'kvm1' }, fake: { initialState: 'running', consoleLog: 'remote line\n' } })
    const result = await ssh.backend.logs(data.ctx, { tail: 5 })
    assert.equal(result.logs, 'remote line\n')

    const libvirt = harness(data, { config: { connection: 'libvirt', libvirtUri: 'qemu:///system', image: '/images/base.qcow2' } })
    await assert.rejects(libvirt.backend.logs(data.ctx), { code: CODES.REMOTE_FILE })
  })
})

describe('copyIn / copyOut', () => {
  it('copies through guest-file-* and rejects path escapes', async () => {
    const data = fixture()
    const { backend, host } = harness(data, { fake: { initialState: 'running' } })
    const source = path.join(data.root, 'source.txt')
    writeFileSync(source, 'hello')
    await backend.copyIn(data.ctx, source, 'notes/source.txt')
    assert.equal(host.state.files.get('/root/notes/source.txt').toString(), 'hello')

    const target = path.join(data.root, 'out.txt')
    await backend.copyOut(data.ctx, 'notes/source.txt', target)
    assert.equal(readFileSync(target, 'utf8'), 'hello')

    await assert.rejects(backend.copyIn(data.ctx, source, '../../etc/passwd'), { code: CODES.PATH })
    await assert.rejects(backend.copyIn(data.ctx, 'relative.txt', 'x'), { code: CODES.BAD_ARGS })
  })
})
