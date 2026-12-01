/**
 * p3-ssh.test.mjs — real-ssh checks for the shared runner (P3-2).
 *
 * Fake runners cannot prove any of this: the audit's LXC-1 finding was exactly
 * a fake that spoke different words than the real tool. These tests drive the
 * system `ssh` against `localhost` and skip cleanly when that is not possible,
 * so a machine without a working local sshd reports "skipped" rather than a
 * green test that proves nothing.
 *
 * Recorded on the development host (2026-12-01):
 *   reachable  -> env showed LC_ALL=C LANG=C LANGUAGE=C
 *   refused    -> E_SSH_UNREACHABLE
 *   bad key    -> E_SSH_AUTH
 *   bad host   -> E_SSH_UNREACHABLE
 *   blackhole  -> E_SSH_UNREACHABLE after ~2.0s (ConnectTimeout=1.5s honoured)
 *
 * @module dsh-agent-software/integration/p3-ssh
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')

/**
 * Import the shared runner.
 *
 * @returns {Promise<any>} module
 */
function loadRemote() {
  return import(pathToFileURL(path.join(repo, 'packages', 'agent-software-computers', 'lib', 'remote.js')).href)
}

/**
 * A process launcher with a timeout, mirroring what the backends pass in.
 *
 * @param {string[]} argv argv
 * @param {object} options options
 * @returns {Promise<object>} result
 */
function run(argv, options = {}) {
  return new Promise(resolve => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], env: options.env })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, options.timeoutMs ?? 10_000)
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ code: timedOut ? 124 : code, stdout, stderr, ...(timedOut ? { timedOut: true } : {}) })
    })
  })
}

/**
 * Whether a password-less `ssh localhost true` works right now.
 *
 * @returns {boolean} usable
 */
function localSshUsable() {
  try {
    execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', 'localhost', 'true'], {
      stdio: 'ignore',
      timeout: 8_000,
    })
    return true
  } catch {
    return false
  }
}

const USER = process.env.USER ?? process.env.LOGNAME ?? ''
const BASE = Object.freeze({
  sshBinary: 'ssh',
  sshHost: 'localhost',
  sshUser: USER,
  sshPort: 22,
  sshIdentityFile: '',
  sshKnownHostsFile: '',
  sshConnectTimeoutMs: 5_000,
})

test('P3-2: a real ssh call carries LC_ALL=C on the remote side', async t => {
  if (!localSshUsable()) return t.skip('本机 ssh localhost 不可用（无可用密钥或 sshd 未运行）')
  const { createRemoteRunner } = await loadRemote()
  // Start with a Chinese locale to prove the runner overrides it rather than
  // inheriting it.
  const runner = createRemoteRunner({ run, env: { ...process.env, LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8' } })
  const result = await runner.exec(BASE, ['env'], { timeoutMs: 15_000 })
  assert.equal(result.ok, true, JSON.stringify(result.failure))
  const lines = result.stdout.split('\n').filter(line => /^(LC_ALL|LANG|LANGUAGE)=/.test(line))
  assert.deepEqual(lines.sort(), ['LANG=C', 'LANGUAGE=C', 'LC_ALL=C'], `remote env was ${JSON.stringify(lines)}`)
})

test('P3-2: a real refused port is classified unreachable', async t => {
  if (!localSshUsable()) return t.skip('本机 ssh localhost 不可用')
  const { createRemoteRunner, REMOTE_CODES } = await loadRemote()
  const runner = createRemoteRunner({ run, env: process.env })
  const result = await runner.exec({ ...BASE, sshPort: 1 }, ['true'], { timeoutMs: 10_000 })
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, REMOTE_CODES.UNREACHABLE, JSON.stringify(result.failure))
})

test('P3-2: a real unauthorized key is classified as an auth failure', async t => {
  if (!localSshUsable()) return t.skip('本机 ssh localhost 不可用')
  const { createRemoteRunner, REMOTE_CODES } = await loadRemote()
  // A key that exists but is not in authorized_keys. A *missing* key file is
  // not a test of auth: ssh only warns and falls back to the default identity,
  // which then succeeds (observed while writing this test).
  //
  // `IdentitiesOnly=yes` keeps ssh from offering agent identities too. On this
  // host there is no ssh-agent running, so the assertion holds with or without
  // it — it is passed to keep the test meaningful on a host that does run one,
  // not because it changes the outcome here.
  const keyPath = path.join(tmpdir(), `p3-unauthorized-${process.pid}`)
  try {
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', keyPath, '-q'], { stdio: 'ignore' })
  } catch {
    return t.skip('ssh-keygen 不可用')
  }
  const runner = createRemoteRunner({ run, env: process.env })
  const result = await runner.exec(
    { ...BASE, sshIdentityFile: keyPath, sshExtraOptions: ['-o', 'IdentitiesOnly=yes'] },
    ['true'],
    { timeoutMs: 10_000 },
  )
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, REMOTE_CODES.AUTH, `${JSON.stringify(result.failure)} / ${result.stderr}`)
})

test('P3-2: a real unknown host is classified unreachable', async t => {
  if (!localSshUsable()) return t.skip('本机 ssh localhost 不可用')
  const { createRemoteRunner, REMOTE_CODES } = await loadRemote()
  const runner = createRemoteRunner({ run, env: process.env })
  const result = await runner.exec({ ...BASE, sshHost: 'no-such-host.invalid' }, ['true'], { timeoutMs: 10_000 })
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, REMOTE_CODES.UNREACHABLE, JSON.stringify(result.failure))
})

test('P3-2: ConnectTimeout bounds the wall clock on a blackholed address', async t => {
  if (!localSshUsable()) return t.skip('本机 ssh localhost 不可用')
  const { createRemoteRunner } = await loadRemote()
  const runner = createRemoteRunner({ run, env: process.env })
  const started = Date.now()
  // TEST-NET-1 style address that drops packets: no RST, so only ConnectTimeout
  // ends the wait. Without it this call would hang for the OS default (~2min).
  const result = await runner.exec(
    { ...BASE, sshHost: '10.255.255.1', sshConnectTimeoutMs: 1_500 },
    ['true'],
    { timeoutMs: 20_000 },
  )
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.ok(elapsed < 12_000, `ConnectTimeout did not bound the wait: ${elapsed}ms`)
})
