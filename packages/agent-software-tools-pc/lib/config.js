/**
 * config.js — normalize the live `tools-pc` settings.
 *
 * All fields are `.volatile()` so DSH can render an automatic settings page and
 * policy changes apply to the next call without remounting the plugin.
 *
 * @module agent-software-tools-pc/config
 */
import { DANGER_POLICIES } from './policy.js'

/** Defaults, mirrored by `cordis.patch.yml`. */
export const DEFAULTS = Object.freeze({
  dangerPolicy: 'deny',
  allowlist: [],
  denylist: [],
  defaultTimeoutMs: 30_000,
  maxTimeoutMs: 600_000,
  maxCommandChars: 4_000,
  maxOutputBytes: 65_536,
  allowDestroy: true,
  destroyConfirmation: 'DELETE',
  audit: true,
  maxAuditChars: 1_000,
})

/**
 * Unwrap one schemastery volatile reference.
 *
 * @param {unknown} value raw value
 * @returns {unknown} plain value
 */
export function setting(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

/**
 * Read one string.
 *
 * @param {unknown} value raw value
 * @param {string} fallback default
 * @returns {string} string
 */
function text(value, fallback) {
  const plain = setting(value)
  return typeof plain === 'string' ? plain.trim() : fallback
}

/**
 * Read one number in a range.
 *
 * @param {unknown} value raw value
 * @param {number} fallback default
 * @param {number} min lower bound
 * @param {number} max upper bound
 * @returns {number} number
 */
function number(value, fallback, min, max) {
  const plain = setting(value)
  const result = plain === undefined || plain === null || plain === '' ? fallback : Number(plain)
  if (!Number.isFinite(result) || result < min || result > max) return fallback
  return result
}

/**
 * Read one string list, dropping blank/duplicate entries.
 *
 * @param {unknown} value raw value
 * @param {string[]} fallback default
 * @returns {string[]} entries
 */
function list(value, fallback) {
  const plain = setting(value)
  if (!Array.isArray(plain)) return [...fallback]
  const seen = new Set()
  const entries = []
  for (const item of plain) {
    if (typeof item !== 'string') continue
    const entry = item.trim().replace(/\s+/g, ' ')
    if (entry === '' || seen.has(entry)) continue
    seen.add(entry)
    entries.push(entry)
  }
  return entries
}

/**
 * Normalize settings.
 *
 * @param {Record<string, unknown>} [config] live configuration
 * @returns {typeof DEFAULTS} settings
 */
export function readConfig(config = {}) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const dangerPolicy = text(source.dangerPolicy, DEFAULTS.dangerPolicy)
  const defaultTimeoutMs = Math.trunc(number(source.defaultTimeoutMs, DEFAULTS.defaultTimeoutMs, 100, 3_600_000))
  const maxTimeoutMs = Math.max(defaultTimeoutMs, Math.trunc(number(source.maxTimeoutMs, DEFAULTS.maxTimeoutMs, 100, 3_600_000)))
  const destroyConfirmation = text(source.destroyConfirmation, DEFAULTS.destroyConfirmation) || DEFAULTS.destroyConfirmation
  return {
    dangerPolicy: DANGER_POLICIES.includes(dangerPolicy) ? dangerPolicy : DEFAULTS.dangerPolicy,
    allowlist: list(source.allowlist, DEFAULTS.allowlist),
    denylist: list(source.denylist, DEFAULTS.denylist),
    defaultTimeoutMs,
    maxTimeoutMs,
    maxCommandChars: Math.trunc(number(source.maxCommandChars, DEFAULTS.maxCommandChars, 64, 100_000)),
    maxOutputBytes: Math.trunc(number(source.maxOutputBytes, DEFAULTS.maxOutputBytes, 1_024, 10_485_760)),
    allowDestroy: setting(source.allowDestroy) !== false,
    destroyConfirmation,
    audit: setting(source.audit) !== false,
    maxAuditChars: Math.trunc(number(source.maxAuditChars, DEFAULTS.maxAuditChars, 64, 10_000)),
  }
}
