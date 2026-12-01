/**
 * p3-status-readonly.test.mjs — P3-2: status() reconciles but never writes.
 *
 * The trap this guards against: a `status()` that persists what it just
 * observed makes the record agree with itself, so the next reader cannot tell a
 * live container from a stale record. That is PANEL-5 one layer down. The
 * assertion is on the *file*, not on the return value — a test that only reads
 * the return value cannot see a write-back at all.
 *
 * @module dsh-agent-software/integration/p3-status-readonly
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

/**
 * Build one throwaway backend context.
 *
 * @returns {{ ctx: any, cleanup: () => void }} context
 */
function makeCtx() {
  const root = mkdtempSync(path.join(tmpdir(), 'p3-status-'))
  const dir = path.join(root, 'roles', 'role-a', 'computer')
  mkdirSync(dir, { recursive: true })
  return {
    ctx: { roleId: 'role-a', dir },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/**
 * Read one file's bytes and mtime, or null when it does not exist.
 *
 * @param {string} file path
 * @returns {{ bytes: string, mtimeMs: number } | null} snapshot
 */
function fileState(file) {
  try {
    return { bytes: readFileSync(file, 'utf8'), mtimeMs: statSync(file).mtimeMs }
  } catch {
    return null
  }
}

const quiet = { info() {}, warn() {}, error() {} }

test('LXC status() reports stale but never rewrites state.json', async () => {
  const { createLxcBackend } = await import(
    pathToFileURL(path.resolve('packages/agent-software-computer-lxc/lib/backend.js')).href
  )
  const { settings } = await import(
    pathToFileURL(path.resolve('packages/agent-software-computer-lxc/test/helpers.mjs')).href
  )
  const { ctx, cleanup } = makeCtx()
  try {
    // Record says the container exists; the driver says it does not.
    const stateFile = path.join(ctx.dir, 'lxc.json')
    const backend = createLxcBackend({
      getConfig: () => settings({ root: path.dirname(path.dirname(ctx.dir)), lxcRoot: path.join(ctx.dir, 'lxc'), logDir: path.join(ctx.dir, 'log') }, { driver: 'classic', connection: 'local', sudo: false }),
      logger: quiet,
      run: async () => ({ code: 1, stdout: '', stderr: "lxc-info: 'x' doesn't exist" }),
      runSync: () => ({ code: 0, stdout: '', stderr: '' }),
      sleep: async () => {},
      now: () => 1_700_000_000_000,
    })
    // Seed a record through provision-adjacent means: write the state file the
    // backend reads, then observe status().
    const fs = await import('node:fs')
    fs.writeFileSync(stateFile, JSON.stringify({ backend: 'lxc', roleId: 'role-a', name: 'agent-software-lxc-role-a' }))
    const before = fileState(stateFile)
    const status = await backend.status(ctx)
    const after = fileState(stateFile)

    assert.equal(status.ready, false)
    assert.equal(status.stale, true, 'a record that disagrees with the driver must say so')
    assert.deepEqual(after, before, 'status() must not touch the state file')
  } finally {
    cleanup()
  }
})

test('QEMU status() reports stale but never rewrites state.json', async () => {
  const { createQemuBackend } = await import(
    pathToFileURL(path.resolve('packages/agent-software-computer-qemu/lib/backend.js')).href
  )
  const { settings, fakeRun, fakeRunSync } = await import(
    pathToFileURL(path.resolve('packages/agent-software-computer-qemu/test/helpers.mjs')).href
  )
  const { ctx, cleanup } = makeCtx()
  try {
    const fs = await import('node:fs')
    const image = path.join(ctx.dir, 'base.qcow2')
    fs.writeFileSync(image, 'fake')
    const run = fakeRun(tool => (tool === 'virsh'
      ? { code: 1, stdout: '', stderr: 'failed to get domain' }
      : { code: 0, stdout: '', stderr: '' }))
    const backend = createQemuBackend({
      getConfig: () => settings({ image, dataDir: ctx.dir }, {}),
      logger: quiet,
      run,
      runSync: fakeRunSync(() => ({ code: 0, stdout: 'Virsh 10.0.0\n' })),
      sleep: async () => {},
      now: () => 1_700_000_000_000,
    })
    const stateFile = path.join(ctx.dir, 'qemu.json')
    fs.writeFileSync(stateFile, JSON.stringify({ backend: 'qemu', roleId: 'role-a', domain: 'agent-software-qemu-role-a' }))
    const before = fileState(stateFile)
    const status = await backend.status(ctx)
    const after = fileState(stateFile)

    assert.equal(status.ready, false)
    assert.equal(status.stale, true)
    assert.deepEqual(after, before, 'status() must not touch the state file')
  } finally {
    cleanup()
  }
})
