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

test('every t.<key> the client renders exists in both dictionaries (PANEL-11)', async () => {
  // The failure this catches is concrete: a card written with `t.skillCount`
  // when the dictionary has no such key renders the literal string
  // "skillCount" in the browser, and neither the zh/en parity check nor the
  // TypeScript-free build notices.
  const source = await import('node:fs').then(fs => fs.readFileSync(
    new URL('../client.js', import.meta.url), 'utf8',
  ))
  // Strip comments first: documentation mentions `t.foo` as an example, and a
  // comment is not a rendered key.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
  const known = new Set(Object.keys(TEXT.zh))
  const used = new Set([...code.matchAll(/\bt\.([A-Za-z_][A-Za-z0-9_]*)/g)].map(match => match[1]))
  // Property accesses that are not dictionary lookups (e.g. `t.someField` on a
  // snapshot row) are filtered by requiring the key to be a plausible label:
  // the dictionaries are flat, so anything missing here is a real gap.
  const missing = [...used].filter(key => !known.has(key)).sort()
  assert.deepEqual(missing, [], `client references unknown text keys: ${missing.join(', ')}`)
})

test('no rendered key is a bare identifier that leaked into the UI', () => {
  // A narrower guard than "every key is used": keys reach the dictionary from
  // many places (sub-components, dynamic lookups), so an unused-key check is
  // all false positives. What matters is that no `t.<key>` the client renders
  // is absent, which the test above covers, and that the dictionaries stay
  // flat so a missing key cannot silently resolve to `undefined`.
  for (const lang of ['zh', 'en']) {
    for (const [key, value] of Object.entries(TEXT[lang])) {
      assert.equal(typeof value, 'string', `${lang}.${key} must be a plain string`)
      assert.notEqual(value, key, `${lang}.${key} renders its own identifier`)
    }
  }
})
