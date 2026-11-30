/**
 * helpers.mjs — fake virsh/qemu-img/ssh runners for the QEMU backend.
 *
 * @module agent-software-computer-qemu/test/helpers
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULTS } from '../lib/config.js'

/**
 * Create a temporary data root with role dir and a base image.
 *
 * @returns {{ root: string, dataDir: string, image: string, ctx: any, cleanup: () => void }} fixture
 */
export function createFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agent-software-qemu-'))
  const dataDir = path.join(root, 'images')
  const image = path.join(root, 'base.qcow2')
  const ctxDir = path.join(root, 'roles', 'role-a', 'computer')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(ctxDir, { recursive: true })
  writeFileSync(image, 'fake qcow2')
  return {
    root,
    dataDir,
    image,
    ctx: { roleId: 'role-a', dir: ctxDir },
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
    image: fixture.image,
    dataDir: fixture.dataDir,
    bootTimeoutMs: 500,
    stopTimeoutMs: 1_000,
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
 * Build an async fake runner.
 *
 * @param {(tool: string, args: string[], argv: string[], options: any) => any} handler handler
 * @returns {any} runner
 */
export function fakeRun(handler) {
  const calls = []
  const run = async (argv, options = {}) => {
    const list = [...argv]
    calls.push({ argv: list, options })
    let tool = path.basename(list[0] ?? '')
    let args = list.slice(1)
    if (tool === 'virsh' && (args[0] === '-c' || args[0] === '--connect')) args = args.slice(2)
    if (tool === 'ssh') {
      // ssh [options] host <remote command...>
      let index = 1
      while (index < list.length && list[index].startsWith('-')) {
        if (['-p', '-i', '-o'].includes(list[index])) index += 2
        else index += 1
      }
      index += 1 // host
      tool = path.basename(list[index] ?? '')
      args = list.slice(index + 1)
    }
    return response(await handler(tool, args, list, options))
  }
  run.calls = calls
  return run
}

/**
 * Build a sync fake runner.
 *
 * @param {(argv: string[]) => any} handler handler
 * @returns {any} runner
 */
export function fakeRunSync(handler) {
  const calls = []
  const runSync = (argv, options = {}) => {
    calls.push({ argv: [...argv], options })
    return response(handler(argv, options))
  }
  runSync.calls = calls
  return runSync
}

/**
 * A stateful fake libvirt host.
 *
 * @param {object} [options] options
 * @param {string} [options.initialState] initial domain state (`absent` = no domain)
 * @param {string} [options.execOut] guest stdout
 * @param {string} [options.execErr] guest stderr
 * @param {number} [options.exitCode] guest exit code
 * @param {boolean} [options.agentReady] guest-ping result
 * @param {boolean} [options.hangExec] guest process never exits
 * @param {boolean} [options.shutdownWorks] ACPI shutdown changes state
 * @returns {{ run: any, state: any, calls: any[] }} fake host
 */
export function fakeHost(options = {}) {
  const state = {
    domain: options.initialState ?? 'absent',
    defined: false,
    xml: '',
    started: false,
    diskCreated: false,
    volumeCloned: false,
    volumePath: '/var/lib/libvirt/images/role-a.qcow2',
    execCommand: '',
    destroyed: false,
    undefined: false,
    files: new Map(),
    handles: new Map(),
  }
  const run = fakeRun((tool, args, argv, runOptions) => {
    if (tool === 'virsh') {
      const [sub, ...rest] = args
      if (sub === 'version') return { code: 0, stdout: 'Virsh command line tool of libvirt 10.0.0\n' }
      if (sub === 'domstate') {
        if (state.domain === 'absent') return { code: 1, stderr: 'error: failed to get domain' }
        return { code: 0, stdout: `${state.domain}\n` }
      }
      if (sub === 'start') {
        state.domain = 'running'
        state.started = true
        return { code: 0 }
      }
      if (sub === 'resume') {
        state.domain = 'running'
        return { code: 0 }
      }
      if (sub === 'shutdown') {
        if (options.shutdownWorks !== false) state.domain = 'shut off'
        return { code: 0 }
      }
      if (sub === 'destroy') {
        state.domain = 'shut off'
        return { code: 0 }
      }
      if (sub === 'define') {
        state.defined = true
        state.xml = runOptions.input
        return { code: 0, stdout: 'Domain defined\n' }
      }
      if (sub === 'undefine') {
        state.undefined = true
        state.domain = 'absent'
        return { code: 0 }
      }
      if (sub === 'vol-clone') {
        state.volumeCloned = true
        return { code: 0 }
      }
      if (sub === 'vol-path') return { code: 0, stdout: `${state.volumePath}\n` }
      if (sub === 'vol-delete') return { code: 0 }
      if (sub === 'qemu-agent-command') {
        let payload
        try {
          payload = JSON.parse(rest[1])
        } catch {
          return { code: 1, stderr: 'bad json' }
        }
        if (payload.execute === 'guest-ping') {
          if (options.agentReady === false) return { code: 1, stderr: 'guest agent not running' }
          return { code: 0, stdout: JSON.stringify({ return: {} }) }
        }
        if (payload.execute === 'guest-exec') {
          state.execCommand = payload.arguments?.arg?.[1] ?? ''
          return { code: 0, stdout: JSON.stringify({ return: { pid: 7 } }) }
        }
        if (payload.execute === 'guest-exec-status') {
          if (options.hangExec === true) return { code: 0, stdout: JSON.stringify({ return: { exited: false } }) }
          return {
            code: 0,
            stdout: JSON.stringify({
              return: {
                exited: true,
                exitcode: Number.isFinite(options.exitCode) ? options.exitCode : 0,
                'out-data': Buffer.from(options.execOut ?? 'ok\n').toString('base64'),
                'err-data': Buffer.from(options.execErr ?? '').toString('base64'),
              },
            }),
          }
        }
        if (payload.execute === 'guest-file-open') {
          state.handles.set(3, payload.arguments.path)
          return { code: 0, stdout: JSON.stringify({ return: { handle: 3 } }) }
        }
        if (payload.execute === 'guest-file-write') {
          const data = Buffer.from(payload.arguments['buf-b64'], 'base64')
          const file = state.handles.get(payload.arguments.handle) ?? payload.arguments.path
          const previous = state.files.get(file) ?? Buffer.alloc(0)
          state.files.set(file, Buffer.concat([previous, data]))
          return { code: 0, stdout: JSON.stringify({ return: { count: data.length } }) }
        }
        if (payload.execute === 'guest-file-read') {
          return { code: 0, stdout: JSON.stringify({ return: { count: 5, 'buf-b64': Buffer.from('hello').toString('base64'), eof: true } }) }
        }
        if (payload.execute === 'guest-file-close') return { code: 0, stdout: JSON.stringify({ return: {} }) }
        return { code: 1, stderr: `unknown agent command ${payload.execute}` }
      }
      return { code: 0 }
    }
    if (tool === 'qemu-img') {
      if (args[0] === 'create') {
        state.diskCreated = true
        return { code: 0 }
      }
      return { code: 0 }
    }
    if (tool === 'mkdir') return { code: 0 }
    if (tool === 'test') {
      if (args[0] === '-e' || args[0] === '-f') return { code: 0 }
      return { code: 1 }
    }
    if (tool === 'tail') return { code: 0, stdout: options.consoleLog ?? 'serial line\n' }
    if (tool === 'rm') return { code: 0 }
    return { code: 0 }
  })
  return { run, state, calls: run.calls }
}

/**
 * Silent logger.
 *
 * @type {{ info: Function, warn: Function, error: Function }}
 */
export const silentLogger = { info() {}, warn() {}, error() {} }
