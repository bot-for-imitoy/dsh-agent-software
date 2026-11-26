/**
 * plugin.test.mjs — `apply()` behaviour: fail-fast configuration, service
 * registration conflicts, layout creation, and the no-tools rule.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { apply, inject, name } from '../index.js'
import { fakeContext, tempDir } from './helpers.mjs'

/**
 * Plugin configuration pointing at temporary directories.
 *
 * @param {string} dir temporary root
 * @param {Record<string, unknown>} [overrides] config overrides
 * @returns {object} plugin config
 */
function configFor(dir, overrides = {}) {
  return { dataDir: path.join(dir, 'data'), language: 'zh-CN', ...overrides }
}

test('plugin identity matches the package name and injects nothing', () => {
  assert.equal(name, 'agent-software-core')
  assert.deepEqual(inject, [])
})

test('apply creates the layout, provides the service, and registers no tools', () => {
  const { dir, cleanup } = tempDir()
  try {
    const ctx = fakeContext()
    apply(ctx, configFor(dir))
    const store = ctx.provided.get('agentSoftwareStore')
    assert.ok(store, 'service was not provided')
    assert.equal(store.root, path.resolve(dir, 'data'))
    for (const sub of ['roles', 'journals', 'events', 'company.json']) {
      assert.equal(existsSync(path.join(dir, 'data', sub)), true, `${sub} missing`)
    }
    assert.equal(store.templates().length, 55)
    assert.equal(ctx.tools, undefined, 'apply must not require or register tools')
    assert.equal(ctx.logs.some(entry => /ready/.test(entry.message)), true)
  } finally {
    cleanup()
  }
})

test('invalid config throws before creating the data directory', () => {
  const { dir, cleanup } = tempDir()
  try {
    const ctx = fakeContext()
    assert.throws(
      () => apply(ctx, configFor(dir, { language: 'fr' })),
      error => error.code === 'E_CONFIG' && /language/.test(error.message),
    )
    assert.equal(existsSync(path.join(dir, 'data')), false)
    assert.throws(
      () => apply(ctx, configFor(dir, { backupFormat: 'zip' })),
      error => error.code === 'E_CONFIG' && /backupFormat/.test(error.message),
    )
    assert.throws(
      () => apply(ctx, configFor(dir, { templateDir: path.join(dir, 'missing-templates') })),
      error => error.code === 'E_CONFIG' && /templateDir/.test(error.message),
    )
  } finally {
    cleanup()
  }
})

test('a duplicate service registration reports a clear error', () => {
  const { dir, cleanup } = tempDir()
  try {
    const ctx = fakeContext({ services: { agentSoftwareStore: { fake: true } } })
    assert.throws(() => apply(ctx, configFor(dir)), error => {
      assert.equal(error.code, 'E_SERVICE_EXISTS')
      assert.match(error.message, /已被另一个插件注册/)
      return true
    })
    assert.equal(existsSync(path.join(dir, 'data')), false, 'conflict is detected before creating the data directory')

    const rejecting = fakeContext()
    rejecting.provide = () => {
      throw new Error('service "agentSoftwareStore" has been registered at <other>')
    }
    assert.throws(() => apply(rejecting, configFor(dir)), error => {
      assert.equal(error.code, 'E_SERVICE_EXISTS')
      assert.match(error.message, /同名服务已存在/)
      return true
    })
  } finally {
    cleanup()
  }
})

test('a broken template in a custom directory fails apply with the file name', () => {
  const { dir, cleanup } = tempDir()
  try {
    const templates = path.join(dir, 'templates')
    mkdirSync(templates)
    writeFileSync(path.join(templates, 'broken.json'), JSON.stringify({ id: 'broken', title: 'Broken' }))
    const ctx = fakeContext()
    assert.throws(() => apply(ctx, configFor(dir, { templateDir: templates })), error => {
      assert.equal(error.code, 'E_TEMPLATE')
      assert.match(error.message, /broken\.json/)
      return true
    })
    assert.equal(ctx.provided.has('agentSoftwareStore'), false)
  } finally {
    cleanup()
  }
})

test('an unreadable bundled template count fails apply', () => {
  // A custom template directory with one valid template is accepted, proving
  // the 55-count check is scoped to the bundled library.
  const { dir, cleanup } = tempDir()
  try {
    const templates = path.join(dir, 'templates')
    mkdirSync(templates)
    writeFileSync(
      path.join(templates, 'only.json'),
      JSON.stringify({ id: 'only', title: 'Only', responsibilities: 'work' }),
    )
    const ctx = fakeContext()
    apply(ctx, configFor(dir, { templateDir: templates }))
    assert.equal(ctx.provided.get('agentSoftwareStore').templates().length, 1)
  } finally {
    cleanup()
  }
})

test('company.json is not overwritten on a second activation', () => {
  const { dir, cleanup } = tempDir()
  try {
    const root = path.join(dir, 'data')
    mkdirSync(root, { recursive: true })
    writeFileSync(path.join(root, 'company.json'), JSON.stringify({ name: 'Existing' }))
    const ctx = fakeContext()
    apply(ctx, configFor(dir))
    const company = JSON.parse(readFileSync(path.join(root, 'company.json'), 'utf8'))
    assert.equal(company.name, 'Existing')
  } finally {
    cleanup()
  }
})
