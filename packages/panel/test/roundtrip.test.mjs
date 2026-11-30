/**
 * roundtrip.test.mjs — gate 2: every managed field is writable and reads back.
 *
 * Uses the real Config schemas and the frozen default values, plus a fake
 * configEditor that validates through the same schemastery Config the Host
 * uses. For every rendered leaf the test writes its current value through the
 * proxy and requires an unchanged read-back; a representative alternative value
 * is then written per scalar/list/raw kind to prove the write path is not a
 * no-op.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createSettingsProxy } from '../lib/describe.js'
import { fakeCtx, fixture, loadClient, makeEditor, realSpecs } from './helpers.mjs'

const client = await loadClient()
const F = client.__test

/**
 * Read a nested value.
 *
 * @param {unknown} source container
 * @param {string[]} path path
 * @returns {unknown} value
 */
function read(source, path) {
  return path.reduce((node, key) => (node === undefined || node === null ? undefined : node[key]), source)
}

/**
 * Every rendered field of one fixture namespace.
 *
 * @param {object} row fixture row
 * @returns {object[]} fields
 */
function fieldsOfFixtures(row) {
  return F.fieldsOf(row.schema)
}

test('gate 2: every field of every namespace writes its current value and reads back', async () => {
  const specs = await realSpecs()
  const { editor } = makeEditor(specs)
  const proxy = createSettingsProxy(fakeCtx({ configEditor: editor }))
  let writes = 0

  for (const row of fixture().namespaces) {
    let view = proxy.describe().namespaces.find(entry => entry.ns === row.ns)
    assert.equal(view.available, true, `${row.ns} must be available`)
    for (const field of fieldsOfFixtures(row)) {
      const current = read(view.value, field.path)
      if (field.kind === 'secret') continue
      const built = F.opFor(field, F.draftFor(field, current), {})
      assert.equal(built.error, undefined, `${row.ns}.${field.path.join('.')}: current value must serialize`)
      const next = await proxy.mutate(row.ns, [built.op], view.revision)
      writes += 1
      assert.deepEqual(read(next.value, field.path), current,
        `${row.ns}.${field.path.join('.')}: value changed on a same-value write`)
      view = next
    }
  }
  assert.ok(writes > 40, `expected a write per field, got ${writes}`)
})

test('gate 2: representative alternative values are accepted per kind', async () => {
  const specs = await realSpecs()
  const { editor } = makeEditor(specs)
  const proxy = createSettingsProxy(fakeCtx({ configEditor: editor }))

  /**
   * Write one update and assert the resulting value.
   *
   * @param {string} ns namespace
   * @param {object} patch fields
   * @param {object} expected expected subset
   * @returns {Promise<void>} resolves after the assertion
   */
  async function update(ns, patch, expected) {
    const view = proxy.describe().namespaces.find(entry => entry.ns === ns)
    const next = await proxy.update(ns, patch, view.revision)
    for (const [key, value] of Object.entries(expected)) {
      assert.deepEqual(next.value[key], value, `${ns}.${key}`)
    }
  }

  await update('agent-software-clock', { tickMs: 2000 }, { tickMs: 2000 })
  await update('agent-software-clock', { autoStart: false }, { autoStart: false })
  await update('agent-software-clock', { startHour: 9, endHour: 17 }, { startHour: 9, endHour: 17 })
  await update('agent-software-clock', { timezone: 'UTC' }, { timezone: 'UTC' })
  await update('agent-software-core', { language: 'en' }, { language: 'en' })
  await update('agent-software-core', { backupFormat: 'tar' }, { backupFormat: 'tar' })
  await update('agent-software-computers', { backendPriority: ['local', 'docker'] }, { backendPriority: ['local', 'docker'] })
  await update('agent-software-computers', { allowFallback: false }, { allowFallback: false })
  await update('agent-software-roles', { autoDailyWrap: false }, { autoDailyWrap: false })
  await update('agent-software-roles', { dailyBudgetUsd: 12.5 }, { dailyBudgetUsd: 12.5 })
  await update('agent-software-tools-talk', { dedupeWindowMs: 0 }, { dedupeWindowMs: 0 })
  await update('agent-software-tools-talk', { defaultGroups: { team: { members: ['a'], description: '' } } },
    { defaultGroups: { team: { members: ['a'], description: '' } } })
  await update('agent-software-tools-client', { deliverToSession: false }, { deliverToSession: false })
  await update('agent-software-tools-todo', { maxItems: 50 }, { maxItems: 50 })
  await update('agent-software-tools-note', { maxNotes: 50 }, { maxNotes: 50 })
  await update('agent-software-tools-time', { maxReminders: 50 }, { maxReminders: 50 })
  await update('agent-software-app', { strict: true }, { strict: true })
})

test('gate 2: invalid scalar values are rejected by the real Config', async () => {
  const specs = await realSpecs()
  const { editor } = makeEditor(specs)
  const proxy = createSettingsProxy(fakeCtx({ configEditor: editor }))
  const view = proxy.describe().namespaces.find(entry => entry.ns === 'agent-software-tools-note')
  await assert.rejects(() => proxy.update('agent-software-tools-note', { searchSnippetRadius: 5 }, view.revision), error => {
    assert.equal(error.code, 'agentSoftware/rejected')
    assert.ok(/20|200|searchSnippetRadius/u.test(error.message), `unexpected message ${error.message}`)
    return true
  })
})

test('gate 2: a same-value write does not disturb other namespaces', async () => {
  const specs = await realSpecs()
  const { editor } = makeEditor(specs)
  const proxy = createSettingsProxy(fakeCtx({ configEditor: editor }))
  const before = proxy.describe().namespaces.map(row => [row.ns, row.value])
  const clock = proxy.describe().namespaces.find(entry => entry.ns === 'agent-software-clock')
  await proxy.mutate('agent-software-clock', [{ op: 'set', path: ['tickMs'], value: 2000 }], clock.revision)
  const after = proxy.describe().namespaces.map(row => [row.ns, row.value])
  for (const [ns, value] of before) {
    if (ns === 'agent-software-clock') continue
    assert.deepEqual(after.find(row => row[0] === ns)[1], value, `${ns} changed unexpectedly`)
  }
})
