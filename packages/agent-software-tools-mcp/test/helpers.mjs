/**
 * helpers.mjs — a fake `mcpManager`, an in-memory store, and a role resolver.
 *
 * **No real MCP server is ever started.** The security rules live above the
 * spawn/call seams, so the seams are what these doubles replace — the rules
 * themselves are the real code under test.
 *
 * The child double is deliberately a real `ChildProcess`-shaped object with a
 * real pid, because the "unload kills the process" test has to observe a pid
 * that either exists or does not.
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMcpManager } from '../lib/mcp.js'

/**
 * Build an in-memory store double.
 *
 * @returns {any} store
 */
export function createFakeStore() {
  /** @type {Map<string, string>} */
  const files = new Map()
  return {
    files,
    readJson(rel, fallback) {
      const text = files.get(rel)
      return text === undefined ? fallback : JSON.parse(text)
    },
    writeJson(rel, value) {
      files.set(rel, JSON.stringify(value))
    },
    appendJsonl(rel, record) {
      files.set(rel, `${files.get(rel) ?? ''}${JSON.stringify(record)}\n`)
    },
    readJsonl(rel) {
      const text = files.get(rel) ?? ''
      return text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
    },
  }
}

/**
 * Build a fake `mcpManager` that records registrations.
 *
 * @returns {{ manager: any, registrations: Map<string, object>, disposed: string[] }} fake
 */
export function createFakeMcpManager() {
  const registrations = new Map()
  const disposed = []
  return {
    registrations,
    disposed,
    register(name, entry) {
      if (registrations.has(name)) throw new Error(`duplicate registration ${name}`)
      registrations.set(name, entry)
      return () => {
        registrations.delete(name)
        disposed.push(name)
      }
    },
  }
}

/**
 * Build a plugin context over the given services.
 *
 * @param {Record<string, any>} services service map
 * @returns {any} context double
 */
export function createCtx(services) {
  return {
    get(name) {
      return services[name]
    },
  }
}

/**
 * Spawn a real, long-lived child so the reap test can check a real pid.
 *
 * @returns {import('node:child_process').ChildProcess} child
 */
export function spawnRealSleeper() {
  return nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
  })
}

/**
 * Whether a pid is still alive.
 *
 * @param {number} pid process id
 * @returns {boolean} alive
 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Build one manager wired to fakes.
 *
 * @param {object} [options] options
 * @returns {any} harness
 */
export function harness(options = {}) {
  const store = options.store ?? createFakeStore()
  const mcpManager = options.mcpManager ?? createFakeMcpManager()
  const registrations = []
  const ctx = createCtx({
    agentSoftwareStore: store,
    mcpManager: mcpManager,
    ...(options.services ?? {}),
  })
  const config = options.config ?? {}
  const calls = []
  const manager = createMcpManager({
    ctx,
    getConfig: () => config,
    log: () => {},
    hostEnv: options.hostEnv ?? { PATH: '/usr/bin', HOME: '/home/x', DSH_TOKEN: 'leak', AWS_SECRET_ACCESS_KEY: 'leak2' },
    spawn: options.spawn ?? ((entry, env) => {
      calls.push({ entry, env })
      return { pid: 4242, kill() {} }
    }),
    callTool: options.callTool ?? (async (server, tool) => {
      calls.push({ server, tool })
      return { content: 'ok' }
    }),
    now: options.now,
  })
  return { manager, store, mcpManager, ctx, config, calls, registrations }
}

/**
 * A temporary directory for tests that need real files.
 *
 * @returns {{ root: string, cleanup: () => void }} temp dir
 */
export function tempDir() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agent-software-mcp-'))
  return { root, cleanup() { rmSync(root, { recursive: true, force: true }) } }
}

/** Default server config used by most tests. */
export const SERVERS = Object.freeze({
  github: { transport: 'stdio', argv: ['node', 'github-server.js'], envAllowlist: ['PATH'] },
  web: { transport: 'http', url: 'https://mcp.example.com/mcp' },
})

/**
 * Build a config with the default servers and one allowed role.
 *
 * @param {Record<string, any>} [overrides] overrides
 * @returns {any} config
 */
export function configWith(overrides = {}) {
  return { servers: SERVERS, roleAllowlist: ['role-a'], ...overrides }
}
