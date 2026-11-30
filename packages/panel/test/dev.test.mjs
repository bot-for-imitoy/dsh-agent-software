/**
 * dev.test.mjs — developer-mode gating, confirmation, audit, import and reset.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAudit } from '../lib/audit.js'
import { createDev, CONFIRM_WORD } from '../lib/dev.js'
import { createTimeline } from '../lib/timeline.js'
import { logTailView, redactLine } from '../lib/logtail.js'
import { fakeCtx } from './helpers.mjs'

/**
 * Build a fake store with an in-memory file map.
 *
 * @param {Record<string, unknown>} [files] initial files
 * @returns {object} fake store
 */
function fakeStore(files = {}) {
  const data = new Map(Object.entries(files).map(([key, value]) => [key, structuredClone(value)]))
  const backups = []
  const auditLines = []
  return {
    data,
    backups,
    auditLines,
    readJson(rel, fallback) {
      return data.has(rel) ? structuredClone(data.get(rel)) : fallback
    },
    writeJson(rel, value) {
      data.set(rel, structuredClone(value))
    },
    remove(rel) {
      data.delete(rel)
    },
    appendJsonl(rel, record) {
      auditLines.push({ rel, record })
    },
    readJsonl(rel) {
      return auditLines.filter(line => line.rel === rel).map(line => line.record)
    },
    companyState() {
      return { name: 'AgentSoftware', currency: 'USD', dayIndex: 0, notes: [], language: 'zh-CN', createdAt: null }
    },
    backup(options) {
      backups.push(options)
      return { path: options.destPath, bytes: 123, files: 2, format: options.format }
    },
  }
}

/**
 * Build a developer fixture.
 *
 * @param {{ devMode?: boolean, files?: object, clock?: object }} [options] overrides
 * @returns {object} fixture
 */
function fixture(options = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'asp-dev-'))
  const store = fakeStore(options.files ?? { 'company.json': { name: 'Old' }, 'groups.json': { team: { members: [] } } })
  const clock = options.clock ?? {
    panel: () => ({ timers: [{ id: 't1' }, { id: 't2' }] }),
    tick() { clock.ticks += 1 },
    cancelTimer(id) { clock.cancelled.push(id); return true },
    ticks: 0,
    cancelled: [],
  }
  const services = { agentSoftwareStore: store, companyClock: clock }
  const ctx = fakeCtx(services)
  const audit = createAudit({ getStore: () => store })
  const timeline = createTimeline()
  const dev = createDev(ctx, {
    getConfig: () => ({ devMode: options.devMode === true }),
    snapshot: () => ({ panel: { hiddenPanels: [], devMode: options.devMode === true }, services: [] }),
    describe: () => ({ namespaces: [] }),
    audit,
    timeline,
    env: { DSH_HOME: home },
  })
  return { dev, store, clock, home, audit, timeline }
}

test('dev() is refused entirely while devMode is off', async () => {
  const { dev } = fixture({ devMode: false })
  for (const op of ['raw', 'logTail', 'tick.force', 'import.preview', 'import.apply', 'reset']) {
    await assert.rejects(() => dev.dispatch(op, { confirm: CONFIRM_WORD }), error => {
      assert.equal(error.code, 'agentSoftware/dev-required')
      return true
    }, op)
  }
})

test('dangerous operations require the confirmation word while raw reads do not', async () => {
  const { dev, clock } = fixture({ devMode: true })
  const raw = await dev.dispatch('raw')
  assert.equal(raw.contracts.confirmWord, CONFIRM_WORD)
  assert.equal(raw.env.dshHome.length > 0, true)

  await assert.rejects(() => dev.dispatch('tick.force', { confirm: 'yes' }), error => {
    assert.equal(error.code, 'agentSoftware/confirm-required')
    return true
  })
  assert.equal(clock.ticks, 0)

  const ticked = await dev.dispatch('tick.force', { confirm: CONFIRM_WORD })
  assert.equal(clock.ticks, 1)
  assert.ok(ticked.snapshot)
})

test('import.preview validates the target and backs up before showing a diff', async () => {
  const { dev, store } = fixture({ devMode: true })
  await assert.rejects(() => dev.dispatch('import.preview', { file: '../../etc/passwd', json: {} }), error => {
    assert.equal(error.code, 'agentSoftware/rejected')
    return true
  })
  await assert.rejects(() => dev.dispatch('import.preview', { file: 'company.json', json: '{oops' }), error => {
    assert.equal(error.code, 'agentSoftware/rejected')
    return true
  })
  await assert.rejects(() => dev.dispatch('import.preview', { file: 'roles/alice/todos.json', json: { items: 'nope' } }), error => {
    assert.equal(error.code, 'agentSoftware/rejected')
    return true
  })

  const preview = await dev.dispatch('import.preview', { file: 'company.json', json: { name: 'New', extra: true } })
  assert.equal(preview.file, 'company.json')
  assert.deepEqual(preview.diff.addedKeys, ['extra'])
  assert.deepEqual(preview.diff.removedKeys, [])
  assert.equal(store.backups.length, 1)
  assert.match(store.backups[0].destPath, /backups\/agent-software-panel\/import-/)
  assert.equal(store.data.get('company.json').name, 'Old', 'preview must not write')

  await assert.rejects(() => dev.dispatch('import.apply', { previewId: preview.previewId, confirm: 'no' }), error => {
    assert.equal(error.code, 'agentSoftware/confirm-required')
    return true
  })
  const applied = await dev.dispatch('import.apply', { previewId: preview.previewId, confirm: CONFIRM_WORD })
  assert.equal(applied.file, 'company.json')
  assert.equal(store.data.get('company.json').name, 'New')
  await assert.rejects(() => dev.dispatch('import.apply', { previewId: preview.previewId, confirm: CONFIRM_WORD }), error => {
    assert.equal(error.code, 'agentSoftware/preview-missing')
    return true
  })
})

test('reset backs up, then clears the selected target', async () => {
  const { dev, store, clock } = fixture({ devMode: true, files: { 'company.json': { name: 'Old' }, 'groups.json': {}, 'roles/alice/todos.json': { items: [1] } } })

  const company = await dev.dispatch('reset', { target: 'company', confirm: CONFIRM_WORD })
  assert.equal(company.detail.file, 'company.json')
  assert.equal(store.data.get('company.json').name, 'AgentSoftware')
  assert.equal(store.backups.length, 1)

  await dev.dispatch('reset', { target: 'groups', confirm: CONFIRM_WORD })
  assert.equal(store.data.has('groups.json'), false)

  await dev.dispatch('reset', { target: 'clock-timers', confirm: CONFIRM_WORD })
  assert.deepEqual(clock.cancelled, ['t1', 't2'])

  await assert.rejects(() => dev.dispatch('reset', { target: 'role-todos', confirm: CONFIRM_WORD, roleId: '../x' }), error => {
    assert.equal(error.code, 'agentSoftware/rejected')
    return true
  })
  await dev.dispatch('reset', { target: 'role-todos', confirm: CONFIRM_WORD, roleId: 'alice' })
  assert.equal(store.data.has('roles/alice/todos.json'), false)

  await assert.rejects(() => dev.dispatch('reset', { target: 'everything', confirm: CONFIRM_WORD }), error => {
    assert.equal(error.code, 'agentSoftware/rejected')
    return true
  })
})

test('audit records allowed and refused attempts without values', async () => {
  const { dev, store } = fixture({ devMode: true })
  await dev.dispatch('import.preview', { file: 'company.json', json: { name: 'Secret-ish' } })
  await assert.rejects(() => dev.dispatch('reset', { target: 'company', confirm: 'nope' }))
  const actions = store.auditLines.map(line => line.record.action)
  assert.ok(actions.includes('dev.import.preview'))
  assert.ok(actions.includes('dev.reset'))
  const serialized = JSON.stringify(store.auditLines)
  assert.equal(serialized.includes('Secret-ish'), false, 'audit must not copy imported values')
})

test('log tail reads the newest startup log and redacts credentials', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'asp-log-'))
  const dir = path.join(home, 'logs')
  mkdirSync(dir)
  writeFileSync(path.join(dir, 'startup-a.log'), 'old\n')
  const old = new Date(Date.now() - 60_000)
  utimesSync(path.join(dir, 'startup-a.log'), old, old)
  writeFileSync(path.join(dir, 'startup-b.log'), [
    'password=hunter2',
    'Authorization: Bearer abc.def.ghi',
    'api key sk-1234567890abcdef',
    'url?token=ZXhhbXBsZQ',
    '{"secret":"json-secret"}',
    'normal line',
  ].join('\n'))
  const view = logTailView({ env: { DSH_HOME: home } })
  assert.equal(view.available, true)
  assert.match(view.file, /startup-b\.log$/)
  const text = view.lines.join('\n')
  assert.equal(text.includes('hunter2'), false)
  assert.equal(text.includes('abc.def.ghi'), false)
  assert.equal(text.includes('sk-1234567890abcdef'), false)
  assert.equal(text.includes('ZXhhbXBsZQ'), false)
  assert.equal(text.includes('json-secret'), false)
  assert.ok(view.lines.includes('normal line'))
})

test('redactLine handles the documented credential shapes', () => {
  assert.equal(redactLine('password: xyz'), 'password: ***')
  assert.equal(redactLine('token=abc'), 'token=***')
  assert.equal(redactLine('Bearer xyz'), 'Bearer ***')
  assert.equal(redactLine('sk-abcdef123456'), 'sk-***')
  assert.equal(redactLine('nothing to hide'), 'nothing to hide')
})

test('createAudit keeps a bounded newest-first view', () => {
  const store = fakeStore()
  const audit = createAudit({ getStore: () => store })
  for (let index = 0; index < 5; index += 1) audit.record({ action: 'x', target: String(index) })
  const list = audit.list(3)
  assert.equal(list.length, 3)
  assert.deepEqual(list.map(row => row.target), ['2', '3', '4'])
  assert.equal(store.auditLines.length, 5)
})
