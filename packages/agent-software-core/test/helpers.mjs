/**
 * helpers.mjs — temporary directories, a fake Cordis context, and a tiny tar
 * reader for core tests.
 *
 * @module agent-software-core/test/helpers
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Create one temporary directory.
 *
 * @param {string} [prefix] directory prefix
 * @returns {{ dir: string, cleanup: () => void }} directory and remover
 */
export function tempDir(prefix = 'as-core-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/**
 * Build a fake Cordis context exposing only `get`, `provide`, and `logger`.
 *
 * @param {{ services?: Record<string, unknown> }} [options] initial services
 * @returns {object} fake context with a `provided` map and `logs` array
 */
export function fakeContext(options = {}) {
  const provided = new Map(Object.entries(options.services ?? {}))
  const logs = []
  return {
    provided,
    logs,
    logger: {
      info: message => logs.push({ level: 'info', message }),
      warn: (message, error) => logs.push({ level: 'warn', message, error }),
      error: (message, error) => logs.push({ level: 'error', message, error }),
    },
    get(name) {
      return provided.get(name)
    },
    provide(name, value) {
      if (provided.has(name)) throw new Error(`service "${name}" has been registered at <test>`)
      provided.set(name, value)
      return () => provided.delete(name)
    },
  }
}

/**
 * List files under a directory recursively (POSIX relative names).
 *
 * @param {string} root absolute directory
 * @param {string} [prefix] relative prefix
 * @returns {string[]} relative file names
 */
export function walkFiles(root, prefix = '') {
  const out = []
  for (const entry of readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) out.push(...walkFiles(root, rel))
    else out.push(rel)
  }
  return out.sort()
}

/**
 * Read the ustar entry names of a tar buffer.
 *
 * @param {Buffer} buffer tar bytes
 * @returns {string[]} entry names
 */
export function tarNames(buffer) {
  const names = []
  let offset = 0
  while (offset + 512 <= buffer.length) {
    const block = buffer.subarray(offset, offset + 512)
    if (block.every(byte => byte === 0)) break
    const text = (start, end) => block.subarray(start, end).toString('utf8').split('\0')[0]
    const name = text(0, 100)
    const prefix = text(345, 500)
    const sizeText = text(124, 136).trim()
    const size = sizeText === '' ? 0 : Number.parseInt(sizeText, 8)
    names.push(prefix === '' ? name : `${prefix}/${name}`)
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return names
}

/**
 * Assert a path exists.
 *
 * @param {string} target path
 * @returns {import('node:fs').Stats} stats
 */
export function statsOf(target) {
  return statSync(target)
}
