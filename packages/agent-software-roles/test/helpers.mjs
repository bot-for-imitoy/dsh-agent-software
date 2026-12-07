/**
 * helpers.mjs — a fake Cordis context, agents/subagents/clock services, and a
 * real core store in a temporary directory for roles tests.
 *
 * The core store is imported by relative path on purpose: this test exercises
 * the real `agentSoftwareStore` contract instead of a mock.
 *
 * @module agent-software-roles/test/helpers
 */
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../../agent-software-core/lib/store.js'
import { readConfig } from '../lib/config.js'
import { createRolesService } from '../lib/roles.js'
import { registerRoleTools } from '../lib/tools.js'

/** Simulated date used by the fake clock. */
export const TODAY = '2026-01-05'

/** Two templates for tests. */
export const TEMPLATES = [
  {
    id: 'architect',
    title: 'System Architect',
    titleZh: '系统架构师',
    group: 'Architecture',
    responsibilities: '系统架构设计、技术选型',
    personality: '结论先行',
    skills: ['系统设计', 'DDD'],
    defaultTools: ['talk', 'list_roles', 'todo_add', 'note_write', 'note_read', 'get_time'],
    systemPromptExtra: '最多三句话。',
  },
  {
    id: 'tester',
    title: 'QA Engineer',
    titleZh: '测试工程师',
    group: 'Testing',
    responsibilities: '功能测试、缺陷跟踪',
    skills: ['测试设计'],
    defaultTools: ['talk', 'todo_add', 'get_time'],
  },
]

/**
 * Fake Cordis context.
 *
 * @param {{ services?: Record<string, unknown> }} [options] initial services
 * @returns {object} fake context
 */
export function fakeContext(options = {}) {
  const provided = new Map(Object.entries(options.services ?? {}))
  const logs = []
  const effects = []
  const listeners = new Map()
  const pendingInjections = []
  const ctx = {
    provided,
    logs,
    effects,
    listeners,
    pendingInjections,
    logger: {
      info: message => logs.push({ level: 'info', message }),
      warn: (message, error) => logs.push({ level: 'warn', message, error }),
      error: (message, error) => logs.push({ level: 'error', message, error }),
    },
    get(name) {
      return provided.get(name)
    },
    provide(name, value) {
      if (provided.has(name)) throw new Error(`service "${name}" has been registered at <test>`)
      provided.set(name, value)
      // Cordis semantics: an injection whose deps just became available fires.
      for (const entry of [...pendingInjections]) {
        if (entry.deps.every(dep => provided.get(dep) !== undefined)) {
          pendingInjections.splice(pendingInjections.indexOf(entry), 1)
          entry.fire()
        }
      }
      return () => provided.delete(name)
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      return () => listeners.get(event)?.delete(listener)
    },
    emit(event, payload) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(payload)
    },
    effect(execute) {
      const dispose = execute()
      effects.push(dispose)
      return () => dispose?.()
    },
    inject(deps, callback) {
      const fire = () => {
        const injected = { ...ctx, get: ctx.get }
        for (const dep of deps) injected[dep] = provided.get(dep)
        callback(injected)
      }
      if (deps.every(name => provided.get(name) !== undefined)) fire()
      else pendingInjections.push({ deps: [...deps], fire })
      return () => {}
    },
  }
  return ctx
}

/**
 * Fake company clock with a manually fired event bus.
 *
 * @returns {object} clock
 */
export function fakeClock() {
  const handlers = new Map()
  const probes = []
  const wrapNotifications = []
  const workArrivals = []
  const timers = new Map()
  let timerSeq = 0
  let occupancyProbe
  let taskQueueProbe
  return {
    handlers,
    probes,
    wrapNotifications,
    workArrivals,
    now: () => ({
      date: TODAY,
      time: '09:00',
      iso: `${TODAY}T01:00:00.000Z`,
      dayIndex: 1,
      phase: 'working',
      nextShiftStart: `${TODAY}T08:00:00.000Z`,
      nextShiftEnd: `${TODAY}T18:00:00.000Z`,
    }),
    panel: () => ({
      startHour: 8,
      endHour: 18,
      timezone: 'UTC',
      autoAdvance: {
        enabled: true,
        waiting: false,
        forDate: null,
        since: null,
        idlePollMs: 5000,
        maxWaitMs: 1_800_000,
        lastProbe: null,
        last: null,
      },
    }),
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set())
      handlers.get(event).add(handler)
      return () => handlers.get(event)?.delete(handler)
    },
    fire(event, payload) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload)
    },
    timers,
    scheduleTimer(atIso, callback) {
      const id = `timer-${++timerSeq}`
      timers.set(id, { id, at: Date.parse(atIso), callback })
      return id
    },
    cancelTimer(id) { return timers.delete(id) },
    fireTimers(upTo = Number.POSITIVE_INFINITY) {
      const due = [...timers.values()].filter(timer => timer.at <= upTo).sort((a, b) => a.at - b.at)
      for (const timer of due) { timers.delete(timer.id); timer.callback() }
      return due.length
    },
    setOccupancyProbe(probe) {
      occupancyProbe = probe
      probes.push(probe)
      return () => {
        if (occupancyProbe === probe) occupancyProbe = undefined
      }
    },
    occupancy: () => occupancyProbe?.(),
    setTaskQueueProbe(probe) {
      taskQueueProbe = probe
      probes.push(probe)
      return () => {
        if (taskQueueProbe === probe) taskQueueProbe = undefined
      }
    },
    taskQueue: () => taskQueueProbe?.(),
    notifyWorkArrived(payload) {
      workArrivals.push(payload)
      return { resumed: true, paused: false }
    },
    notifyShiftEndProcessed(payload) {
      wrapNotifications.push(payload)
    },
  }
}

/**
 * One fake live agent with recording followup/restrict.
 *
 * @param {string} id session id
 * @returns {object} agent
 */
export function makeAgent(id) {
  const agent = {
    id,
    calls: [],
    steers: [],
    status: 'idle',
    restrictions: [],
    releases: 0,
    failFollowup: false,
    session: { header: { id }, meta: { origin: 'subagent' } },
    ctx: {
      tools: {
        restrict(filter) {
          agent.restrictions.push(filter)
          return () => { agent.releases += 1 }
        },
      },
    },
    async followup(options) {
      if (agent.failFollowup) throw new Error('followup failed')
      agent.calls.push(options)
    },
    async steer(options) {
      if (agent.failFollowup) throw new Error('steer failed')
      agent.steers.push(options)
    },
  }
  return agent
}

/**
 * Build a roles service over a real store and fake DSH services.
 *
 * @param {object} [options] harness options
 * @param {boolean} [options.subagents] include the subagents service (default true)
 * @param {boolean} [options.clock] include the clock service (default true)
 * @param {object} [options.config] plugin config overrides
 * @param {{ currentInitiator: Function }} [options.agentsOverride] agents overrides
 * @returns {object} harness
 */
export function createHarness(options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'as-roles-'))
  const store = createStore({
    root: dir,
    templates: options.templates ?? TEMPLATES,
    language: 'zh-CN',
    getClock: () => clock,
  })
  store.ensureLayout()

  const clock = fakeClock()
  const defaultModel = options.defaultModel === null
    ? null
    : { provider: 'test-provider', model: 'test-model', ...(options.defaultModel ?? {}) }
  const ctx = fakeContext({
    services: {
      agentSoftwareStore: store,
      ...options.clock === false ? {} : { companyClock: clock },
      ...defaultModel === null ? {} : { agentDefaultModel: { currentSelection: () => ({ ...defaultModel }) } },
    },
  })

  const tools = new Map()
  ctx.tools = {
    definitions: () => [...tools.values()],
    get: name => tools.get(name),
    register(definition) {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    },
  }
  ctx.provided.set('tools', ctx.tools)

  const parent = { id: 'session-parent', session: { header: { id: 'session-parent' } }, ctx: {} }
  const live = new Map([[parent.id, parent]])
  const resumed = []
  const agents = {
    get: id => live.get(id),
    list: () => [...live.values()],
    currentInitiator: () => parent,
    async create(createOptions) {
      const agent = makeAgent(createOptions.sessionId)
      live.set(createOptions.sessionId, agent)
      created.push({ options: createOptions, agent })
      return {
        agent,
        async dispose() {
          live.delete(createOptions.sessionId)
        },
      }
    },
    async resume({ resumeSessionId }) {
      const agent = makeAgent(resumeSessionId)
      live.set(resumeSessionId, agent)
      resumed.push(resumeSessionId)
      return {
        agent,
        async dispose() {
          live.delete(resumeSessionId)
        },
      }
    },
    ...options.agentsOverride,
  }
  ctx.provided.set('agents', agents)

  const activations = []
  const created = []
  const disposed = []
  const sentMessages = []
  const resultResolvers = new Map()
  let seq = 0
  if (options.subagents !== false) {
    ctx.provided.set('subagents', {
      async startActivation(spec) {
        if (options.subagentsFail === true) {
          throw new Error('agent has no active runtime owner')
        }
        const childId = `session-child-${++seq}`
        activations.push({ spec, childId })
        const agent = makeAgent(childId)
        live.set(childId, agent)
        for (const listener of [...(ctx.listeners.get('agent/created') ?? [])]) {
          await listener({ agent, source: 'subagent' })
        }
        return {
          childId,
          name: `agent-${seq}`,
          messageId: `message-${seq}`,
          result: new Promise(resolve => { resultResolvers.set(childId, resolve) }),
          async dispose() {
            disposed.push(childId)
            live.delete(childId)
          },
        }
      },
      async sendMessage(sender, targetId, content) {
        sentMessages.push({ sender: sender.id, targetId, text: content?.[0]?.text })
        return 'message-id'
      },
    })
  }

  const settings = options.settings ?? readConfig({ enableRecruitment: true, ...(options.config ?? {}) })
  const service = createRolesService({ ctx, settings, store, logger: ctx.logger })
  const toolsRegistration = options.withRoleTools === false
    ? { registered: [], reason: 'skipped' }
    : registerRoleTools({ ctx, service, store, logger: ctx.logger, hireTimeoutMs: settings.hireTimeoutMs })

  return {
    dir,
    store,
    ctx,
    clock,
    parent,
    agents,
    live,
    activations,
    created,
    disposed,
    sentMessages,
    resultResolvers,
    resumed,
    service,
    settings,
    toolsRegistration,
    template: TEMPLATES[0],
    /** Look up one registered tool definition. */
    tool: name => tools.get(name),
    registerTool(name) {
      tools.set(name, { name, description: name, parameters: {} })
    },
    removeTool(name) {
      tools.delete(name)
    },
    flush: () => new Promise(resolve => setImmediate(resolve)),
    cleanup: () => {
      void service.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
