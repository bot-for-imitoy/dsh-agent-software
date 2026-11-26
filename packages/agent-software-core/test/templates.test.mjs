/**
 * templates.test.mjs — the 55-template library and its validation errors.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadTemplates, validateTemplate } from '../lib/templates.js'
import { tempDir } from './helpers.mjs'

const bundled = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'templates')

test('the bundled library has 55 valid, unique templates', () => {
  const templates = loadTemplates(bundled, { expectedCount: 55 })
  assert.equal(templates.length, 55)
  const ids = new Set(templates.map(template => template.id))
  assert.equal(ids.size, 55)
  for (const template of templates) {
    assert.equal(typeof template.title, 'string')
    assert.equal(typeof template.responsibilities, 'string')
    assert.ok(Array.isArray(template.skills))
    assert.ok(Array.isArray(template.defaultTools))
    assert.ok(template.defaultTools.length > 0, `${template.id} has no default tools`)
    assert.match(template.source, /github\.com\/imitoy\/AgentSoftware/)
  }
  const architect = templates.find(template => template.id === 'architect')
  assert.equal(architect.title, 'System Architect')
  assert.equal(architect.titleZh, '系统架构师')
  const tester20 = templates.find(template => template.id === 'tester_20')
  assert.equal(tester20.titleZh, '测试工程师 20')
  assert.deepEqual(templates.map(template => template.id), [...ids].sort())
})

test('a broken template names the file, id, and field', () => {
  const { dir, cleanup } = tempDir()
  try {
    writeFileSync(path.join(dir, 'broken.json'), JSON.stringify({ id: 'broken', title: 'Broken', skills: ['ok', 3] }))
    assert.throws(() => loadTemplates(dir), error => {
      assert.equal(error.code, 'E_TEMPLATE')
      assert.match(error.message, /broken\.json/)
      assert.match(error.message, /id="broken"/)
      assert.match(error.message, /responsibilities/)
      assert.match(error.message, /skills\[1\]/)
      return true
    })
  } finally {
    cleanup()
  }
})

test('invalid JSON, duplicate ids, empty directories, and count mismatches throw', () => {
  const { dir, cleanup } = tempDir()
  try {
    writeFileSync(path.join(dir, 'bad.json'), '{not json')
    assert.throws(() => loadTemplates(dir), error => error.code === 'E_TEMPLATE' && /bad\.json/.test(error.message))
  } finally {
    cleanup()
  }

  const duplicate = tempDir()
  try {
    const template = { id: 'same', title: 'Same', responsibilities: 'x' }
    writeFileSync(path.join(duplicate.dir, 'a.json'), JSON.stringify(template))
    writeFileSync(path.join(duplicate.dir, 'b.json'), JSON.stringify(template))
    assert.throws(() => loadTemplates(duplicate.dir), error => error.code === 'E_TEMPLATE' && /id 重复/.test(error.message))
  } finally {
    duplicate.cleanup()
  }

  const empty = tempDir()
  try {
    mkdirSync(empty.dir, { recursive: true })
    assert.throws(() => loadTemplates(empty.dir), error => error.code === 'E_TEMPLATE' && /没有任何/.test(error.message))
  } finally {
    empty.cleanup()
  }

  const one = tempDir()
  try {
    writeFileSync(path.join(one.dir, 'a.json'), JSON.stringify({ id: 'a', title: 'A', responsibilities: 'x' }))
    assert.throws(
      () => loadTemplates(one.dir, { expectedCount: 55 }),
      error => error.code === 'E_TEMPLATE' && /应为 55，实际 1/.test(error.message),
    )
  } finally {
    one.cleanup()
  }
})

test('validateTemplate rejects non-objects and bad optional fields', () => {
  assert.throws(() => validateTemplate(null, 'x.json'), error => error.code === 'E_TEMPLATE')
  assert.throws(() => validateTemplate([], 'x.json'), error => /必须是 JSON 对象/.test(error.message))
  assert.throws(
    () => validateTemplate({ id: 'bad id', title: 'T', responsibilities: 'r', titleZh: 3 }, 'x.json'),
    error => /id "bad id"/.test(error.message) && /titleZh 必须是字符串/.test(error.message),
  )
})
