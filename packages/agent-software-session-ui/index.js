/**
 * agent-software-session-ui — Host half.
 *
 * Exposes one Cordis service, `agentSoftwareSessionUi`, exported to the browser
 * as the `agentSoftwareSessionUi` Remote namespace (source-mode Typert
 * markers, same wire protocol as agent-software-panel):
 *
 * - `mapping.resolve(sessionId)` — which employee (role) one DSH session is,
 *   and how the mapping was established;
 * - `mapping.syncTitles()` — pin every employee session's title to the
 *   employee name (role id) through DSH's `sessionTitle` service, so the
 *   session name is the employee name;
 * - `activity.page(sessionId, { cursor, limit })` — one page of the employee's
 *   event stream merged from the records that already exist: the DSH session
 *   log (`session.v4.jsonl.zstd`) and the virtual company store
 *   (`tasks.json` / `inbox.jsonl` / `memory.jsonl` / `client/*`). Nothing is
 *   written; no new store is created.
 *
 * Company data is read only through family services (`agentSoftwareRoles`,
 * `agentSoftwareStore`) and degrades to an empty section when they are absent.
 * The session log has no read service in DSH, so it is read from disk (read
 * the `docs/DEPLOY-DSH.md` "DSH-side" section for what that depends on).
 *
 * @module agent-software-session-ui
 */
import { readdirSync } from 'node:fs'
import { loadShipped } from './lib/shipped.js'
import { Config, readConfig } from './lib/config.js'
import { SERVICE_KEY, markRemoteMethods } from './lib/remote.js'
import { normalizeRoles, resolveMapping, roleLabelOf, employeeNameOf, titleSyncPlan, broadTitleSyncPlan } from './lib/mapping.js'
import {
  countsOf, mergeEntries, pageEvents, sessionEventsToEntries, storeRecordsToEntries,
} from './lib/activity.js'
import { createLogReader } from './lib/sessionlog.js'

const cordis = await loadShipped('@deepseek-ai/cordis')
const protocol = await loadShipped('@deepseek-ai/dsh-typert-protocol')
const { Service } = cordis
const { RemoteError, bindTypertRemote } = protocol

/** Cordis diagnostic name (must match the package name). */
export const name = 'agent-software-session-ui'

/** Required services: the family services are optional; the plugin degrades. */
export const inject = []

export { Config, RemoteError }

/**
 * The Host service.
 *
 * Method parameter names are plain identifiers matching the client
 * descriptors: the Gateway's source-mode fallback reads them from the method
 * source.
 */
export class AgentSoftwareSessionUi extends Service {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
   * @param {{ getConfig: () => object }} options live configuration reader
   */
  constructor(ctx, options) {
    super(ctx, SERVICE_KEY)
    this.typertRemote = bindTypertRemote(this, SERVICE_KEY, { namespace: 'agentSoftwareSessionUi' })
    this.getConfig = options.getConfig
    this.logReader = options.logReader ?? createLogReader()
    /** TTL of `rolesCached()` in milliseconds (0 disables caching; tests use that). */
    this.rolesCacheMs = 2000
    /** @type {{ at: number, value: object } | undefined} */
    this._rolesCache = undefined
  }

  /**
   * Normalize the live settings.
   *
   * @returns {{ pageSize: number, titleSync: boolean, maxBodyChars: number }} settings
   */
  settings() {
    try {
      return readConfig(this.getConfig())
    } catch {
      return readConfig({})
    }
  }

  /**
   * The role list: `agentSoftwareRoles.list()` when the family is loaded,
   * otherwise a store-backed scan of every `roles/<id>/state.json` (path-safe
   * through `agentSoftwareStore.path()`).
   *
   * @returns {{ roles: object[], source: string }} normalized roles and their source
   */
  roles() {
    const rolesService = this.ctx.get('agentSoftwareRoles')
    if (rolesService !== undefined && typeof rolesService.list === 'function') {
      try {
        return { roles: normalizeRoles(rolesService.list()), source: 'agentSoftwareRoles' }
      } catch {
        // Fall through to the store scan below.
      }
    }
    const store = this.ctx.get('agentSoftwareStore')
    if (store === undefined || typeof store.path !== 'function') return { roles: [], source: 'none' }
    const roles = []
    let root = null
    try {
      root = store.path('roles')
      for (const name of readdirSync(root, { withFileTypes: true })) {
        if (!name.isDirectory()) continue
        if (name.name.startsWith('_')) continue
        const state = readJsonSafe(store, `roles/${name.name}/state.json`)
        const profile = readJsonSafe(store, `roles/${name.name}/profile.json`)
        roles.push({
          id: name.name,
          name: typeof profile?.name === 'string' ? profile.name : name.name,
          templateId: typeof profile?.templateId === 'string' && profile.templateId !== '' ? profile.templateId : undefined,
          sessionId: typeof state?.sessionId === 'string' ? state.sessionId : null,
          retired: state?.retired === true,
        })
      }
    } catch {
      return { roles, source: 'store' }
    }
    return { roles, source: 'store' }
  }

  /**
   * The session's full event list: the live session when the process holds it,
   * otherwise the persisted log file.
   *
   * @param {string} sessionId session id
   * @returns {{ events: object[], source: string, error: string|null, skipped: number }} events
   */
  sessionEvents(sessionId) {
    try {
      const store = this.sessions()
      const session = store?.get?.(sessionId)
      if (session !== undefined && typeof session.snapshotEvents === 'function') {
        const events = session.snapshotEvents()
        if (Array.isArray(events) && events.length > 0) return { events, source: 'live', error: null, skipped: 0 }
      }
    } catch {
      // Fall back to the persisted log below.
    }
    const read = this.logReader.read(sessionId)
    return { events: read.events, source: read.source, error: read.error, skipped: read.skipped }
  }

  /**
   * The live session store, from either the context accessor or the service
   * table (deployments differ); `undefined` when the process holds none.
   *
   * @returns {object|undefined} session store
   */
  sessions() {
    try {
      if (this.ctx.sessions !== undefined && this.ctx.sessions !== null) return this.ctx.sessions
    } catch {
      // Property access may be refused without injection; try the service table.
    }
    try {
      return this.ctx.get('sessions')
    } catch {
      return undefined
    }
  }

  /**
   * The folded session title (latest `session/title` event).
   *
   * @param {readonly any[]} events session events
   * @returns {string|null} title or null
   */
  static titleOf(events) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'session/title' && typeof event?.data?.title === 'string') return event.data.title
    }
    return null
  }

  /**
   * Map one session to its employee.
   *
   * @param {string} sessionId session id
   * @returns {Promise<object>} `{ ok, mapping, title, rolesSource }`
   */
  async 'mapping.resolve'(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { ok: false, error: { code: 'E_BAD_ARGS', message: 'mapping.resolve needs a sessionId string' } }
    }
    const { roles, source } = this.roles()
    const read = this.sessionEvents(sessionId)
    const title = AgentSoftwareSessionUi.titleOf(read.events)
    const mapping = resolveMapping({ sessionId, sessionTitle: title, events: read.events, roles })
    return { ok: true, sessionId, title, rolesSource: source, mapping }
  }

  /**
   * Pin every employee session title to the employee name (role id).
   *
   * Safe to call repeatedly (eager pass at activation, the periodic backstop,
   * and the activity tab): a session already named after its employee drops
   * out of the plan, so the call is a no-op when everything is pinned.
   *
   * @returns {Promise<object>} `{ ok, enabled, renames }`
   */
  async 'mapping.syncTitles'() {
    const settings = this.settings()
    const { roles } = this.roles()
    // Recorded role sessions first (the authoritative `role.sessionId`).
    const plan = titleSyncPlan({
      roles,
      currentTitleOf: sessionId => AgentSoftwareSessionUi.titleOf(this.sessionEvents(sessionId).events),
    })
    // Plus every other employee role-hire session: repeated hires leave extra
    // role sessions behind (each with a frozen `role:<id>` label but not the
    // recorded id) that keep their stale automatic title. Only bare `<uuid>`
    // role sessions are touched; `session-*` task/test sessions keep theirs.
    const seen = new Set(plan.map(item => item.sessionId))
    const candidates = this.roleSessionCandidates().filter(item => !seen.has(item.id))
    plan.push(...broadTitleSyncPlan({ roles, sessions: candidates }))
    if (!settings.titleSync) {
      return { ok: true, enabled: false, renames: plan.map(item => ({ ...item, status: 'disabled' })) }
    }
    const renames = []
    for (const item of plan) {
      renames.push({ ...item, status: await this.renameOne(item.sessionId, item.to) })
    }
    return { ok: true, enabled: true, renames }
  }

  /**
   * The employee directory for the teachable empty state: one row per known
   * role with its canonical employee name (the pinned session title), the
   * persona display name, and the recorded session id. Lets the "not an
   * employee session" page tell the user exactly which employee sessions to
   * open instead of only saying "not mapped".
   *
   * @returns {{ roleId: string, employee: string, name: string, sessionId: string|null }[]} employee rows
   */
  employeeDirectory() {
    const { roles } = this.roles()
    const out = []
    for (const role of roles ?? []) {
      const employee = employeeNameOf(role)
      if (employee === '') continue
      out.push({
        roleId: role.id,
        employee,
        name: role.name ?? role.id,
        sessionId: typeof role.sessionId === 'string' && role.sessionId !== '' ? role.sessionId : null,
      })
    }
    return out
  }

  /**
   * Employee role-session candidates for broad naming: every bare-`<uuid>`
   * session (the role-hire convention) with its folded title and `role:` label.
   * `session-<uuid>` task/test sessions are excluded so they keep their titles.
   *
   * @returns {{ id: string, title: string|null, label: string|null }[]} candidates
   */
  roleSessionCandidates() {
    const out = []
    let ids = []
    try {
      ids = typeof this.logReader.listIds === 'function' ? this.logReader.listIds() : []
    } catch {
      return out
    }
    for (const id of ids) {
      if (typeof id !== 'string' || id === '') continue
      if (id.startsWith('session-')) continue
      const read = this.sessionEvents(id)
      out.push({
        id,
        title: AgentSoftwareSessionUi.titleOf(read.events),
        label: roleLabelOf(read.events),
      })
    }
    return out
  }

  /**
   * Fire-and-forget title sync (eager pass / periodic backstop).
   *
   * @returns {Promise<void>} resolves after the pass
   */
  async runTitleSync() {
    try {
      await this['mapping.syncTitles']()
    } catch (error) {
      this.ctx.logger?.warn?.(`agent-software-session-ui: title sync failed: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Pin one session's title right now when it belongs to an employee and its
   * title is wrong (the eager name-at-touch path; the session is live here).
   *
   * Returns `true` only when the session is settled: its title is pinned or
   * already correct. A session whose mapping has not resolved yet (a brand-new
   * role session before `state.json`/descriptor land) returns `false` and is
   * retried on its next event — naming is eager, not UI-touch-lazy.
   *
   * @param {string} sessionId session id
   * @param {object} session live session object
   * @returns {Promise<boolean>} whether the session is settled
   */
  async pinIfEmployee(sessionId, session) {
    try {
      const { roles } = this.rolesCached()
      const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
      const title = AgentSoftwareSessionUi.titleOf(events)
      const mapping = resolveMapping({ sessionId, sessionTitle: title, events, roles })
      if (mapping === null) return false
      const employee = mapping.employee !== '' ? mapping.employee : mapping.roleId
      if (typeof title === 'string' && title.trim().toLowerCase() === employee.toLowerCase()) return true
      const titles = this.ctx.get('sessionTitle')
      if (typeof titles?.rename !== 'function') return false
      titles.rename(session, employee)
      this.ctx.logger?.info?.(`agent-software-session-ui: pinned session ${sessionId} to employee name ${employee}`)
      return true
    } catch (error) {
      this.ctx.logger?.warn?.(`agent-software-session-ui: name-at-touch ${sessionId} failed: ${String(error?.message ?? error)}`)
      return false
    }
  }

  /**
   * The role list with a tiny TTL cache, so eager per-event mapping checks
   * stay cheap on busy sessions (two-second staleness is irrelevant for
   * naming).
   *
   * @returns {{ roles: object[], source: string }} normalized roles and their source
   */
  rolesCached() {
    const now = Date.now()
    if (this._rolesCache !== undefined && now - this._rolesCache.at < this.rolesCacheMs) return this._rolesCache.value
    const value = this.roles()
    this._rolesCache = { at: now, value }
    return value
  }

  /**
   * Rename one session to its employee name, tolerating every load state.
   *
   * Order (the first that works wins):
   *  1. the session is live in this process (including subagent-owned role
   *     sessions started here) → `sessionTitle.rename` pins it directly;
   *  2. DSH's own rename operation, `sessionController.rename` (the GUI's
   *     rename path) — note it refuses sessions with `origin: subagent`
   *     outright, so role sessions fall through to step 3;
   *  3. `agents.resume({ resumeSessionId })` — the primitive the GUI itself
   *     uses to open a persisted session — then pin the resumed session's
   *     title. The resumed agent stays idle and resident, exactly like a
   *     session the user opened in the GUI;
   *  4. `agents.resolveAgent` as a last resort.
   *
   * A session that cannot be reached yet (e.g. its log is write-locked by the
   * process that is running it) reports `failed` and is retried by the next
   * sync pass — pins are durable `session/title` events once written.
   *
   * @param {string} sessionId session id
   * @param {string} title new pinned title (the employee name)
   * @returns {Promise<string>} status word
   */
  async renameOne(sessionId, title) {
    const titles = this.ctx.get('sessionTitle')
    const canRename = typeof titles?.rename === 'function'
    // 1) Live in this process: rename the session object directly. A live
    //    agent always owns a live session (including subagent-owned role
    //    sessions started here), which is exactly what `sessionTitle.rename`
    //    requires.
    try {
      const agents = this.ctx.get('agents')
      const live = agents?.get?.(sessionId)?.session ?? this.sessions()?.get?.(sessionId)
      if (live !== undefined && live !== null && canRename) {
        titles.rename(live, title)
        return 'renamed'
      }
    } catch (error) {
      this.ctx.logger?.debug?.(`agent-software-session-ui: direct rename ${sessionId}: ${String(error?.message ?? error)}`)
    }
    // 2) DSH's own rename operation (GUI rename action path).
    try {
      const controller = this.ctx.get('sessionController')
      if (controller !== undefined && typeof controller.rename === 'function') {
        await controller.rename({ sessionId, title })
        return 'renamed'
      }
    } catch (error) {
      this.ctx.logger?.debug?.(`agent-software-session-ui: sessionController.rename ${sessionId} refused (${String(error?.message ?? error)}); trying resume`)
    }
    // 3) Open the persisted session the way the GUI does, then pin its title.
    try {
      const agents = this.ctx.get('agents')
      if (canRename && typeof agents?.resume === 'function') {
        const handle = await agents.resume({ resumeSessionId: sessionId })
        const session = handle?.agent?.session ?? handle?.session
        if (session !== undefined && session !== null) {
          titles.rename(session, title)
          return 'renamed'
        }
      }
    } catch (error) {
      this.ctx.logger?.warn?.(`agent-software-session-ui: resume-rename ${sessionId} failed: ${String(error?.message ?? error)}`)
    }
    // 4) Last resort.
    try {
      const agents = this.ctx.get('agents')
      let session = agents?.get?.(sessionId)?.session
      if (session === undefined && typeof agents?.resolveAgent === 'function') {
        const found = await agents.resolveAgent(sessionId)
        session = found?.agent?.session
      }
      if (!canRename) return 'no-sessionTitle-service'
      if (session === undefined) return 'not-live'
      titles.rename(session, title)
      return 'renamed'
    } catch (error) {
      this.ctx.logger?.warn?.(`agent-software-session-ui: rename ${sessionId} failed: ${String(error?.message ?? error)}`)
      return 'failed'
    }
  }

  /**
   * One page of the employee's merged event stream.
   *
   * @param {string} sessionId session id (the page's own session)
   * @param {{ cursor?: string|null, limit?: number }} [options] paging
   * @returns {Promise<object>} `{ ok, mapping, events, counts, nextCursor, sources }`
   */
  async 'activity.page'(sessionId, options) {
    const paging = options !== null && typeof options === 'object' ? options : {}
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { ok: false, error: { code: 'E_BAD_ARGS', message: 'activity.page needs a sessionId string' } }
    }
    const settings = this.settings()
    const limit = Number.isInteger(paging.limit) && paging.limit > 0
      ? Math.min(paging.limit, 200)
      : settings.pageSize
    const { roles, source: rolesSource } = this.roles()
    const sessionRead = this.sessionEvents(sessionId)
    const title = AgentSoftwareSessionUi.titleOf(sessionRead.events)
    const mapping = resolveMapping({ sessionId, sessionTitle: title, events: sessionRead.events, roles })
    const errors = []
    if (sessionRead.error !== null) errors.push({ source: 'session-log', message: sessionRead.error })
    if (mapping === null) {
      return {
        ok: true,
        sessionId,
        title,
        mapping: null,
        rolesSource,
        employees: this.employeeDirectory(),
        counts: { dialogue: 0, thinking: 0, tool: 0, total: 0 },
        events: [],
        nextCursor: null,
        sources: { sessionLog: sessionRead.source, skipped: sessionRead.skipped, store: false },
        errors,
        generatedAt: new Date().toISOString(),
      }
    }

    const storeEntries = storeRecordsToEntries(this.readStoreRecords(mapping.roleId, errors), {
      roleId: mapping.roleId,
      maxBodyChars: settings.maxBodyChars,
    })
    const sessionEntries = sessionEventsToEntries(sessionRead.events, {
      roleId: mapping.roleId,
      maxBodyChars: settings.maxBodyChars,
    })
    const merged = mergeEntries(sessionEntries, storeEntries)
    const { page, nextCursor } = pageEvents(merged, typeof paging.cursor === 'string' ? paging.cursor : null, limit)
    return {
      ok: true,
      sessionId,
      title,
      mapping,
      rolesSource,
      counts: countsOf(merged),
      events: page,
      nextCursor,
      sources: { sessionLog: sessionRead.source, skipped: sessionRead.skipped, store: true },
      errors,
      generatedAt: new Date().toISOString(),
    }
  }

  /**
   * Read the company-store records for one role through `agentSoftwareStore`.
   *
   * Each file degrades independently: a missing store or one broken file
   * yields an empty section plus an `errors` note, never a failed page.
   *
   * @param {string} roleId employee id
   * @param {Array<object>} errors collector for partial failures
   * @returns {{ inbox: object[], client: object[], memory: object[], tasks: object[] }} records
   */
  readStoreRecords(roleId, errors) {
    const out = { inbox: [], client: [], memory: [], tasks: [] }
    const store = this.ctx.get('agentSoftwareStore')
    if (store === undefined || typeof store.readJsonl !== 'function') {
      errors.push({ source: 'store', message: 'agentSoftwareStore 未加载；只显示会话记录' })
      return out
    }
    const readl = (rel, into) => {
      try {
        into.push(...store.readJsonl(rel))
      } catch (error) {
        errors.push({ source: rel, message: String(error?.message ?? error) })
      }
    }
    readl(`roles/${roleId}/inbox.jsonl`, out.inbox)
    readl(`roles/${roleId}/memory.jsonl`, out.memory)
    readl('client/inbox.jsonl', out.client)
    readl('client/replies.jsonl', out.client)
    try {
      const tasks = store.readJson(`roles/${roleId}/tasks.json`, [])
      if (Array.isArray(tasks)) out.tasks.push(...tasks)
    } catch (error) {
      errors.push({ source: `roles/${roleId}/tasks.json`, message: String(error?.message ?? error) })
    }
    return out
  }
}

/**
 * Read one JSON file through the store, returning null on any failure.
 *
 * @param {object} store `agentSoftwareStore` service
 * @param {string} rel relative path inside the store
 * @returns {any} parsed JSON or null
 */
function readJsonSafe(store, rel) {
  try {
    return store.readJson(rel, null)
  } catch {
    return null
  }
}

markRemoteMethods(AgentSoftwareSessionUi.prototype)

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {Record<string, unknown>} config live plugin configuration
 * @returns {void}
 * @throws {Error} when another instance already provides the service
 */
export function apply(ctx, config) {
  if (ctx.get(SERVICE_KEY) !== undefined) {
    throw new Error('agentSoftwareSessionUi 已被另一个插件注册；请只启用一个 agent-software-session-ui。')
  }
  const service = new AgentSoftwareSessionUi(ctx, { getConfig: () => config ?? {} })
  let settings
  try {
    settings = readConfig(config ?? {})
    ctx.logger?.info?.(
      `[agent-software-session-ui] ready; namespace=agentSoftwareSessionUi, pageSize=${settings.pageSize}, titleSync=${settings.titleSync}`,
    )
  } catch {
    settings = readConfig({})
  }
  // Employee session names must hold WITHOUT anyone opening the activity tab:
  // run one sync pass at activation and keep a slow backstop pass going, so
  // sessions created later (new hires mid-trial) and titles that drift get
  // pinned to the employee name too. Both are best-effort and idempotent.
  if (settings.titleSync) {
    void service.runTitleSync()
    if (Number.isInteger(settings.titleSyncIntervalMs) && settings.titleSyncIntervalMs > 0) {
      const handle = setInterval(() => { void service.runTitleSync() }, settings.titleSyncIntervalMs)
      handle.unref?.()
      ctx.effect(() => () => clearInterval(handle), 'agent-software-session-ui: title sync backstop')
    }
    // Eager name-at-touch: pin the title the MOMENT the employee↔session
    // mapping resolves — the `subagent/descriptor` event freezes `role:<id>`
    // in the log at hire, `state.json` records the session id right after —
    // with zero UI interaction. A session whose mapping has not resolved yet
    // is retried on its next event (never marked settled on failure), so the
    // pin lands as soon as the mapping exists. This is the one rename path
    // DSH permits for subagent-owned role sessions (the session is live here).
    const settled = new WeakSet()
    const TRIGGERS = new Set(['session', 'subagent/descriptor', 'session/title', 'user/message', 'assistant/message'])
    const off = ctx.on('session/event', (session, event) => {
      try {
        if (settled.has(session)) return
        if (!TRIGGERS.has(event?.type)) return
        const sessionId = session?.id
        if (typeof sessionId !== 'string' || sessionId === '') return
        void service.pinIfEmployee(sessionId, session).then(ok => {
          if (ok === true) settled.add(session)
        }, () => {})
      } catch {
        // Observation must never break the session.
      }
    })
    if (typeof off === 'function') ctx.effect(() => off, 'agent-software-session-ui: name-at-touch')
  }
}
