/**
 * panel-adapter.test.mjs — read-only note index/detail used by the company
 * panel: metadata + summaries by default, full body only on demand.
 */
import assert from 'node:assert/strict'
import { utimesSync } from 'node:fs'
import { describe, it } from 'node:test'
import { formatNote, noteDetail, noteIndex, summarizeNote } from '../lib/note.js'
import { createFakeStore, makeTempRoot, noteFile, writeRawNote } from './helpers.mjs'

/**
 * Seed one note file.
 *
 * @param {string} root data root
 * @param {string} roleId role id
 * @param {string} name file name
 * @param {object} fields note fields
 * @returns {string} file path
 */
function seed(root, roleId, name, fields) {
  return writeRawNote(root, roleId, name, formatNote({
    title: fields.title,
    content: fields.content,
    tags: fields.tags ?? [],
    created: fields.created ?? '2026-01-01T00:00:00.000Z',
    updated: fields.updated ?? '2026-01-01T00:00:00.000Z',
  }))
}

describe('noteIndex', () => {
  it('returns newest-first metadata, summaries and no body', t => {
    const root = makeTempRoot(t)
    const store = createFakeStore(root)
    seed(root, 'architect', 'old.md', { title: '旧笔记', content: '旧内容' })
    seed(root, 'architect', 'new.md', { title: '新笔记', content: '第一段\n\n第二段', tags: ['架构'] })
    utimesSync(noteFile(root, 'architect', 'old.md'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))
    utimesSync(noteFile(root, 'architect', 'new.md'), new Date('2026-01-02T00:00:00Z'), new Date('2026-01-02T00:00:00Z'))
    const index = noteIndex(store, 'architect', { limit: 1, summaryChars: 20 })
    assert.equal(index.count, 2)
    assert.equal(index.notes.length, 1)
    assert.equal(index.notes[0].title, '新笔记', 'mtime decides the newest file')
    assert.equal('content' in index.notes[0], false, 'the body never appears in the index')
    assert.ok(index.notes[0].summary.length <= 21)
  })

  it('skips unreadable files instead of failing the whole index', t => {
    const root = makeTempRoot(t)
    const store = createFakeStore(root)
    seed(root, 'architect', 'ok.md', { title: '正常', content: '正文' })
    writeRawNote(root, 'architect', 'broken.md', 'not frontmatter')
    const index = noteIndex(store, 'architect', { limit: 5 })
    assert.equal(index.count, 2)
    assert.equal(index.notes.length, 2)
    assert.equal(index.notes.some(note => note.name === 'broken.md'), true)
  })
})

describe('noteDetail', () => {
  it('returns the full body only for an explicit name', t => {
    const root = makeTempRoot(t)
    const store = createFakeStore(root)
    seed(root, 'architect', 'design.md', { title: '设计', content: '完整正文\n第二行', tags: ['a'] })
    const note = noteDetail(store, 'architect', 'design.md')
    assert.equal(note.title, '设计')
    assert.equal(note.content, '完整正文\n第二行')
    assert.deepEqual(note.tags, ['a'])
  })

  it('reports a stable code for a missing note and an unsafe name', t => {
    const root = makeTempRoot(t)
    const store = createFakeStore(root)
    assert.throws(() => noteDetail(store, 'architect', 'missing.md'), error => error.code === 'E_NO_NOTE')
    assert.throws(() => noteDetail(store, 'architect', '../escape.md'), error => error.code === 'E_PATH')
  })
})

it('summarizeNote collapses whitespace and truncates', () => {
  assert.equal(summarizeNote('  a\n\n b  '), 'a b')
  assert.equal(summarizeNote('abcdef', 4), 'abcd…')
})
