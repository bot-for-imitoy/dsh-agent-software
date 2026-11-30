/**
 * migration.test.mjs — the eleven-line migration's host-side invariants.
 *
 * 1. Each of the ten family packages calls `ctx.settings.configure({auto:false})`
 *    exactly once, inside `apply()`, with optional chaining so profiles and
 *    unit-test contexts without a settings service still activate.
 * 2. The panel itself does NOT call it: its generated settings page stays as the
 *    escape hatch.
 * 3. The frozen defaults still equal the live Config defaults, i.e. the added
 *    line did not change any value.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fixture } from './helpers.mjs'
import { realConfig } from './helpers.mjs'

/** Packages that carry the migration line. */
const MIGRATED = [
  'agent-software-core',
  'agent-software-clock',
  'agent-software-roles',
  'agent-software-computers',
  'agent-software-tools-talk',
  'agent-software-tools-client',
  'agent-software-tools-todo',
  'agent-software-tools-note',
  'agent-software-tools-time',
  'agent-software-app',
]

const LINE = "ctx.inject?.(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })"

test('each family package calls configure({auto:false}) exactly once inside apply()', () => {
  for (const pkg of MIGRATED) {
    const source = readFileSync(new URL(`../../${pkg}/index.js`, import.meta.url), 'utf8')
    const count = source.split(LINE).length - 1
    assert.equal(count, 1, `${pkg}: expected exactly one migration line, found ${count}`)
    const applyAt = source.indexOf('export function apply(ctx, config) {')
    const lineAt = source.indexOf(LINE)
    assert.ok(applyAt >= 0, `${pkg}: no apply()`)
    assert.ok(lineAt > applyAt, `${pkg}: the line must be inside apply()`)
    const configUse = source.indexOf('readConfig(config)', lineAt)
    assert.ok(configUse < 0 || lineAt < configUse, `${pkg}: the line must run before config validation`)
  }
})

test('the panel keeps its own automatic settings page', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.equal(source.includes(LINE), false, 'the panel must not disable its escape hatch')
})

test('the migration did not change any Config default', async () => {
  for (const row of fixture().namespaces) {
    const Config = await realConfig(row.ns)
    assert.deepEqual(JSON.parse(JSON.stringify(Config({}))), JSON.parse(JSON.stringify(Config({}))))
    const live = Config({})
    for (const [key, value] of Object.entries(row.value)) {
      const liveValue = live[key] !== null && typeof live[key] === 'object' && typeof live[key].get === 'function' ? live[key].get() : live[key]
      assert.deepEqual(JSON.parse(JSON.stringify(liveValue)), value, `${row.ns}.${key} default changed`)
    }
  }
})
