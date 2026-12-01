/**
 * page.test.mjs — PANEL-7: cursor pagination for long lists.
 *
 * The activity stream can reach thousands of rows; sending it whole makes every
 * 4s poll expensive. These tests pin the two properties that matter: a page is
 * bounded, and the cursor resumes *after the last row seen* rather than at an
 * offset — so rows appended at the head between polls do not shift the window.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  decodeCursor, DEFAULT_PAGE_SIZE, encodeCursor, MAX_PAGE_SIZE, pageSize, paginate,
} from '../lib/page.js'

/**
 * Build a list of rows with stable ids.
 *
 * @param {number} count row count
 * @returns {object[]} rows, newest first
 */
function rows(count) {
  return Array.from({ length: count }, (_, index) => ({ id: `row-${index}`, at: index }))
}

test('pageSize clamps to a sane range', () => {
  assert.equal(pageSize(undefined), DEFAULT_PAGE_SIZE)
  assert.equal(pageSize(0), 1, 'a zero page still returns one row, never an unbounded list')
  assert.equal(pageSize(-5), 1)
  assert.equal(pageSize(10_000), MAX_PAGE_SIZE, 'a huge request is capped')
  assert.equal(pageSize('12'), 12)
  assert.equal(pageSize('nope'), DEFAULT_PAGE_SIZE)
})

test('a page is bounded and reports the total', () => {
  const page = paginate(rows(100), { keyOf: item => item.id, limit: 10 })
  assert.equal(page.items.length, 10)
  assert.equal(page.total, 100)
  assert.equal(page.hasMore, true)
  assert.notEqual(page.nextCursor, null)
  assert.equal(page.items[0].id, 'row-0')
})

test('following the cursor walks the whole list exactly once', () => {
  const all = rows(25)
  const seen = []
  let cursor
  for (let guard = 0; guard < 100; guard += 1) {
    const page = paginate(all, { keyOf: item => item.id, limit: 10, cursor })
    seen.push(...page.items.map(item => item.id))
    if (!page.hasMore) break
    cursor = page.nextCursor
  }
  assert.deepEqual(seen, all.map(item => item.id))
})

test('the cursor names the last row, so a new row at the head does not shift the window', () => {
  const all = rows(20)
  const first = paginate(all, { keyOf: item => item.id, limit: 5 })
  assert.deepEqual(first.items.map(item => item.id), ['row-0', 'row-1', 'row-2', 'row-3', 'row-4'])

  // A row arrives at the head between polls. An offset cursor would re-serve
  // row-4; a key cursor resumes strictly after it.
  const shifted = [{ id: 'row-new', at: -1 }].concat(all)
  const second = paginate(shifted, { keyOf: item => item.id, limit: 5, cursor: first.nextCursor })
  assert.equal(second.items[0].id, 'row-5', `expected row-5, got ${second.items[0].id}`)
  assert.equal(second.items.some(item => item.id === 'row-4'), false, 'no row is served twice')
})

test('an unknown cursor restarts the list instead of trapping the user', () => {
  const page = paginate(rows(10), { keyOf: item => item.id, limit: 3, cursor: encodeCursor('row-gone') })
  assert.equal(page.items[0].id, 'row-0', 'a deleted anchor must not produce an empty page')
})

test('the last page has no cursor', () => {
  const page = paginate(rows(5), { keyOf: item => item.id, limit: 10 })
  assert.equal(page.hasMore, false)
  assert.equal(page.nextCursor, null)
})

test('an empty list is a valid page', () => {
  const page = paginate([], { keyOf: item => item.id, limit: 10 })
  assert.deepEqual(page.items, [])
  assert.equal(page.total, 0)
  assert.equal(page.hasMore, false)
  assert.equal(page.nextCursor, null)
})

test('cursors round-trip and tolerate junk', () => {
  assert.equal(decodeCursor(encodeCursor('roles/ada/note.md')), 'roles/ada/note.md')
  assert.equal(decodeCursor(''), null)
  assert.equal(decodeCursor(null), null)
  assert.equal(decodeCursor('!!!not-base64!!!'), null)
  assert.equal(encodeCursor(''), '')
})

test('paginate never sorts: the caller owns the ordering', () => {
  const items = [{ id: 'b' }, { id: 'a' }, { id: 'c' }]
  const page = paginate(items, { keyOf: item => item.id, limit: 3 })
  assert.deepEqual(page.items.map(item => item.id), ['b', 'a', 'c'])
})

test('the snapshot exposes the activity stream through the page helper', async () => {
  // The company reader needs a whole company (store, clock, roles) to produce
  // activity rows, so the wiring is asserted structurally: the snapshot builds
  // `activityPage` from `company.activity` with the caller's limit and cursor.
  const source = await import('node:fs').then(fs => fs.readFileSync(
    new URL('../lib/snapshot.js', import.meta.url), 'utf8',
  ))
  assert.match(source, /activityPage: activityPageOf\(company\.activity, paging\)/)
  assert.match(source, /function activityPageOf\(activity, paging/)
  assert.match(source, /limit: paging\?\.activityLimit/)
  assert.match(source, /cursor: paging\?\.activityCursor/)
  // The page descriptor must not replace the full stream: older clients and the
  // developer page still read `company.activity`.
  assert.match(source, /^\s+company,$/m)
})

test('the Host forwards paging through snapshot(roleId, paging)', async () => {
  const source = await import('node:fs').then(fs => fs.readFileSync(
    new URL('../index.js', import.meta.url), 'utf8',
  ))
  assert.match(source, /snapshot\(roleId, paging\)/)
  assert.match(source, /this\.reader\.snapshot\(/)
})
