/**
 * company.js — the panel's company view: who works here, which computers are
 * attached, what they wrote down, and what just happened.
 *
 * `snapshot.js` already calls every family service's `panel()`. This module
 * turns those rows (plus the two read-only adapters on the note and core
 * services) into the shapes the panel renders:
 *
 * - `employees`: one row per role with state, task, computer, note/todo counts
 *   and the latest journal entries;
 * - `computers`: all five known backends — absent ones are explicit
 *   `installed: false` rows, never a blank list — plus every role instance;
 * - `notes`: per-role note metadata and summaries (never bodies);
 * - `activity`: a merged, newest-first event stream (shift/hire/task/message/
 *   journal) that the overview page filters client-side.
 *
 * Everything is read-only and guarded: one broken source degrades a single
 * section and records an entry in `errors`; it never fails the snapshot.
 *
 * @module agent-software-panel/company
 */

/** Backends the family ships; the panel lists them even when not installed. */
export const KNOWN_BACKENDS = Object.freeze(['local', 'docker', 'podman', 'qemu', 'lxc'])

/** How each backend runs, used for the "mode" column. */
export const BACKEND_MODES = Object.freeze({
  local: 'host',
  docker: 'container',
  podman: 'container',
  lxc: 'container',
  qemu: 'vm',
})

/** Activity kinds the overview page can filter on. */
export const ACTIVITY_TYPES = Object.freeze(['shift', 'hire', 'task', 'message', 'journal'])

/** Maximum activity records kept in one snapshot. */
export const ACTIVITY_LIMIT = 150

/** Maximum per-role notes kept in one snapshot. */
export const NOTES_PER_ROLE = 6

/** Maximum per-role journal entries kept in one snapshot. */
export const JOURNAL_PER_ROLE = 3

/** Maximum characters of a message kept in the activity feed. */
export const MESSAGE_EXCERPT_CHARS = 140

/** Role states that count as "online" (on duty). */
const ONLINE_STATES = Object.freeze(['idle', 'working'])

/**
 * @param {unknown} value candidate
 * @returns {string} text
 */
function text(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

/**
 * Truncate one line of text.
 *
 * @param {unknown} value source
 * @param {number} maxChars cap
 * @returns {string} excerpt
 */
function excerpt(value, maxChars) {
  const flat = text(value).replace(/\s+/g, ' ').trim()
  if ([...flat].length <= maxChars) return flat
  return `${[...flat].slice(0, maxChars).join('').trimEnd()}…`
}

/**
 * Safe ISO timestamp; returns `fallback` when the value cannot be parsed.
 *
 * @param {unknown} value candidate
 * @param {string} fallback fallback timestamp
 * @returns {string} ISO timestamp
 */
function iso(value, fallback) {
  const stamp = Date.parse(text(value))
  return Number.isFinite(stamp) ? new Date(stamp).toISOString() : fallback
}

/**
 * Milliseconds since epoch for sorting; -Infinity for invalid values.
 *
 * @param {unknown} value candidate
 * @returns {number} sort key
 */
function ms(value) {
  const stamp = Date.parse(text(value))
  return Number.isFinite(stamp) ? stamp : Number.NEGATIVE_INFINITY
}

/**
 * Mode key for one backend id.
 *
 * @param {string} id backend id
 * @returns {'host'|'container'|'vm'|'custom'} mode
 */
export function modeOf(id) {
  return BACKEND_MODES[id] ?? 'custom'
}

/**
 * Read the best available role list: the service's `list()` (full profiles)
 * first, then its `panel()` rows, then nothing.
 *
 * @param {object|undefined} roles service
 * @param {object[]} fallbackRows snapshot rows from `panel()`
 * @returns {{ rows: object[], error: string|null }} roles
 */
export function readRoleRows(roles, fallbackRows = []) {
  if (roles !== undefined && roles !== null && typeof roles.list === 'function') {
    try {
      const rows = roles.list()
      if (Array.isArray(rows)) return { rows, error: null }
    } catch (error) {
      return { rows: Array.isArray(fallbackRows) ? fallbackRows : [], error: error instanceof Error ? error.message : String(error) }
    }
  }
  return { rows: Array.isArray(fallbackRows) ? fallbackRows : [], error: null }
}

/**
 * Create the company reader.
 *
 * @param {object} ctx Cordis context of the panel plugin
 * @returns {{ build: (input: { roleRows?: object[], services?: object[], generatedAt?: string }) => object }} reader
 */
export function createCompanyReader(ctx) {
  /** @type {Map<string, { available: boolean, detail: string, at: string, firstSeenAt: string, changedAt: string }>} */
  const probes = new Map()

  /**
   * Resolve one service without letting a broken lookup fail the snapshot.
   *
   * @param {string} name service key
   * @returns {object|undefined} service
   */
  function get(name) {
    try {
      return ctx.get(name)
    } catch {
      return undefined
    }
  }

  /**
   * Record one backend probe observation, keeping first/last change times.
   *
   * @param {string} id backend id
   * @param {boolean} available probe result
   * @param {string} detail probe detail
   * @param {string} at observation time
   * @returns {object} observation
   */
  function observeProbe(id, available, detail, at) {
    const previous = probes.get(id)
    const changed = previous === undefined || previous.available !== available || previous.detail !== detail
    const next = {
      available,
      detail,
      at,
      firstSeenAt: previous?.firstSeenAt ?? at,
      changedAt: changed ? at : (previous?.changedAt ?? at),
    }
    probes.set(id, next)
    return { ...next }
  }

  /**
   * Read one role's notes through the note service's read-only index.
   *
   * @param {string} roleId role id
   * @param {object|undefined} noteService `agentSoftwareNote`
   * @returns {object} per-role note view
   */
  function notesOf(roleId, noteService) {
    if (noteService === undefined || noteService === null) {
      return { loaded: false, reason: 'not-installed', count: null, recent: [] }
    }
    try {
      if (typeof noteService.list === 'function') {
        const result = noteService.list(roleId, { limit: NOTES_PER_ROLE, summaryChars: 160 })
        if (result?.ok === true) {
          return {
            loaded: true,
            count: Number.isInteger(result.count) ? result.count : (result.notes ?? []).length,
            recent: Array.isArray(result.notes) ? result.notes : [],
          }
        }
        return { loaded: false, reason: 'error', error: text(result?.error), count: null, recent: [] }
      }
      // Older note packages only expose panel(): names, no metadata.
      if (typeof noteService.panel === 'function') {
        const result = noteService.panel(roleId)
        if (result?.ok === true) {
          const names = Array.isArray(result.notes) ? result.notes : []
          return {
            loaded: true,
            count: typeof result.count === 'number' ? result.count : names.length,
            recent: names.slice(0, NOTES_PER_ROLE).map(name => ({ name, title: String(name).replace(/\.md$/, ''), updated: '', summary: '' })),
          }
        }
        return { loaded: false, reason: 'error', error: text(result?.error), count: null, recent: [] }
      }
      return { loaded: false, reason: 'unsupported', count: null, recent: [] }
    } catch (error) {
      return { loaded: false, reason: 'error', error: error instanceof Error ? error.message : String(error), count: null, recent: [] }
    }
  }

  /**
   * Read one role's todo counts and newest items.
   *
   * @param {string} roleId role id
   * @param {object|undefined} todoService `agentSoftwareTodo`
   * @returns {object} per-role todo view
   */
  function todosOf(roleId, todoService) {
    if (todoService === undefined || todoService === null || typeof todoService.panel !== 'function') {
      return { loaded: false, open: null, done: null, overdue: null, total: null, items: [] }
    }
    try {
      const result = todoService.panel(roleId)
      if (result?.error !== undefined) {
        return { loaded: false, error: text(result.message || result.error), open: null, done: null, overdue: null, total: null, items: [] }
      }
      const counts = result?.counts ?? {}
      const items = Array.isArray(result?.items) ? result.items : []
      return {
        loaded: true,
        open: Number.isFinite(counts.open) ? counts.open : 0,
        done: Number.isFinite(counts.done) ? counts.done : 0,
        overdue: Number.isFinite(counts.overdue) ? counts.overdue : 0,
        total: items.length,
        items: items.slice(0, 3).map(item => ({
          id: text(item?.id),
          title: text(item?.title) || text(item?.id),
          done: item?.done === true,
          status: text(item?.status) || (item?.done === true ? 'done' : 'open'),
          due: text(item?.due || item?.dueAt),
        })),
      }
    } catch (error) {
      return { loaded: false, error: error instanceof Error ? error.message : String(error), open: null, done: null, overdue: null, total: null, items: [] }
    }
  }

  /**
   * Read one role's latest journal entries through the core read-only adapter.
   *
   * @param {string} roleId role id
   * @returns {object} per-role journal view
   */
  function journalOf(roleId) {
    const store = get('agentSoftwareStore')
    if (store === undefined || store === null || typeof store.journalEntries !== 'function') {
      return { loaded: false, entries: [] }
    }
    try {
      const result = store.journalEntries(roleId, {
        limit: JOURNAL_PER_ROLE,
        maxDays: 3,
        excerptChars: 220,
      })
      return { loaded: true, entries: Array.isArray(result?.entries) ? result.entries : [] }
    } catch (error) {
      return { loaded: false, error: error instanceof Error ? error.message : String(error), entries: [] }
    }
  }

  /**
   * Read one role's newest wake/task records.
   *
   * @param {string} roleId role id
   * @param {object|undefined} store `agentSoftwareStore`
   * @returns {object[]} wake records
   */
  function wakesOf(roleId, store) {
    if (store === undefined || store === null || typeof store.readJsonl !== 'function') return []
    try {
      const records = store.readJsonl(`roles/${roleId}/wakes.jsonl`, { limit: 20 })
      return Array.isArray(records) ? records : []
    } catch {
      return []
    }
  }

  /**
   * Read one role's inbox records (talk/group messages; task records are
   * represented by the wake stream instead).
   *
   * @param {string} roleId role id
   * @param {object|undefined} store `agentSoftwareStore`
   * @returns {object[]} inbox records
   */
  function inboxOf(roleId, store) {
    if (store === undefined || store === null || typeof store.readJsonl !== 'function') return []
    try {
      const records = store.readJsonl(`roles/${roleId}/inbox.jsonl`, { limit: 40 })
      return Array.isArray(records) ? records : []
    } catch {
      return []
    }
  }

  /**
   * Build the computer view: every known backend plus registered extras and
   * every instance record.
   *
   * @param {object[]} roles role rows
   * @param {object|undefined} row computerManager snapshot row
   * @param {string} generatedAt snapshot timestamp
   * @returns {object} computer view
   */
  function computersOf(roles, row, generatedAt) {
    const loaded = row !== undefined && row.present === true && row.ok === true
    const value = loaded ? (row.value ?? {}) : {}
    const rawBackends = Array.isArray(value.backends) ? value.backends : []
    const instances = Array.isArray(value.instances) ? value.instances : []
    const backendById = new Map()
    for (const backend of rawBackends) {
      const id = text(backend?.id)
      if (id === '') continue
      backendById.set(id, backend)
    }
    const roleName = new Map(roles.map(role => [text(role?.id), text(role?.name) || text(role?.id)]))
    const instanceViews = instances.map(instance => {
      const roleId = text(instance?.roleId)
      const backendId = text(instance?.backend)
      const backend = backendById.get(backendId)
      const live = instance?.live !== null && typeof instance?.live === 'object' ? instance.live : {}
      // PANEL-5: the instance's state comes from the instance, not from whether
      // its backend happens to be available. The audit's 3912 case was a Docker
      // container that had exited while the panel still said "provisioned".
      //
      //   live     — the backend answered just now (ready true/false)
      //   recorded — the backend could not be asked (no status(), timeout)
      //   stale    — the backend answered with an error, so the record and
      //              reality disagree
      const liveState = text(live.state)
      const state = liveState === 'live' || liveState === 'stale' ? liveState : 'recorded'
      const ready = live.ready === true
      let status
      if (state === 'stale') status = 'stale'
      else if (state === 'live') status = ready ? 'provisioned' : 'stopped'
      // No live answer: fall back to the record, but say so instead of
      // pretending the backend's availability is the instance's state.
      else status = 'recorded'
      return {
        roleId,
        roleName: roleName.get(roleId) ?? roleId,
        backend: backendId,
        mode: modeOf(backendId),
        status,
        state,
        ready: state === 'live' ? ready : null,
        liveDetail: text(live.detail),
        code: text(live.code) || null,
        // `degraded` keeps its old meaning: the backend itself is unavailable.
        degraded: backend === undefined || backend.available !== true,
        detail: text(instance?.detail),
        provisionedAt: text(instance?.provisionedAt) || null,
      }
    })
    const ids = []
    for (const id of KNOWN_BACKENDS) ids.push(id)
    for (const id of backendById.keys()) if (!ids.includes(id)) ids.push(id)
    const backends = ids.map(id => {
      const backend = backendById.get(id)
      const boundRoles = instanceViews.filter(instance => instance.backend === id).map(instance => instance.roleId)
      const boundRoleNames = boundRoles.map(roleId => roleName.get(roleId) ?? roleId)
      if (backend === undefined) {
        return {
          id,
          mode: modeOf(id),
          present: false,
          installed: false,
          available: false,
          detail: '',
          boundRoles,
          boundRoleNames,
          lastProbe: null,
        }
      }
      const available = backend.available === true
      const detail = text(backend.detail)
      return {
        id,
        mode: modeOf(id),
        present: true,
        installed: true,
        available,
        detail,
        boundRoles,
        boundRoleNames,
        lastProbe: observeProbe(id, available, detail, generatedAt),
      }
    })
    return {
      loaded,
      error: loaded ? null : (row?.error?.message ?? null),
      priority: Array.isArray(value.priority) ? value.priority : [],
      backends,
      instances: instanceViews,
    }
  }

  /**
   * Merge shift, hire, task, message and journal records into one newest-first
   * stream.
   *
   * @param {object[]} roles role rows
   * @param {object} computers computer view
   * @param {Map<string, object>} notesByRole notes per role
   * @param {Map<string, object>} journalsByRole journals per role
   * @param {string} generatedAt fallback timestamp
   * @returns {object[]} activity records
   */
  function activityOf(roles, computers, notesByRole, journalsByRole, generatedAt) {
    const store = get('agentSoftwareStore')
    const clock = get('companyClock')
    const roleName = new Map(roles.map(role => [text(role?.id), text(role?.name) || text(role?.id)]))
    const records = []
    const add = record => {
      const at = iso(record.at, generatedAt)
      records.push({ ...record, at, sortAt: ms(at) })
    }

    if (clock !== undefined && clock !== null && typeof clock.timeline === 'function') {
      try {
        const events = clock.timeline({ limit: 300 })
        for (const event of Array.isArray(events) ? events : []) {
          if (event?.event !== 'shift-start' && event?.event !== 'shift-end') continue
          add({
            type: 'shift',
            at: event.ts,
            timeLabel: `${text(event.date)} ${text(event.time)}`.trim(),
            roleId: null,
            roleName: '',
            summary: event.event === 'shift-start' ? 'shift-start' : 'shift-end',
            detail: text(event.phase),
            source: 'clock',
          })
        }
      } catch {
        // A broken event file only loses the shift history.
      }
    }

    for (const role of roles) {
      const roleId = text(role?.id)
      if (roleId === '') continue
      const name = roleName.get(roleId) ?? roleId
      const createdAt = text(role?.createdAt)
      if (createdAt !== '') {
        add({
          type: 'hire',
          at: createdAt,
          timeLabel: '',
          roleId,
          roleName: name,
          summary: name,
          detail: text(role?.templateId),
          source: 'roles',
        })
      }
      for (const wake of wakesOf(roleId, store)) {
        add({
          type: 'task',
          at: wake?.at,
          timeLabel: `${text(wake?.date)} ${text(wake?.time)}`.trim(),
          roleId,
          roleName: name,
          summary: excerpt(wake?.title, 120),
          detail: '',
          source: 'wakes',
        })
      }
      for (const record of inboxOf(roleId, store)) {
        if (record?.kind !== 'talk' && record?.kind !== 'group') continue
        add({
          type: 'message',
          at: record?.at ?? record?.ts,
          timeLabel: `${text(record?.date)} ${text(record?.time)}`.trim(),
          roleId,
          roleName: name,
          summary: excerpt(record?.message ?? record?.body, MESSAGE_EXCERPT_CHARS),
          detail: text(record?.fromName) || text(record?.from),
          source: 'inbox',
        })
      }
      for (const entry of journalsByRole.get(roleId)?.entries ?? []) {
        add({
          type: 'journal',
          at: `${entry.date}T${entry.time}:00`,
          timeLabel: `${entry.date} ${entry.time}`,
          roleId,
          roleName: name,
          summary: text(entry.title),
          detail: text(entry.excerpt),
          source: 'journal',
        })
      }
    }

    records.sort((left, right) => right.sortAt - left.sortAt)
    // PANEL-7: a stable identity per row, so the cursor can name the last item
    // seen. The index alone would shift as records are appended.
    return records.slice(0, ACTIVITY_LIMIT).map((record, index) => ({
      id: `${record.type}-${record.sortAt}-${index}`,
      ...record,
    }))
  }

  /**
   * Build the whole company view.
   *
   * @param {{ roleRows?: object[], services?: object[], generatedAt?: string }} [input] snapshot inputs
   * @returns {object} company view
   */
  function build(input = {}) {
    const generatedAt = text(input.generatedAt) || new Date().toISOString()
    const services = Array.isArray(input.services) ? input.services : []
    const byService = new Map(services.map(row => [text(row?.service), row]))
    const manager = get('computerManager')
    const managerRow = byService.get('computerManager') ?? (manager !== undefined && manager !== null && typeof manager.panel === 'function'
      ? { service: 'computerManager', present: true, ok: true, value: manager.panel() }
      : undefined)
    const roles = Array.isArray(input.roleRows) ? input.roleRows : []
    const computers = computersOf(roles, managerRow, generatedAt)
    const noteService = get('agentSoftwareNote')
    const todoService = get('agentSoftwareTodo')
    const errors = []

    const notesByRole = new Map()
    const todosByRole = new Map()
    const journalsByRole = new Map()
    for (const role of roles) {
      const roleId = text(role?.id)
      if (roleId === '') continue
      notesByRole.set(roleId, notesOf(roleId, noteService))
      todosByRole.set(roleId, todosOf(roleId, todoService))
      journalsByRole.set(roleId, journalOf(roleId))
    }

    const instanceByRole = new Map(computers.instances.map(instance => [instance.roleId, instance]))
    const employees = roles.map(role => {
      const roleId = text(role?.id)
      const notes = notesByRole.get(roleId) ?? { loaded: false, count: null, recent: [] }
      const todos = todosByRole.get(roleId) ?? { loaded: false, open: null, items: [] }
      const journal = journalsByRole.get(roleId) ?? { loaded: false, entries: [] }
      const computer = instanceByRole.get(roleId) ?? null
      const lastCandidates = [
        { at: text(role?.lastWakeAt), kind: 'wake' },
        { at: text(role?.stateUpdatedAt), kind: 'state' },
        { at: text(role?.createdAt), kind: 'created' },
        { at: text(notes.recent?.[0]?.updated), kind: 'note' },
        ...(journal.entries ?? []).slice(0, 1).map(entry => ({ at: `${text(entry.date)}T${text(entry.time)}:00`, kind: 'journal' })),
      ].filter(candidate => ms(candidate.at) !== Number.NEGATIVE_INFINITY)
      lastCandidates.sort((left, right) => ms(right.at) - ms(left.at))
      const last = lastCandidates[0] ?? null
      return {
        id: roleId,
        name: text(role?.name) || roleId,
        title: text(role?.titleZh) || text(role?.title),
        titleEn: text(role?.title),
        templateId: text(role?.templateId),
        group: text(role?.group),
        membership: role?.membership === 'out' ? 'out' : 'in',
        disabled: role?.disabled === true,
        state: text(role?.state) || 'offline',
        retired: role?.retired === true,
        sessionId: text(role?.sessionId) || null,
        model: role?.model && typeof role.model === 'object'
          ? { provider: text(role.model.provider), model: text(role.model.model) }
          : { provider: '', model: text(role?.model) },
        wakeCount: Number.isFinite(role?.wakeCount) ? role.wakeCount : 0,
        lastWakeAt: text(role?.lastWakeAt) || null,
        createdAt: text(role?.createdAt) || null,
        stateUpdatedAt: text(role?.stateUpdatedAt) || null,
        currentTask: role?.currentTask && typeof role.currentTask === 'object'
          ? { title: text(role.currentTask.title), at: text(role.currentTask.at) || null }
          : null,
        context: excerpt(role?.context, 600),
        skills: Array.isArray(role?.skills) ? role.skills.map(String) : [],
        computer,
        notes,
        todos,
        journal,
        lastActivity: last === null ? null : { at: iso(last.at, generatedAt), kind: last.kind },
      }
    })

    for (const employee of employees) {
      if (employee.notes.loaded !== true) errors.push({ source: 'notes', roleId: employee.id, message: employee.notes.error || employee.notes.reason || 'not-loaded' })
      if (employee.journal.loaded !== true) errors.push({ source: 'journal', roleId: employee.id, message: employee.journal.error || 'not-loaded' })
    }

    const activity = activityOf(roles, computers, notesByRole, journalsByRole, generatedAt)
    const online = employees.filter(employee => employee.membership === 'in' && employee.disabled !== true && ONLINE_STATES.includes(employee.state) && employee.retired !== true)
    const notesLoaded = employees.some(employee => employee.notes.loaded === true)
    const todosLoaded = employees.some(employee => employee.todos.loaded === true)
    const notesTotal = notesLoaded
      ? employees.reduce((sum, employee) => sum + (Number.isFinite(employee.notes.count) ? employee.notes.count : 0), 0)
      : null
    const todosOpen = todosLoaded
      ? employees.reduce((sum, employee) => sum + (Number.isFinite(employee.todos.open) ? employee.todos.open : 0), 0)
      : null
    const todosTotal = todosLoaded
      ? employees.reduce((sum, employee) => sum + (Number.isFinite(employee.todos.total) ? employee.todos.total : 0), 0)
      : null

    // Company identity and the virtual day come from their owners: the store
    // (name) and `clock.json` (day, via `store.companyState()`), never from a
    // duplicate counter. `tasks` is the explicit lifecycle view: `done` is only
    // written by `complete_task`, and `stale` is reported separately so the UI
    // can show a timeout differently from a delivery.
    const rolesService = get('agentSoftwareRoles')
    let tasks = { counts: { in_progress: 0, done: 0, stale: 0, failed: 0, total: 0 }, rows: [], delivered: 0, staleAfterHours: null }
    try {
      const view = typeof rolesService?.tasks === 'function' ? rolesService.tasks() : null
      if (view !== null && typeof view === 'object') {
        tasks = {
          counts: view.counts ?? tasks.counts,
          rows: Array.isArray(view.rows) ? view.rows : [],
          delivered: Number.isFinite(view.delivered) ? view.delivered : (view.counts?.done ?? 0),
          staleAfterHours: view.staleAfterHours ?? null,
        }
      }
    } catch (error) {
      errors.push({ source: 'tasks', message: error instanceof Error ? error.message : String(error) })
    }
    // Episode + derived project day: the panel must show both timelines at once
    // (`项目第 2 天（dayIndex=7）`) so they cannot be read as the same number.
    let episode = null
    try {
      const view = typeof rolesService?.episode === 'function' ? rolesService.episode() : null
      if (view !== null && typeof view === 'object') {
        episode = {
          id: view.id ?? null,
          projectDay: Number.isInteger(view.projectDay) ? view.projectDay : null,
          dayIndex: Number.isInteger(view.dayIndex) ? view.dayIndex : null,
          label: typeof view.label === 'string' ? view.label : null,
        }
      }
    } catch (error) {
      errors.push({ source: 'episode', message: error instanceof Error ? error.message : String(error) })
    }
    let identity = { name: 'AgentSoftware', day: null, dayDate: null, ageDays: null }
    try {
      const store = get('agentSoftwareStore')
      const state = typeof store?.companyState === 'function' ? store.companyState() : null
      if (state !== null && typeof state === 'object') {
        identity = {
          name: typeof state.name === 'string' ? state.name : 'AgentSoftware',
          day: Number.isInteger(state.day) ? state.day : null,
          dayDate: typeof state.dayDate === 'string' ? state.dayDate : null,
          ageDays: Number.isInteger(state.ageDays) ? state.ageDays : null,
        }
      }
    } catch (error) {
      errors.push({ source: 'company', message: error instanceof Error ? error.message : String(error) })
    }

    return {
      generatedAt,
      ...identity,
      episode,
      tasks,
      employees,
      computers,
      notes: {
        loaded: noteService !== undefined && noteService !== null,
        total: notesTotal,
        byRole: employees.map(employee => ({
          roleId: employee.id,
          roleName: employee.name,
          loaded: employee.notes.loaded,
          reason: employee.notes.reason ?? null,
          count: employee.notes.count,
          notes: employee.notes.recent ?? [],
        })),
      },
      activity,
      counts: {
        employees: employees.length,
        onlineEmployees: online.length,
        workingEmployees: employees.filter(employee => employee.state === 'working' && employee.retired !== true).length,
        restingEmployees: employees.filter(employee => employee.state === 'resting' && employee.retired !== true).length,
        offlineEmployees: employees.filter(employee => employee.state === 'offline' && employee.retired !== true).length,
        retiredEmployees: employees.filter(employee => employee.retired === true).length,
        computerInstances: computers.instances.length,
        backends: computers.backends.length,
        backendsAvailable: computers.backends.filter(backend => backend.available === true).length,
        backendsMissing: computers.backends.filter(backend => backend.installed !== true).length,
        notesTotal,
        todosOpen,
        todosTotal,
        activity: activity.length,
        latestActivityAt: activity.length > 0 ? activity[0].at : null,
        tasksInProgress: tasks.counts.in_progress ?? 0,
        tasksDone: tasks.counts.done ?? 0,
        tasksStale: tasks.counts.stale ?? 0,
        tasksDelivered: tasks.delivered,
      },
      errors,
    }
  }

  return { build }
}
