/**
 * backup.test.mjs — dependency-free tar/tar.gz export.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { createStore } from '../lib/store.js'
import { createArchive } from '../lib/tar.js'
import { tarNames, tempDir } from './helpers.mjs'

/**
 * Build a populated store.
 *
 * @param {object} [options] extra store options
 * @returns {{ store: object, dir: string, cleanup: () => void }} fixture
 */
function fixture(options = {}) {
  const { dir, cleanup } = tempDir()
  const store = createStore({ root: dir, templates: [], ...options })
  store.ensureLayout()
  store.writeJson('roles/architect/profile.json', { id: 'architect', name: 'Wang' })
  store.writeJson('roles/architect/state.json', { state: 'idle' })
  store.appendJsonl('events/2026-01-01.jsonl', { event: 'hour' })
  return { store, dir, cleanup }
}

test('backup writes a valid tar.gz with the whole layout', () => {
  const { store, dir, cleanup } = fixture()
  try {
    const destination = path.join(dir, '..', `export-${path.basename(dir)}.tar.gz`)
    try {
      const result = store.backup({ destPath: destination })
      assert.equal(result.format, 'tar.gz')
      assert.equal(result.path, destination)
      assert.ok(result.bytes > 0)
      const names = tarNames(gunzipSync(readFileSync(destination)))
      for (const expected of ['company.json', 'roles/', 'roles/architect/', 'roles/architect/profile.json', 'events/2026-01-01.jsonl']) {
        assert.ok(names.includes(expected), `missing ${expected} in ${names.join(', ')}`)
      }
      assert.ok(result.files >= 3)
    } finally {
      rmSync(destination, { force: true })
    }
  } finally {
    cleanup()
  }
})

test('backup refuses to overwrite unless asked, and supports plain tar', () => {
  const { store, dir, cleanup } = fixture()
  const destination = path.join(dir, '..', `plain-${path.basename(dir)}.tar`)
  try {
    store.backup({ destPath: destination, format: 'tar' })
    const raw = readFileSync(destination)
    assert.equal(raw.subarray(257, 262).toString('ascii'), 'ustar')
    assert.throws(() => store.backup({ destPath: destination }), error => {
      assert.equal(error.code, 'E_BACKUP')
      assert.match(error.message, /拒绝覆盖/)
      return true
    })
    const again = store.backup({ destPath: destination, format: 'tar', overwrite: true })
    assert.equal(again.format, 'tar')
    assert.throws(() => store.backup({ destPath: destination, format: 'zip' }), error => error.code === 'E_BACKUP')
    assert.throws(() => store.backup({}), error => error.code === 'E_BACKUP' && /destPath/.test(error.message))
  } finally {
    cleanup()
    rmSync(destination, { force: true })
  }
})

test('backup falls back to the configured default directory', () => {
  const { dir, cleanup } = tempDir()
  const exportsDir = path.join(dir, 'exports')
  const store = createStore({ root: path.join(dir, 'data'), templates: [], backupFormat: 'tar', defaultBackupDir: exportsDir })
  store.ensureLayout()
  try {
    const result = store.backup({})
    assert.equal(result.format, 'tar')
    assert.equal(path.dirname(result.path), path.resolve(exportsDir))
    assert.equal(existsSync(result.path), true)
  } finally {
    cleanup()
  }
})

test('createArchive skips excluded paths (the destination itself)', () => {
  const { dir, cleanup } = tempDir()
  try {
    const store = createStore({ root: dir, templates: [] })
    store.ensureLayout()
    const destination = path.join(dir, 'self.tar')
    store.writeJson('note.json', { ok: true })
    const { data } = createArchive(dir, { format: 'tar', skipPaths: new Set([destination]) })
    const names = tarNames(data)
    assert.ok(names.includes('note.json'))
    assert.equal(names.includes('self.tar'), false)
  } finally {
    cleanup()
  }
})
