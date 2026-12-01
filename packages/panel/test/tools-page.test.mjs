/**
 * tools-page.test.mjs — PANEL-3: the tools page renders from the catalogue.
 *
 * The point of this step is that the page is *data driven*: the client must
 * derive its cards from the `page` field the server sends, so adding a package
 * to `catalog.js` makes it appear with no client change. A test that only
 * checks "the five known packages render" would pass on the old hard-coded
 * list too, so the assertions below add a synthetic catalogue entry and then
 * remove it again.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { CATALOG, SNAPSHOT_TARGETS } from '../lib/catalog.js'
import { loadClient } from './helpers.mjs'

/**
 * Build one snapshot row shaped like `callRow()` produces.
 *
 * @param {object} row catalogue row
 * @returns {object} service row
 */
function snapshotRow(row) {
  return {
    entryId: row.entryId, service: row.service, page: row.page,
    zh: row.zh, en: row.en, takesRole: row.takesRole,
    present: true, ok: true, value: { ok: true, entry: row.entryId },
  }
}

/**
 * Build a snapshot whose `services` are the given catalogue rows.
 *
 * `createSnapshot` walks the module-level `SNAPSHOT_TARGETS`, so a synthetic
 * row cannot be injected through it. The client only ever reads
 * `snapshot.services`, so building that field directly is both simpler and a
 * tighter test of the client logic.
 *
 * @param {object[]} rows catalogue rows
 * @returns {object} snapshot
 */
function snapshotOf(rows) {
  return { services: rows.map(snapshotRow) }
}

/**
 * Build one synthetic catalogue row shaped like the real ones.
 *
 * @param {string} entryId entry id
 * @param {string} page page id
 * @returns {object} catalogue row
 */
function syntheticRow(entryId, page) {
  return Object.freeze({
    entryId, service: `svc-${entryId}`, page, method: 'panel', takesRole: false,
    packageName: entryId, zh: '合成', en: 'Synthetic',
  })
}

test('the tools page lists exactly the catalogue rows whose page is tools', async () => {
  const client = await loadClient()
  const { rowsForPage } = client.__test
  const snapshot = snapshotOf(SNAPSHOT_TARGETS)

  const tools = rowsForPage(snapshot, 'tools').map(row => row.entryId)
  const expected = CATALOG.filter(row => row.page === 'tools' && row.method !== null).map(row => row.entryId)
  assert.deepEqual(tools, expected)
  // The five P1 tool packages are all there — this is what the hard-coded list
  // used to name, so it must keep working.
  for (const id of [
    'agent-software-tools-talk', 'agent-software-tools-client', 'agent-software-tools-todo',
    'agent-software-tools-note', 'agent-software-tools-time',
  ]) {
    assert.ok(tools.includes(id), `${id} missing from the tools page`)
  }
  // The panel itself has no panel() and must never be rendered as a card.
  assert.equal(tools.includes('agent-software-panel'), false)
})

test('a synthetic catalogue entry appears on the page and disappears when removed', async () => {
  const client = await loadClient()
  const { rowsForPage } = client.__test
  const base = SNAPSHOT_TARGETS.map(row => row)
  const before = rowsForPage(snapshotOf(base), 'tools').map(row => row.entryId)
  assert.equal(before.includes('agent-software-tools-synthetic'), false)

  const withExtra = base.concat([syntheticRow('agent-software-tools-synthetic', 'tools')])
  const during = rowsForPage(snapshotOf(withExtra), 'tools').map(row => row.entryId)
  assert.equal(during.length, before.length + 1, 'the synthetic row must add one card')
  assert.equal(during[during.length - 1], 'agent-software-tools-synthetic', 'catalogue order is preserved')

  const after = rowsForPage(snapshotOf(base), 'tools').map(row => row.entryId)
  assert.deepEqual(after, before, 'removing the row must remove the card again')
})

test('a row on another page is not rendered on the tools page', async () => {
  const client = await loadClient()
  const { rowsForPage } = client.__test
  const rows = SNAPSHOT_TARGETS.concat([syntheticRow('agent-software-tools-elsewhere', 'computers')])
  const snapshot = snapshotOf(rows)
  const tools = rowsForPage(snapshot, 'tools').map(row => row.entryId)
  assert.equal(tools.includes('agent-software-tools-elsewhere'), false)
  // ...but it does show up on its own page, which is the whole point of PANEL-9.
  const computers = rowsForPage(snapshot, 'computers').map(row => row.entryId)
  assert.ok(computers.includes('agent-software-tools-elsewhere'))
})

test('rowsForPage tolerates a missing or malformed snapshot', async () => {
  const client = await loadClient()
  const { rowsForPage } = client.__test
  assert.deepEqual(rowsForPage(undefined, 'tools'), [])
  assert.deepEqual(rowsForPage({}, 'tools'), [])
  assert.deepEqual(rowsForPage({ services: null }, 'tools'), [])
})
