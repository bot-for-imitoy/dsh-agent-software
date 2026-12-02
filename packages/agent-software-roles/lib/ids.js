/**
 * ids.js — small identity helpers for roles.
 *
 * @module agent-software-roles/ids
 */

/** Role id shape; the id becomes one directory name and one journal file name. */
export const ROLE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/

/**
 * Turn a display name into a path-safe slug.
 *
 * Non-ASCII names (for example Chinese) have no ASCII slug, so the caller
 * falls back to the template id plus an ordinal.
 *
 * @param {unknown} name display name
 * @returns {string} slug, possibly empty
 */
export function slugify(name) {
  return String(name ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
}

/**
 * Pick a unique role id.
 *
 * @param {string} templateId template id
 * @param {string} name requested display name
 * @param {Set<string>} taken already-used ids
 * @returns {string} free role id
 */
export function uniqueRoleId(templateId, name, taken) {
  const fromName = slugify(name)
  const fromTemplate = slugify(templateId)
  // Role ids must start with a letter; a Chinese title ending in a digit slugged
  // to "2" and every candidate ("2-2"…) failed the pattern, so hiring threw
  // "cannot allocate a role id based on 2".
  const raw = /^[a-z]/.test(fromName) ? fromName : (fromTemplate !== '' ? fromTemplate : 'role')
  const base = /^[a-z]/.test(raw) ? raw : `role-${raw.replace(/^-+/, '') || 'x'}`
  if (!taken.has(base) && ROLE_ID_PATTERN.test(base)) return base
  for (let ordinal = 2; ordinal < 10_000; ordinal += 1) {
    const candidate = `${base}-${ordinal}`
    if (!taken.has(candidate) && ROLE_ID_PATTERN.test(candidate)) return candidate
  }
  throw new Error(`cannot allocate a role id based on ${base}`)
}

/**
 * Task id for `assign()`.
 *
 * @param {number} [at] epoch milliseconds
 * @returns {string} task id
 */
export function taskId(at = Date.now()) {
  return `task-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}
