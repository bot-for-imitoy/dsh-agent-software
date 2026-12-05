/**
 * registry.js — per-context panel-entry registry (R4).
 *
 * The shipped `CATALOG` is the seed and static fallback. Family packages may
 * self-register their descriptor; the panel's derived lists (snapshot,
 * settings whitelist, developer catalogue) come from this registry, so a new
 * package does not require editing `catalog.js`.
 *
 * @module agent-software-panel/registry
 */
import { CATALOG } from './catalog.js'

/**
 * Validate one panel entry.
 *
 * @param {object} entry candidate
 * @returns {object} frozen clone
 * @throws {TypeError} malformed entry
 */
export function normalizePanelEntry(entry) {
  if (entry === null || typeof entry !== 'object') throw new TypeError('panel entry must be an object')
  const entryId = String(entry.entryId ?? '').trim()
  const service = String(entry.service ?? '').trim()
  const page = String(entry.page ?? '').trim()
  if (entryId === '') throw new TypeError('panel entry entryId is required')
  if (service === '') throw new TypeError(`panel entry ${entryId} service is required`)
  if (page === '') throw new TypeError(`panel entry ${entryId} page is required`)
  const method = entry.method === null || entry.method === undefined ? null : String(entry.method).trim()
  if (method === '') throw new TypeError(`panel entry ${entryId} method must be null or a method name`)
  return Object.freeze({
    entryId,
    service,
    page,
    method,
    takesRole: entry.takesRole === true,
    packageName: String(entry.packageName ?? entryId),
    zh: String(entry.zh ?? entryId),
    en: String(entry.en ?? entryId),
  })
}

/**
 * Create one per-service panel registry.
 *
 * @param {readonly object[]} [seed] seed entries
 * @returns {{ register: Function, unregister: Function, list: Function, get: Function, whitelist: Function, snapshotTargets: Function, serviceKeys: Function }} registry
 */
export function createPanelRegistry(seed = CATALOG) {
  /** @type {Map<string, object>} entryId → entry */
  const entries = new Map()
  for (const entry of seed) {
    const normalized = normalizePanelEntry(entry)
    entries.set(normalized.entryId, normalized)
  }
  return {
    /**
     * Register one entry. Identical re-registration is a no-op; a different
     * descriptor for the same entryId is refused so a package cannot silently
     * redefine another package's row.
     *
     * @param {object} entry descriptor
     * @returns {{ ok: true, added: boolean, changed: boolean, entryId: string }} outcome
     */
    register(entry) {
      const next = normalizePanelEntry(entry)
      const previous = entries.get(next.entryId)
      if (previous !== undefined) {
        if (JSON.stringify(previous) === JSON.stringify(next)) return { ok: true, added: false, changed: false, entryId: next.entryId }
        throw new TypeError(`panel entry ${next.entryId} already registered with a different descriptor`)
      }
      entries.set(next.entryId, next)
      return { ok: true, added: true, changed: false, entryId: next.entryId }
    },
    /**
     * @param {string} entryId entry id
     * @returns {boolean} removed
     */
    unregister(entryId) {
      return entries.delete(String(entryId))
    },
    /** @returns {object[]} effective entries */
    list() {
      return [...entries.values()]
    },
    /**
     * @param {string} entryId entry id
     * @returns {object|undefined} entry
     */
    get(entryId) {
      return entries.get(String(entryId))
    },
    /** @returns {string[]} managed namespaces */
    whitelist() {
      return [...entries.keys()]
    },
    /** @returns {object[]} snapshot targets (method !== null) */
    snapshotTargets() {
      return [...entries.values()].filter(entry => entry.method !== null)
    },
    /** @returns {string[]} service keys */
    serviceKeys() {
      return [...new Set([...entries.values()].map(entry => entry.service))]
    },
  }
}
