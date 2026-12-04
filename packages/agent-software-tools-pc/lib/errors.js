/**
 * errors.js — stable codes and a small failure helper for `tools-pc`.
 *
 * @module agent-software-tools-pc/errors
 */

/** Public tool/plugin codes. */
export const CODES = Object.freeze({
  NO_ROLE: 'E_NO_ROLE',
  NOT_ADMITTED: 'E_NOT_ADMITTED',
  NO_COMPUTER: 'E_NO_COMPUTER',
  NO_BACKEND: 'E_NO_BACKEND',
  NO_STORE: 'E_NO_STORE',
  BAD_ARGS: 'E_BAD_ARGS',
  DANGEROUS: 'E_PC_DANGEROUS',
  DENIED: 'E_PC_DENIED',
  NOT_ALLOWED: 'E_PC_NOT_ALLOWED',
  APPROVAL_REQUIRED: 'E_PC_APPROVAL_REQUIRED',
  DESTROY_CONFIRM: 'E_PC_DESTROY_CONFIRM',
  UNSUPPORTED: 'E_UNSUPPORTED',
  NOT_PROVISIONED: 'E_NOT_PROVISIONED',
  PC: 'E_PC',
})

/**
 * Build one failure value.
 *
 * @param {string} code stable code
 * @param {string} error human-readable message
 * @param {Record<string, unknown>} [extra] additive fields
 * @returns {{ ok: false, code: string, error: string }} failure
 */
export function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra }
}

/**
 * Message of an unknown thrown value.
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
 * Map a thrown manager error to a tool failure.
 *
 * @param {unknown} error thrown value
 * @returns {{ ok: false, code: string, error: string }} failure
 */
export function fromThrown(error) {
  const code = typeof error?.code === 'string' && error.code.startsWith('E_') ? error.code : CODES.PC
  return fail(code, messageOf(error))
}
