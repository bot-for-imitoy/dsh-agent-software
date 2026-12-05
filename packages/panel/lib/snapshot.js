/**
 * snapshot.js — one aggregate read of every AgentSoftware service's `panel()`.
 *
 * Each service is optional: the panel loads in profiles where only some of the
 * family packages are installed, and an uninstalled or crashed service must
 * produce one labelled error row instead of failing the whole snapshot.
 *
 * @module agent-software-panel/snapshot
 */
import { PANEL_PAGES, HIDEABLE_PAGE_IDS, readPanelConfig } from './config.js'
import { SNAPSHOT_TARGETS } from './catalog.js'
import { paginate } from './page.js'
import { createCompanyReader, readRoleRows } from './company.js'

/**
 * Read a number from a nested value without throwing.
 *
 * @param {unknown} value candidate
 * @param {string[]} path member path
 * @returns {number|null} finite number or null
 */
function numberAt(value, path) {
  let current = value
  for (const key of path) {
    if (current === null || typeof current !== 'object') return null
    current = Reflect.get(current, key)
  }
  return typeof current === 'number' && Number.isFinite(current) ? current : null
}

/**
 * Read a list from a nested value without throwing.
 *
 * @param {unknown} value candidate
 * @param {string[]} path member path
 * @returns {unknown[]} array or empty
 */
function arrayAt(value, path) {
  let current = value
  for (const key of path) {
    if (current === null || typeof current !== 'object') return []
    current = Reflect.get(current, key)
  }
  return Array.isArray(current) ? current : []
}

/**
 * Create the snapshot reader.
 *
 * @param {object} ctx Cordis context of the panel plugin
 * @param {{ getConfig: () => object, timeline?: object }} options live config and event timeline
 * @returns {{ snapshot: (roleId?: string|null) => object, readRoles: () => object[] }} snapshot API
 */
export function createSnapshot(ctx, options) {
  const getConfig = options.getConfig ?? (() => ({}))
  const timeline = options.timeline
  const catalog = options.catalog
  const snapshotTargets = typeof catalog?.snapshotTargets === 'function' ? catalog.snapshotTargets() : SNAPSHOT_TARGETS
  const companyReader = createCompanyReader(ctx)

  /**
   * Call one service's snapshot method.
   *
   * @param {object} row catalogue row
   * @param {string|null} roleId chosen role
   * @returns {object} service row with `present`, `ok`, and `value` or `error`
   */
  async function callRow(row, roleId) {
    const base = {
      entryId: row.entryId,
      service: row.service,
      page: row.page,
      zh: row.zh,
      en: row.en,
      takesRole: row.takesRole,
    }
    let service
    try {
      service = ctx.get(row.service)
    } catch (error) {
      return { ...base, present: false, ok: false, value: null, error: { code: 'E_LOOKUP', message: messageOf(error) } }
    }
    if (service === undefined || service === null) {
      return {
        ...base,
        present: false,
        ok: false,
        value: null,
        error: { code: 'E_NO_SERVICE', message: `服务 ${row.service} 未加载（对应插件未安装或未启用）。` },
      }
    }
    const method = service[row.method]
    if (typeof method !== 'function') {
      return {
        ...base,
        present: true,
        ok: false,
        value: null,
        error: { code: 'E_NO_PANEL', message: `服务 ${row.service} 没有 ${row.method}()。` },
      }
    }
    try {
      const value = row.takesRole ? method.call(service, roleId ?? undefined) : method.call(service)
      // PANEL-5: `computerManager.panel()` became async so it can report each
      // instance's live state. Everything else is still synchronous, so the
      // result is only awaited when the service actually returns a promise.
      if (value !== null && typeof value?.then === 'function') {
        return await Promise.resolve(value).then(
          resolved => ({ ...base, present: true, ok: true, value: resolved ?? null }),
          error => ({
            ...base,
            present: true,
            ok: false,
            value: null,
            error: { code: error?.code ?? 'E_PANEL', message: messageOf(error) },
          }),
        )
      }
      return { ...base, present: true, ok: true, value: value ?? null }
    } catch (error) {
      return {
        ...base,
        present: true,
        ok: false,
        value: null,
        error: { code: error?.code ?? 'E_PANEL', message: messageOf(error) },
      }
    }
  }

  /**
   * Read the roles service's own snapshot, used to choose a default role.
   *
   * @returns {{ service: object|null, value: object|null, roles: object[] }} role rows
   */
  function readRoles() {
    const service = ctx.get('agentSoftwareRoles')
    if (service === undefined || service === null || typeof service.panel !== 'function') {
      return { service: null, value: null, roles: [] }
    }
    try {
      const value = service.panel()
      return { service, value, roles: Array.isArray(value?.roles) ? value.roles : [] }
    } catch (error) {
      return { service, value: null, roles: [], error: messageOf(error) }
    }
  }

  /**
   * Slice the activity stream into one page.
   *
   * @param {object[]} activity ordered activity rows (newest first)
   * @param {{ activityLimit?: number, activityCursor?: string }} [paging] paging options
   * @returns {{ items: object[], nextCursor: string|null, total: number, hasMore: boolean }} page
   */
  function activityPageOf(activity, paging = {}) {
    return paginate(activity, {
      keyOf: item => String(item?.id ?? ''),
      limit: paging?.activityLimit,
      cursor: paging?.activityCursor,
    })
  }

  /**
   * Build one aggregate snapshot.
   *
   * Asynchronous because `computerManager.panel()` is (PANEL-5): it probes each
   * instance's live state. Every other service stays synchronous.
   *
   * @param {string|null} [roleId] role scope for todo/note/time panels
   * @param {{ activityLimit?: number, activityCursor?: string }} [paging] activity page (PANEL-7)
   * @returns {Promise<object>} aggregate snapshot
   */
  async function snapshot(roleId = null, paging = {}) {
    const generatedAt = new Date().toISOString()
    const rolesRead = readRoles()
    const roleRows = readRoleRows(rolesRead.service, rolesRead.roles)
    const roleIds = roleRows.rows.map(role => role?.id).filter(id => typeof id === 'string' && id !== '')
    const chosen = typeof roleId === 'string' && roleId !== ''
      ? roleId
      : (roleIds[0] ?? null)
    const services = await Promise.all(snapshotTargets.map(row => callRow(row, chosen)))
    const byService = new Map(services.map(row => [row.service, row]))
    const valueOf = service => (byService.get(service)?.ok === true ? byService.get(service).value : null)
    const config = readPanelConfig(getConfig())
    let company
    try {
      company = companyReader.build({ roleRows: roleRows.rows, services, generatedAt })
    } catch (error) {
      company = {
        generatedAt,
        employees: [],
        computers: { loaded: false, error: messageOf(error), backends: [], instances: [] },
        notes: { loaded: false, total: null, byRole: [] },
        activity: [],
        counts: {},
        errors: [{ source: 'company', message: messageOf(error) }],
      }
    }

    return {
      generatedAt,
      roleId: chosen,
      roleIds,
      panel: {
        version: '0.1.0',
        hiddenPanels: config.hiddenPanels,
        devMode: config.devMode,
        pages: PANEL_PAGES.map(page => ({ ...page })),
        hideablePages: [...HIDEABLE_PAGE_IDS],
      },
      services,
      company,
      // PANEL-7: the activity stream is the one list that can grow without
      // bound, so it is the first one served a page at a time. `activityPage`
      // carries the cursor the client sends back on the next request.
      activityPage: activityPageOf(company.activity, paging),
      counts: {
        roles: roleIds.length,
        busyRoles: roleRows.rows.filter(role => role?.state === 'working').length,
        templates: numberAt(valueOf('agentSoftwareStore'), ['templateCount']),
        timers: arrayAt(valueOf('companyClock'), ['timers']).length,
        computers: arrayAt(valueOf('computerManager'), ['instances']).length,
        groups: arrayAt(valueOf('agentSoftwareTalk'), ['groups']).length,
        clientUnread: numberAt(valueOf('agentSoftwareClientInbox'), ['unread']),
        todosOpen: numberAt(valueOf('agentSoftwareTodo'), ['counts', 'open']),
        notes: numberAt(valueOf('agentSoftwareNote'), ['count']),
        reminders: arrayAt(valueOf('agentSoftwareTime'), ['reminders']).length,
        missingCompanions: arrayAt(valueOf('agentSoftwareApp'), ['missing']).length,
        employees: company.counts.employees,
        onlineEmployees: company.counts.onlineEmployees,
        workingEmployees: company.counts.workingEmployees,
        retiredEmployees: company.counts.retiredEmployees,
        backends: company.counts.backends,
        backendsAvailable: company.counts.backendsAvailable,
        backendsMissing: company.counts.backendsMissing,
        computerInstances: company.counts.computerInstances,
        notesTotal: company.counts.notesTotal,
        todosTotalOpen: company.counts.todosOpen,
        todosTotal: company.counts.todosTotal,
        activity: company.counts.activity,
        latestActivityAt: company.counts.latestActivityAt,
      },
      timeline: timeline === undefined ? [] : timeline.list(40),
    }
  }

  /**
   * Read one note's full body through the note service's read-only adapter.
   *
   * This is deliberately separate from `snapshot()`: note bodies are only
   * fetched when the user expands one note, so a poll never pulls every body.
   *
   * @param {string} roleId role id
   * @param {string} name note file name
   * @returns {object} `{ ok, ... }` result, never throws
   */
  function readNote(roleId, name) {
    if (typeof roleId !== 'string' || roleId === '') {
      return { ok: false, error: { code: 'E_BAD_ARGS', message: 'roleId 不能为空' } }
    }
    if (typeof name !== 'string' || name === '') {
      return { ok: false, error: { code: 'E_BAD_ARGS', message: 'name 不能为空' } }
    }
    let service
    try {
      service = ctx.get('agentSoftwareNote')
    } catch (error) {
      return { ok: false, error: { code: 'E_LOOKUP', message: messageOf(error) } }
    }
    if (service === undefined || service === null) {
      return { ok: false, error: { code: 'E_NO_SERVICE', message: 'agentSoftwareNote 未加载（笔记插件未安装或未启用）。' } }
    }
    if (typeof service.read !== 'function') {
      return { ok: false, error: { code: 'E_NO_READ', message: 'agentSoftwareNote 没有 read()（插件版本过旧）。' } }
    }
    try {
      const result = service.read(roleId, name)
      if (result === null || typeof result !== 'object') {
        return { ok: false, error: { code: 'E_PANEL', message: '笔记服务返回了非对象值。' } }
      }
      if (result.ok !== true) {
        return { ok: false, error: { code: String(result.code ?? 'E_NOTE'), message: String(result.error ?? '读取笔记失败'), ...(result.available === undefined ? {} : { details: { available: result.available } }) } }
      }
      return { ok: true, note: result }
    } catch (error) {
      return { ok: false, error: { code: error?.code ?? 'E_NOTE', message: messageOf(error) } }
    }
  }

  return { snapshot, readRoles, readNote }
}

/**
 * @param {unknown} error caught value
 * @returns {string} message
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
