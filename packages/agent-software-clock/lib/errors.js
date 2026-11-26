/**
 * errors.js — one coded error type for the clock plugin.
 *
 * @module agent-software-clock/errors
 */

/**
 * An error with a stable machine-readable code.
 */
export class AgentSoftwareError extends Error {
  /**
   * @param {string} code stable code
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
