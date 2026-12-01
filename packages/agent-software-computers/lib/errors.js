/**
 * errors.js — one coded error type for every recoverable computers failure.
 *
 * The manager is a service (not a tool), so it throws these instead of
 * returning `{ ok:false }`; callers such as `tools-pc` map `error.code` to the
 * tool result. The local backend never throws a bare string.
 *
 * @module agent-software-computers/errors
 */

/** Error codes raised by this plugin. */
export const CODES = Object.freeze({
  NO_STORE: 'E_NO_STORE',
  BAD_ROLE_ID: 'E_BAD_ROLE_ID',
  BAD_ARGS: 'E_BAD_ARGS',
  NO_BACKEND: 'E_NO_BACKEND',
  BACKEND_EXISTS: 'E_BACKEND_EXISTS',
  BACKEND_UNAVAILABLE: 'E_BACKEND_UNAVAILABLE',
  NOT_PROVISIONED: 'E_NOT_PROVISIONED',
  NOT_READY: 'E_NOT_READY',
  SPAWN: 'E_SPAWN',
  SANDBOX: 'E_SANDBOX',
  PATH: 'E_PATH',
  UNSUPPORTED: 'E_UNSUPPORTED',
  STORE: 'E_STORE',
})

/** One computers failure with a stable machine code. */
export class ComputerError extends Error {
  /**
   * @param {string} code stable code, e.g. `E_NO_STORE`
   * @param {string} message human-readable message
   * @param {{ cause?: unknown, details?: Record<string, unknown> }} [options] extra context
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ComputerError'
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
