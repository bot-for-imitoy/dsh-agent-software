/**
 * helpers.mjs — fake services for the policy and handler tests.
 *
 * @module agent-software-tools-pc/test/helpers
 */
import { DEFAULTS } from '../lib/config.js'
import { createHandlers } from '../lib/pc.js'

/**
 * Live test settings.
 *
 * @param {Record<string, any>} [overrides] overrides
 * @returns {typeof DEFAULTS} settings
 */
export function settings(overrides = {}) {
  return { ...DEFAULTS, ...overrides }
}

/**
 * Build a small in-memory store double.
 *
 * @returns {any} store
 */
export function createFakeStore() {
  const records = []
  const files = new Map()
  return {
    records,
    files,
    readJson(rel, fallback) {
      return files.has(rel) ? JSON.parse(files.get(rel)) : fallback
    },
    writeJson(rel, value) {
      files.set(rel, JSON.stringify(value))
    },
    appendJsonl(rel, record) {
      records.push({ rel, record })
    },
  }
}

/**
 * Build the context/harness used by handler tests.
 *
 * @param {object} [options] options
 * @param {any} [options.store] store double
 * @param {any} [options.roles] roles double
 * @param {any} [options.manager] manager double
 * @param {Record<string, any>} [options.config] settings overrides
 * @param {string | undefined} [options.roleId] role resolved by the fake roles service
 * @returns {{ handlers: any, ctx: any, config: any, calls: any[], logs: any[] }} harness
 */
export function createHarness(options = {}) {
  const calls = []
  const logs = []
  const config = settings(options.config)
  const store = options.store ?? createFakeStore()
  const roles = options.roles ?? {
    resolveCaller(agent) {
      if (agent === undefined || agent === null) return undefined
      return agent.id === 'role-session' ? options.roleId ?? 'role-a' : undefined
    },
  }
  const services = { agentSoftwareStore: store, agentSoftwareRoles: roles, computerManager: options.manager }
  const ctx = {
    logger: {
      info: (...args) => logs.push({ level: 'info', args }),
      warn: (...args) => logs.push({ level: 'warn', args }),
      error: (...args) => logs.push({ level: 'error', args }),
    },
    get(name) {
      return services[name]
    },
  }
  const handlers = createHandlers({ ctx, getConfig: () => config, log: (level, message) => logs.push({ level, message }), now: () => 1_700_000_000_000 })
  return { handlers, ctx, config, calls, logs, store, roles }
}

/**
 * Build a manager double.
 *
 * @param {Record<string, any>} [overrides] method overrides
 * @returns {any} manager
 */
export function createManager(overrides = {}) {
  const calls = []
  const manager = {
    calls,
    backends() {
      return [{ id: 'docker', available: true, detail: 'Docker 26' }]
    },
    async exec(roleId, command, limits) {
      calls.push({ method: 'exec', roleId, command, limits })
      return { code: 0, stdout: 'ok\n', stderr: '', backend: 'docker' }
    },
    async status(roleId) {
      calls.push({ method: 'status', roleId })
      return { backend: 'docker', ready: true, detail: 'Docker 容器 as-role-a（running）' }
    },
    async start(roleId) {
      calls.push({ method: 'start', roleId })
      return { backend: 'docker', running: true, changed: true, detail: 'started' }
    },
    async stop(roleId) {
      calls.push({ method: 'stop', roleId })
      return { backend: 'docker', stopped: true, detail: 'stopped' }
    },
    async logs(roleId, options) {
      calls.push({ method: 'logs', roleId, options })
      return { backend: 'docker', logs: 'line 1\nline 2\n' }
    },
    async destroy(roleId) {
      calls.push({ method: 'destroy', roleId })
    },
    ...overrides,
  }
  return manager
}
