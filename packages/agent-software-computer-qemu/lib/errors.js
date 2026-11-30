/**
 * errors.js — coded failures for the QEMU/libvirt backend.
 *
 * @module agent-software-computer-qemu/errors
 */

/** Error codes raised by this backend. */
export const CODES = Object.freeze({
  BAD_ARGS: 'E_BAD_ARGS',
  BACKEND_MISSING: 'E_BACKEND_MISSING',
  BACKEND_UNAVAILABLE: 'E_BACKEND_UNAVAILABLE',
  SPAWN: 'E_SPAWN',
  NOT_READY: 'E_NOT_READY',
  PATH: 'E_PATH',
  QEMU: 'E_QEMU',
  IMAGE: 'E_QEMU_IMAGE',
  REMOTE_FILE: 'E_QEMU_REMOTE_FILE',
  AGENT: 'E_QEMU_AGENT',
  UNSUPPORTED: 'E_UNSUPPORTED',
})

/** One backend failure with a stable machine code. */
export class QemuError extends Error {
  /**
   * @param {string} code stable code, e.g. `E_QEMU`
   * @param {string} message human-readable message
   * @param {{ cause?: unknown, details?: Record<string, unknown> }} [options] extra context
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'QemuError'
    this.code = code
    this.details = options.details ?? {}
  }
}

/**
 * Render one thrown value as a message.
 *
 * @param {unknown} error thrown value
 * @returns {string} message
 */
export function messageOf(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

/**
 * Keep the useful part of a command failure.
 *
 * @param {{ stdout?: string, stderr?: string, code?: number }} result command result
 * @param {number} [limit] character limit
 * @returns {string} diagnostic
 */
export function commandFailure(result, limit = 700) {
  const text = String(result?.stderr ?? '').trim() || String(result?.stdout ?? '').trim() || `exit ${result?.code ?? '?'}`
  const flat = text.replace(/\s+/g, ' ')
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}
