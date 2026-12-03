/**
 * mapping.js — the employee ↔ DSH-session mapping (pure logic).
 *
 * Requirement: every employee maps to one DSH session and the session name is
 * the employee's name (the role id, e.g. `CEO`, `CFO`, `business_analyst`).
 *
 * Resolution order (`resolveMapping`):
 *
 *  1. `recorded-session-id` — a role whose `state.json` records this exact
 *     `sessionId` (written by agent-software-roles at hire). Authoritative.
 *  2. `session-name` — the session title equals a role id or a role display
 *     name (exact, case-insensitive). This is the fallback for sessions whose
 *     recorded id drifted, and it honors hand-renamed sessions.
 *
 * `titleSyncPlan` computes the renames that make rule 2 true: for every role
 * with a known session, pin the session title to the role id whenever the
 * current title differs. The Host applies the plan through the `sessionTitle`
 * service (a pinned `user` title stops the automatic titler from overwriting
 * it), gated by the `titleSync` config.
 *
 * Everything here is pure: the Host injects the role list and the current
 * titles, tests inject fixtures.
 *
 * @module agent-software-session-ui/mapping
 */

/** How a session was matched to an employee. */
export const MAPPING_KINDS = Object.freeze(['recorded-session-id', 'session-name'])

/**
 * @typedef {object} RoleRef
 * @property {string} id role id (the employee name, e.g. `CEO`)
 * @property {string} [name] display name (persona name, e.g. `Lin Zong`)
 * @property {string|null} [sessionId] recorded session id from `state.json`
 * @property {boolean} [retired] whether the employee has left the company
 */

/**
 * Map one session to its employee.
 *
 * @param {object} input mapping input
 * @param {string} input.sessionId current session id
 * @param {string|null} [input.sessionTitle] current session title (folded)
 * @param {readonly RoleRef[]} input.roles known roles
 * @returns {{ roleId: string, name: string, mappedBy: string } | null} mapping or null when the session is not an employee session
 */
export function resolveMapping({ sessionId, sessionTitle = null, roles }) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  for (const role of roles ?? []) {
    if (role === null || typeof role !== 'object') continue
    if (typeof role.sessionId === 'string' && role.sessionId === sessionId) {
      return { roleId: role.id, name: role.name ?? role.id, mappedBy: 'recorded-session-id' }
    }
  }
  const title = typeof sessionTitle === 'string' ? sessionTitle.trim().toLowerCase() : ''
  if (title === '') return null
  for (const role of roles ?? []) {
    if (role === null || typeof role !== 'object') continue
    const candidates = [role.id, role.name]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate !== '' && candidate.toLowerCase() === title) {
        return { roleId: role.id, name: role.name ?? role.id, mappedBy: 'session-name' }
      }
    }
  }
  return null
}

/**
 * Compute the rename plan that pins every employee session title to the
 * employee name (role id).
 *
 * A role without a recorded session contributes nothing (nothing to rename);
 * a title that already equals the role id contributes nothing (idempotent).
 * Retired employees are included: their session keeps its employee name.
 *
 * @param {object} input plan input
 * @param {readonly RoleRef[]} input.roles known roles
 * @param {(sessionId: string) => string|null} input.currentTitleOf current title lookup
 * @returns {Array<{ sessionId: string, roleId: string, from: string|null, to: string }>} renames to apply
 */
export function titleSyncPlan({ roles, currentTitleOf }) {
  const plan = []
  for (const role of roles ?? []) {
    if (role === null || typeof role !== 'object') continue
    if (typeof role.sessionId !== 'string' || role.sessionId === '') continue
    const from = currentTitleOf(role.sessionId)
    const fromText = typeof from === 'string' ? from.trim() : ''
    if (fromText.toLowerCase() === role.id.toLowerCase()) continue
    plan.push({ sessionId: role.sessionId, roleId: role.id, from: from === undefined ? null : from, to: role.id })
  }
  return plan
}

/**
 * Fold the roles service shape (`agentSoftwareRoles.list()`) into `RoleRef`s.
 *
 * Unknown fields are ignored so an older roles plugin still maps; a role
 * without an id is dropped.
 *
 * @param {readonly any[]} roles service role list
 * @returns {RoleRef[]} normalized refs
 */
export function normalizeRoles(roles) {
  const out = []
  for (const role of roles ?? []) {
    if (role === null || typeof role !== 'object') continue
    const id = typeof role.id === 'string' ? role.id : (typeof role.roleId === 'string' ? role.roleId : null)
    if (id === null || id === '') continue
    out.push({
      id,
      name: typeof role.name === 'string' ? role.name : id,
      sessionId: typeof role.sessionId === 'string' && role.sessionId !== '' ? role.sessionId : null,
      retired: role.retired === true,
    })
  }
  return out
}
