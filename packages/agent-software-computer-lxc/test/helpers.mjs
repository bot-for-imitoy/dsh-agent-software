/**
 * helpers.mjs — fake LXD/classic LXC runners and a temporary role directory.
 *
 * @module agent-software-computer-lxc/test/helpers
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULTS } from '../lib/config.js'

/**
 * Create a temporary role directory.
 *
 * @returns {{ root: string, ctx: any, cleanup: () => void }} fixture
 */
export function createFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agent-software-lxc-'))
  const dir = path.join(root, 'roles', 'role-a', 'computer')
  mkdirSync(dir, { recursive: true })
  return {
    root,
    ctx: { roleId: 'role-a', dir },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/**
 * Test settings.
 *
 * @param {any} fixture fixture
 * @param {Record<string, any>} [overrides] overrides
 * @returns {any} config
 */
export function settings(fixture, overrides = {}) {
  return {
    ...DEFAULTS,
    driver: 'lxd',
    lxcRoot: path.join(fixture.root, 'lxc'),
    logDir: path.join(fixture.root, 'log'),
    startTimeoutMs: 1000,
    stopTimeoutSec: 2,
    probeTimeoutMs: 200,
    probeCacheMs: 0,
    ...overrides,
  }
}

/**
 * Normalize one response.
 *
 * @param {any} value response
 * @returns {any} normalized
 */
function response(value) {
  return {
    code: Number.isFinite(value?.code) ? value.code : value?.code === null ? null : 0,
    stdout: typeof value?.stdout === 'string' ? value.stdout : '',
    stderr: typeof value?.stderr === 'string' ? value.stderr : '',
    ...(value?.timedOut === true ? { timedOut: true } : {}),
    ...(value?.truncated === true ? { truncated: true } : {}),
    ...(value?.error !== undefined ? { error: value.error } : {}),
  }
}

/**
 * Strip SSH options and return [tool, args].
 *
 * @param {string[]} argv argv
 * @returns {{ tool: string, args: string[] }} parsed
 */
function parse(argv) {
  const list = [...argv]
  let tool = path.basename(list[0] ?? '')
  let args = list.slice(1)
  if (tool === 'ssh') {
    let index = 1
    while (index < list.length && list[index].startsWith('-')) {
      if (['-p', '-i', '-o'].includes(list[index])) index += 2
      else index += 1
    }
    index += 1
    tool = path.basename(list[index] ?? '')
    args = list.slice(index + 1)
  }
  if (tool === 'sudo' && args[0] === '-n') {
    tool = path.basename(args[1] ?? '')
    args = args.slice(2)
  }
  // The shared runner prefixes remote commands with `env LC_ALL=C ...` so the
  // remote tool speaks English (QEMU-1). Skip it when identifying the tool.
  if (tool === 'env') {
    let index = 0
    while (index < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[index])) index += 1
    tool = path.basename(args[index] ?? '')
    args = args.slice(index + 1)
  }
  return { tool, args }
}

/**
 * Build an async fake runner.
 *
 * @param {(tool: string, args: string[], argv: string[], options: any) => any} handler handler
 * @returns {any} runner
 */
export function fakeRun(handler) {
  const calls = []
  const run = async (argv, options = {}) => {
    calls.push({ argv: [...argv], options })
    const parsed = parse(argv)
    return response(await handler(parsed.tool, parsed.args, [...argv], options))
  }
  run.calls = calls
  return run
}

/**
 * Build a sync fake runner.
 *
 * @param {(tool: string, args: string[]) => any} handler handler
 * @returns {any} runner
 */
export function fakeRunSync(handler) {
  const calls = []
  const runSync = (argv, options = {}) => {
    calls.push({ argv: [...argv], options })
    const parsed = parse(argv)
    return response(handler(parsed.tool, parsed.args))
  }
  runSync.calls = calls
  return runSync
}

/**
 * Stateful fake LXD/classic host.
 *
 * @param {object} [options] options
 * @param {'lxd' | 'classic'} [options.driver] driver
 * @param {string} [options.initialState] `absent`, `running`, `stopped`
 * @param {string} [options.execOut] command stdout
 * @param {number} [options.exitCode] command exit code
 * @param {boolean} [options.hang] never finish a stop/launch wait
 * @param {boolean} [options.stopWorks] stop succeeds
 * @returns {{ run: any, sync: any, state: any, calls: any[] }} fake host
 */
export function fakeHost(options = {}) {
  const driver = options.driver ?? 'lxd'
  const state = {
    driver,
    state: options.initialState ?? 'absent',
    launched: false,
    created: false,
    destroyed: false,
    execCommand: '',
    limits: [],
    files: new Map(),
  }

  const run = fakeRun((tool, args) => {
    if (driver === 'lxd') {
      if (tool !== 'lxc') return { code: 0 }
      const [sub, ...rest] = args
      if (sub === 'info') {
        // Real `lxc info <missing>` wording (verified on a real host).
        if (state.state === 'absent') return { code: 1, stderr: 'Error: Instance not found' }
        if (rest.includes('--show-log')) return { code: 0, stdout: 'serial log one\nserial log two\n' }
        return { code: 0, stdout: `Name: ${rest[0]}\nStatus: ${state.state === 'running' ? 'Running' : 'Stopped'}\n` }
      }
      if (sub === 'launch') {
        state.launched = true
        state.state = 'running'
        return { code: 0 }
      }
      if (sub === 'start') {
        state.state = 'running'
        return { code: 0 }
      }
      if (sub === 'stop') {
        if (options.stopWorks === false) return { code: 1, stderr: 'busy' }
        state.state = 'stopped'
        return { code: 0 }
      }
      if (sub === 'delete') {
        state.destroyed = true
        state.state = 'absent'
        return { code: 0 }
      }
      if (sub === 'exec') {
        state.execCommand = rest[rest.length - 1]
        return { code: Number.isFinite(options.exitCode) ? options.exitCode : 0, stdout: options.execOut ?? 'ok\n' }
      }
      if (sub === 'file') {
        if (rest[0] === 'push') {
          state.files.set(rest[2], rest[1])
          return { code: 0 }
        }
        if (rest[0] === 'pull') return { code: 0 }
      }
      if (sub === 'list') return { code: 0 }
      return { code: 0 }
    }

    if (tool === 'lxc-info') {
      // Real `lxc-info -n <missing> -s` wording. It used to be the invented
      // `container not found`, which is what hid LXC-1: the backend's regex was
      // written against this string, not against the tool.
      if (state.state === 'absent') return { code: 1, stderr: `lxc-info: '${state.name}' doesn't exist` }
      return { code: 0, stdout: `State: ${state.state === 'running' ? 'RUNNING' : 'STOPPED'}\n` }
    }
    if (tool === 'lxc-create') {
      state.created = true
      state.state = 'stopped'
      return { code: 0 }
    }
    if (tool === 'lxc-start') {
      state.state = 'running'
      return { code: 0 }
    }
    if (tool === 'lxc-stop') {
      if (options.stopWorks === false) return { code: 1, stderr: 'timeout' }
      state.state = 'stopped'
      return { code: 0 }
    }
    if (tool === 'lxc-destroy') {
      state.destroyed = true
      state.state = 'absent'
      return { code: 0 }
    }
    if (tool === 'lxc-attach') {
      state.execCommand = args[args.length - 1]
      return { code: Number.isFinite(options.exitCode) ? options.exitCode : 0, stdout: options.execOut ?? 'ok\n' }
    }
    if (tool === 'tail') return { code: 0, stdout: options.remoteLog ?? 'remote log\n' }
    if (tool === 'lxc-cgroup') {
      state.limits.push(args.slice(-2))
      return { code: 0 }
    }
    return { code: 0 }
  })

  const sync = fakeRunSync((tool, args) => {
    if (options.unavailable === true) return { code: 1, stderr: 'unavailable' }
    if (driver === 'lxd') {
      if (tool === 'lxc' && args[0] === 'list') return { code: 0 }
      return { code: 1, stderr: 'not lxd' }
    }
    if (tool === 'lxc-create' && args[0] === '--version') return { code: 0, stdout: '5.0.0\n' }
    return { code: 1, stderr: 'not classic' }
  })

  return { run, sync, state, calls: run.calls }
}

/**
 * Silent logger.
 *
 * @type {{ info: Function, warn: Function, error: Function }}
 */
export const silentLogger = { info() {}, warn() {}, error() {} }
