/**
 * client-model.test.mjs — the browser bundle's pure helpers and dictionaries,
 * loaded exactly the way the browser loads it (fake module loader).
 */
import assert from 'node:assert/strict'
import test from 'node:test'

/** Cached client module. */
let clientModule

/**
 * Load `client.js` under a fake module-loader window and return its exports.
 *
 * The factory only needs React for component definitions, never during load,
 * so an inert object is enough for the pure-model tests.
 *
 * @returns {Promise<object>} module exports (`apply`, `__test`, `VIEW_ID`)
 */
async function loadClient() {
  if (clientModule !== undefined) return clientModule
  let captured
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        captured = definition.factory(fakeRequire)
      },
    },
  }
  await import(`../client.js?test=${Date.now()}`)
  if (captured === undefined) throw new Error('client.js did not call window.__ModuleLoader__.load')
  clientModule = captured
  return captured
}

/**
 * Minimal `require` used only while loading the client bundle.
 *
 * @param {string} name module name
 * @returns {object} stub module
 */
function fakeRequire(name) {
  if (name === 'react') {
    const noop = () => undefined
    return {
      createElement: noop,
      useState: noop,
      useEffect: noop,
      useMemo: noop,
      useRef: noop,
    }
  }
  throw new Error(`unexpected require: ${name}`)
}

test('the client registers the conversation.view tab id and inject list', async () => {
  const mod = await loadClient()
  assert.equal(mod.VIEW_ID, 'employee-activity')
  assert.deepEqual(mod.inject, ['slots', 'locale', 'remote'])
  assert.equal(typeof mod.apply, 'function')
})

test('zh and en dictionaries cover the same keys', async () => {
  const { __test } = await loadClient()
  const zh = Object.keys(__test.TEXT.zh).sort()
  const en = Object.keys(__test.TEXT.en).sort()
  assert.deepEqual(zh, en)
  // The three category labels exist in both languages.
  for (const key of ['dialogue', 'thinking', 'tool', 'view', 'loadOlder']) {
    assert.ok(__test.TEXT.zh[key], key)
    assert.ok(__test.TEXT.en[key], key)
  }
})

test('every bubble category has an icon and a long bilingual label', async () => {
  const { __test } = await loadClient()
  assert.deepEqual(__test.CATEGORIES.map(row => row.id), ['dialogue', 'thinking', 'tool'])
  for (const row of __test.CATEGORIES) {
    assert.equal(typeof __test.CATEGORY_ICONS[row.id], 'function', row.id)
    assert.ok(__test.TEXT.zh[row.longKey], row.longKey)
    assert.ok(__test.TEXT.en[row.longKey], row.longKey)
    assert.match(row.color, /^#[0-9a-f]{6}$/i, row.id)
    assert.ok(row.tint.includes('rgba('), row.id)
  }
})

test('client filters hide exactly the unchecked categories', async () => {
  const { __test } = await loadClient()
  const events = [
    { id: 'a', category: 'dialogue' },
    { id: 'b', category: 'thinking' },
    { id: 'c', category: 'tool' },
    { id: 'd', category: 'dialogue' },
  ]
  assert.equal(__test.visibleEvents(events, { dialogue: true, thinking: true, tool: true }).length, 4)
  assert.deepEqual(__test.visibleEvents(events, { dialogue: true, thinking: false, tool: false }).map(item => item.id), ['a', 'd'])
  assert.equal(__test.categoryVisible('tool', { tool: false }), false)
  assert.equal(__test.categoryVisible('tool', null), true)
})

test('time and template helpers render stable labels', async () => {
  const { __test } = await loadClient()
  assert.match(__test.timeLabel('2026-12-02T09:27:46.158Z'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.equal(__test.timeLabel(''), '')
  assert.equal(__test.format('对话 {dialogue} · 共 {total} 条', { dialogue: 3, total: 9 }), '对话 3 · 共 9 条')
  assert.equal(__test.format('{missing}', {}), '{missing}')
  assert.equal(__test.taskStatusText(__test.TEXT.zh, 'done'), '已完成')
  assert.equal(__test.taskStatusText(__test.TEXT.en, 'stale'), 'Timed out')
})

test('remote descriptors cover the three Host methods with matching wire names', async () => {
  const { __test } = await loadClient()
  const methods = __test.DESCRIPTORS.map(row => row.method).sort()
  assert.deepEqual(methods, ['activity.page', 'mapping.resolve', 'mapping.syncTitles'])
  for (const row of __test.DESCRIPTORS) {
    assert.equal(row.namespace, 'agentSoftwareSessionUi')
    assert.equal(row.service, 'agentSoftwareSessionUi')
    assert.equal(row.invocation.kind, 'direct')
    assert.deepEqual(row.parameters.map(parameter => parameter.wire), {
      'mapping.resolve': ['sessionId'],
      'mapping.syncTitles': [],
      'activity.page': ['sessionId', 'options'],
    }[row.method])
  }
})
