/**
 * helpers.mjs — in-memory stand-ins for the three optional company services.
 *
 * The store mirrors the `agentSoftwareStore` contract from docs/SPEC-P1.md
 * §2.1 using a `Map` of relative paths; the clock mirrors
 * `scheduleTimer` / `cancelTimer` / `now` with a manual `fire(id)`; nothing
 * touches the real filesystem, the network, or a DSH host.
 *
 * @module agent-software-tools-todo/test/helpers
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
      files.set(rel, `${JSON.stringify(value, null, 2)}\n`)
    },
    appendJsonl(rel, record) {
      const previous = files.get(rel) ?? ''
      files.set(rel, `${previous}${JSON.stringify(record)}\n`)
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
      // Mirrors the core store: `list()` returns the direct child *names* of a
      // directory, so `roles/role-a/todos.json` makes `role-a` a `roles/` entry.
      const prefix = relDir === '' ? '' : (relDir.endsWith('/') ? relDir : `${relDir}/`)
      const suffix = options.suffix ?? ''
      const names = new Set()
      for (const name of files.keys()) {
        if (prefix !== '' && !name.startsWith(prefix)) continue
        const rest = name.slice(prefix.length)
        if (rest === '') continue
        const segment = rest.split('/')[0]
        if (suffix !== '' && !segment.endsWith(suffix)) continue
        names.add(segment)
      }
      return [...names].sort()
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
 * @param {object} [options]
 * @param {any[]} [options.roles] role records
 * @param {(agent: any) => string | undefined} [options.resolveCaller] caller mapping
 * @param {(id: string, text: string) => any} [options.wake] custom wake implementation
 * @returns {any} roles double with recorded wakes
 */
export function createFakeRoles({
  roles = [{ id: 'role-a', name: '阿甲', title: '工程师' }],
  resolveCaller = () => 'role-a',
  wake,
} = {}) {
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
      if (typeof wake === 'function') return wake(id, text)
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
 * Create a fake clock with manual timer firing.
 *
 * @param {{ iso?: string }} [options]
 * @returns {any} clock double
 */
export function createFakeClock({ iso = '2026-03-02T09:00:00.000Z' } = {}) {
  const timers = new Map()
  const cancelled = []
  let sequence = 0
  let currentIso = iso

  const service = {
    timers,
    cancelled,
    now() {
      return {
        date: currentIso.slice(0, 10),
        time: currentIso.slice(11, 16),
        iso: currentIso,
        dayIndex: 1,
        phase: 'working',
      }
    },
    setTime(next) {
      currentIso = new Date(next).toISOString()
      return service.now()
    },
    scheduleTimer(at, callback) {
      sequence += 1
      const id = `timer-${sequence}`
      timers.set(id, { id, at: typeof at === 'string' ? at : new Date(at).toISOString(), callback })
      return id
    },
    cancelTimer(id) {
      cancelled.push(id)
      return timers.delete(id)
    },
    /**
     * Fire one pending timer synchronously, as the real clock does.
     *
     * @param {string} id timer id
     * @returns {boolean} whether the timer existed
     */
    fire(id) {
      const timer = timers.get(id)
      if (timer === undefined) return false
      timers.delete(id)
      timer.callback()
      return true
    },
    pending() {
      return [...timers.values()]
    },
  }
  return service
}

/**
 * Create a fake plugin context exposing the given services.
 *
 * @param {Record<string, any>} services service map
 * @param {{ disposers?: Function[] }} [options]
 * @returns {any} context double
 */
export function createCtx(services, { disposers = [] } = {}) {
  return {
    get(name) {
      return services[name]
    },
    logger: {
      info() {},
      warn() {},
      error() {},
    },
    effect(setup) {
      disposers.push(setup)
    },
    disposers,
  }
}
