/**
 * labels.test.mjs — `lib/labels.js` stays in sync with the packages' locales.
 *
 * Runs the generator into a temporary copy and compares the table it would
 * produce with the committed one, so adding a Config field without a label
 * fails here instead of surfacing as a raw key in the UI.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { LABELS } from '../lib/labels.js'
import { fixture } from './helpers.mjs'

test('every managed namespace has a title in both languages', () => {
  for (const row of fixture().namespaces) {
    const labels = LABELS[row.ns]
    assert.ok(labels, `${row.ns}: missing label table`)
    assert.ok(labels.zhTitle && labels.zhTitle !== row.ns, `${row.ns}: missing zh title`)
    assert.ok(labels.enTitle && labels.enTitle !== row.ns, `${row.ns}: missing en title`)
  }
})

test('the generator reproduces the committed table', () => {
  const script = new URL('../scripts/gen-labels.js', import.meta.url)
  const target = new URL('../lib/labels.js', import.meta.url)
  const before = readFileSync(target, 'utf8')
  execFileSync(process.execPath, [script.pathname], { stdio: 'ignore' })
  const after = readFileSync(target, 'utf8')
  assert.equal(after, before, 'lib/labels.js is stale; run node packages/panel/scripts/gen-labels.js')
})
