/**
 * memory.test.mjs — normal, error, permission, export, and corruption paths.
 */
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { describe, it } from 'node:test'
import {
  forget,
  memoryExport,
  memoryList,
  recall,
  remember,
  tokenize,
} from '../lib/memory.js'
import { createFakeRoles, createFakeStore, environment, makeRole } from './helpers.mjs'

/**
 * Build an environment and dispose its temporary root.
 *
 * @param {import('node:test').TestContext} t test context
 * @param {object} [options] environment options
 * @returns {any} environment
 */
function fixture(t, options = {}) {
  const env = environment(options)
  t.after(() => env.store.dispose())
  return env
}

describe('remember', () => {
  it('appends to roles/<roleId>/memory.jsonl with tags, keys, and importance', async t => {
    const env = fixture(t)
    const result = await remember({
      text: '部署流程：先备份数据库，再滚动重启。',
      tags: ['部署', '运维'],
      importance: 5,
      source: 'task-1',
    }, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.match(result.id, /^mem-/)
    assert.equal(result.count, 1)
    assert.equal(result.importance, 5)
    assert.ok(result.keys.includes('部署'), result.keys.join(','))

    const raw = env.store.readText('roles/ada/memory.jsonl')
    const lines = raw.trim().split('\n')
    assert.equal(lines.length, 1)
    const record = JSON.parse(lines[0])
    assert.equal(record.roleId, 'ada')
    assert.equal(record.importance, 5)
    assert.deepEqual(record.tags, ['部署', '运维'])
    assert.equal(record.date, '2026-11-27')
    assert.equal(record.source, 'task-1')

    const listed = await memoryList({}, env)
    assert.equal(listed.ok, true)
    assert.equal(listed.total, 1)
    assert.equal(listed.items[0].id, result.id)
  })

  it('dedupes identical text inside the window and accepts it after the window', async t => {
    let current = Date.parse('2026-11-27T12:00:00.000Z')
    const env = fixture(t, { now: () => new Date(current) })
    const first = await remember({ text: '同一句话' }, env)
    current += 1_000
    const duplicate = await remember({ text: '同一句话' }, env)
    assert.equal(duplicate.ok, true)
    assert.equal(duplicate.duplicate, true)
    assert.equal(duplicate.id, first.id)
    assert.equal(env.store.readText('roles/ada/memory.jsonl').trim().split('\n').length, 1)

    current += 61_000
    const second = await remember({ text: '同一句话' }, env)
    assert.equal(second.duplicate, undefined)
    assert.notEqual(second.id, first.id)
    assert.equal(second.count, 2)
  })

  it('rejects bad arguments, oversized text, and the entry limit', async t => {
    const env = fixture(t)
    assert.equal((await remember({ text: '' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await remember({ text: 'x', tags: 'a' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await remember({ text: 'x', keys: 'a' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await remember({ text: 'x', importance: 9 }, env)).code, 'E_BAD_ARGS')
    assert.equal((await remember({ text: 'x'.repeat(10) }, { ...env, getConfig: () => ({ maxTextChars: 5 }) })).code, 'E_TOO_LARGE')

    const capped = environment({ store: env.store, roles: env.roles, config: { maxEntries: 1 } })
    await remember({ text: '第一条' }, capped)
    assert.equal((await remember({ text: '第二条' }, capped)).code, 'E_MEMORY_LIMIT')
  })
})

describe('recall', () => {
  it('matches Chinese bigrams, English words, and explicit keys', async t => {
    const env = fixture(t)
    await remember({ text: '部署流程：先备份数据库，再滚动重启。', tags: ['部署'] }, env)
    await remember({ text: '客户偏好邮件沟通，不要打电话。', tags: ['客户'] }, env)
    await remember({ text: 'rollback plan: restore the previous image', keys: ['rollback'] }, env)

    const chinese = await recall({ query: '部署' }, env)
    assert.equal(chinese.ok, true, JSON.stringify(chinese))
    assert.equal(chinese.count, 1)
    assert.equal(chinese.results[0].tags[0], '部署')
    assert.match(chinese.results[0].snippet, /部署/)

    const english = await recall({ query: 'rollback' }, env)
    assert.equal(english.count, 1)

    const tagged = await recall({ query: '备份', tags: ['客户'] }, env)
    assert.equal(tagged.count, 0)

    const noMatch = await recall({ query: '不存在的词' }, env)
    assert.equal(noMatch.ok, true)
    assert.equal(noMatch.count, 0)
  })

  it('supports and/or mode and limits', async t => {
    const env = fixture(t)
    await remember({ text: '部署前要备份，回滚脚本也要准备' }, env)
    await remember({ text: '部署后观察十分钟' }, env)

    const orMode = await recall({ query: '部署 回滚', mode: 'or' }, env)
    assert.equal(orMode.count, 2)
    const andMode = await recall({ query: '部署 回滚', mode: 'and' }, env)
    assert.equal(andMode.count, 1)

    const limited = await recall({ query: '部署', limit: 1 }, env)
    assert.equal(limited.count, 1)
  })

  it('rejects empty/punctuation-only queries and bad options', async t => {
    const env = fixture(t)
    assert.equal((await recall({ query: '' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await recall({ query: '!!!' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await recall({ query: 'x' }, env)).code, 'E_BAD_ARGS', 'single ASCII char is not a token')
    assert.equal((await recall({ query: '部署', mode: 'xor' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await recall({ query: '部署', limit: 0 }, env)).code, 'E_BAD_ARGS')
    assert.equal((await recall({ query: '部署', limit: 99 }, env)).code, 'E_BAD_ARGS')
    assert.equal((await recall({ query: '部署', tags: 'x' }, env)).code, 'E_BAD_ARGS')
  })

  it('tokenizes ASCII words and CJK bigrams', () => {
    assert.deepEqual(tokenize('Deploy 部署流程'), ['deploy', '部署', '署流', '流程'])
  })
})

describe('memory_list / forget', () => {
  it('lists newest first and filters by tag and since', async t => {
    let current = Date.parse('2026-11-27T10:00:00.000Z')
    const env = fixture(t, { now: () => new Date(current) })
    await remember({ text: '第一条', tags: ['a'] }, env)
    current += 60_000
    await remember({ text: '第二条', tags: ['b'] }, env)
    current += 60_000
    await remember({ text: '第三条', tags: ['a'] }, env)

    const listed = await memoryList({}, env)
    assert.equal(listed.items[0].text, '第三条')
    assert.equal(listed.items[2].text, '第一条')
    const tagged = await memoryList({ tag: 'a' }, env)
    assert.equal(tagged.total, 2)
    const since = await memoryList({ since: '2026-11-27T10:01:30.000Z' }, env)
    assert.equal(since.total, 1)
    assert.equal((await memoryList({ since: 'nope' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await memoryList({ limit: 0 }, env)).code, 'E_BAD_ARGS')
  })

  it('deletes one entry with an atomic rewrite and refuses an unknown id', async t => {
    const env = fixture(t)
    const first = await remember({ text: '要删掉的' }, env)
    const second = await remember({ text: '保留的' }, env)

    const deleted = await forget({ id: first.id }, env)
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    assert.equal(deleted.count, 1)
    const lines = env.store.readText('roles/ada/memory.jsonl').trim().split('\n')
    assert.equal(lines.length, 1)
    assert.equal(JSON.parse(lines[0]).id, second.id)

    assert.equal((await forget({ id: first.id }, env)).code, 'E_NO_MEMORY')
    assert.equal((await forget({}, env)).code, 'E_BAD_ARGS')
  })
})

describe('memory_export', () => {
  it('writes json, jsonl, and markdown into the data directory', async t => {
    const env = fixture(t)
    await remember({ text: '导出内容一', tags: ['x'] }, env)
    await remember({ text: '导出内容二' }, env)

    const json = await memoryExport({}, env)
    assert.equal(json.ok, true, JSON.stringify(json))
    assert.match(json.path, /^exports\/memory\/ada-.*\.json$/)
    assert.equal(env.store.exists(json.path), true)
    const parsed = JSON.parse(env.store.readText(json.path))
    assert.equal(parsed.count, 2)
    assert.equal(parsed.entries.length, 2)

    const jsonl = await memoryExport({ format: 'jsonl', destPath: 'exports/custom/ada.jsonl' }, env)
    assert.equal(jsonl.ok, true, JSON.stringify(jsonl))
    assert.equal(jsonl.path, 'exports/custom/ada.jsonl')
    assert.equal(env.store.readText(jsonl.path).trim().split('\n').length, 2)

    const markdown = await memoryExport({ format: 'markdown', limit: 1 }, env)
    assert.equal(markdown.ok, true)
    assert.match(env.store.readText(markdown.path), /^# 长期记忆/)
    assert.equal(markdown.entries, 1)
  })

  it('rejects absolute and escaping destinations', async t => {
    const env = fixture(t)
    await remember({ text: 'x' }, env)
    assert.equal((await memoryExport({ destPath: '/tmp/evil.json' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await memoryExport({ destPath: '../evil.json' }, env)).code, 'E_PATH')
    assert.equal((await memoryExport({ format: 'xml' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await memoryExport({ limit: 0 }, env)).code, 'E_BAD_ARGS')
  })

  it('never overwrites runtime data outside the export area', async t => {
    // MEM-1 regression. Before the guard, `destPath` only had to be a relative
    // path inside the data root, so an export could atomically replace
    // `company.json` or a role's `memory.jsonl`. Each case asserts the *side
    // effect* (bytes and mtime unchanged), not just the error code: a guard
    // that rejected late, after `atomicWrite`, would still pass a code-only
    // assertion.
    const env = fixture(t)
    await remember({ text: '导出前记忆' }, env)
    env.store.writeJson('company.json', { name: 'AgentSoftware', dayIndex: 7 })
    const sentinel = JSON.stringify({ name: 'AgentSoftware', dayIndex: 7 }, null, 2) + '\n'
    const memoryLog = env.store.readText('roles/ada/memory.jsonl')
    const protectedFiles = {
      'company.json': sentinel,
      'roles/ada/memory.jsonl': memoryLog,
    }
    const snapshot = () => Object.fromEntries(Object.keys(protectedFiles).map(rel => {
      const file = env.store.path(rel)
      return [rel, { text: readFileSync(file, 'utf8'), mtimeMs: statSync(file).mtimeMs }]
    }))
    const before = snapshot()

    const rejected = [
      'company.json',
      'roles/x/memory.jsonl',
      'roles/ada/memory.jsonl',
      'exports/../roles/x/memory.jsonl',
      'mail/inbox.jsonl',
      'hr/roster.jsonl',
    ]
    for (const destPath of rejected) {
      const result = await memoryExport({ destPath }, env)
      assert.notEqual(result.ok, true, `${destPath} must be rejected: ${JSON.stringify(result)}`)
      assert.equal(result.code, 'E_PATH', `${destPath} → ${result.code}`)
    }

    const after = snapshot()
    for (const rel of Object.keys(protectedFiles)) {
      assert.equal(after[rel].text, before[rel].text, `${rel} content changed`)
      assert.equal(after[rel].mtimeMs, before[rel].mtimeMs, `${rel} mtime changed`)
    }
  })

  it('still exports to the export area, including .jsonl', async t => {
    // Positive side of MEM-1: the guard must not break the jsonl format, whose
    // default destination is itself a `.jsonl` file under the export area.
    const env = fixture(t)
    await remember({ text: '正向' }, env)

    const custom = await memoryExport({ format: 'jsonl', destPath: 'exports/custom/ada.jsonl' }, env)
    assert.equal(custom.ok, true, JSON.stringify(custom))
    assert.equal(custom.path, 'exports/custom/ada.jsonl')

    const byDefault = await memoryExport({ format: 'jsonl' }, env)
    assert.equal(byDefault.ok, true, JSON.stringify(byDefault))
    assert.match(byDefault.path, /^exports\/memory\/ada-.*\.jsonl$/)
    assert.equal(env.store.exists(byDefault.path), true)
  })
})

describe('identity, isolation, and degradation', () => {
  it('requires a role and refuses retired roles', async t => {
    const env = fixture(t)
    assert.equal((await remember({ text: 'x' }, { ...env, agent: { id: 'human-root' } })).code, 'E_NO_ROLE')
    assert.equal((await recall({ query: 'xx' }, { ...env, agent: { id: 'human-root' } })).code, 'E_NO_ROLE')

    const store = createFakeStore()
    t.after(() => store.dispose())
    const roles = createFakeRoles({ roles: [makeRole({ retired: true })] })
    const retired = environment({ store, roles, agent: { id: 'session-ada' } })
    assert.equal((await remember({ text: 'x' }, retired)).code, 'E_ROLE_RETIRED')
  })

  it('keeps roles isolated and returns E_NO_STORE without a store', async t => {
    const env = fixture(t)
    await remember({ text: 'Ada 的秘密' }, env)
    const bob = { ...env, agent: { id: 'session-bob' } }
    const bobRecall = await recall({ query: '秘密' }, bob)
    assert.equal(bobRecall.count, 0)

    const bare = { ...env, ctx: { get: () => undefined, logger: env.ctx.logger } }
    for (const result of [
      await remember({ text: 'x' }, bare),
      await recall({ query: 'xx' }, bare),
      await memoryList({}, bare),
      await memoryExport({}, bare),
      await forget({ id: 'x' }, bare),
    ]) {
      assert.equal(result.code, 'E_NO_STORE')
    }
  })

  it('reports a corrupt memory file as E_STORE instead of throwing', async t => {
    const env = fixture(t)
    env.store.writeRaw('roles/ada/memory.jsonl', 'this is not json\n')
    assert.equal((await remember({ text: 'x' }, env)).code, 'E_STORE')
    assert.equal((await recall({ query: 'xx' }, env)).code, 'E_STORE')
    assert.equal((await memoryList({}, env)).code, 'E_STORE')
    assert.equal((await forget({ id: 'x' }, env)).code, 'E_STORE')
  })
})
