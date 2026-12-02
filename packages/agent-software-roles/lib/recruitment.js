/**
 * recruitment.js — HR requests, human approval, and the staffing fallback chain.
 *
 * Why this exists: DSH cannot spawn a subagent from a role session that was
 * cold-resumed (`agent has no active runtime owner`), so a role must not hire
 * directly. The company therefore follows the real-world shape — **HR asks, the
 * human (budget/headcount owner) approves, the human session performs the hire**
 * — and, when hiring fails, a deterministic fallback chain decides who does the
 * work instead of leaving it to role improvisation:
 *
 *   hire fails → ① reuse an idle role in the same group
 *               → ② borrow an idle role from another group
 *               → ③ escalate to the human
 *
 * Every step appends one line to `roles/HR/recruitment-requests.jsonl` /
 * `roles/staffing-log.jsonl`, so "why did this person get the work" is auditable.
 *
 * @module agent-software-roles/recruitment
 */

import { randomUUID } from 'node:crypto'

/** Append-only request log (HR's inbox of asks). */
export const REQUESTS_FILE = 'roles/HR/recruitment-requests.jsonl'

/**
 * Append-only staffing decisions (who got the work and why).
 *
 * Deliberately **not** under `roles/`: anything in that directory is enumerated
 * as a role by `store.list('roles')`, and a log file there made every roster /
 * overview call fail with E_STORE.
 */
export const STAFFING_LOG = 'hr/staffing-log.jsonl'

/** Fallback order; configurable through the roles plugin settings. */
export const DEFAULT_STAFFING_FALLBACK = Object.freeze(['reuse-same-group', 'reuse-any-group', 'escalate'])

/**
 * Read every request event.
 *
 * @param {object} store `agentSoftwareStore`
 * @returns {object[]} raw events in file order
 */
export function readRecruitmentEvents(store) {
  try {
    return store.readJsonl(REQUESTS_FILE, { limit: 2_000 })
  } catch {
    return []
  }
}

/**
 * Fold the append-only events into current requests (last event wins).
 *
 * @param {object[]} events events
 * @returns {object[]} requests, newest first
 */
export function foldRecruitmentRequests(events) {
  const byId = new Map()
  for (const event of Array.isArray(events) ? events : []) {
    const id = String(event?.id ?? '')
    if (id === '') continue
    if (event.type === 'request') {
      byId.set(id, {
        id,
        templateId: String(event.templateId ?? ''),
        group: String(event.group ?? ''),
        justification: String(event.justification ?? ''),
        requestedBy: String(event.requestedBy ?? ''),
        requestedAt: event.at ?? null,
        requestedAtVirtual: event.atVirtual ?? null,
        status: 'pending',
        approvedAt: null,
        approvedBy: null,
        roleId: null,
        rejectedAt: null,
        reason: null,
      })
      continue
    }
    const current = byId.get(id)
    if (current === undefined) continue
    if (event.type === 'approve') {
      current.status = 'approved'
      current.approvedAt = event.at ?? null
      current.approvedBy = String(event.approvedBy ?? 'human')
      current.roleId = event.roleId ?? null
    } else if (event.type === 'reject') {
      current.status = 'rejected'
      current.rejectedAt = event.at ?? null
      current.reason = String(event.reason ?? '')
    } else if (event.type === 'fallback') {
      current.fallback = { action: event.action, roleId: event.roleId ?? null, at: event.at ?? null }
    }
  }
  return [...byId.values()].sort((left, right) => String(right.requestedAt ?? '').localeCompare(String(left.requestedAt ?? '')))
}

/**
 * Create a request event.
 *
 * @param {object} store `agentSoftwareStore`
 * @param {{ templateId: string, group?: string, justification?: string, requestedBy?: string, at: string, atVirtual?: string }} input fields
 * @returns {object} the request record (status pending)
 */
export function appendRecruitmentRequest(store, input) {
  const id = `recr-${randomUUID()}`
  const event = {
    type: 'request',
    id,
    templateId: String(input.templateId),
    group: String(input.group ?? ''),
    justification: String(input.justification ?? ''),
    requestedBy: String(input.requestedBy ?? ''),
    at: input.at,
    atVirtual: input.atVirtual ?? null,
  }
  store.appendJsonl(REQUESTS_FILE, event)
  return { ...event, status: 'pending', roleId: null }
}

/**
 * Append one status event (approve / reject / fallback).
 *
 * @param {object} store `agentSoftwareStore`
 * @param {{ type: 'approve'|'reject'|'fallback', id: string, at: string, roleId?: string|null, approvedBy?: string, reason?: string, action?: string }} event event
 * @returns {object} appended event
 */
export function appendRecruitmentEvent(store, event) {
  store.appendJsonl(REQUESTS_FILE, event)
  return event
}

/**
 * Pick a fallback role for one failed hire, following the configured chain.
 *
 * @param {{ roles: object[], group: string, exclude?: string[] }} input candidates source
 * @returns {{ action: 'reuse-same-group'|'reuse-any-group'|'escalate', roleId: string|null, reason: string }} decision
 */
export function chooseFallbackRole({ roles, group, exclude = [] }) {
  const skip = new Set(exclude)
  const usable = (Array.isArray(roles) ? roles : []).filter(role => role !== null && typeof role === 'object' && !skip.has(role.id))
  const idle = usable.filter(role => role.state === 'idle' && role.retired !== true)
  const sameGroup = idle.filter(role => String(role.group ?? '') === String(group ?? '') && group !== '')
  if (sameGroup.length > 0) {
    return { action: 'reuse-same-group', roleId: sameGroup[0].id, reason: `同组（${group}）有 ${sameGroup.length} 名空闲角色` }
  }
  const otherGroup = idle.filter(role => String(role.group ?? '') !== String(group ?? ''))
  if (otherGroup.length > 0) {
    return { action: 'reuse-any-group', roleId: otherGroup[0].id, reason: `同组无空闲，跨组借用 ${otherGroup[0].group ?? '未分组'}` }
  }
  return { action: 'escalate', roleId: null, reason: '没有空闲角色，需人类决定（扩编/调整优先级）' }
}
