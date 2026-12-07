/**
 * note.test.mjs — unit tests for note write/read/list/search, identity,
 * frontmatter, path safety and the tool schemas.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  callerRoleId,
  CODES,
  DEFAULT_MAX_NOTE_BYTES,
  DEFAULT_SNIPPET_RADIUS,
  formatNote,
  makeSnippet,
  MAX_TITLE_CHARS,
  normalizeConfig,
  normalizeNoteName,
  normalizeTags,
  normalizeTitle,
  noteFilePath,
  noteList,
  noteRead,
  noteSearch,
  noteWrite,
  parseNoteText,
  slugForTitle,
} from '../lib/note.js'
import {
  createCtx,
  createFakeRoles,
  createFakeStore,
  environment,
  makeTempRoot,
  noteFile,
  writeRawNote,
} from './helpers.mjs'

/**
 * Seed one valid note with fixed timestamps.
 *
 * @param {string} root data root
 * @param {string} roleId role id
 * @param {string} name file name
 * @param {{ title: string, content: string, tags?: string[], created?: string, updated?: string }} fields note fields
 * @returns {string} absolute path
 */
function seedNote(root, roleId, name, {
  title,
  content,
  tags = [],
  created = '2026-01-01T00:00:00.000Z',
  updated = created,
}) {
  return writeRawNote(root, roleId, name, formatNote({ title, content, tags, created, updated }))
}

describe('note_write', () => {
  it('writes Chinese title, normalized tags and exact body with frontmatter', async (t) => {
    const env = environment(t)
    const result = await noteWrite({
      title: '  项目   计划  ',
      content: '第一行\n第二行\n',
      tags: ['alpha', ' beta ', 'alpha'],
    }, env)

    assert.equal(result.ok, true)
    assert.equal(result.name, '项目-计划.md')
    assert.equal(result.title, '项目 计划')
    assert.equal(result.path, 'roles/role-a/notes/项目-计划.md')
    assert.match(result.created, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    assert.equal(result.created, result.updated)

    const raw = readFileSync(noteFile(env.root, 'role-a', '项目-计划.md'), 'utf8')
    assert.ok(raw.startsWith('---\ntitle: 项目 计划\ncreated: '))
    assert.ok(raw.includes('\ntags: alpha, beta\n---\n\n第一行\n第二行\n'))
  })

  it('appends -2 and -3 instead of overwriting a duplicate title', async (t) => {
    const env = environment(t)
    const first = await noteWrite({ title: '周报', content: '一' }, env)
    const second = await noteWrite({ title: '周报', content: '二' }, env)
    const third = await noteWrite({ title: '周报', content: '三' }, env)

    assert.equal(first.name, '周报.md')
    assert.equal(second.name, '周报-2.md')
    assert.equal(third.name, '周报-3.md')
    assert.equal(readFileSync(noteFile(env.root, 'role-a', '周报-2.md'), 'utf8').includes('二'), true)
    assert.equal(readFileSync(noteFile(env.root, 'role-a', '周报-3.md'), 'utf8').includes('三'), true)
  })

  it('lowercases, hyphenates whitespace and drops punctuation for the slug', async (t) => {
    const env = environment(t)
    const result = await noteWrite({ title: '  Hello,   World!  ', content: 'x' }, env)
    assert.equal(result.name, 'hello-world.md')
    assert.equal(slugForTitle('中文 标题 123'), '中文-标题-123')
    assert.equal([...slugForTitle('A'.repeat(100))].length, 60)
  })

  it('falls back to note-<hash> when the title has no slug characters', async (t) => {
    const env = environment(t)
    const result = await noteWrite({ title: '!!!', content: 'x' }, env)
    assert.match(result.name, /^note-[0-9a-f]{8}\.md$/)
    assert.equal(result.name, `${slugForTitle('!!!')}.md`)
  })

  it('rejects empty or malformed arguments before touching services', async () => {
    const ctx = createCtx({})
    const cases = [
      [{ title: '', content: 'x' }, 'empty title'],
      [{ title: '   ', content: 'x' }, 'blank title'],
      [{ title: 42, content: 'x' }, 'non-string title'],
      [{ title: 't', content: '' }, 'empty content'],
      [{ title: 't', content: '   ' }, 'blank content'],
      [{ title: 't', content: 42 }, 'non-string content'],
      [{ title: 't', content: 'x', tags: 'tag' }, 'non-array tags'],
      [{ title: 't', content: 'x', tags: ['ok', 1] }, 'non-string tag'],
      [{ title: 'a'.repeat(MAX_TITLE_CHARS + 1), content: 'x' }, 'title too long'],
    ]
    for (const [args, label] of cases) {
      const result = await noteWrite(args, { ctx, agent: {} })
      assert.equal(result.code, CODES.BAD_ARGS, label)
    }
  })

  it('reports E_TOO_LARGE using UTF-8 bytes and writes nothing', async (t) => {
    const env = environment(t, { config: { maxNoteBytes: 10 } })
    const result = await noteWrite({ title: '大', content: '你好世界' }, env)

    assert.equal(result.code, CODES.TOO_LARGE)
    assert.equal(result.bytes, 12)
    assert.equal(result.max, 10)
    assert.deepEqual(env.store.list('roles/role-a/notes', { suffix: '.md' }), [])
  })

  it('reports E_NOTE_LIMIT at maxNotes', async (t) => {
    const env = environment(t, { config: { maxNotes: 1 } })
    assert.equal((await noteWrite({ title: '一', content: 'x' }, env)).ok, true)
    const second = await noteWrite({ title: '二', content: 'y' }, env)
    assert.equal(second.code, CODES.NOTE_LIMIT)
    assert.equal(second.count, 1)
    assert.equal(second.max, 1)
  })
})

describe('identity and missing services', () => {
  const handlers = [
    ['note_write', noteWrite, { title: 't', content: 'x' }],
    ['note_read', noteRead, { name: 'x.md' }],
    ['note_list', noteList, {}],
    ['note_search', noteSearch, { query: 'x' }],
  ]

  it('returns E_NO_STORE from every tool when the store is missing', async () => {
    const env = { ctx: createCtx({ agentSoftwareRoles: createFakeRoles() }), agent: {}, getConfig: () => ({}), log: () => {} }
    for (const [label, handler, args] of handlers) {
      const result = await handler(args, env)
      assert.equal(result.code, CODES.NO_STORE, label)
    }
  })

  it('returns E_NO_ROLE from every tool when the roles service is missing', async (t) => {
    const root = makeTempRoot(t)
    const env = {
      ctx: createCtx({ agentSoftwareStore: createFakeStore(root) }),
      agent: {},
      getConfig: () => ({}),
      log: () => {},
    }
    for (const [label, handler, args] of handlers) {
      const result = await handler(args, env)
      assert.equal(result.code, CODES.NO_ROLE, label)
    }
  })

  it('returns E_NO_ROLE when resolveCaller returns nothing', async (t) => {
    const env = environment(t, { roles: createFakeRoles({ roleId: null }) })
    for (const [label, handler, args] of handlers) {
      const result = await handler(args, env)
      assert.equal(result.code, CODES.NO_ROLE, label)
    }
  })

  it('returns E_NO_ROLE for an unsafe role id and creates no directory', async (t) => {
    const env = environment(t, { roles: createFakeRoles({ roleId: '../escape' }) })
    const result = await noteWrite({ title: 't', content: 'x' }, env)
    assert.equal(result.code, CODES.NO_ROLE)
    assert.deepEqual(env.store.list('roles'), [])
  })

  it('validates arguments before checking services', async () => {
    const ctx = createCtx({})
    assert.equal((await noteWrite({ title: '', content: '' }, { ctx })).code, CODES.BAD_ARGS)
    assert.equal((await noteRead({}, { ctx })).code, CODES.BAD_ARGS)
    assert.equal((await noteSearch({ query: '   ' }, { ctx })).code, CODES.BAD_ARGS)
    assert.equal((await noteList({ limit: 0 }, { ctx })).code, CODES.BAD_ARGS)
  })
})

describe('note_read', () => {
  it('reads by name without .md and returns tags, timestamps, body and bytes', async (t) => {
    const env = environment(t)
    await noteWrite({ title: '会议 记录', content: '第一行\n第二行', tags: ['a', 'b'] }, env)

    const result = await noteRead({ name: '会议-记录' }, env)
    assert.equal(result.ok, true)
    assert.equal(result.name, '会议-记录.md')
    assert.equal(result.title, '会议 记录')
    assert.deepEqual(result.tags, ['a', 'b'])
    assert.match(result.created, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(result.created, result.updated)
    assert.equal(result.content, '第一行\n第二行')
    assert.equal(result.bytes, Buffer.byteLength('第一行\n第二行', 'utf8'))
  })

  it('reads by a unique title, case-insensitively and trimmed', async (t) => {
    const env = environment(t)
    await noteWrite({ title: '会议 记录', content: '正文' }, env)

    const result = await noteRead({ title: '  会议 记录 ' }, env)
    assert.equal(result.ok, true)
    assert.equal(result.name, '会议-记录.md')
  })

  it('prefers name over title', async (t) => {
    const env = environment(t)
    seedNote(env.root, 'role-a', 'a.md', { title: '甲', content: 'A 的内容' })
    seedNote(env.root, 'role-a', 'b.md', { title: '乙', content: 'B 的内容' })

    const result = await noteRead({ name: 'a', title: '乙' }, env)
    assert.equal(result.ok, true)
    assert.equal(result.name, 'a.md')
    assert.equal(result.content, 'A 的内容')
  })

  it('returns E_NO_NOTE with available names when the name is missing', async (t) => {
    const env = environment(t)
    seedNote(env.root, 'role-a', 'a.md', { title: '甲', content: 'x' })
    const result = await noteRead({ name: 'missing.md' }, env)
    assert.equal(result.code, CODES.NO_NOTE)
    assert.deepEqual(result.available, ['a.md'])
  })

  it('returns E_NO_NOTE when the title does not match', async (t) => {
    const env = environment(t)
    seedNote(env.root, 'role-a', 'a.md', { title: '甲', content: 'x' })
    const result = await noteRead({ title: '不存在' }, env)
    assert.equal(result.code, CODES.NO_NOTE)
    assert.deepEqual(result.available, ['a.md'])
  })

  it('caps available at 10 names', async (t) => {
    const env = environment(t)
    for (let index = 0; index < 12; index += 1) {
      seedNote(env.root, 'role-a', `n-${String(index).padStart(2, '0')}.md`, { title: `标题 ${index}`, content: 'x' })
    }
    const result = await noteRead({ name: 'missing.md' }, env)
    assert.equal(result.code, CODES.NO_NOTE)
    assert.equal(result.available.length, 10)
  })

  it('returns E_AMBIGUOUS with all candidate names for duplicate titles', async (t) => {
    const env = environment(t)
    seedNote(env.root, 'role-a', 'dup-a.md', { title: '重复 标题', content: 'x' })
    seedNote(env.root, 'role-a', 'dup-b.md', { title: '  重复 标题  ', content: 'y' })

    const result = await noteRead({ title: '重复 标题' }, env)
    assert.equal(result.code, CODES.AMBIGUOUS)
    assert.deepEqual(result.candidates, ['dup-a.md', 'dup-b.md'])
  })

  it('returns E_STORE for bad frontmatter instead of crashing', async (t) => {
    const env = environment(t)
    writeRawNote(env.root, 'role-a', 'bad.md', '这不是 frontmatter\n')
    writeRawNote(env.root, 'role-a', 'no-title.md', '---\ntitle:\n---\n正文')

    assert.equal((await noteRead({ name: 'bad.md' }, env)).code, CODES.STORE)
    assert.equal((await noteRead({ name: 'no-title.md' }, env)).code, CODES.STORE)
  })

  it('returns E_NO_NOTE when the file disappeared after listing', async (t) => {
    const env = environment(t)
    const file = seedNote(env.root, 'role-a', 'gone.md', { title: '消失', content: 'x' })
    rmSync(file, { force: true })
    const result = await noteRead({ name: 'gone.md' }, env)
    assert.equal(result.code, CODES.NO_NOTE)
  })

  it('rejects malformed arguments', async () => {
    const ctx = createCtx({})
    assert.equal((await noteRead({}, { ctx })).code, CODES.BAD_ARGS)
    assert.equal((await noteRead({ name: 42 }, { ctx })).code, CODES.BAD_ARGS)
    assert.equal((await noteRead({ title: 42 }, { ctx })).code, CODES.BAD_ARGS)
    assert.equal((await noteRead({ name: '   ' }, { ctx })).code, CODES.BAD_ARGS)
  })

  it('rejects traversal and absolute names without reading outside the notes dir', async (t) => {
    const env = environment(t)
    const outside = path.join(path.dirname(env.root), `outside-note-${process.pid}-${Date.now()}.md`)
    writeFileSync(outside, 'TOP SECRET', 'utf8')
    try {
      const attacks = [
        '../../etc/passwd',
        '/etc/passwd',
        '..\\..\\etc\\passwd',
        '../' + path.basename(outside),
        '..',
        '.md',
        'a/b.md',
      ]
      for (const name of attacks) {
        const result = await noteRead({ name }, env)
        assert.ok([CODES.BAD_ARGS, CODES.PATH].includes(result.code), `${name}: ${result.code}`)
        assert.equal(JSON.stringify(result).includes('TOP SECRET'), false, name)
      }
    } finally {
      rmSync(outside, { force: true })
    }
  })
})

describe('note_list', () => {
  it('lists newest first with fields and honours limit', async (t) => {
    const env = environment(t)
    seedNote(env.root, 'role-a', 'old.md', {
      title: '旧', content: 'old', tags: ['x'], updated: '2026-01-02T00:00:00.000Z',
    })
    seedNote(env.root, 'role-a', 'new.md', {
      title: '新', content: 'new', updated: '2026-01-04T00:00:00.000Z',
    })

    const all = await noteList({}, env)
    assert.equal(all.ok, true)
    assert.deepEqual(all.notes.map(note => note.name), ['new.md', 'old.md'])
    assert.deepEqual(all.notes[0], {
      name: 'new.md',
      title: '新',
      tags: [],
      updated: '2026-01-04T00:00:00.000Z',
      bytes: 3,
    })

    const limited = await noteList({ limit: 1 }, env)
    assert.equal(limited.count, 1)
    assert.deepEqual(limited.notes.map(note => note.name), ['new.md'])
  })

  it('returns an empty page for an empty notes directory', async (t) => {
    const env = environment(t)
    assert.deepEqual(await noteList({}, env), { ok: true, notes: [], count: 0 })
  })

  it('lists a bad-frontmatter file with a filename fallback instead of failing', async (t) => {
    const env = environment(t)
    seedNote(env.root, 'role-a', 'good.md', { title: '好', content: 'ok' })
    writeRawNote(env.root, 'role-a', 'bad.md', 'plain text')

    const result = await noteList({}, env)
    assert.equal(result.ok, true)
    const bad = result.notes.find(note => note.name === 'bad.md')
    assert.equal(bad.title, 'bad')
    assert.deepEqual(bad.tags, [])
    assert.equal(bad.bytes, Buffer.byteLength('plain text', 'utf8'))
  })

  it('rejects out-of-range limits', async () => {
    const ctx = createCtx({})
    for (const limit of [0, 201, 1.5, '5']) {
      assert.equal((await noteList({ limit }, { ctx })).code, CODES.BAD_ARGS, String(limit))
    }
  })
})

describe('note_search', () => {
  it('matches title and body case-insensitively with where and original-case snippet', async (t) => {
    const env = environment(t)
    seedNote(env.root, 'role-a', 'alpha.md', { title: 'Alpha 计划', content: '第一段\n第二段 Alpha 关键词。\n第三段' })
    seedNote(env.root, 'role-a', 'beta.md', { title: 'Beta', content: '正文 alpha 出现' })
    seedNote(env.root, 'role-a', 'title-only.md', { title: 'ALPHA 标题', content: '没有' })
    seedNote(env.root, 'role-a', 'none.md', { title: 'Gamma', content: 'delta' })

    const result = await noteSearch({ query: 'alpha' }, env)
    assert.equal(result.ok, true)
    const byName = Object.fromEntries(result.matches.map(match => [match.name, match]))
    assert.equal(byName['alpha.md'].where, 'both')
    assert.equal(byName['beta.md'].where, 'body')
    assert.equal(byName['title-only.md'].where, 'title')
    assert.equal(byName['none.md'], undefined)
    assert.ok(byName['alpha.md'].snippet.includes('Alpha'))
    assert.equal(byName['alpha.md'].snippet.includes('\n'), false)
    assert.ok(byName['title-only.md'].snippet.includes('ALPHA'))
  })

  it('is case-insensitive for the query', async (t) => {
    const env = environment(t)
    seedNote(env.root, 'role-a', 'alpha.md', { title: 'Alpha', content: 'body' })
    const upper = await noteSearch({ query: 'ALPHA' }, env)
    const lower = await noteSearch({ query: 'alpha' }, env)
    assert.equal(upper.count, 1)
    assert.equal(lower.count, 1)
    assert.equal(upper.matches[0].name, lower.matches[0].name)
  })

  it('uses searchSnippetRadius and marks truncation with ellipses', async (t) => {
    const env = environment(t, { config: { searchSnippetRadius: 20 } })
    seedNote(env.root, 'role-a', 'long.md', {
      title: '长文',
      content: `${'前'.repeat(50)}关键词${'后'.repeat(50)}`,
    })
    const result = await noteSearch({ query: '关键词' }, env)
    const snippet = result.matches[0].snippet
    assert.ok(snippet.startsWith('…'), snippet)
    assert.ok(snippet.endsWith('…'), snippet)
    assert.ok(snippet.includes('关键词'))
    assert.ok([...snippet].length <= 45, snippet)
  })

  it('honours limit', async (t) => {
    const env = environment(t)
    for (const name of ['a', 'b', 'c']) seedNote(env.root, 'role-a', `${name}.md`, { title: name, content: 'alpha' })
    const result = await noteSearch({ query: 'alpha', limit: 1 }, env)
    assert.equal(result.ok, true)
    assert.equal(result.count, 1)
    assert.equal(result.matches.length, 1)
  })

  it('matches a bad-frontmatter file as plain body text', async (t) => {
    const env = environment(t)
    writeRawNote(env.root, 'role-a', 'raw.md', '前言\nALPHA 原文\n后记')
    const result = await noteSearch({ query: 'alpha' }, env)
    const raw = result.matches.find(match => match.name === 'raw.md')
    assert.ok(raw)
    assert.equal(raw.where, 'body')
    assert.equal(raw.title, 'raw')
    assert.ok(raw.snippet.includes('ALPHA'))
  })

  it('skips files that disappear between list and read', async (t) => {
    const env = environment(t)
    seedNote(env.root, 'role-a', 'real.md', { title: 'Real', content: 'alpha' })
    const baseList = env.store.list.bind(env.store)
    env.store.list = (...args) => [...baseList(...args), 'ghost.md']

    const result = await noteSearch({ query: 'alpha' }, env)
    assert.equal(result.ok, true)
    assert.deepEqual(result.matches.map(match => match.name), ['real.md'])
  })

  it('returns an empty match list when nothing matches', async (t) => {
    const env = environment(t)
    seedNote(env.root, 'role-a', 'a.md', { title: '甲', content: '乙' })
    assert.deepEqual(await noteSearch({ query: '不存在' }, env), { ok: true, matches: [], count: 0 })
  })

  it('rejects empty or out-of-range arguments', async () => {
    const ctx = createCtx({})
    for (const args of [{ query: '' }, { query: '   ' }, { query: 42 }, { query: 'x', limit: 0 }, { query: 'x', limit: 51 }]) {
      assert.equal((await noteSearch(args, { ctx })).code, CODES.BAD_ARGS)
    }
  })
})

describe('helpers', () => {
  it('round-trips the body exactly, including leading and trailing newlines', () => {
    const content = '\n第一行\n\n第三行\n'
    const text = formatNote({
      title: '标题',
      content,
      tags: ['a', 'b'],
      created: '2026-01-01T00:00:00.000Z',
      updated: '2026-01-02T00:00:00.000Z',
    })
    const parsed = parseNoteText(text)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.title, '标题')
    assert.deepEqual(parsed.tags, ['a', 'b'])
    assert.equal(parsed.created, '2026-01-01T00:00:00.000Z')
    assert.equal(parsed.updated, '2026-01-02T00:00:00.000Z')
    assert.equal(parsed.content, content)
  })

  it('rejects broken frontmatter with a reason', () => {
    assert.equal(parseNoteText('plain').ok, false)
    assert.equal(parseNoteText('---\ntitle: x\n').ok, false)
    assert.equal(parseNoteText('---\ntitle: x\nbroken-line\n---\nbody').ok, false)
    assert.equal(parseNoteText('---\ntitle:\n---\nbody').ok, false)
  })

  it('normalizes titles and tags', () => {
    assert.equal(normalizeTitle('  a\n b  '), 'a b')
    assert.equal(normalizeTitle(42), '')
    assert.deepEqual(normalizeTags([' a ', 'a', '', ' b ']), ['a', 'b'])
    assert.deepEqual(normalizeTags(undefined), [])
    assert.deepEqual(normalizeTags(null), [])
    assert.equal(normalizeTags('tag'), undefined)
    assert.equal(normalizeTags(['ok', 1]), undefined)
  })

  it('normalizes and clamps configuration', () => {
    assert.deepEqual(normalizeConfig({}), {
      maxNoteBytes: DEFAULT_MAX_NOTE_BYTES,
      maxNotes: 200,
      searchSnippetRadius: DEFAULT_SNIPPET_RADIUS,
    })
    assert.equal(normalizeConfig({ searchSnippetRadius: 5 }).searchSnippetRadius, 20)
    assert.equal(normalizeConfig({ searchSnippetRadius: 500 }).searchSnippetRadius, 200)
    assert.equal(normalizeConfig({ maxNoteBytes: 0 }).maxNoteBytes, 0)
    assert.equal(normalizeConfig({ maxNotes: 0 }).maxNotes, 0)
    assert.equal(normalizeConfig({ maxNoteBytes: -1, maxNotes: -1 }).maxNoteBytes, DEFAULT_MAX_NOTE_BYTES)
    assert.equal(normalizeConfig({ maxNotes: -1 }).maxNotes, 200)
  })

  it('validates note names and rejects path escapes', () => {
    assert.equal(normalizeNoteName('hello'), 'hello.md')
    assert.equal(normalizeNoteName('hello.md'), 'hello.md')
    assert.equal(normalizeNoteName('中文 名字'), '中文 名字.md')
    for (const name of ['', '   ', '..', '.md', '.hidden.md', '/etc/passwd', 'a/b.md', 'a\\b.md', 'a\0b.md']) {
      assert.throws(() => normalizeNoteName(name), error => [CODES.BAD_ARGS, CODES.PATH].includes(error.code), name)
    }
  })

  it('checks the resolved file stays inside the notes directory', (t) => {
    const root = makeTempRoot(t)
    const store = createFakeStore(root)
    assert.equal(noteFilePath(store, 'role-a', 'good.md'), path.join(root, 'roles', 'role-a', 'notes', 'good.md'))
    assert.throws(() => noteFilePath(store, 'role-a', '../escape.md'), error => error.code === CODES.PATH)
    assert.throws(() => noteFilePath(store, 'role-a', '/etc/passwd'), error => error.code === CODES.PATH)
  })

  it('resolves only safe caller role ids', () => {
    assert.equal(callerRoleId({ resolveCaller: () => 'role-a' }, {}), 'role-a')
    assert.equal(callerRoleId({ resolveCaller: () => '../x' }, {}), undefined)
    assert.equal(callerRoleId({ resolveCaller: () => { throw new Error('boom') } }, {}), undefined)
    assert.equal(callerRoleId({}, {}), undefined)
    assert.equal(callerRoleId(undefined, {}), undefined)
  })

  it('builds single-line snippets with ellipses', () => {
    assert.equal(makeSnippet('aaa\nbbb\nccc', 4, 2), '…a bb…')
    assert.equal(makeSnippet('short', 0, 60), 'short')
  })
})

describe('tool schemas', () => {
  it('exposes six registry-ready definitions with non-throwing renders', async (t) => {
    let mod
    try {
      mod = await import('../lib/tools.js')
    } catch (error) {
      t.skip(`DSH 包不可用：${error instanceof Error ? error.message : String(error)}`)
      return
    }

    const tools = mod.createTools({ ctx: createCtx({}), getConfig: () => ({}), log: () => {} })
    assert.deepEqual(tools.map(tool => tool.name), ['note_write', 'note_read', 'note_list', 'note_search', 'note_edit', 'note_delete'])

    const write = tools.find(tool => tool.name === 'note_write')
    assert.deepEqual([...write.parameters.required].sort(), ['content', 'title'])
    assert.equal(write.parameters.properties.tags.type, 'array')
    assert.equal(write.parameters.properties.tags.items.type, 'string')

    const search = tools.find(tool => tool.name === 'note_search')
    assert.deepEqual(search.parameters.required, ['query'])

    for (const tool of tools) {
      assert.doesNotThrow(() => tool.output.render({}, undefined))
      const blocks = tool.output.render({}, { ok: false, code: 'E_BAD_ARGS', error: 'x', available: ['a.md'] })
      assert.equal(blocks[0].type, 'text')
      assert.match(blocks[0].text, /E_BAD_ARGS/)
    }
  })
})
