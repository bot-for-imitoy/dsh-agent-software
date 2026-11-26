/**
 * tar.js — a minimal ustar writer plus gzip/plain archive assembly.
 *
 * Node ships zlib but no tar, and this project takes no runtime dependencies.
 * The writer supports the subset the backup feature needs: regular files and
 * directories, POSIX split names (prefix + name), deterministic 512-byte
 * blocks, and the two zero blocks that terminate an archive.
 *
 * @module agent-software-core/tar
 */
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { AgentSoftwareError, CODES } from './errors.js'

/** One tar block. */
const BLOCK = 512

/**
 * Write an ASCII/UTF-8 string into a fixed-width field.
 *
 * @param {Buffer} buffer target block
 * @param {number} offset field offset
 * @param {number} length field width
 * @param {string} value text
 * @returns {void}
 */
function writeString(buffer, offset, length, value) {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length > length) {
    throw new AgentSoftwareError(CODES.BACKUP, `tar 字段超长（${bytes.length} > ${length}）：${value}`)
  }
  bytes.copy(buffer, offset)
}

/**
 * Write a zero-padded octal field.
 *
 * @param {Buffer} buffer target block
 * @param {number} offset field offset
 * @param {number} length field width
 * @param {number} value non-negative integer
 * @returns {void}
 */
function writeOctal(buffer, offset, length, value) {
  const text = Math.max(0, Math.trunc(value)).toString(8).padStart(length - 1, '0')
  buffer.write(`${text}\0`, offset, length, 'ascii')
}

/**
 * Split a long path into the ustar `prefix` and `name` fields.
 *
 * @param {string} name POSIX relative path
 * @returns {{ name: string, prefix: string }} fields
 */
function splitName(name) {
  if (Buffer.byteLength(name, 'utf8') <= 100) return { name, prefix: '' }
  for (let index = name.length - 1; index > 0; index -= 1) {
    if (name[index] !== '/') continue
    const prefix = name.slice(0, index)
    const rest = name.slice(index + 1)
    if (Buffer.byteLength(rest, 'utf8') <= 100 && Buffer.byteLength(prefix, 'utf8') <= 155) {
      return { name: rest, prefix }
    }
  }
  throw new AgentSoftwareError(CODES.BACKUP, `路径太长，无法写成 ustar 头：${name}`)
}

/**
 * Build one header block.
 *
 * @param {{ name: string, size: number, mtime: number, mode: number, type: '0' | '5' }} entry file entry
 * @returns {Buffer} 512-byte header
 */
function header(entry) {
  const block = Buffer.alloc(BLOCK)
  const { name, prefix } = splitName(entry.name)
  writeString(block, 0, 100, name)
  writeOctal(block, 100, 8, entry.mode)
  writeOctal(block, 108, 8, 0)
  writeOctal(block, 116, 8, 0)
  writeOctal(block, 124, 12, entry.size)
  writeOctal(block, 136, 12, entry.mtime)
  block.fill(0x20, 148, 156)
  block.write(entry.type, 156, 1, 'ascii')
  block.write('ustar\0', 257, 6, 'ascii')
  block.write('00', 263, 2, 'ascii')
  if (prefix !== '') writeString(block, 345, 155, prefix)

  let checksum = 0
  for (const byte of block) checksum += byte
  block.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return block
}

/**
 * Walk one directory into tar entries.
 *
 * Symlinks are skipped (the archive records regular files only), which keeps
 * an export from following a link out of the data directory.
 *
 * @param {string} rootDir absolute directory
 * @param {{ skipPaths?: Set<string> }} [options] absolute paths to omit
 * @returns {{ name: string, absolute: string, size: number, mtime: number, mode: number, type: '0' | '5' }[]} entries
 */
export function collectEntries(rootDir, options = {}) {
  const skip = options.skipPaths ?? new Set()
  const entries = []

  /**
   * @param {string} dir absolute directory
   * @param {string} relative POSIX relative path ('' for the root)
   * @returns {void}
   */
  function visit(dir, relative) {
    const names = readdirSync(dir).sort()
    for (const name of names) {
      const absolute = path.join(dir, name)
      const rel = relative === '' ? name : `${relative}/${name}`
      if (skip.has(absolute)) continue
      const stats = lstatSync(absolute)
      if (stats.isSymbolicLink()) continue
      if (stats.isDirectory()) {
        entries.push({ name: `${rel}/`, absolute, size: 0, mtime: Math.trunc(stats.mtimeMs / 1000), mode: 0o755, type: '5' })
        visit(absolute, rel)
      } else if (stats.isFile()) {
        entries.push({
          name: rel,
          absolute,
          size: stats.size,
          mtime: Math.trunc(stats.mtimeMs / 1000),
          mode: stats.mode & 0o777,
          type: '0',
        })
      }
    }
  }

  visit(rootDir, '')
  return entries
}

/**
 * Build a tar (and optionally gzip) archive in memory.
 *
 * @param {string} rootDir absolute directory to archive
 * @param {{ format?: 'tar' | 'tar.gz', skipPaths?: Set<string> }} [options] format and omissions
 * @returns {{ data: Buffer, files: number, format: 'tar' | 'tar.gz' }} archive bytes and file count
 */
export function createArchive(rootDir, options = {}) {
  const format = options.format ?? 'tar.gz'
  const entries = collectEntries(rootDir, { skipPaths: options.skipPaths })
  const chunks = []
  let files = 0
  for (const entry of entries) {
    chunks.push(header(entry))
    if (entry.type === '0') {
      files += 1
      const data = readFileSync(entry.absolute)
      chunks.push(data)
      const padding = (BLOCK - (data.length % BLOCK)) % BLOCK
      if (padding > 0) chunks.push(Buffer.alloc(padding))
    }
  }
  chunks.push(Buffer.alloc(BLOCK * 2))
  const tar = Buffer.concat(chunks)
  if (format === 'tar') return { data: tar, files, format }
  return { data: gzipSync(tar, { level: 9 }), files, format }
}
