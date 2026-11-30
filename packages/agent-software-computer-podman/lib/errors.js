/**
 * errors.js — coded failures for the Podman backend.
 *
 * The manager treats a thrown backend error as a failed operation; `tools-pc`
 * maps `.code` to its public error code. Tests and callers can therefore assert
 * on stable codes instead of parsing messages.
 *
 * @module agent-software-computer-podman/errors
 */

/** Error codes raised by this backend. */
export const CODES = Object.freeze({
  BAD_ARGS: 'E_BAD_ARGS',
  BACKEND_MISSING: 'E_BACKEND_MISSING',
  BACKEND_UNAVAILABLE: 'E_BACKEND_UNAVAILABLE',
  SPAWN: 'E_SPAWN',
  NOT_READY: 'E_NOT_READY',
  PATH: 'E_PATH',
  PODMAN: 'E_PODMAN',
  PULL: 'E_PODMAN_PULL',
  UNSUPPORTED: 'E_UNSUPPORTED',
})

/** One backend failure with a stable machine code. */
export class PodmanError extends Error {
  /**
   * @param {string} code stable code, e.g. `E_PODMAN`
   * @param {string} message human-readable message
   * @param {{ cause?: unknown, details?: Record<string, unknown> }} [options] extra context
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PodmanError'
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
 * Keep the useful tail of a command failure, without dumping huge output.
 *
 * @param {{ stdout?: string, stderr?: string }} result command result
 * @param {number} [limit] character limit
 * @returns {string} one-line-ish diagnostic
 */
export function commandFailure(result, limit = 600) {
  const text = String(result?.stderr ?? '').trim() || String(result?.stdout ?? '').trim() || `exit ${result?.code ?? '?'}`
  const flat = text.replace(/\s+/g, ' ')
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}
