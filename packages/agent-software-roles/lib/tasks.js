/**
 * tasks.js — the role task record lifecycle.
 *
 * `assign()` used to write a task as `queued` and nothing ever moved it on: the
 * first real trial delivered a whole page while the board still said "queued".
 * The lesson is that completion cannot be *guessed* from a process event (the
 * role session parks in `wait_agent` and the run may never tear down), so the
 * model is now explicit:
 *
 *   in_progress --complete_task--> done
 *   in_progress --staleAfterHours--> stale   (never counted as delivered)
 *
 * `done` is only ever written by an explicit `complete_task` call; the clock
 * sweep only ever writes `stale`. Nothing in this module infers success.
 *
 * Timestamp convention for `tasks.json` (one clock per field, never mixed):
 *   - plain names (`createdAt`, `startedAt`, `completedAt`, `updatedAt`,
 *     `staleAtWall`) are **wall clock** ISO instants, for debugging/forensics;
 *   - `*Virtual` names (`startedVirtual`, `completedVirtual`, `staleAt`) are
 *     **virtual company time** (`YYYY-MM-DDTHH:mm:ss`, no zone) and are the only
 *     values the stale/age logic and the "delivered" judgement use.
 *
 * The functions are pure so the tests can drive the whole lifecycle without a
 * DSH host.
 *
 * @module agent-software-roles/tasks
 */

/** Task statuses written by this module. */
export const TASK_STATUSES = Object.freeze(['scheduled', 'in_progress', 'done', 'stale', 'failed', 'cancelled'])

/** Default virtual hours before an open task is declared stale. */
export const DEFAULT_STALE_HOURS = 2

/** Legacy statuses that still mean "open". */
const OPEN_STATUSES = new Set(['in_progress', 'queued'])

/**
 * Whether a status means the task is still open.
 *
 * @param {string} status task status
 * @returns {boolean} open
 */
export function isOpenStatus(status) {
  return OPEN_STATUSES.has(String(status))
}

/**
 * Whether a task is scheduled but not due yet.
 *
 * @param {string} status task status
 * @returns {boolean} scheduled
 */
export function isScheduledStatus(status) {
  return String(status) === 'scheduled'
}

/**
 * Virtual hours between two ISO instants; `null` when unparsable.
 *
 * @param {unknown} fromIso earlier instant
 * @param {unknown} toIso later instant
 * @returns {number | null} hours
 */
export function hoursBetween(fromIso, toIso) {
  const from = Date.parse(String(fromIso ?? ''))
  const to = Date.parse(String(toIso ?? ''))
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null
  return (to - from) / 3_600_000
}

/**
 * Build a fresh task record.
 *
 * @param {{ id: string, roleId: string, title: string, body?: string, nowIso: string, clockIso?: string | null }} input fields
 * @returns {object} task record
 */
export function createTaskRecord({ id, roleId, title, body = '', nowIso, clockIso = null }) {
  return {
    id,
    roleId,
    title,
    body,
    status: 'in_progress',
    createdAt: nowIso,
    updatedAt: nowIso,
    startedAt: nowIso,
    // Same convention as inbox records: wall clock for forensics, virtual for humans.
    atVirtual: typeof clockIso === 'string' ? clockIso : null,
    startedVirtual: typeof clockIso === 'string' ? clockIso : null,
    completedAt: null,
    completedVirtual: null,
    staleAt: null,
    result: null,
    artifacts: [],
  }
}

/**
 * Build one scheduled (not yet due) task record.
 *
 * @param {{ id: string, roleId: string, title: string, body?: string, dueAt: string, dueVirtual?: string|null, nowIso: string, clockIso?: string|null, priority?: string, createdBy?: string, episode?: string|null }} input fields
 * @returns {object} scheduled task
 */
export function createScheduledTaskRecord({ id, roleId, title, body = '', dueAt, dueVirtual = null, nowIso, clockIso = null, priority = 'normal', createdBy = '', episode = null }) {
  return {
    id,
    roleId,
    title,
    body,
    kind: 'scheduled',
    status: 'scheduled',
    priority,
    createdBy,
    episode,
    createdAt: nowIso,
    updatedAt: nowIso,
    atVirtual: typeof clockIso === 'string' ? clockIso : null,
    dueAt,
    dueVirtual,
    startedAt: null,
    startedVirtual: null,
    completedAt: null,
    completedVirtual: null,
    staleAt: null,
    result: null,
    artifacts: [],
  }
}

/**
 * Read one task from a role's list by id.
 *
 * @param {object[]} tasks tasks
 * @param {string} taskId task id
 * @returns {object | undefined} task
 */
export function findTask(tasks, taskId) {
  const wanted = String(taskId ?? '').trim()
  if (wanted === '' || !Array.isArray(tasks)) return undefined
  return tasks.find(task => task !== null && typeof task === 'object' && String(task.id) === wanted)
}

/**
 * Mark one task done. Idempotent: a second completion keeps the first result.
 *
 * @param {object} task task record (mutated)
 * @param {{ result?: unknown, artifacts?: unknown, by?: string, nowIso: string, clockIso?: string | null }} input completion
 * @returns {{ changed: boolean, task: object }} outcome
 */
export function completeTaskRecord(task, { result, artifacts, by = 'unknown', nowIso, clockIso = null }) {
  if (task === null || typeof task !== 'object') return { changed: false, task }
  if (task.status === 'done') return { changed: false, task }
  task.status = 'done'
  task.completedAt = nowIso
  task.completedVirtual = typeof clockIso === 'string' ? clockIso : null
  task.completedBy = String(by)
  task.result = result === undefined || result === null ? null : String(result).slice(0, 4_000)
  if (Array.isArray(artifacts)) {
    task.artifacts = artifacts.filter(item => typeof item === 'string' && item.trim() !== '').slice(0, 50)
  } else if (typeof artifacts === 'string' && artifacts.trim() !== '') {
    task.artifacts = artifacts.split(',').map(item => item.trim()).filter(Boolean).slice(0, 50)
  }
  task.updatedAt = nowIso
  delete task.error
  return { changed: true, task }
}

/**
 * Age of one open task in the unit the sweep compares against.
 *
 * Both instants are virtual when the clock is available, so "2 hours" means two
 * *company* hours and a sprint that runs in a few real minutes still trips the
 * threshold exactly like a real workday would.
 *
 * @param {object} task task record
 * @param {{ nowIso: string, clockIso?: string | null }} input now
 * @returns {number | null} hours
 */
export function openTaskHours(task, { nowIso, clockIso = null }) {
  const virtual = typeof task?.startedVirtual === 'string' && typeof clockIso === 'string'
  const from = virtual ? task.startedVirtual : task?.startedAt ?? task?.createdAt
  const to = virtual ? clockIso : nowIso
  return hoursBetween(from, to)
}

/**
 * Declare open tasks stale once they exceed the threshold.
 *
 * Only `stale` is ever written here: a timeout is *not* a delivery, and the
 * panel must be able to show the difference.
 *
 * @param {object[]} tasks tasks (mutated)
 * @param {{ nowIso: string, clockIso?: string | null, staleAfterHours?: number }} input sweep options
 * @returns {{ changed: number }} how many tasks flipped
 */
export function sweepTaskList(tasks, { nowIso, clockIso = null, staleAfterHours = DEFAULT_STALE_HOURS }) {
  const limit = Number(staleAfterHours)
  if (!Array.isArray(tasks) || !Number.isFinite(limit) || limit <= 0) return { changed: 0 }
  let changed = 0
  for (const task of tasks) {
    if (task === null || typeof task !== 'object' || !isOpenStatus(task.status)) continue
    const hours = openTaskHours(task, { nowIso, clockIso })
    if (hours === null || hours < limit) continue
    task.status = 'stale'
    // Virtual by contract (see the module header): the wall clock is kept aside
    // for debugging and must never be used to compute "how long has this hung".
    task.staleAt = clockIso
    task.staleAtWall = nowIso
    task.staleAfterHours = limit
    task.staleReason = `超过 ${limit} 个虚拟小时未收到 complete_task 收口`
    task.updatedAt = nowIso
    changed += 1
  }
  return { changed }
}

/**
 * Normalize a task title for duplicate comparison: trim, collapse whitespace,
 * case-fold. "Same task" starts with "same words".
 *
 * @param {unknown} title task title
 * @returns {string} normalized title
 */
export function normalizeTaskTitle(title) {
  return String(title ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * Deliverable paths named in a task title.
 *
 * The round-1 duplicate pair proved title equality is not enough: the CEO and
 * the COO dispatched the same deliverable with different words ("实现
 * client/snake/index.html（单文件贪吃蛇），跑 verify-snake.mjs 自测直到 PASS"
 * vs "实现 client/snake/index.html 单文件贪吃蛇，自测 verify-snake.mjs 全
 * PASS"). Both titles name the same files, and for one role one open task per
 * named deliverable is the sane board.
 *
 * @param {unknown} title task title
 * @returns {Set<string>} lower-cased path-like tokens
 */
export function titleDeliverables(title) {
  const found = new Set()
  for (const match of String(title ?? '').matchAll(/[A-Za-z0-9_][A-Za-z0-9_\-./]*\.[A-Za-z0-9]{2,8}/g)) {
    const token = match[0].toLowerCase().replace(/^[./]+/, '').replace(/[./]+$/, '')
    if (token !== '') found.add(token)
  }
  return found
}

/**
 * Find the open task that makes assigning `title` to this role a duplicate.
 *
 * A duplicate is an **open** (`in_progress`/`queued`) task on the same board
 * that is the same task by either identity rule: same normalized title, or the
 * same named deliverable path. Completed/stale/failed tasks never block a
 * legitimate repeat assignment.
 *
 * @param {object[]} tasks the role's task list
 * @param {string} title the incoming title
 * @returns {object | undefined} the open task to fold into, if any
 */
export function findDuplicateOpenTask(tasks, title) {
  const wanted = normalizeTaskTitle(title)
  const deliverables = titleDeliverables(title)
  if (!Array.isArray(tasks)) return undefined
  for (const task of tasks) {
    if (task === null || typeof task !== 'object' || !isOpenStatus(task.status)) continue
    if (wanted !== '' && normalizeTaskTitle(task.title) === wanted) return task
    if (deliverables.size === 0) continue
    for (const path of titleDeliverables(task.title)) {
      if (deliverables.has(path)) return task
    }
  }
  return undefined
}

/**
 * Summarize any task list into counts plus display rows.
 *
 * `stale` is counted separately from `done` on purpose: a stale task is **not**
 * delivered, and dashboards must not add it to the delivered total.
 *
 * @param {{ roleId: string, roleName?: string, tasks: object[] }[]} perRole tasks per role
 * @param {{ nowIso: string, clockIso?: string | null }} now current instants
 * @returns {{ counts: Record<string, number>, rows: object[], delivered: number }} view
 */
export function summarizeTasks(perRole, { nowIso, clockIso = null }) {
  const counts = { in_progress: 0, done: 0, stale: 0, failed: 0, total: 0 }
  const rows = []
  for (const entry of Array.isArray(perRole) ? perRole : []) {
    const roleId = String(entry?.roleId ?? '')
    for (const task of Array.isArray(entry?.tasks) ? entry.tasks : []) {
      if (task === null || typeof task !== 'object') continue
      const status = isOpenStatus(task.status) ? 'in_progress' : String(task.status)
      counts.total += 1
      if (status in counts) counts[status] += 1
      rows.push({
        id: String(task.id ?? ''),
        roleId,
        roleName: String(entry?.roleName ?? roleId),
        title: String(task.title ?? ''),
        status,
        hoursOpen: status === 'in_progress' ? openTaskHours(task, { nowIso, clockIso }) : null,
        startedVirtual: typeof task.startedVirtual === 'string' ? task.startedVirtual : null,
        completedVirtual: typeof task.completedVirtual === 'string' ? task.completedVirtual : null,
        completedAt: typeof task.completedAt === 'string' ? task.completedAt : null,
        staleAt: typeof task.staleAt === 'string' ? task.staleAt : null,
        staleAtWall: typeof task.staleAtWall === 'string' ? task.staleAtWall : null,
        result: typeof task.result === 'string' ? task.result : null,
        artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
      })
    }
  }
  rows.sort((left, right) => String(left.completedVirtual ?? left.startedVirtual ?? '').localeCompare(String(right.completedVirtual ?? right.startedVirtual ?? '')))
  return { counts, rows, delivered: counts.done }
}
