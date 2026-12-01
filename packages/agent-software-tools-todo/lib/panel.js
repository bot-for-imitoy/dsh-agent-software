/**
 * panel.js — read-only todo snapshot for a future company UI.
 *
 * There is no UI in this package; the DSH settings page is generated from
 * `Config`, and the model reads todos through `todo_list`. This module exists so
 * a future panel can render one role's todo list without duplicating the
 * storage and sorting rules. It is pure Node and never writes.
 *
 * @module agent-software-tools-todo/panel
 */
import {
  clockNowMs, CODES, countItems, countMissedReminders, messageOf, readTodos, sortItems,
} from './todo.js'

/** Counts reported when no data can be read. */
const ZERO_COUNTS = Object.freeze({ open: 0, done: 0, overdue: 0 })

/**
 * Build a todo snapshot for one role.
 *
 * @param {{ store?: any, roleId?: string, clock?: any }} [options] snapshot sources
 * @returns {{ counts: { open: number, done: number, overdue: number }, items: Array<Record<string, any>>, error?: string, message?: string }} snapshot; `error` is set when nothing could be read
 */
export function panel({ store, roleId, clock } = {}) {
  if (typeof roleId !== 'string' || roleId === '') {
    return { counts: { ...ZERO_COUNTS }, missed: 0, items: [], error: CODES.BAD_ARGS, message: 'roleId 不能为空' }
  }
  if (store === undefined || store === null || typeof store.readJson !== 'function') {
    return { counts: { ...ZERO_COUNTS }, missed: 0, items: [], error: CODES.NO_STORE, message: 'agentSoftwareStore 服务不可用' }
  }
  try {
    const doc = readTodos(store, roleId)
    return {
      counts: countItems(doc.items, clockNowMs(clock)),
      missed: countMissedReminders(doc.items),
      items: sortItems(doc.items),
    }
  } catch (error) {
    return { counts: { ...ZERO_COUNTS }, missed: 0, items: [], error: CODES.STORE, message: messageOf(error) }
  }
}
