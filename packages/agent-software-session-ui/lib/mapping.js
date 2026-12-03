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
 *  2. `subagent-label` — the session log's `subagent/descriptor` event carries
 *     `label: "role:<id>"` (frozen at hire by agent-software-roles). Also
 *     authoritative, and it survives a wrong or regenerated title.
 *  3. `session-name` — the session title equals a role id or a role display
 *     name (exact, case-insensitive). This is the fallback for sessions whose
 *     recorded id drifted, and it honors hand-renamed sessions.
 *
 * `titleSyncPlan` computes the renames that make rule 3 true: for every role
 * with a known session, pin the session title to the role id whenever the
 * current title differs. The Host applies the plan through DSH's
 * `sessionController.rename` (the same operation the GUI's rename action
 * uses, which loads persisted sessions safely) or `sessionTitle.rename` for
 * sessions live in the process, gated by the `titleSync` config and re-run
 * periodically so titles created or drifted *after* install still converge.
 *
 * Everything here is pure: the Host injects the role list and the current
 * titles, tests inject fixtures.
 *
 * @module agent-software-session-ui/mapping
 */

/** How a session was matched to an employee. */
export const MAPPING_KINDS = Object.freeze(['recorded-session-id', 'subagent-label', 'session-name'])

/**
 * Extract the employee id from a session log's `subagent/descriptor` label.
 *
 * Role sessions are created with `label: "role:<roleId>"`; the descriptor is
 * frozen in the log at hire, so it still identifies the employee after the
 * automatic titler has renamed the session.
 *
 * @param {readonly any[]} events session log events
 * @returns {string|null} role id or null
 */
export function roleLabelOf(events) {
  for (let index = (events?.length ?? 0) - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'subagent/descriptor') continue
    const label = event?.data?.label
    if (typeof label !== 'string') continue
    const match = /^role:(.+)$/.exec(label.trim())
    if (match !== null && match[1] !== '') return match[1]
  }
  return null
}

/**
 * @typedef {object} RoleRef
 * @property {string} id role id (instance-level key, e.g. `business-analyst`)
 * @property {string} [name] display name (persona name, e.g. `Lin Zong`)
 * @property {string} [templateId] canonical employee name (e.g. `business_analyst`)
 * @property {string|null} [sessionId] recorded session id from `state.json`
 * @property {boolean} [retired] whether the employee has left the company
 */

/**
 * The employee name a session title must carry.
 *
 * Role ids are instance-level and may be hyphenated (`business-analyst`), but
 * the employee name — the value the session title must equal — is the
 * canonical one the role template records (`templateId`, e.g.
 * `business_analyst`). Falls back to the role id when the role carries no
 * template id.
 *
 * @param {RoleRef} role role ref
 * @returns {string} employee name (the pinned title)
 */
export function employeeNameOf(role) {
  const template = role?.templateId
  if (typeof template === 'string' && template.trim() !== '') return template.trim()
  return typeof role?.id === 'string' ? role.id : ''
}

/**
 * Map one session to its employee.
 *
 * @param {object} input mapping input
 * @param {string} input.sessionId current session id
 * @param {string|null} [input.sessionTitle] current session title (folded)
 * @param {readonly any[]} [input.events] session log events (for the subagent label)
 * @param {readonly RoleRef[]} input.roles known roles
 * @returns {{ roleId: string, name: string, employee: string, mappedBy: string } | null} mapping or null when the session is not an employee session
 */
export function resolveMapping({ sessionId, sessionTitle = null, events = [], roles }) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  for (const role of roles ?? []) {
    if (role === null || typeof role !== 'object') continue
    if (typeof role.sessionId === 'string' && role.sessionId === sessionId) {
      return { roleId: role.id, name: role.name ?? role.id, employee: employeeNameOf(role), mappedBy: 'recorded-session-id' }
    }
  }
  const labeled = roleLabelOf(events)
  if (labeled !== null) {
    for (const role of roles ?? []) {
      if (role === null || typeof role !== 'object') continue
      if (role.id.toLowerCase() === labeled.toLowerCase()) {
        return { roleId: role.id, name: role.name ?? role.id, employee: employeeNameOf(role), mappedBy: 'subagent-label' }
      }
    }
  }
  const title = typeof sessionTitle === 'string' ? sessionTitle.trim().toLowerCase() : ''
  if (title === '') return null
  for (const role of roles ?? []) {
    if (role === null || typeof role !== 'object') continue
    const candidates = [role.id, role.name, employeeNameOf(role)]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate !== '' && candidate.toLowerCase() === title) {
        return { roleId: role.id, name: role.name ?? role.id, employee: employeeNameOf(role), mappedBy: 'session-name' }
      }
    }
  }
  return null
}

/**
 * Compute the rename plan that pins every employee session title to the
 * employee name (canonical: the role's `templateId`, e.g. `business_analyst`
 * even when the instance's role id is `business-analyst`).
 *
 * A role without a recorded session contributes nothing (nothing to rename);
 * a title that already equals the employee name contributes nothing
 * (idempotent). Retired employees are included: their session keeps its
 * employee name.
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
    const to = employeeNameOf(role)
    if (to === '') continue
    const from = currentTitleOf(role.sessionId)
    const fromText = typeof from === 'string' ? from.trim() : ''
    if (fromText.toLowerCase() === to.toLowerCase()) continue
    plan.push({ sessionId: role.sessionId, roleId: role.id, from: from === undefined ? null : from, to })
  }
  return plan
}

/**
 * Compute renames for EVERY employee-mapped session whose title is not the
 * employee name — not only the recorded `role.sessionId`.
 *
 * `titleSyncPlan` covers the one session each role records in `state.json`.
 * Repeated hires leave additional role sessions behind (each with a frozen
 * `role:<id>` subagent label but not the recorded id) that keep their stale
 * automatic title. This plan maps each candidate by the full `resolveMapping`
 * rule set (recorded id, subagent label, session name) and renames the ones
 * whose title still differs, so no employee session renders an old auto-title.
 *
 * A candidate with no employee mapping (e.g. a task/test session) is skipped;
 * one already named after its employee is idempotent-skipped.
 *
 * @param {object} input plan input
 * @param {readonly RoleRef[]} input.roles known roles
 * @param {readonly { id: string, title?: string|null, label?: string|null }[]} input.sessions candidate sessions
 * @returns {Array<{ sessionId: string, roleId: string, from: string|null, to: string }>} renames to apply
 */
export function broadTitleSyncPlan({ roles, sessions }) {
  const plan = []
  for (const session of sessions ?? []) {
    if (session === null || typeof session !== 'object') continue
    const id = typeof session.id === 'string' ? session.id : ''
    if (id === '') continue
    const label = typeof session.label === 'string' && session.label !== '' ? session.label : null
    // `roleLabelOf` strips the `role:` prefix; restore it so `resolveMapping`'s
    // subagent-label rule sees a well-formed descriptor label.
    const raw = label === null ? null : (label.startsWith('role:') ? label : `role:${label}`)
    const events = raw === null ? [] : [{ type: 'subagent/descriptor', data: { label: raw } }]
    const mapping = resolveMapping({ sessionId: id, sessionTitle: session.title ?? null, events, roles })
    if (mapping === null) continue
    const to = mapping.employee !== '' ? mapping.employee : mapping.roleId
    if (to === '') continue
    const from = typeof session.title === 'string' ? session.title.trim() : ''
    if (from.toLowerCase() === to.toLowerCase()) continue
    plan.push({ sessionId: id, roleId: mapping.roleId, from: session.title ?? null, to })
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
      templateId: typeof role.templateId === 'string' && role.templateId !== '' ? role.templateId : undefined,
      sessionId: typeof role.sessionId === 'string' && role.sessionId !== '' ? role.sessionId : null,
      retired: role.retired === true,
    })
  }
  return out
}
