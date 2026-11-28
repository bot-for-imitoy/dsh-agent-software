/**
 * helpers.mjs — real-filesystem store, roles double, and scripted wire fakes.
 *
 * The store mirrors the `agentSoftwareStore` contract from docs/SPEC-P1.md
 * §2.1 against a temporary directory so mailbox paths, JSONL appends and the
 * read-state document are exercised for real. The SMTP/IMAP tests use scripted
 * wires (no socket, no TLS, no network).
 *
 * @module agent-software-tools-email/test/helpers
 */
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** Default simulated instant used by the tests (10:15 UTC). */
export const NOW = '2026-11-27T10:15:00.000Z'

/**
 * Create a real temporary store.
 *
 * @returns {any} store double
 */
export function createFakeStore() {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-software-email-'))
  const store = {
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
      return entries.filter(entry => entry.isFile() && entry.name.endsWith(suffix)).map(entry => entry.name).sort()
    },
    remove(rel) {
      rmSync(path.join(root, rel), { recursive: true, force: true })
    },
    journal() {},
    companyState: () => ({}),
    patchCompanyState: patch => ({ ...patch }),
    templates: () => [],
    template: () => undefined,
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
    title: overrides.title ?? 'System Architect',
    titleZh: overrides.titleZh ?? '系统架构师',
    templateId: overrides.templateId ?? 'architect',
    state: overrides.state ?? 'idle',
    retired: overrides.retired ?? false,
    sessionId: overrides.sessionId === undefined ? `session-${id}` : overrides.sessionId,
    email: overrides.email,
    skills: [],
  }
}

/**
 * Create a roles double.
 *
 * @param {{ roles?: any[] }} [options] roles
 * @returns {any} roles double
 */
export function createFakeRoles({ roles = [makeRole(), makeRole({ id: 'bob', name: 'Bob', templateId: 'qa_engineer', sessionId: 'session-bob' })] } = {}) {
  const byId = new Map(roles.map(role => [role.id, role]))
  const sessions = new Map()
  for (const role of roles) if (role.sessionId !== null) sessions.set(role.sessionId, role.id)
  const wakes = []
  return {
    wakes,
    list() {
      return [...byId.values()].map(role => ({ ...role }))
    },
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
    wake(id, text) {
      wakes.push({ id, text })
      return Promise.resolve()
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
    get(name) {
      return services[name]
    },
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
  config = {},
  withStore = true,
  withRoles = true,
  sendSmtp,
  fetchImap,
  clock = { now: () => ({ date: '2026-11-27', time: '10:15', iso: NOW }) },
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
    ...(sendSmtp === undefined ? {} : { sendSmtp }),
    ...(fetchImap === undefined ? {} : { fetchImap }),
  }
}

/**
 * Create a scripted wire for the SMTP/IMAP tests.
 *
 * @param {{ lines?: string[], literals?: Buffer[], writes?: string[] }} [script] scripted responses
 * @returns {any} wire
 */
export function scriptedWire({ lines = [], literals = [], writes = [] } = {}) {
  const queue = [...lines]
  const literalQueue = [...literals]
  const wire = {
    writes,
    lines: queue,
    literalQueue,
    write(text) {
      writes.push(text)
    },
    async readLine() {
      return queue.length === 0 ? '' : queue.shift()
    },
    async readBytes(count) {
      const next = literalQueue.shift()
      if (next === undefined) return Buffer.alloc(0)
      return Buffer.isBuffer(next) ? next.subarray(0, count) : Buffer.from(String(next)).subarray(0, count)
    },
    close() {},
  }
  return wire
}
