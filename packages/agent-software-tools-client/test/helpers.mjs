/**
 * helpers.mjs — in-memory stand-ins for the three optional company services.
 *
 * The store mirrors the `agentSoftwareStore` contract from docs/SPEC-P1.md
 * §2.1 using a `Map` of relative paths; nothing touches the real filesystem.
 *
 * @module agent-software-tools-talk/test/helpers
 */
import path from 'node:path'

/**
 * Create an in-memory store.
 *
 * @param {string} [root] fake data root
 * @returns {any} store double
 */
export function createFakeStore(root = '/tmp/agent-software-test') {
  /** @type {Map<string, string>} */
  const files = new Map()

  return {
    root,
    /** @type {Map<string, string>} */
    files,
    path(...segments) {
      return path.join(root, ...segments)
    },
    ensureLayout() {},
    readJson(rel, fallback) {
      const text = files.get(rel)
      if (text === undefined) return fallback
      return JSON.parse(text)
    },
    writeJson(rel, value) {
      files.set(rel, JSON.stringify(value))
    },
    appendJsonl(rel, record) {
      const previous = files.get(rel) ?? ''
      files.set(rel, `${previous}${JSON.stringify(record)}\n`)
    },
    writeJsonl(rel, records) {
      files.set(rel, (Array.isArray(records) ? records : []).map(record => `${JSON.stringify(record)}\n`).join(''))
    },
    readJsonl(rel, options = {}) {
      const text = files.get(rel) ?? ''
      const records = text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
      const limit = Number(options.limit ?? 0)
      return limit > 0 ? records.slice(-limit) : records
    },
    remove(rel) {
      files.delete(rel)
    },
    list(relDir, options = {}) {
      const prefix = relDir.endsWith('/') ? relDir : `${relDir}/`
      const suffix = options.suffix ?? ''
      return [...files.keys()]
        .filter(name => name.startsWith(prefix) && name.slice(prefix.length).includes('/') === false && name.endsWith(suffix))
        .map(name => name.slice(prefix.length))
        .sort()
    },
    journal() {},
    companyState() {
      return {}
    },
    patchCompanyState(patch) {
      return { ...patch }
    },
    templates() {
      return []
    },
    template() {
      return undefined
    },
  }
}

/**
 * Create a roles double.
 *
 * @param {object} options
 * @param {any[]} [options.roles] role records
 * @param {(agent: any) => string | undefined} [options.resolveCaller] caller mapping
 * @returns {any} roles double with recorded wakes
 */
export function createFakeRoles({ roles = [], resolveCaller = () => 'role-a' } = {}) {
  const wakes = []
  return {
    roles,
    wakes,
    list() {
      return roles
    },
    get(id) {
      return roles.find(role => role.id === id)
    },
    wake(id, text) {
      wakes.push({ id, text })
      return Promise.resolve()
    },
    assign() {
      return Promise.resolve({})
    },
    resolveCaller(agent) {
      return resolveCaller(agent)
    },
  }
}

/**
 * Create a fake plugin context exposing the given services.
 *
 * @param {Record<string, any>} services service map
 * @returns {any} context double
 */
export function createCtx(services) {
  return {
    get(name) {
      return services[name]
    },
    logger: {
      info() {},
      warn() {},
      error() {},
    },
  }
}
