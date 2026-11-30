/**
 * i18n.test.mjs — both languages carry the same panel vocabulary.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClient } from './helpers.mjs'

const client = await loadClient()
const { TEXT } = client.__test

test('zh and en dictionaries have identical keys', () => {
  const zh = Object.keys(TEXT.zh).sort()
  const en = Object.keys(TEXT.en).sort()
  assert.deepEqual(en, zh)
  for (const key of zh) {
    assert.ok(String(TEXT.zh[key]).trim() !== '', `zh.${key} is empty`)
    assert.ok(String(TEXT.en[key]).trim() !== '', `en.${key} is empty`)
  }
})

test('locale namespace dictionaries are registered from these tables', () => {
  assert.ok(TEXT.zh.panel && TEXT.en.panel)
  assert.ok(TEXT.zh.visibilityHint && TEXT.en.visibilityHint)
  assert.equal(TEXT.zh.confirmWord.includes('CONFIRM'), false, 'the confirmation word itself is not localized')
})
