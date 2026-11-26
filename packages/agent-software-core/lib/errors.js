/**
 * errors.js — one error type for every recoverable core failure.
 *
 * @module agent-software-core/errors
 */

/** Error codes raised by this plugin. */
export const CODES = {
  CONFIG: 'E_CONFIG',
  PATH: 'E_PATH',
  BAD_ROLE_ID: 'E_BAD_ROLE_ID',
  CORRUPT_JSON: 'E_CORRUPT_JSON',
  CORRUPT_JSONL: 'E_CORRUPT_JSONL',
  TEMPLATE: 'E_TEMPLATE',
  TEMPLATE_NOT_FOUND: 'E_TEMPLATE_NOT_FOUND',
  SERVICE_EXISTS: 'E_SERVICE_EXISTS',
  BACKUP: 'E_BACKUP',
  IO: 'E_IO',
}

/**
 * An error with a stable machine-readable code.
 */
export class AgentSoftwareError extends Error {
  /**
   * @param {string} code stable code, e.g. `E_CORRUPT_JSON`
   * @param {string} message human-readable message
   * @param {{ cause?: unknown, details?: Record<string, unknown> }} [options] extra context
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'AgentSoftwareError'
    this.code = code
    this.details = options.details ?? {}
  }
}

/**
 * Throw one coded error.
 *
 * @param {string} code stable code
 * @param {string} message human-readable message
 * @param {{ cause?: unknown, details?: Record<string, unknown> }} [options] extra context
 * @returns {never} never returns
 */
export function fail(code, message, options) {
  throw new AgentSoftwareError(code, message, options)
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
