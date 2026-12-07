/**
 * note-edit-delete.test.mjs — D group: note edit, soft delete, audit.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { CODES, noteDelete, noteEdit, noteList, noteRead, noteWrite } from '../lib/note.js'
import { environment, noteFile } from './helpers.mjs'

describe('note_edit', () => {
  it('edits body and tags while preserving created', async (t) => {
    const env = environment(t)
    const created = await noteWrite({ title: '计划', content: '旧正文', tags: ['a'] }, env)
    const before = readFileSync(noteFile(env.root, 'role-a', created.name), 'utf8')
    const oldCreated = /created: ([^\n]+)/.exec(before)?.[1]
    const result = await noteEdit({ name: created.name, content: '新正文', tags: ['b', 'c'] }, env)
    assert.equal(result.ok, true)
    assert.equal(result.name, created.name)
    assert.equal(result.title, '计划')
    assert.equal(result.bytes, Buffer.byteLength('新正文'))
    const after = readFileSync(noteFile(env.root, 'role-a', created.name), 'utf8')
    assert.equal(/created: ([^\n]+)/.exec(after)?.[1], oldCreated)
    assert.match(after, /tags: b, c/)
    assert.match(after, /新正文/)
    const read = await noteRead({ name: created.name }, env)
    assert.equal(read.content, '新正文')
    assert.deepEqual(read.tags, ['b', 'c'])
  })

  it('renames the file when newTitle changes, refusing collisions', async (t) => {
    const env = environment(t)
    const one = await noteWrite({ title: '旧标题', content: '一' }, env)
    const two = await noteWrite({ title: '占位', content: '二' }, env)
    const renamed = await noteEdit({ name: one.name, newTitle: '新标题' }, env)
    assert.equal(renamed.ok, true)
    assert.equal(renamed.name, '新标题.md')
    assert.equal(existsSync(noteFile(env.root, 'role-a', one.name)), false)
    assert.equal((await noteRead({ name: '新标题.md' }, env)).title, '新标题')

    const collision = await noteEdit({ name: renamed.name, newTitle: '占位' }, env)
    assert.equal(collision.code, CODES.NOTE_EXISTS)
    assert.equal((await noteRead({ name: two.name }, env)).title, '占位')
  })

  it('locates by unique title and rejects empty/missing notes', async (t) => {
    const env = environment(t)
    await noteWrite({ title: '唯一', content: 'x' }, env)
    const result = await noteEdit({ title: '唯一', content: 'y' }, env)
    assert.equal(result.ok, true)
    assert.equal((await noteRead({ title: '唯一' }, env)).content, 'y')

    assert.equal((await noteEdit({ name: 'nope.md', content: 'x' }, env)).code, CODES.NO_NOTE)
    assert.equal((await noteEdit({}, env)).code, CODES.BAD_ARGS)
    assert.equal((await noteEdit({ name: '唯一.md' }, env)).code, CODES.BAD_ARGS)
  })
})

describe('note_delete + audit', () => {
  it('soft-deletes into .trash and removes it from list/read', async (t) => {
    const env = environment(t)
    const wrote = await noteWrite({ title: '要删', content: '保留我' }, env)
    const result = await noteDelete({ name: wrote.name }, env)
    assert.equal(result.ok, true)
    assert.match(result.trash, /\.trash\//)
    assert.equal(existsSync(noteFile(env.root, 'role-a', wrote.name)), false)
    assert.equal((await noteRead({ name: wrote.name }, env)).code, CODES.NO_NOTE)
    assert.equal((await noteList({}, env)).notes.length, 0)

    const trashDir = path.join(env.root, 'roles', 'role-a', 'notes', '.trash')
    const files = readdirSync(trashDir)
    assert.equal(files.length, 1)
    assert.match(readFileSync(path.join(trashDir, files[0]), 'utf8'), /保留我/)
    const audit = path.join(env.root, 'roles', 'role-a', 'notes', '.audit.jsonl')
    assert.match(readFileSync(audit, 'utf8'), /"action":"delete"/)
  })

  it('rejects missing notes and empty selectors', async (t) => {
    const env = environment(t)
    assert.equal((await noteDelete({ name: 'nope.md' }, env)).code, CODES.NO_NOTE)
    assert.equal((await noteDelete({}, env)).code, CODES.BAD_ARGS)
    assert.equal((await noteDelete({ name: 'a/../b.md' }, env)).code, CODES.PATH)
  })
})
