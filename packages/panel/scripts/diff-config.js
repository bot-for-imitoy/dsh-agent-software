/**
 * diff-config.js — compare a live redacted export with the frozen fixture.
 *
 * Usage:
 *
 *   node packages/panel/scripts/diff-config.js /tmp/config-export.json
 *
 * The fixture (`test/fixtures/describe.json`) was frozen before the migration
 * lines were added. Any difference therefore means the migration or the test
 * profile changed a value. The temp-profile verification expects exactly one
 * difference: `agent-software-core.dataDir` (deliberately redirected), and
 * `devMode`/`hiddenPanels` on the panel if the run enabled developer mode.
 *
 * @module agent-software-panel/scripts/diff-config
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixturePath = path.join(here, '..', 'test', 'fixtures', 'describe.json')
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))

const target = process.argv[2]
if (target === undefined) {
  console.error('usage: node packages/panel/scripts/diff-config.js <redacted-export.json>')
  process.exit(2)
}
const live = JSON.parse(readFileSync(target, 'utf8'))

/** Fields the temp-profile run is allowed to differ on. */
const ALLOWED = new Set([
  'agent-software-core.dataDir',
  'agent-software-panel.devMode',
  'agent-software-panel.hiddenPanels',
])

const differences = []
for (const row of fixture.namespaces) {
  const other = live.namespaces.find(item => item.ns === row.ns)
  if (other === undefined) {
    differences.push({ field: `${row.ns}.*`, fixture: 'present', live: 'missing' })
    continue
  }
  const keys = new Set([...Object.keys(row.value ?? {}), ...Object.keys(other.value ?? {})])
  for (const key of keys) {
    const left = JSON.stringify(row.value?.[key])
    const right = JSON.stringify(other.value?.[key])
    if (left === right) continue
    const field = `${row.ns}.${key}`
    if (ALLOWED.has(field)) continue
    differences.push({ field, fixture: left, live: right })
  }
}

if (differences.length === 0) {
  console.log(`OK: ${fixture.namespaces.length} namespaces match the frozen fixture (allowed temp-profile overrides ignored).`)
  process.exit(0)
}
console.error(`DIFF: ${differences.length} field(s) changed:`)
for (const row of differences) console.error(`  ${row.field}: fixture=${row.fixture} live=${row.live}`)
process.exit(1)
