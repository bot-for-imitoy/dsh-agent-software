/**
 * helpers.mjs — real-filesystem store and role fixtures for the skill tests.
 *
 * The store mirrors the `agentSoftwareStore` contract from docs/SPEC-P1.md
 * §2.1 against a temporary directory, so containment checks, symlink handling,
 * and atomic SKILL.md writes are exercised for real.
 *
 * @module agent-software-tools-skill/test/helpers
 */
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/**
 * Create a real temporary store.
 *
 * @returns {any} store double
 */
export function createFakeStore() {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-software-skill-'))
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
    remove(rel) {
      rmSync(path.join(root, rel), { recursive: true, force: true })
    },
    journal() {},
    companyState: () => ({}),
    patchCompanyState: patch => ({ ...patch }),
    templates: () => [],
    template: () => undefined,
    /** Read one file's text (test convenience). */
    readText(rel) {
      return readFileSync(path.join(root, rel), 'utf8')
    },
    /** Whether a path exists (test convenience). */
    exists(rel) {
      try {
        readFileSync(path.join(root, rel))
        return true
      } catch {
        return false
      }
    },
    /** Create a symlink under the root (test convenience). */
    symlink(rel, target) {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
      symlinkSync(target, path.join(root, rel))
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
    title: overrides.title ?? 'System Architect',
    titleZh: overrides.titleZh ?? '系统架构师',
    templateId: overrides.templateId ?? 'architect',
    group: overrides.group ?? 'Architecture & Release Group',
    state: overrides.state ?? 'idle',
    retired: overrides.retired ?? false,
    sessionId: overrides.sessionId === undefined ? `session-${id}` : overrides.sessionId,
    skills: overrides.skills ?? [],
    context: overrides.context ?? 'keep-me',
    createdAt: overrides.createdAt ?? '2026-11-01T00:00:00.000Z',
  }
}

/**
 * Persist one role profile/state.
 *
 * @param {any} store store
 * @param {any} role role
 * @returns {void}
 */
export function seedRole(store, role) {
  store.writeJson(`roles/${role.id}/profile.json`, {
    id: role.id,
    name: role.name,
    title: role.title,
    titleZh: role.titleZh,
    templateId: role.templateId,
    group: role.group,
    skills: role.skills,
    context: role.context,
    createdAt: role.createdAt,
    updatedAt: role.createdAt,
  })
  store.writeJson(`roles/${role.id}/state.json`, {
    state: role.state,
    retired: role.retired,
    sessionId: role.sessionId,
    wakeCount: 0,
    lastWakeAt: null,
    currentTask: null,
  })
}

/**
 * Create a roles double.
 *
 * @param {{ roles?: any[] }} [options] roles
 * @returns {any} roles double
 */
export function createFakeRoles({ roles = [makeRole()], store } = {}) {
  const byId = new Map(roles.map(role => [role.id, role]))
  const sessions = new Map()
  for (const role of roles) if (role.sessionId !== null) sessions.set(role.sessionId, role.id)
  const read = role => {
    if (store === undefined) return { ...role }
    try {
      const profile = store.readJson(`roles/${role.id}/profile.json`, null)
      return profile !== null && typeof profile === 'object' ? { ...role, ...profile } : { ...role }
    } catch {
      return { ...role }
    }
  }
  return {
    list: () => [...byId.values()].map(read),
    get(id) {
      const role = byId.get(id)
      return role === undefined ? undefined : read(role)
    },
    resolveCaller(agent) {
      const candidates = typeof agent === 'string' ? [agent] : [agent?.id, agent?.sessionId].filter(value => typeof value === 'string')
      for (const candidate of candidates) {
        const id = sessions.get(candidate)
        if (id !== undefined) return id
      }
      return undefined
    },
    wake: () => Promise.resolve(),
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
  agent = { id: 'human-root' },
  config = {},
  withStore = true,
  withRoles = true,
  now,
} = {}) {
  const services = {}
  if (withStore) services.agentSoftwareStore = store
  if (withRoles) services.agentSoftwareRoles = roles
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
