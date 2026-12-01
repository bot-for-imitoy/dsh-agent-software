/**
 * episode.js — the project (episode) boundary for role tasks.
 *
 * Round 3 opened a new project inside the *same* company and the board still
 * listed round 2's stale tasks, so "how much did this round do" could not be
 * answered from the data. A task now belongs to an episode, and starting a new
 * episode **archives** (never deletes) the previous tasks to
 * `<root>/archive/tasks-<ts>.json`.
 *
 * `projectDay` is deliberately **derived**, never persisted: it is
 * `clock.dayIndex - episode.startedDayIndex + 1`. Persisting it is exactly how
 * the day counter drifted before (company.json said day 0 while the clock was on
 * day 2). `clock.dayIndex` stays the single authoritative timeline.
 *
 * @module agent-software-roles/episode
 */

/** Episode record file, relative to the company data root. */
export const EPISODE_FILE = 'episode.json'

/**
 * Read the current episode record.
 *
 * @param {object} store `agentSoftwareStore`
 * @returns {object | null} episode or null
 */
export function readEpisode(store) {
  let record
  try {
    record = store?.readJson?.(EPISODE_FILE, null)
  } catch {
    return null
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return null
  if (typeof record.id !== 'string' || record.id === '') return null
  return record
}

/**
 * Create a fresh episode record and persist it.
 *
 * @param {object} store `agentSoftwareStore`
 * @param {{ nowIso: string, clock?: { date?: string, time?: string, dayIndex?: number } | null }} input clock/now
 * @returns {object} the new episode
 */
export function createEpisode(store, { nowIso, clock }) {
  const dayIndex = Number.isInteger(clock?.dayIndex) ? clock.dayIndex : 1
  const record = {
    id: `ep-${nowIso.replace(/[-:.TZ]/g, '')}`,
    startedAt: nowIso,
    startedDayIndex: dayIndex,
    startedVirtual: typeof clock?.date === 'string' && typeof clock?.time === 'string'
      ? `${clock.date}T${clock.time}:00`
      : null,
  }
  store.writeJson(EPISODE_FILE, record)
  return record
}

/**
 * Whether two episode ids are the same episode.
 *
 * @param {unknown} left episode id
 * @param {unknown} right episode id
 * @returns {boolean} same
 */
export function sameEpisode(left, right) {
  return String(left ?? '') === String(right ?? '')
}

/**
 * Derive the project day from the authoritative company calendar.
 *
 * @param {{ startedDayIndex?: number } | null} episode current episode
 * @param {number | null | undefined} dayIndex `clock.dayIndex`
 * @returns {number | null} 1-based project day, or null when unknown
 */
export function projectDayOf(episode, dayIndex) {
  const started = Number(episode?.startedDayIndex)
  if (!Number.isInteger(started) || !Number.isInteger(dayIndex)) return null
  return Math.max(1, dayIndex - started + 1)
}

/**
 * Build the display pair for reports, so the two timelines can never be read as
 * one: `项目第 2 天（dayIndex=7）`.
 *
 * @param {number | null | undefined} projectDay project day
 * @param {number | null | undefined} dayIndex company calendar day
 * @returns {string} label
 */
export function dayLabel(projectDay, dayIndex) {
  const project = Number.isInteger(projectDay) ? projectDay : null
  const calendar = Number.isInteger(dayIndex) ? dayIndex : null
  if (project !== null && calendar !== null) return `项目第 ${project} 天（dayIndex=${calendar}）`
  if (calendar !== null) return `dayIndex=${calendar}`
  if (project !== null) return `项目第 ${project} 天`
  return '（未知）'
}
