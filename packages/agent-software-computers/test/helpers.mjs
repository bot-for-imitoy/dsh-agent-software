/**
 * helpers.mjs — a temporary data root and a store double for the manager.
 *
 * `computers.json` lives in memory; role computer directories are real, under
 * a throw-away `mkdtemp` root, because the local backend is the unit under
 * test. Tests remove the root afterwards.
 *
 * @module agent-software-computers/test/helpers
 */
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createComputerManager } from '../lib/manager.js'

/**
 * Create a temporary store double.
 *
 * @returns {any} store double with a `cleanup()`
 */
export function createTempStore() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agent-software-computers-'))
  /** @type {Map<string, string>} */
  const files = new Map()
  return {
    root,
    files,
    path(...segments) {
      return path.join(root, ...segments)
    },
    readJson(rel, fallback) {
      const text = files.get(rel)
      if (text === undefined) return fallback
      return JSON.parse(text)
    },
    writeJson(rel, value) {
      files.set(rel, JSON.stringify(value))
    },
    readJsonl(rel, options = {}) {
      const text = files.get(rel)
      if (text === undefined) return []
      const rows = text.split('\n').filter(Boolean).map(line => JSON.parse(line))
      const limit = Number(options.limit)
      return Number.isInteger(limit) && limit > 0 ? rows.slice(-limit) : rows
    },
    appendJsonl(rel, value) {
      const previous = files.get(rel)
      files.set(rel, `${previous === undefined ? '' : `${previous}\n`}${JSON.stringify(value)}`)
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/**
 * Default manager settings.
 *
 * @param {Record<string, any>} [overrides] overrides
 * @returns {Record<string, any>} settings
 */
export function settings(overrides = {}) {
  return {
    // Matches the plugin default: containers are the mainline, `local` is the
    // escape hatch (COMP-6).
    defaultBackend: 'docker',
    backendPriority: ['local'],
    localTimeoutMs: 5_000,
    maxOutputBytes: 65_536,
    maxCommandChars: 4_000,
    allowFallback: true,
    ...overrides,
  }
}

/**
 * Build a manager tied to one store and a mutable settings object.
 *
 * @param {any} store store double
 * @param {Record<string, any>} [overrides] settings overrides
 * @returns {{ manager: any, settings: Record<string, any> }} manager and its live settings
 */
export function createManager(store, overrides = {}) {
  const live = settings(overrides)
  const manager = createComputerManager({
    getStore: () => store,
    getSettings: () => live,
    logger: { info() {}, warn() {}, error() {} },
  })
  return { manager, settings: live }
}
