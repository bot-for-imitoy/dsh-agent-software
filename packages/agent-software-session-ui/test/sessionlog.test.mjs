/**
 * sessionlog.test.mjs — session log discovery, parsing and cache behavior.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { createLogReader, findLogFile, parseLogText } from '../lib/sessionlog.js'

test('parseLogText skips corrupt lines and counts them', () => {
  const { events, skipped } = parseLogText([
    '{"type":"session","seq":1}',
    'not json',
    '',
    '{"type":"tool/call","seq":2}',
  ].join('\n'))
  assert.equal(events.length, 2)
  assert.equal(skipped, 1)
  assert.equal(events[0].type, 'session')
})

/**
 * Build a fake filesystem from a path→content map.
 *
 * @param {Map<string, any>} tree directory names / file contents by path
 * @returns {object} fs seams
 */
function fakeFs(tree) {
  return {
    readdir(target, options) {
      const names = []
      for (const key of tree.keys()) {
        if (path.dirname(key) !== target) continue
        names.push(path.basename(key))
      }
      const withTypes = options && options.withFileTypes
      return names.map(name => (withTypes ? { name, isDirectory: () => !tree.get(path.join(target, name)).file } : name))
    },
    stat(target) {
      const node = tree.get(target)
      if (node === undefined) {
        const error = new Error('ENOENT')
        error.code = 'ENOENT'
        throw error
      }
      return { isFile: () => node.file === true, size: String(node.text ?? '').length, mtimeMs: node.mtimeMs ?? 1 }
    },
    readFile(target) {
      const node = tree.get(target)
      if (node === undefined || node.file !== true) throw new Error('ENOENT')
      return Buffer.from(node.text ?? '')
    },
    zstd: raw => raw,
  }
}

test('findLogFile locates a session under its workspace slug', () => {
  const root = '/fake-home'
  const dir = path.join(root, 'sessions', '--work--', 'sess-1')
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const tree = new Map([
    [path.join(root, 'sessions'), { dir: true }],
    [path.join(root, 'sessions', '--work--'), { dir: true }],
    [dir, { dir: true }],
    [file, { file: true, text: '{}' }],
  ])
  const fsApi = fakeFs(tree)
  assert.equal(findLogFile(root, 'sess-1', fsApi), file)
  assert.equal(findLogFile(root, 'sess-2', fsApi), null)
  assert.equal(findLogFile('', 'sess-1', fsApi), null)
})

test('createLogReader caches by file identity and reports sources', () => {
  const root = '/fake-home'
  const dir = path.join(root, 'sessions', '--work--', 'sess-1')
  const file = path.join(dir, 'session.v4.jsonl')
  const node = { file: true, text: '{"type":"session","seq":1}\n', mtimeMs: 5 }
  const tree = new Map([
    [path.join(root, 'sessions'), { dir: true }],
    [path.join(root, 'sessions', '--work--'), { dir: true }],
    [dir, { dir: true }],
    [file, node],
  ])
  const fsApi = fakeFs(tree)
  let reads = 0
  const counting = { ...fsApi, readFile: target => { reads += 1; return fsApi.readFile(target) } }
  const reader = createLogReader({ dshHome: () => root, fsApi: counting })
  const first = reader.read('sess-1')
  assert.equal(first.source, 'file')
  assert.equal(first.events.length, 1)
  assert.equal(reads, 1)
  reader.read('sess-1')
  assert.equal(reads, 1, 'unchanged file must not be read twice')
  node.text = '{"type":"session","seq":1}\n{"type":"tool/call","seq":2}\n'
  node.mtimeMs = 6
  const second = reader.read('sess-1')
  assert.equal(reads, 2, 'a changed identity re-reads')
  assert.equal(second.events.length, 2)
  const missing = reader.read('sess-404')
  assert.deepEqual({ ...missing, events: [] }, { events: [], file: null, source: 'none', error: null, skipped: 0 })
})

test('createLogReader degrades to an error note on a broken log', () => {
  const root = '/fake-home'
  const dir = path.join(root, 'sessions', '--work--', 'sess-1')
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const tree = new Map([
    [path.join(root, 'sessions'), { dir: true }],
    [path.join(root, 'sessions', '--work--'), { dir: true }],
    [dir, { dir: true }],
    [file, { file: true, text: 'nope', mtimeMs: 1 }],
  ])
  const reader = createLogReader({ dshHome: () => root, fsApi: { ...fakeFs(tree), zstd: () => { throw new Error('bad frame') } } })
  const result = reader.read('sess-1')
  assert.equal(result.source, 'file')
  assert.deepEqual(result.events, [])
  assert.match(result.error, /bad frame/)
})
