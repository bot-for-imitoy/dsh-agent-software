/**
 * helpers.mjs — real-filesystem store, roles double, and temporary roots.
 *
 * The store mirrors the `agentSoftwareStore` contract from docs/SPEC-P1.md
 * §2.1 against a temporary directory. `readJsonl` rejects a malformed line the
 * way the real store does, so the corrupt-file degradation path is tested.
 *
 * @module agent-software-tools-memory/test/helpers
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/**
 * Create a real temporary store.
 *
 * @returns {any} store double
 */
export function createFakeStore() {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-software-memory-'))
  return {
    root,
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
    writeJson(rel, value) {
      const file = path.join(root, rel)
      mkdirSync(path.dirname(file), { recursive: true })
      const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`
      writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
      renameSync(temporary, file)
    },
    appendJsonl(rel, record) {
      const file = path.join(root, rel)
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify(record)}\n`, { flag: 'a', mode: 0o600 })
    },
    readJsonl(rel, options = {}) {
      let text
      try {
        text = readFileSync(path.join(root, rel), 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
      const lines = text.split('\n')
      const records = []
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index].trim()
        if (line === '') continue
        try {
          records.push(JSON.parse(line))
        } catch {
          throw new Error(`${rel} 第 ${index + 1} 行不是合法 JSON`)
        }
      }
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
    remove(rel) {
      rmSync(path.join(root, rel), { recursive: true, force: true })
    },
    journal() {},
    companyState: () => ({}),
    patchCompanyState: patch => ({ ...patch }),
    templates: () => [],
    template: () => undefined,
    /** Write raw text directly (test convenience). */
    writeRaw(rel, text) {
      const file = path.join(root, rel)
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, text, 'utf8')
    },
    readText(rel) {
      return readFileSync(path.join(root, rel), 'utf8')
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
}

/**
 * Create one role record.
 *
 * @param {object} [overrides] fields
 * @returns {any} role
 */
export function makeRole(overrides = {}) {
  const id = overrides.id ?? 'ada'
  return {
    id,
    name: overrides.name ?? 'Ada',
    title: overrides.title ?? 'Engineer',
    titleZh: overrides.titleZh ?? '工程师',
    templateId: overrides.templateId ?? 'engineer',
    state: overrides.state ?? 'idle',
    retired: overrides.retired ?? false,
    sessionId: overrides.sessionId === undefined ? `session-${id}` : overrides.sessionId,
  }
}

/**
 * Create a roles double.
 *
 * @param {{ roles?: any[] }} [options] roles
 * @returns {any} roles double
 */
export function createFakeRoles({ roles = [makeRole(), makeRole({ id: 'bob', name: 'Bob', sessionId: 'session-bob' })] } = {}) {
  const byId = new Map(roles.map(role => [role.id, role]))
  const sessions = new Map()
  for (const role of roles) if (role.sessionId !== null) sessions.set(role.sessionId, role.id)
  return {
    list: () => [...byId.values()].map(role => ({ ...role })),
    get(id) {
      const role = byId.get(id)
      return role === undefined ? undefined : { ...role }
    },
    resolveCaller(agent) {
      const candidates = typeof agent === 'string' ? [agent] : [agent?.id, agent?.sessionId].filter(value => typeof value === 'string')
      for (const candidate of candidates) {
        const id = sessions.get(candidate)
        if (id !== undefined) return id
      }
      return undefined
    },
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
  roles = createFakeRoles(),
  agent = { id: 'session-ada' },
  clock = { now: () => ({ date: '2026-11-27', time: '12:00', iso: '2026-11-27T12:00:00.000Z' }) },
  config = {},
  withStore = true,
  withRoles = true,
  now,
} = {}) {
  const services = {}
  if (withStore) services.agentSoftwareStore = store
  if (withRoles) services.agentSoftwareRoles = roles
  services.companyClock = clock
  return {
    ctx: createCtx(services),
    store,
    roles,
    agent,
    getConfig: () => config,
    log: () => {},
    ...(now === undefined ? {} : { now }),
  }
}
