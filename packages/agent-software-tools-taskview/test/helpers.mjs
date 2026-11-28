/**
 * helpers.mjs — real-filesystem store with write spies, roles double, and role
 * fixture writers.
 *
 * The store's write methods throw by default: these tools must be read-only, so
 * an accidental write fails the test instead of silently succeeding.
 *
 * @module agent-software-tools-taskview/test/helpers
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/**
 * Create a temporary store whose writes are forbidden.
 *
 * @param {{ allowWrites?: boolean }} [options] allow fixture writes through `seed`
 * @returns {any} store double
 */
export function createFakeStore({ allowWrites = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-software-taskview-'))
  const writes = []
  const forbid = method => (...args) => {
    writes.push({ method, args })
    if (!allowWrites) throw new Error(`只读视图不得调用 ${method}`)
  }
  const store = {
    root,
    writes,
    path(...segments) {
      return path.join(root, ...segments)
    },
    readJson(rel, fallback) {
      try {
        return JSON.parse(readFileSync(path.join(root, rel), 'utf8'))
      } catch (error) {
        if (error?.code === 'ENOENT') return fallback
        throw error
      }
    },
    writeJson: forbid('writeJson'),
    appendJsonl: forbid('appendJsonl'),
    readJsonl(rel, options = {}) {
      let text
      try {
        text = readFileSync(path.join(root, rel), 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
      const records = text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
      const limit = Number(options.limit ?? 0)
      return limit > 0 ? records.slice(-limit) : records
    },
    list(relDir, options = {}) {
      let entries
      try {
        entries = readdirSync(path.join(root, relDir), { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
      const suffix = options.suffix ?? ''
      return entries.filter(entry => entry.name.endsWith(suffix)).map(entry => entry.name).sort()
    },
    remove: forbid('remove'),
    journal: forbid('journal'),
    companyState() {
      try {
        return JSON.parse(readFileSync(path.join(root, 'company.json'), 'utf8'))
      } catch {
        return { name: 'AgentSoftware', currency: 'USD', dayIndex: 3 }
      }
    },
    patchCompanyState: forbid('patchCompanyState'),
    templates: () => [],
    template: () => undefined,
    /** Write fixture data directly, bypassing the spies. */
    seed(rel, value) {
      const file = path.join(root, rel)
      mkdirSync(path.dirname(file), { recursive: true })
      const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`
      writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
      renameSync(temporary, file)
    },
    exists(rel) {
      try {
        readFileSync(path.join(root, rel))
        return true
      } catch {
        return false
      }
    },
    dispose() {
      rmSync(root, { recursive: true, force: true })
    },
  }
  return store
}

/**
 * Seed one role directory.
 *
 * @param {any} store store
 * @param {object} role role fields
 * @param {object[]} [todos] conf todo items
 * @param {object[]} [tasks] conf tasks
 * @returns {any} role
 */
export function seedRole(store, role, todos = [], tasks = []) {
  const id = role.id
  store.seed(`roles/${id}/profile.json`, {
    id,
    name: role.name ?? id,
    title: role.title ?? 'Engineer',
    titleZh: role.titleZh ?? role.title ?? '工程师',
    templateId: role.templateId ?? 'engineer',
    group: role.group ?? 'Delivery Group',
    skills: role.skills ?? [],
    model: role.model ?? { provider: 'spawn', model: 'test' },
    createdAt: role.createdAt ?? '2026-11-01T00:00:00.000Z',
  })
  store.seed(`roles/${id}/state.json`, {
    state: role.state ?? 'idle',
    retired: role.retired ?? false,
    sessionId: role.sessionId === undefined ? `session-${id}` : role.sessionId,
    wakeCount: role.wakeCount ?? 0,
    lastWakeAt: role.lastWakeAt ?? null,
    currentTask: role.currentTask ?? null,
  })
  if (todos.length > 0) store.seed(`roles/${id}/todos.json`, { roleId: id, updatedAt: '2026-11-27T00:00:00.000Z', items: todos })
  if (tasks.length > 0) store.seed(`roles/${id}/tasks.json`, tasks)
  return role
}

/**
 * Create a roles double from role records.
 *
 * @param {any[]} roles roles
 * @returns {any} roles double
 */
export function createFakeRoles(roles = []) {
  return {
    list: () => roles.map(role => ({ ...role })),
    get(id) {
      const role = roles.find(item => item.id === id)
      return role === undefined ? undefined : { ...role }
    },
    resolveCaller: () => undefined,
  }
}

/**
 * Create a fake plugin context.
 *
 * @param {Record<string, any>} services services
 * @returns {any} context
 */
export function createCtx(services) {
  return {
    get: name => services[name],
    logger: { info() {}, warn() {}, error() {} },
  }
}

/**
 * Build one handler environment.
 *
 * @param {object} [options] options
 * @returns {any} environment
 */
export function environment({
  store = createFakeStore(),
  roles,
  agent = { id: 'human-root' },
  clock,
  config = {},
  withStore = true,
  withRoles = false,
  withClock = true,
} = {}) {
  const services = {}
  if (withStore) services.agentSoftwareStore = store
  if (withRoles) services.agentSoftwareRoles = roles ?? createFakeRoles([])
  if (withClock) services.companyClock = clock ?? { now: () => ({ iso: '2026-11-27T12:00:00.000Z', date: '2026-11-27', time: '12:00' }) }
  return {
    ctx: createCtx(services),
    store,
    agent,
    getConfig: () => config,
    log: () => {},
  }
}
