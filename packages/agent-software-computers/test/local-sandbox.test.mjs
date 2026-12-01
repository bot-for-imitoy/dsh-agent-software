/**
 * local-sandbox.test.mjs — the bubblewrap isolation contract for the `local`
 * backend: identity, pid view, writable `/work` and `/tmp`, read-only system
 * paths, a hidden Docker socket, environment whitelisting, the `none` escape
 * hatch, the tmpfs `/etc` narrowing, and the loud fail-open downgrade path.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createComputerManager } from '../lib/manager.js'
import { createLocalBackend } from '../lib/local.js'
import { buildBwrapArgs, probeBwrap, sandboxEnv, wrapCommand } from '../lib/sandbox.js'
import { Config } from '../index.js'
import { CODES } from '../lib/errors.js'
import { createManager, createTempStore } from './helpers.mjs'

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

/** Logger that swallows everything. */
const quiet = { info() {}, warn() {}, error() {} }

/**
 * Run one command through the manager and return its result.
 *
 * @param {string} command shell command
 * @param {Record<string, any>} [overrides] settings overrides
 * @returns {Promise<any>} exec result
 */
async function run(command, overrides = {}) {
  const data = store()
  const { manager } = createManager(data, overrides)
  const result = await manager.exec('role-a', command)
  return { result, data }
}

/**
 * Create a backend that resolves the role directory under one store.
 *
 * @param {any} data store double
 * @param {Record<string, any>} [overrides] local settings
 * @param {Record<string, any>} [extra] extra backend options
 * @returns {{ backend: any, ctx: any }} backend and context
 */
function backend(data, overrides = {}, extra = {}) {
  const ctx = { roleId: 'role-a', dir: data.path('roles', 'role-a', 'computer'), store: data }
  return {
    ctx,
    backend: createLocalBackend({ getSettings: () => ({ local: overrides }), logger: quiet, ...extra }),
  }
}

describe('probeBwrap', () => {
  it('finds bubblewrap and confirms unprivileged user namespaces', () => {
    const probe = probeBwrap({ force: true })
    assert.equal(probe.ok, true, probe.detail)
    assert.match(probe.version, /bubblewrap/)
    assert.match(probe.detail, /非特权用户命名空间可用/)
  })
})

describe('buildBwrapArgs', () => {
  const workdir = path.join(process.cwd(), 'tmp-workdir')
  const homeDir = path.join(process.cwd(), 'tmp-home')

  it('unshares namespaces, clears the environment and hides /var', () => {
    const args = buildBwrapArgs({ workdir, homeDir, env: sandboxEnv([]) })
    const text = args.join(' ')
    assert.ok(args.includes('--unshare-all'))
    assert.ok(args.includes('--clearenv'))
    assert.ok(args.includes('--share-net'))
    assert.ok(args.includes('--die-with-parent'))
    assert.ok(!args.includes('--uid'), '沙箱内不得切到 uid 0')
    assert.ok(!args.some(arg => arg === '/var' || arg.startsWith('/var/')), '/var 与 /var/run 绝不能挂载')
    assert.match(text, /--setenv HOME \/home\/agent/)
    assert.match(text, /--setenv PATH \/usr\/local\/bin:\/usr\/bin:\/bin/)
  })

  it('mounts /run as an empty read-only tmpfs and narrows /etc on request', () => {
    const args = buildBwrapArgs({ workdir, homeDir, env: {}, network: false })
    assert.ok(args.join(' ').includes('--tmpfs /run'))
    assert.ok(args.join(' ').includes('--remount-ro /run'))
    assert.ok(!args.includes('--share-net'))

    const narrowed = buildBwrapArgs({ workdir, homeDir, env: {}, etcMode: 'tmpfs' })
    const narrowedText = narrowed.join(' ')
    assert.match(narrowedText, /--tmpfs \/etc/)
    assert.ok(!narrowedText.includes('--ro-bind /etc /etc'))
    assert.match(narrowedText, /--ro-bind-try \/etc\/passwd \/etc\/passwd/)
  })

  it('rejects relative workdir and homeDir', () => {
    assert.throws(() => buildBwrapArgs({ workdir: 'relative', homeDir }), { code: CODES.BAD_ARGS })
    assert.throws(() => buildBwrapArgs({ workdir, homeDir: 'relative' }), { code: CODES.BAD_ARGS })
  })
})

describe('bwrap sandbox', () => {
  before(() => {
    const probe = probeBwrap()
    assert.equal(probe.ok, true, `本机必须有可用的 bubblewrap：${probe.detail}`)
  })

  it('runs as a non-root uid with an isolated pid view', async () => {
    const { result } = await run('id -u; ls /proc | grep -cE "^[0-9]+$"')
    const [uid, procCount] = result.stdout.trim().split('\n')
    assert.equal(result.code, 0, result.stderr)
    assert.notEqual(uid, '0')
    assert.ok(Number(procCount) >= 1, `pid 视图内至少要有自身进程：${procCount}`)
    assert.ok(Number(procCount) <= 12, `pid 视图应被隔离，实测 ${procCount} 个 PID`)
    const hostCount = readdirSync('/proc').filter(name => /^\d+$/.test(name)).length
    assert.ok(Number(procCount) < hostCount, `沙箱 pid 数（${procCount}）应少于宿主（${hostCount}）`)
  })

  it('writes /work and /tmp', async () => {
    const { result, data } = await run('echo work > /work/x && echo tmp > /tmp/x && printf ok')
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout, 'ok')
    assert.equal(existsSync(path.join(data.root, 'roles', 'role-a', 'computer', 'x')), true)
  })

  it('keeps HOME writable but off the Host home', async () => {
    const { result } = await run('printf "%s\\n" "$HOME"; echo note > "$HOME/note" && echo home-ok')
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /^\/home\/agent\nhome-ok\n$/)
  })

  it('cannot write the Host home or system paths, with readable stderr', async () => {
    const targets = [
      path.join(os.homedir(), 'dsh-sandbox-escape'),
      '/etc/x',
      '/usr/x',
      '/root/x',
      '/opt/x',
      '/run/docker.sock',
    ]
    for (const target of targets) {
      const { result } = await run(`echo pwn > ${target}`)
      assert.notEqual(result.code, 0, `${target} 必须不可写`)
      assert.notEqual(result.stderr.trim(), '', `${target} 失败时必须有可读错误`)
      assert.match(result.stderr, /Read-only file system|Permission denied|No such file|Not a directory|denied/i, target)
    }
  })

  it('hides /etc/shadow by default while /etc/passwd, resolv.conf and /etc/ssl stay readable', async () => {
    const shadow = await run('cat /etc/shadow')
    assert.notEqual(shadow.result.code, 0, '/etc/shadow 必须不可读')
    assert.match(shadow.result.stderr, /No such file|not found/i, shadow.result.stderr)

    const readable = await run('cat /etc/passwd >/dev/null && echo passwd; cat /etc/resolv.conf >/dev/null && echo resolv; test -r /etc/ssl && echo ssl')
    assert.equal(readable.result.code, 0, readable.result.stderr)
    assert.deepEqual(readable.result.stdout.trim().split('\n'), ['passwd', 'resolv', 'ssl'])
  })

  it('reports the Docker socket as absent', async () => {
    const { result } = await run('test -e /run/docker.sock; echo "exists:$?"')
    assert.equal(result.stdout.trim(), 'exists:1')
  })

  it('removes the per-run HOME after the command', async () => {
    const data = store()
    const { manager } = createManager(data)
    await manager.exec('role-a', 'true')
    const sandboxRoot = path.join(data.root, 'sandbox')
    assert.equal(existsSync(sandboxRoot) ? readdirSync(sandboxRoot).length : 0, 0)
  })

  it('whitelists the environment: SSH_AUTH_SOCK and cloud credentials stay out', async () => {
    const previousSock = process.env.SSH_AUTH_SOCK
    const previousCloud = process.env.AWS_SECRET_ACCESS_KEY
    process.env.SSH_AUTH_SOCK = '/tmp/agent.sock'
    process.env.AWS_SECRET_ACCESS_KEY = 'secret'
    try {
      const closed = await run('printf "[%s|%s]" "$SSH_AUTH_SOCK" "$AWS_SECRET_ACCESS_KEY"')
      assert.deepEqual(closed.result.stdout, '[|]')

      const opened = await run('printf "[%s]" "$SSH_AUTH_SOCK"', {
        local: { envPassthrough: ['SSH_AUTH_SOCK'] },
      })
      assert.equal(opened.result.stdout, '[/tmp/agent.sock]')
    } finally {
      if (previousSock === undefined) delete process.env.SSH_AUTH_SOCK
      else process.env.SSH_AUTH_SOCK = previousSock
      if (previousCloud === undefined) delete process.env.AWS_SECRET_ACCESS_KEY
      else process.env.AWS_SECRET_ACCESS_KEY = previousCloud
    }
  })
})

describe('isolation none', () => {
  it('runs bare, warns on every exec and reports unsandboxed', async () => {
    const data = store()
    const warnings = []
    const manager = createComputerManager({
      getStore: () => data,
      getSettings: () => ({ backendPriority: ['local'], local: { isolation: 'none' } }),
      logger: { info() {}, warn(message) { warnings.push(String(message)) }, error() {} },
    })
    data.writeJson('computers.json', { instances: { 'role-a': { backend: 'local', detail: 'local' } } })
    const result = await manager.exec('role-a', 'id -u')
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.unsandboxed, true)
    assert.equal(warnings.some(message => message.includes('local.isolation="none"')), true)

    const status = await manager.status('role-a')
    assert.equal(status.unsandboxed, true)
    assert.match(status.detail, /未沙箱执行/)
  })

  it('records unsandboxed:true when the backend provisions', async () => {
    const data = store()
    const { manager } = createManager(data, { local: { isolation: 'none' } })
    const provisioned = await manager.provision('role-a')
    assert.equal(provisioned.unsandboxed, true)
    const doc = JSON.parse(data.files.get('computers.json'))
    assert.equal(doc.instances['role-a'].unsandboxed, true)
  })
})

describe('local settings defaults', () => {
  it('defaults local.etc to tmpfs and keeps bind as a rollback option', () => {
    const config = Config({})
    assert.equal(config.local.etc, 'tmpfs')
    assert.equal(config.local.isolation, 'bwrap')
    assert.equal(Config({ local: { etc: 'bind' } }).local.etc, 'bind')
  })
})

describe('bwrap unavailable: downgrade, never fail-closed', () => {
  const probeFailed = {
    ok: false,
    detail: 'bubblewrap 0.13.1 存在，但无法创建非特权沙箱',
    stderr: 'bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces',
  }

  it('returns a bare plan and warns loudly with the raw stderr, without throwing', () => {
    const warnings = []
    const stateDir = path.join(process.cwd(), 'tmp-degraded-state')
    const plan = wrapCommand('true', {
      workdir: path.join(process.cwd(), 'tmp-workdir'),
      stateDir,
      probe: () => probeFailed,
      logger: { warn(message) { warnings.push(String(message)) } },
    })
    assert.equal(plan.command, '/bin/sh')
    assert.deepEqual(plan.args, ['-c', 'true'])
    assert.equal(plan.unsandboxed, true)
    assert.equal(plan.unsandboxedReason, 'bwrap-missing')
    assert.equal(plan.homeDir, undefined, '降级路径不建沙箱 HOME')
    assert.equal(existsSync(stateDir), false, 'stateDir 在降级路径下不应被创建')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /local\.isolation="bwrap" 不可用，已降级为未沙箱执行/)
    assert.ok(warnings[0].includes(probeFailed.stderr), '告警必须原样包含 bwrap stderr')
    assert.ok(warnings[0].includes(probeFailed.detail), '告警必须包含探测失败原因')
    assert.match(warnings[0], /安装 bubblewrap/)
    assert.match(warnings[0], /kernel\.unprivileged_userns_clone/)
    assert.match(warnings[0], /AppArmor/)
    assert.match(warnings[0], /docker\/lxd/)
    assert.match(warnings[0], /等价 root/)
  })

  it('runs bare through the backend and warns on every exec', async () => {
    const data = store()
    const warnings = []
    const { backend: local, ctx } = backend(data, { isolation: 'bwrap' }, {
      logger: { info() {}, warn(message) { warnings.push(String(message)) }, error() {} },
      probe: () => probeFailed,
      spawn: undefined,
    })
    const first = await local.exec(ctx, 'printf "%s" "$HOME"', { timeoutMs: 1_000, maxBytes: 1_024 })
    assert.equal(first.code, 0, first.stderr)
    assert.equal(first.unsandboxed, true)
    assert.equal(first.stdout, ctx.dir, '降级时 HOME 回落到角色目录')
    assert.equal(warnings.filter(message => message.includes(probeFailed.stderr)).length, 1)

    await local.exec(ctx, 'true', { timeoutMs: 1_000, maxBytes: 1_024 })
    assert.equal(
      warnings.filter(message => message.includes('已降级为未沙箱执行')).length,
      2,
      '每次执行都必须重新告警',
    )
    assert.equal(existsSync(path.join(data.root, 'sandbox')), false)
  })

  it('distinguishes bwrap-missing from isolation-none', () => {
    const base = {
      workdir: path.join(process.cwd(), 'tmp-workdir'),
      stateDir: path.join(process.cwd(), 'tmp-state'),
      logger: { warn() {} },
    }
    const none = wrapCommand('true', { ...base, isolation: 'none' })
    const degraded = wrapCommand('true', { ...base, isolation: 'bwrap', probe: () => probeFailed })
    assert.equal(none.unsandboxed, true)
    assert.equal(degraded.unsandboxed, true)
    assert.equal(none.unsandboxedReason, 'isolation-none')
    assert.equal(degraded.unsandboxedReason, 'bwrap-missing')
    assert.notEqual(none.unsandboxedReason, degraded.unsandboxedReason)
  })
})
