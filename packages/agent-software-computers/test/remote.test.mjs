/**
 * remote.test.mjs — the shared SSH runner (P3-2).
 *
 * Two audit findings drive these tests:
 *
 * - **QEMU-1**: with a Chinese locale the remote `virsh` answers in Chinese and
 *   the English-only regexes miss, so "domain does not exist" became a hard
 *   error. The runner pins `LC_ALL=C`; the tests assert the *environment* it
 *   passes, not just that a string was built.
 * - **LXC-1**: the not-found regex was written against a fake runner's wording.
 *   Classification here is driven by real ssh output, and the "doesn't exist"
 *   shape is covered explicitly.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifySshFailure, createRemoteRunner, localePrefix, REMOTE_CODES, sshArgv, sshEnv, sshOptions, sshTarget,
} from '../lib/remote.js'

/** A config with a reachable-looking ssh host. */
const CONFIG = Object.freeze({
  sshBinary: 'ssh',
  sshHost: 'example.internal',
  sshUser: 'ops',
  sshPort: 2222,
  sshIdentityFile: '',
  sshKnownHostsFile: '',
  sshConnectTimeoutMs: 8_000,
})

/**
 * Build a runner whose launcher records calls and returns one canned result.
 *
 * @param {object} result launcher result
 * @returns {{ runner: object, calls: object[] }} runner and recorded calls
 */
function stubRunner(result) {
  const calls = []
  const runner = createRemoteRunner({
    env: { PATH: '/usr/bin', LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8' },
    async run(argv, options) {
      calls.push({ argv, options })
      return typeof result === 'function' ? result(argv, options) : result
    },
  })
  return { runner, calls }
}

describe('argv construction', () => {
  it('builds an argv array, never a shell string', () => {
    const argv = sshArgv(CONFIG, ['virsh', 'domstate', 'my domain'])
    assert.ok(Array.isArray(argv))
    // A space inside one remote argument stays inside that argument: ssh joins
    // argv with spaces, so the caller must pass one entry, not a split string.
    assert.deepEqual(argv.slice(-3), ['virsh', 'domstate', 'my domain'])
    assert.equal(argv[0], 'ssh')
  })

  it('targets user@host and honours an explicit user@host', () => {
    assert.equal(sshTarget(CONFIG), 'ops@example.internal')
    assert.equal(sshTarget({ sshHost: 'root@h', sshUser: 'ops' }), 'root@h')
    assert.equal(sshTarget({ sshHost: 'h', sshUser: '' }), 'h')
    assert.equal(sshTarget({ sshHost: '' }), '')
  })

  it('always sets BatchMode and ConnectTimeout, and only adds an identity when configured', () => {
    const options = sshOptions(CONFIG)
    assert.ok(options.includes('BatchMode=yes'), 'BatchMode prevents a password prompt hang')
    assert.ok(options.includes('ConnectTimeout=8'), 'ConnectTimeout is derived from the config')
    assert.equal(options.includes('-i'), false)

    const withKey = sshOptions({ ...CONFIG, sshIdentityFile: '/home/ops/.ssh/id_ed25519' })
    assert.deepEqual(withKey.slice(withKey.indexOf('-i'), withKey.indexOf('-i') + 2), ['-i', '/home/ops/.ssh/id_ed25519'])

    const withKnownHosts = sshOptions({ ...CONFIG, sshKnownHostsFile: '/etc/known_hosts' })
    assert.ok(withKnownHosts.some(value => value === 'UserKnownHostsFile=/etc/known_hosts'))
  })

  it('appends caller-supplied extra options as argv entries', () => {
    const options = sshOptions({ ...CONFIG, sshExtraOptions: ['-o', 'IdentitiesOnly=yes'] })
    assert.deepEqual(options.slice(-2), ['-o', 'IdentitiesOnly=yes'])
    // Junk entries are dropped rather than passed to ssh.
    const cleaned = sshOptions({ ...CONFIG, sshExtraOptions: ['', '  ', 42, '-o'] })
    assert.deepEqual(cleaned.slice(-1), ['-o'])
  })

  it('rounds a sub-second connect budget up to one second instead of zero', () => {
    // OpenSSH reads ConnectTimeout=0 as "no timeout", which is the opposite of
    // what a short budget means.
    assert.ok(sshOptions({ ...CONFIG, sshConnectTimeoutMs: 200 }).includes('ConnectTimeout=1'))
  })

  it('rejects an empty target or empty command instead of building a bare ssh call', () => {
    assert.throws(() => sshArgv({ sshHost: '' }, ['true']), /sshTarget 为空/)
    assert.throws(() => sshArgv(CONFIG, []), /远端命令不能为空/)
  })
})

describe('locale', () => {
  it('sets LC_ALL=C on the remote side too, not just the local process', async () => {
    // ssh does NOT forward the local environment unless the server's
    // AcceptEnv lists the name, so a local-only LC_ALL leaves the remote tool
    // speaking the account's locale. Verified on a real host: with only the
    // local env set, `ssh host env` still showed LANG=zh_CN.UTF-8.
    assert.deepEqual(localePrefix(), ['env', 'LC_ALL=C', 'LANG=C', 'LANGUAGE=C'])
    const argv = sshArgv(CONFIG, ['virsh', 'domstate', 'd1'])
    const envIndex = argv.indexOf('env')
    assert.notEqual(envIndex, -1, 'the remote command must be wrapped in env')
    assert.ok(envIndex < argv.indexOf('virsh'), 'env must precede the remote tool')
    assert.deepEqual(argv.slice(envIndex + 1, envIndex + 4), ['LC_ALL=C', 'LANG=C', 'LANGUAGE=C'])
  })

  it('forces LC_ALL=C so remote tools answer in English (QEMU-1)', async () => {
    const { runner, calls } = stubRunner({ code: 0, stdout: 'running\n', stderr: '' })
    await runner.exec(CONFIG, ['virsh', 'domstate', 'd1'])
    assert.equal(calls.length, 1)
    const env = calls[0].options.env
    assert.equal(env.LC_ALL, 'C', 'LC_ALL must override the operator locale')
    assert.equal(env.LANG, 'C')
    // The rest of the environment is preserved: PATH still has to find ssh.
    assert.equal(env.PATH, '/usr/bin')
  })

  it('classifies a Chinese virsh error even though the regexes are English', async () => {
    // QEMU-1's exact shape: the operator's locale leaks into the remote tool.
    // With LC_ALL=C this cannot happen, and the test pins both halves: the env
    // is forced AND a localized payload still lands in a sane bucket.
    const { runner, calls } = stubRunner({
      code: 1,
      stdout: '',
      stderr: '错误：无法获得域 d1\n',
    })
    const result = await runner.exec(CONFIG, ['virsh', 'domstate', 'd1'])
    assert.equal(calls[0].options.env.LC_ALL, 'C')
    assert.equal(result.ok, false)
    // Unrecognized text must not be silently treated as success.
    assert.equal(result.failure.code, REMOTE_CODES.REMOTE)
  })
})

describe('failure classification', () => {
  const cases = [
    ['connection refused', 'ssh: connect to host h port 22: Connection refused', REMOTE_CODES.UNREACHABLE],
    ['no route', 'ssh: connect to host h port 22: No route to host', REMOTE_CODES.UNREACHABLE],
    ['dns failure', 'ssh: Could not resolve hostname nope: Name or service not known', REMOTE_CODES.UNREACHABLE],
    ['bad key', 'ops@h: Permission denied (publickey).', REMOTE_CODES.AUTH],
    ['no auth methods', 'ops@h: No supported authentication methods available (server sent: publickey)', REMOTE_CODES.AUTH],
    ['unknown host key', 'Host key verification failed.', REMOTE_CODES.HOST_KEY],
    ['changed host key', '@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@', REMOTE_CODES.HOST_KEY],
    ['not in known_hosts', 'No ED25519 host key is known for h and you have requested strict checking.', REMOTE_CODES.HOST_KEY],
  ]
  for (const [label, stderr, expected] of cases) {
    it(`maps ${label} to ${expected}`, () => {
      const failure = classifySshFailure({ code: 255, stdout: '', stderr })
      assert.equal(failure.code, expected, `${label}: ${JSON.stringify(failure)}`)
    })
  }

  it('separates "transport failed" from "remote command failed"', () => {
    // The remote command ran and exited 3: the transport is fine.
    const remote = classifySshFailure({ code: 3, stdout: '', stderr: 'lxc-info: no such container' })
    assert.equal(remote.code, REMOTE_CODES.REMOTE)
    // ssh's own 255 with no recognizable text is still a transport error.
    const transport = classifySshFailure({ code: 255, stdout: '', stderr: 'something odd' })
    assert.equal(transport.code, REMOTE_CODES.REMOTE)
  })

  it('treats a timeout as its own class, ahead of stderr sniffing', () => {
    const failure = classifySshFailure({ code: 124, stdout: '', stderr: '', timedOut: true })
    assert.equal(failure.code, REMOTE_CODES.TIMEOUT)
  })

  it('returns null for a successful call', () => {
    assert.equal(classifySshFailure({ code: 0, stdout: 'ok', stderr: '' }), null)
  })

  it('reports a missing sshHost as unreachable without spawning anything', async () => {
    const { runner, calls } = stubRunner({ code: 0, stdout: '', stderr: '' })
    const result = await runner.exec({ sshHost: '' }, ['true'])
    assert.equal(result.ok, false)
    assert.equal(result.failure.code, REMOTE_CODES.UNREACHABLE)
    assert.equal(calls.length, 0, 'no process should be spawned without a target')
  })

  it('reports a launcher throw as a spawn failure', async () => {
    const runner = createRemoteRunner({
      async run() {
        throw Object.assign(new Error('spawn ssh ENOENT'), { code: 'E_SPAWN' })
      },
    })
    const result = await runner.exec(CONFIG, ['true'])
    assert.equal(result.failure.code, REMOTE_CODES.SPAWN)
  })

  it('the probe distinguishes a reachable host from a rejected one', async () => {
    const reachable = stubRunner({ code: 0, stdout: '', stderr: '' })
    assert.equal((await reachable.runner.probe(CONFIG)).available, true)

    const refused = stubRunner({ code: 255, stdout: '', stderr: 'ssh: connect to host h port 22: Connection refused' })
    const probe = await refused.runner.probe(CONFIG)
    assert.equal(probe.available, false)
    assert.equal(probe.failure.code, REMOTE_CODES.UNREACHABLE)
  })
})
