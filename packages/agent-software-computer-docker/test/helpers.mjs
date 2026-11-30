/**
 * helpers.mjs — temporary role directories and fake docker runners.
 *
 * @module agent-software-computer-docker/test/helpers
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULTS } from '../lib/config.js'

/**
 * Create a throw-away data root.
 *
 * @returns {{ root: string, ctx: { roleId: string, dir: string }, cleanup: () => void }} fixture
 */
export function createFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agent-software-docker-'))
  const dir = path.join(root, 'roles', 'role-a', 'computer')
  mkdirSync(dir, { recursive: true })
  return {
    root,
    ctx: { roleId: 'role-a', dir },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/**
 * Normalize one fake command response.
 *
 * @param {any} value response
 * @returns {{ code: number, stdout: string, stderr: string }} result
 */
function normalize(value) {
  return {
    code: Number.isFinite(value?.code) ? value.code : value?.code === null ? null : 0,
    stdout: typeof value?.stdout === 'string' ? value.stdout : '',
    stderr: typeof value?.stderr === 'string' ? value.stderr : '',
    ...(value?.timedOut === true ? { timedOut: true } : {}),
    ...(value?.truncated === true ? { truncated: true } : {}),
    ...(value?.error !== undefined ? { error: value.error } : {}),
  }
}

/**
 * Build an async fake runner.
 *
 * @param {(argv: string[], options: any) => any} handler response handler
 * @returns {any} runner with `.calls`
 */
export function fakeRun(handler) {
  const calls = []
  const run = async (argv, options = {}) => {
    calls.push({ argv: [...argv], options })
    return normalize(await handler(argv, options))
  }
  run.calls = calls
  return run
}

/**
 * Build a sync fake runner for availability probes.
 *
 * @param {(argv: string[]) => any} handler response handler
 * @returns {any} runner with `.calls`
 */
export function fakeRunSync(handler) {
  const calls = []
  const runSync = (argv, options = {}) => {
    calls.push({ argv: [...argv], options })
    return normalize(handler(argv, options))
  }
  runSync.calls = calls
  return runSync
}

/**
 * Live test settings.
 *
 * @param {Record<string, any>} [overrides] overrides
 * @returns {typeof DEFAULTS} settings
 */
export function settings(overrides = {}) {
  return { ...DEFAULTS, probeCacheMs: 0, ...overrides }
}

/**
 * Silent logger.
 *
 * @type {{ info: Function, warn: Function, error: Function }}
 */
export const silentLogger = { info() {}, warn() {}, error() {} }
