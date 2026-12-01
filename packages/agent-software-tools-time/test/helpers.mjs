/**
 * helpers.mjs — in-memory stand-ins for the company services this plugin uses.
 *
 * `createFakeStore` mirrors the `agentSoftwareStore` contract from
 * docs/SPEC-P1.md §2.1 with a `Map` of relative paths; nothing touches the real
 * filesystem. `createFakeClock` mirrors `packages/agent-software-clock/lib/clock.js`
 * where it matters here: past timers fire on a microtask, `setTime()` fires due
 * timers synchronously, `cancelTimer()` returns a boolean, and `panel()` exposes
 * the shift window.
 *
 * @module agent-software-tools-time/test/helpers
 */
import path from 'node:path'

/** Default simulated instant used by the tests (14:05 UTC). */
export const NOW = '2026-11-27T14:05:00.000Z'

/**
 * Create an in-memory store.
 *
 * @param {{ root?: string, corrupt?: string[] }} [options] fake data root and paths whose readJson should throw
 * @returns {any} store double
 */
export function createFakeStore({ root = '/tmp/agent-software-time-test', corrupt = [] } = {}) {
  /** @type {Map<string, string>} */
  const files = new Map()
  const corruptPaths = new Set(corrupt)

  return {
    root,
    files,
    path(...segments) {
      return path.join(root, ...segments)
    },
    ensureLayout() {},
    readJson(rel, fallback) {
      if (corruptPaths.has(rel)) throw new Error(`模拟坏 JSON：${rel}`)
      const text = files.get(rel)
      if (text === undefined) return fallback
      return JSON.parse(text)
    },
    writeJson(rel, value) {
      if (corruptPaths.has(rel)) throw new Error(`模拟坏 JSON：${rel}`)
      files.set(rel, JSON.stringify(value))
    },
    appendJsonl(rel, record) {
      const previous = files.get(rel) ?? ''
      files.set(rel, `${previous}${JSON.stringify(record)}\n`)
    },
    readJsonl(rel, options = {}) {
      const text = files.get(rel) ?? ''
      const records = text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
      const limit = Number(options.limit ?? 0)
      return limit > 0 ? records.slice(-limit) : records
    },
    remove(rel) {
      files.delete(rel)
    },
    list(relDir, options = {}) {
      // Mirrors the core store: `list()` returns the direct child *names* of a
      // directory, so a file at `roles/role-a/reminders.json` makes `role-a` a
      // `roles/` entry. The earlier version required the remainder to have no
      // slash, which hid every nested role directory.
      const prefix = relDir === '' ? '' : (relDir.endsWith('/') ? relDir : `${relDir}/`)
      const suffix = options.suffix ?? ''
      const names = new Set()
      for (const name of files.keys()) {
        if (prefix !== '' && !name.startsWith(prefix)) continue
        const rest = name.slice(prefix.length)
        if (rest === '') continue
        const segment = rest.split('/')[0]
        if (suffix !== '' && !segment.endsWith(suffix)) continue
        names.add(segment)
      }
      return [...names].sort()
    },
    journal() {},
    companyState() {
      return {}
    },
    patchCompanyState(patch) {
      return { ...patch }
    },
    templates() {
      return []
    },
    template() {
      return undefined
    },
  }
}

/**
 * Create a roles double.
 *
 * `setter` selects which state helper the service exposes:
 * `setState` (default), `markResting`, `none`, `throwing`, or `asyncReject`.
 * `wake` can be overridden by a throwing or rejecting implementation.
 *
 * @param {object} [options] role options
 * @param {string} [options.roleId] role id returned by resolveCaller
 * @param {string} [options.state] initial state
 * @param {'setState'|'markResting'|'none'|'throwing'|'asyncReject'} [options.setter] state helper shape
 * @param {(id: string, text: string) => any} [options.wake] wake implementation override
 * @param {(agent: any) => string | undefined} [options.resolveCaller] caller mapping override
 * @returns {any} roles double with recorded calls and wakes
 */
export function createFakeRoles({
  roleId = 'role-a',
  state = 'idle',
  setter = 'setState',
  wake,
  resolveCaller,
} = {}) {
  let current = state
  const calls = []
  const wakes = []
  const service = {
    roleId,
    calls,
    wakes,
    currentState() {
      return current
    },
    list() {
      return [service.get(roleId)]
    },
    get(id) {
      if (id !== roleId) return undefined
      return { id: roleId, name: '阿甲', title: '工程师', templateId: 'engineer', state: current }
    },
    wake(id, text) {
      if (wake !== undefined) return wake(id, text)
      wakes.push({ id, text })
      return Promise.resolve()
    },
    resolveCaller(agent) {
      return resolveCaller !== undefined ? resolveCaller(agent) : roleId
    },
  }
  if (setter === 'setState') {
    service.setState = (id, next) => {
      calls.push({ method: 'setState', roleId: id, state: next })
      current = next
      return { id, state: next }
    }
  } else if (setter === 'markResting') {
    service.markResting = id => {
      calls.push({ method: 'markResting', roleId: id })
      current = 'resting'
      return { id, state: 'resting' }
    }
  } else if (setter === 'throwing') {
    service.setState = () => {
      throw new Error('setState 失败')
    }
  } else if (setter === 'asyncReject') {
    service.setState = async () => {
      throw new Error('setState 异步失败')
    }
  }
  return service
}

/**
 * Create a controllable clock double.
 *
 * @param {object} [options] clock options
 * @param {string} [options.nowIso] initial simulated instant
 * @param {'working'|'off'|'paused'} [options.phase] initial phase
 * @param {number} [options.startHour] shift start hour
 * @param {number} [options.endHour] shift end hour
 * @param {string} [options.timezone] IANA zone used by panel()
 * @returns {any} clock double
 */
export function createFakeClock({
  nowIso = NOW,
  phase = 'working',
  startHour = 8,
  endHour = 18,
  timezone = 'UTC',
} = {}) {
  let simMs = Date.parse(nowIso)
  let currentPhase = phase
  let seq = 0
  /** @type {Map<string, { id: string, atMs: number, callback: Function }>} */
  const timers = new Map()
  const scheduled = []
  const cancelled = []
  const callbackErrors = []

  const pad = value => String(value).padStart(2, '0')

  const snapshot = () => {
    const date = new Date(simMs)
    return {
      date: date.toISOString().slice(0, 10),
      time: `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`,
      iso: date.toISOString(),
      dayIndex: 1,
      phase: currentPhase,
    }
  }

  const nextBoundary = hour => {
    const date = new Date(simMs)
    const candidate = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, 0, 0, 0)
    return new Date(candidate > simMs ? candidate : candidate + 86_400_000).toISOString()
  }

  const fireDueTimers = () => {
    const due = [...timers.values()].filter(timer => timer.atMs <= simMs).sort((left, right) => left.atMs - right.atMs)
    for (const timer of due) {
      timers.delete(timer.id)
      try {
        timer.callback()
      } catch (error) {
        callbackErrors.push(error)
      }
    }
  }

  return {
    timers,
    scheduled,
    cancelled,
    callbackErrors,
    now() {
      return snapshot()
    },
    setNow(iso) {
      simMs = Date.parse(iso)
    },
    setPhase(next) {
      currentPhase = next
    },
    scheduleTimer(atIso, callback) {
      const atMs = atIso instanceof Date ? atIso.getTime() : Date.parse(String(atIso))
      if (!Number.isFinite(atMs)) throw new Error(`scheduleTimer 收到无法解析的时间：${JSON.stringify(atIso)}`)
      seq += 1
      const id = `timer-${seq}`
      scheduled.push(id)
      if (atMs <= simMs) {
        queueMicrotask(() => {
          try {
            callback()
          } catch (error) {
            callbackErrors.push(error)
          }
        })
        return id
      }
      timers.set(id, { id, atMs, callback })
      return id
    },
    cancelTimer(id) {
      cancelled.push(id)
      return timers.delete(id)
    },
    setTime(iso) {
      simMs = Date.parse(String(iso))
      fireDueTimers()
      return snapshot()
    },
    skipToShiftEnd() {
      simMs = Date.parse(nextBoundary(endHour))
      fireDueTimers()
      return snapshot()
    },
    skipToNextShift() {
      simMs = Date.parse(nextBoundary(startHour))
      fireDueTimers()
      return snapshot()
    },
    pause() {
      currentPhase = 'paused'
      return snapshot()
    },
    resume() {
      currentPhase = 'working'
      return snapshot()
    },
    panel() {
      return {
        now: snapshot(),
        running: true,
        paused: currentPhase === 'paused',
        tickMs: 1_000,
        startHour,
        endHour,
        timezone,
        timers: [...timers.values()].map(timer => ({ id: timer.id, at: new Date(timer.atMs).toISOString() })),
        nextShiftStart: nextBoundary(startHour),
        nextShiftEnd: nextBoundary(endHour),
      }
    },
    dispose() {
      timers.clear()
    },
  }
}

/**
 * Create a fake plugin context exposing the given services.
 *
 * @param {Record<string, any>} services service map
 * @returns {any} context double
 */
export function createCtx(services) {
  return {
    get(name) {
      return services[name]
    },
    logger: {
      info() {},
      warn() {},
      error() {},
    },
  }
}

/**
 * Default plugin config for the tests.
 *
 * @param {Record<string, number>} [overrides] config overrides
 * @returns {{ maxReminders: number, maxTextChars: number, maxRestMinutes: number }} config
 */
export function testConfig(overrides = {}) {
  return { maxReminders: 100, maxTextChars: 500, maxRestMinutes: 480, ...overrides }
}

/**
 * Build one handler environment.
 *
 * @param {object} [options] environment options
 * @param {any} [options.store] store double (omit to leave the service missing)
 * @param {any} [options.roles] roles double (omit to leave the service missing)
 * @param {any} [options.clock] clock double (omit to leave the service missing)
 * @param {any} [options.state] plugin state with a timer set
 * @param {Record<string, number>} [options.config] plugin config
 * @param {any} [options.agent] calling agent
 * @param {boolean} [options.withStore] set to false to omit the store even when created
 * @param {boolean} [options.withRoles] set to false to omit roles even when created
 * @param {boolean} [options.withClock] set to false to omit the clock even when created
 * @returns {any} environment
 */
export function environment({
  store = createFakeStore(),
  roles = createFakeRoles(),
  clock = createFakeClock(),
  state = { timers: new Set() },
  config = testConfig(),
  agent = { id: 'session-1' },
  withStore = true,
  withRoles = true,
  withClock = true,
} = {}) {
  const services = {}
  if (withStore) services.agentSoftwareStore = store
  if (withRoles) services.agentSoftwareRoles = roles
  if (withClock) services.companyClock = clock
  return {
    ctx: createCtx(services),
    store,
    roles,
    clock,
    state,
    agent,
    getConfig: () => config,
    log: () => {},
  }
}

/**
 * Let queued microtasks (immediate timers) run.
 *
 * @returns {Promise<void>} resolves on the next macrotask
 */
export function flush() {
  return new Promise(resolve => setTimeout(resolve, 0))
}
