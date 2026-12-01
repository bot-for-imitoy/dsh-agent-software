/**
 * store.test.mjs — the store's IO contract: atomic JSON, corrupt-file backup,
 * path confinement, JSONL, journal, company state, and the panel snapshot.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createStore, localStamp, normalizeRelativePath } from '../lib/store.js'
import { tempDir, walkFiles } from './helpers.mjs'

/**
 * Create a store rooted in a fresh temporary directory.
 *
 * @param {{ clock?: object, language?: string, templates?: object[] }} [options] store options
 * @returns {{ store: object, dir: string, cleanup: () => void }} fixture
 */
function fixture(options = {}) {
  const { dir, cleanup } = tempDir()
  const store = createStore({
    root: dir,
    language: options.language ?? 'zh-CN',
    templates: options.templates ?? [{ id: 'architect', title: 'Architect', responsibilities: 'design' }],
    getClock: () => options.clock,
  })
  store.ensureLayout()
  return { store, dir, cleanup }
}

test('writeJson/readJson round-trip is atomic and leaves no temp file', () => {
  const { store, dir, cleanup } = fixture()
  try {
    const value = { name: '测试', nested: { count: 2 }, list: [1, 2, 3] }
    store.writeJson('roles/a/profile.json', value)
    assert.deepEqual(store.readJson('roles/a/profile.json'), value)
    assert.equal(store.readJson('roles/a/missing.json', { fallback: true }).fallback, true)

    const files = walkFiles(dir)
    assert.ok(files.includes('roles/a/profile.json'))
    assert.equal(files.some(file => file.includes('.tmp-')), false, `unexpected temp file: ${files.join(', ')}`)
  } finally {
    cleanup()
  }
})

test('broken JSON is renamed to .corrupt-<ts> before throwing', () => {
  const { store, dir, cleanup } = fixture()
  try {
    store.writeJson('broken.json', {})
    writeFileSync(path.join(dir, 'broken.json'), '{"missing": ')
    assert.throws(() => store.readJson('broken.json', null), error => {
      assert.equal(error.code, 'E_CORRUPT_JSON')
      assert.match(error.message, /broken\.json/)
      assert.match(error.message, /corrupt-/)
      return true
    })
    assert.equal(existsSync(path.join(dir, 'broken.json')), false)
    const backups = readdirSync(dir).filter(name => name.startsWith('broken.json.corrupt-'))
    assert.equal(backups.length, 1)
    assert.equal(readFileSync(path.join(dir, backups[0]), 'utf8'), '{"missing": ')
  } finally {
    cleanup()
  }
})

test('relative paths cannot escape the data root', () => {
  const { store, cleanup } = fixture()
  try {
    for (const rel of ['../outside.json', '/etc/passwd', 'a/../../b.json']) {
      assert.throws(() => store.readJson(rel), error => error.code === 'E_PATH', rel)
    }
    assert.throws(() => normalizeRelativePath(''), error => error.code === 'E_PATH')
    assert.throws(() => store.writeJson('a\0b.json', {}), error => error.code === 'E_PATH')
    assert.equal(store.path('roles', 'a').startsWith(store.root), true)
    assert.equal(store.path('').endsWith(path.sep) || store.path('') === store.root, true)
  } finally {
    cleanup()
  }
})

test('JSONL appends, reads with a limit, and reports the bad line', () => {
  const { store, dir, cleanup } = fixture()
  try {
    for (let index = 0; index < 5; index += 1) store.appendJsonl('events/2026-01-01.jsonl', { index })
    assert.deepEqual(store.readJsonl('events/2026-01-01.jsonl'), [
      { index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }, { index: 4 },
    ])
    assert.deepEqual(store.readJsonl('events/2026-01-01.jsonl', { limit: 2 }), [{ index: 3 }, { index: 4 }])
    assert.deepEqual(store.readJsonl('events/missing.jsonl'), [])

    writeFileSync(path.join(dir, 'events/2026-01-01.jsonl'), '{"ok":1}\nnot json\n')
    assert.throws(() => store.readJsonl('events/2026-01-01.jsonl'), error => {
      assert.equal(error.code, 'E_CORRUPT_JSONL')
      assert.match(error.message, /第 2 行/)
      return true
    })
  } finally {
    cleanup()
  }
})

test('list returns sorted names and can filter files by suffix', () => {
  const { store, cleanup } = fixture()
  try {
    store.writeJson('roles/b/state.json', {})
    store.writeJson('roles/a/state.json', {})
    store.writeJson('events/2026-01-02.jsonl', {})
    store.writeJson('events/2026-01-01.jsonl', {})
    assert.deepEqual(store.list('roles'), ['a', 'b'])
    assert.deepEqual(store.list('events', { suffix: '.jsonl' }), ['2026-01-01.jsonl', '2026-01-02.jsonl'])
    assert.deepEqual(store.list('nope'), [])
  } finally {
    cleanup()
  }
})

test('remove is idempotent', () => {
  const { store, cleanup } = fixture()
  try {
    store.writeJson('roles/a/state.json', {})
    store.remove('roles/a')
    store.remove('roles/a')
    assert.deepEqual(store.list('roles'), [])
  } finally {
    cleanup()
  }
})

test('journal writes today\'s file using the clock date and appends sections', () => {
  const clock = { now: () => ({ date: '2026-03-04', time: '09:15' }) }
  const { store, dir, cleanup } = fixture({ clock })
  try {
    store.journal('architect', { title: '架构评审', body: '结论：拆分服务。', tags: ['架构', '评审'] })
    store.journal('architect', { title: '日终总结', body: '今天完成了评审。' })
    const file = path.join(dir, 'journals/2026-03-04/architect.md')
    assert.equal(existsSync(file), true)
    const text = readFileSync(file, 'utf8')
    assert.match(text, /^# architect · 2026-03-04/)
    assert.match(text, /## 09:15 架构评审/)
    assert.match(text, /标签：架构, 评审/)
    assert.match(text, /## 09:15 日终总结/)
    assert.equal(text.match(/^# /gm)?.length, 1, 'header must be written once')
    assert.throws(() => store.journal('../escape', {}), error => error.code === 'E_BAD_ROLE_ID')
  } finally {
    cleanup()
  }
})

test('company state starts from defaults and patchCompanyState shallow-merges', () => {
  const { store, dir, cleanup } = fixture()
  try {
    const initial = store.companyState()
    assert.equal(initial.name, 'AgentSoftware')
    assert.equal(initial.language, 'zh-CN')
    assert.equal(typeof initial.createdAt, 'string')

    const patched = store.patchCompanyState({ name: 'NewCo' })
    assert.equal(patched.name, 'NewCo')
    assert.equal(patched.currency, 'USD')
    assert.equal(typeof patched.updatedAt, 'string')
    assert.deepEqual(store.readJson('company.json').name, 'NewCo')
    assert.throws(() => store.patchCompanyState(null), error => error.code === 'E_IO')
    assert.equal(existsSync(path.join(dir, 'company.json')), true)
  } finally {
    cleanup()
  }
})

test('the virtual day comes from clock.json, never from company.json', () => {
  const { store, dir, cleanup } = fixture()
  try {
    const initial = store.companyState()
    assert.equal(initial.day, null, 'no clock yet → unknown day, not 0')
    assert.equal(initial.dayDate, null)
    assert.equal(initial.ageDays, null)
    assert.equal('dayIndex' in initial, false, 'the duplicate counter must not come back')

    store.writeJson('clock.json', { version: 1, date: '2026-12-02', time: '08:00', dayIndex: 2 })
    const withClock = store.companyState()
    assert.equal(withClock.day, 2)
    assert.equal(withClock.dayDate, '2026-12-02')
    assert.equal(typeof withClock.ageDays, 'number')

    // A stale legacy counter in company.json must not win over the clock.
    store.writeJson('company.json', { ...store.readJson('company.json'), dayIndex: 0 })
    assert.equal(store.companyState().day, 2)
  } finally {
    cleanup()
  }
})

test('templates() returns deep copies and template() misses cleanly', () => {
  const { store, cleanup } = fixture({
    templates: [{ id: 'architect', title: 'Architect', responsibilities: 'design', skills: ['ddd'] }],
  })
  try {
    const copy = store.templates()
    copy[0].title = 'mutated'
    assert.equal(store.template('architect').title, 'Architect')
    assert.equal(store.templates()[0].title, 'Architect')
    assert.equal(store.template('missing'), undefined)
    assert.equal(store.templates().length, 1)
  } finally {
    cleanup()
  }
})

test('localStamp formats a local date/time', () => {
  assert.deepEqual(localStamp(new Date(2026, 0, 2, 3, 4, 5)), { date: '2026-01-02', time: '03:04' })
})

test('panel reports the layout and template count', () => {
  const { store, cleanup } = fixture()
  try {
    store.writeJson('roles/a/state.json', {})
    store.journal('a', { title: 'x' })
    store.appendJsonl('events/2026-01-01.jsonl', { event: 'hour' })
    const panel = store.panel()
    assert.equal(panel.dataDir, store.root)
    assert.equal(panel.language, 'zh-CN')
    assert.equal(panel.templateCount, 1)
    assert.equal(panel.roles, 1)
    assert.equal(panel.journalDays, 1)
    assert.equal(panel.eventFiles, 1)
  } finally {
    cleanup()
  }
})

test('journalEntries reads recent sections newest first with excerpts', () => {
  const { store, cleanup } = fixture()
  try {
    store.journal('architect', { title: '早会', body: '讨论接口。', tags: ['会议'] })
    store.writeJson('roles/architect/state.json', {})
    store.journalEntries('architect')
    // Use the store's own (local) calendar: `journal()` stamps the *local* date,
    // so a UTC slice makes this test fail for eight hours every day at UTC+8
    // midnight. Found exactly that way on 2026-12-02 00:0x.
    const day = localStamp().date
    const file = path.join(store.root, 'journals', day, 'architect.md')
    const text = readFileSync(file, 'utf8')
    assert.match(text, /## /)
    const result = store.journalEntries('architect', { limit: 5, excerptChars: 4 })
    assert.equal(result.roleId, 'architect')
    assert.deepEqual(result.dates, [day])
    assert.equal(result.entries.length, 1)
    assert.equal(result.entries[0].title, '早会')
    assert.deepEqual(result.entries[0].tags, ['会议'])
    assert.equal(result.entries[0].excerpt, '讨论接口…')
    assert.throws(() => store.journalEntries('../escape'), error => error.code === 'E_BAD_ROLE_ID')
    assert.deepEqual(store.journalEntries('nobody', { limit: 5 }).entries, [])
  } finally {
    cleanup()
  }
})
