/**
 * helpers.mjs — disk-backed stand-ins for the two optional company services.
 *
 * The store mirrors the `agentSoftwareStore` contract from docs/SPEC-P1.md
 * §2.1 using a real temporary directory (`node:fs.mkdtempSync(os.tmpdir())`)
 * as `store.root`. Only the five methods this plugin may use are implemented:
 * `path`, `readJson`, `writeJson`, `list`, `readJsonl`.
 *
 * @module agent-software-tools-note/test/helpers
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** @typedef {import('node:test').TestContext} TestContext */

/**
 * Create a real temporary data root and register its cleanup.
 *
 * @param {TestContext} t test context
 * @returns {string} absolute temporary root
 */
export function makeTempRoot(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agent-software-note-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/**
 * Create a disk-backed store double.
 *
 * @param {string} root absolute data root
 * @returns {any} store double
 */
export function createFakeStore(root) {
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
      writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    },
    readJsonl(rel, options = {}) {
      let text
      try {
        text = readFileSync(path.join(root, rel), 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
      const records = text
        .split('\n')
        .filter(line => line.trim() !== '')
        .map(line => JSON.parse(line))
      const limit = Number(options.limit)
      if (Number.isInteger(limit) && limit >= 0 && records.length > limit) return records.slice(records.length - limit)
      return records
    },
    list(relDir, options = {}) {
      let entries
      try {
        entries = readdirSync(path.join(root, relDir), { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
      const suffix = typeof options.suffix === 'string' ? options.suffix : ''
      return entries
        .filter(entry => entry.isFile() && entry.name.endsWith(suffix))
        .map(entry => entry.name)
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    },
  }
}

/**
 * Create a roles double.
 *
 * @param {{ roleId?: string | null, roles?: any[] }} [options] caller mapping and roster
 * @returns {any} roles double
 */
export function createFakeRoles({ roleId = 'role-a', roles = [{ id: 'role-a', name: '阿甲' }] } = {}) {
  return {
    roles,
    list() {
      return roles
    },
    get(id) {
      return roles.find(role => role.id === id)
    },
    resolveCaller() {
      return roleId ?? undefined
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

/**
 * Write raw note bytes, bypassing the handlers (for malformed fixtures).
 *
 * @param {string} root data root
 * @param {string} roleId role id
 * @param {string} name file name
 * @param {string} text file contents
 * @returns {string} absolute file path
 */
export function writeRawNote(root, roleId, name, text) {
  const directory = path.join(root, 'roles', roleId, 'notes')
  mkdirSync(directory, { recursive: true })
  const file = path.join(directory, name)
  writeFileSync(file, text, 'utf8')
  return file
}

/**
 * Absolute path of one note file.
 *
 * @param {string} root data root
 * @param {string} roleId role id
 * @param {string} name file name
 * @returns {string} absolute path
 */
export function noteFile(root, roleId, name) {
  return path.join(root, 'roles', roleId, 'notes', name)
}

/**
 * Build one handler environment plus its store/root.
 *
 * @param {TestContext} t test context (for temp cleanup)
 * @param {object} [options] overrides
 * @param {any} [options.store] store double
 * @param {any} [options.roles] roles double
 * @param {Record<string, any>} [options.config] plugin config
 * @param {Record<string, any>} [options.services] extra services
 * @param {() => Date} [options.now] clock seam
 * @returns {any} handler environment
 */
export function environment(t, { store, roles, config = {}, services = {}, now } = {}) {
  const root = makeTempRoot(t)
  const storeDouble = store ?? createFakeStore(root)
  const rolesDouble = roles ?? createFakeRoles()
  const ctx = createCtx({ agentSoftwareStore: storeDouble, agentSoftwareRoles: rolesDouble, ...services })
  return {
    root,
    store: storeDouble,
    roles: rolesDouble,
    ctx,
    agent: { id: 'session-1' },
    getConfig: () => config,
    log: () => {},
    ...(now === undefined ? {} : { now }),
  }
}
