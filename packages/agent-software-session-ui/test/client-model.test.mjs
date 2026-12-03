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

test('stripSubagentOrigin removes only the navigation marker, keeps titles', async () => {
  const { __test } = await loadClient()
  const snapshot = {
    byId: {
      'sess-emp': { id: 'sess-emp', origin: 'subagent', displayTitle: 'CEO', parentId: 'sess-parent' },
      'sess-human': { id: 'sess-human', displayTitle: '验证招聘申请批准降级链路' },
      'sess-null': null,
    },
  }
  const next = __test.stripSubagentOrigin(snapshot)
  assert.equal(next.byId['sess-emp'].origin, undefined, 'origin marker must be gone')
  assert.equal(next.byId['sess-emp'].displayTitle, 'CEO', 'the employee name must survive')
  assert.equal(next.byId['sess-emp'].parentId, 'sess-parent', 'parent linkage must survive (open semantics)')
  assert.equal(next.byId['sess-human'].displayTitle, '验证招聘申请批准降级链路')
  assert.equal(next.byId['sess-null'], null)
  // Idempotent: a second pass returns the identical snapshot (no loop).
  assert.equal(__test.stripSubagentOrigin(next), next)
  // Untouched snapshots keep identity (no needless re-render).
  const clean = { byId: { a: { id: 'a' } } }
  assert.equal(__test.stripSubagentOrigin(clean), clean)
})

test('showSubagentRows sweeps once per store push and unsubscribes cleanly', async () => {
  const { __test } = await loadClient()
  let state = { byId: { 's1': { id: 's1', origin: 'subagent', displayTitle: 'CFO' } } }
  const listeners = new Set()
  let sets = 0
  const store = {
    getSnapshot: () => state,
    set: next => { sets += 1; state = next; for (const fn of listeners) fn() },
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
  }
  const unsubscribe = __test.showSubagentRows(store)
  assert.equal(state.byId.s1.origin, undefined, 'initial sweep strips the marker')
  assert.equal(sets, 1)
  // A server push re-introduces the marker -> stripped again.
  state = { byId: { 's1': { id: 's1', origin: 'subagent', displayTitle: 'CFO' } } }
  for (const fn of listeners) fn()
  assert.equal(state.byId.s1.origin, undefined)
  assert.equal(sets, 2)
  unsubscribe()
  assert.equal(listeners.size, 0)
})
