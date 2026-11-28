/**
 * helpers.mjs — real-filesystem store double plus role/service doubles.
 *
 * The store mirrors the `agentSoftwareStore` contract from docs/SPEC-P1.md
 * §2.1 against a temporary directory, so path safety, atomic writes, the audit
 * JSONL and archived employee records are exercised for real. The roles double
 * records `hire()` / `retire()` calls and maps session ids back to roles, which
 * is the only identity source the handlers use.
 *
 * @module agent-software-tools-hr/test/helpers
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** Default simulated instant used by the tests (09:30 UTC). */
export const NOW = '2026-11-27T09:30:00.000Z'

/**
 * Create a real temporary store.
 *
 * @param {{ templates?: object[] }} [options] template library
 * @returns {any} store double
 */
export function createFakeStore(options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-software-hr-'))
  const templates = options.templates ?? [
    { id: 'architect', title: 'System Architect', titleZh: '系统架构师', group: 'Architecture & Release Group', skills: ['System Design'], responsibilities: 'System architecture design', personality: 'Big-picture mindset', defaultTools: ['get_time'], systemPromptExtra: 'Keep it short.', isDefault: false },
    { id: 'HR', title: 'CHRO', titleZh: '人力资源', group: 'Leadership Group', skills: ['Recruitment'], responsibilities: 'Hire', personality: 'Sharp-eyed', defaultTools: ['get_time'], systemPromptExtra: '', isDefault: true },
    { id: 'CEO', title: 'CEO', titleZh: '首席执行官', group: 'Leadership Group', skills: ['Strategy'], responsibilities: 'Run the company', personality: 'Decisive', defaultTools: ['get_time'], systemPromptExtra: '', isDefault: true },
    { id: 'qa_engineer', title: 'QA Engineer', titleZh: '测试工程师', group: 'Quality Group', skills: ['Testing'], responsibilities: 'Test', personality: 'Meticulous', defaultTools: ['todo_add'], systemPromptExtra: '', isDefault: false },
  ]

  const store = {
    root,
    templates: () => templates.map(template => structuredClone(template)),
    template(id) {
      const found = templates.find(template => template.id === id)
      return found === undefined ? undefined : structuredClone(found)
    },
    path(...segments) {
      return path.join(root, ...segments)
    },
    readJson(rel, fallback) {
      try {
        return JSON.parse(readFileSync(path.join(root, rel), 'utf8'))
      } catch (error) {
        if (error?.code === 'ENOENT') return fallback
        throw error
      }
    },
    writeJson(rel, value) {
      const file = path.join(root, rel)
      mkdirSync(path.dirname(file), { recursive: true })
      const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`
      writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
      renameSync(temporary, file)
    },
    appendJsonl(rel, record) {
      const file = path.join(root, rel)
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify(record)}\n`, { flag: 'a', mode: 0o600 })
    },
    readJsonl(rel, options = {}) {
      let text
      try {
        text = readFileSync(path.join(root, rel), 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
      const records = text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
      const limit = Number(options.limit ?? 0)
      return limit > 0 ? records.slice(-limit) : records
    },
    list(relDir, options = {}) {
      const directory = path.join(root, relDir)
      let entries
      try {
        entries = readdirSync(directory, { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
      const suffix = options.suffix ?? ''
      return entries
        .filter(entry => entry.isFile() && entry.name.endsWith(suffix))
        .map(entry => entry.name)
        .sort()
    },
    remove(rel) {
      rmSync(path.join(root, rel), { recursive: true, force: true })
    },
    journal(roleId, entry = {}) {
      const file = path.join(root, 'journals', '2026-11-27', `${roleId}.md`)
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, `## ${entry.title ?? '记录'}\n\n${entry.body ?? ''}\n`, { flag: 'a', mode: 0o600 })
    },
    companyState: () => ({ name: 'AgentSoftware' }),
    patchCompanyState: patch => ({ ...patch }),
    panel: () => ({ root, language: 'zh-CN', templateCount: templates.length }),
    /** Read a file from the fake root (test convenience). */
    readFile(rel) {
      return readFileSync(path.join(root, rel), 'utf8')
    },
    /** Whether a relative path exists (test convenience). */
    exists(rel) {
      try {
        statSync(path.join(root, rel))
        return true
      } catch {
        return false
      }
    },
    dispose() {
      rmSync(root, { recursive: true, force: true })
    },
  }
  return store
}

/**
 * Create one role record.
 *
 * @param {object} [overrides] fields
 * @returns {any} role
 */
export function makeRole(overrides = {}) {
  const id = overrides.id ?? 'ada'
  return {
    id,
    name: overrides.name ?? 'Ada',
    templateId: overrides.templateId ?? 'architect',
    title: overrides.title ?? 'System Architect',
    titleZh: overrides.titleZh ?? '系统架构师',
    group: overrides.group ?? 'Architecture & Release Group',
    state: overrides.state ?? 'idle',
    retired: overrides.retired ?? false,
    sessionId: overrides.sessionId === undefined ? `session-${id}` : overrides.sessionId,
    hiringSessionId: overrides.hiringSessionId ?? 'human',
    model: overrides.model ?? { provider: 'spawn', model: 'test' },
    skills: overrides.skills ?? ['System Design'],
    defaultTools: overrides.defaultTools ?? ['get_time'],
    wakeCount: overrides.wakeCount ?? 0,
    lastWakeAt: overrides.lastWakeAt ?? null,
    currentTask: overrides.currentTask ?? null,
    createdAt: overrides.createdAt ?? '2026-11-01T00:00:00.000Z',
  }
}

/**
 * Create a roles double.
 *
 * @param {{ store: any, roles?: any[] }} options options
 * @returns {any} roles double
 */
export function createFakeRoles({ store, roles = [makeRole()] } = {}) {
  const byId = new Map(roles.map(role => [role.id, role]))
  const sessions = new Map()
  for (const role of roles) {
    if (role.sessionId !== null) sessions.set(role.sessionId, role.id)
  }
  const calls = { hire: [], retire: [] }
  let sequence = 0

  const service = {
    calls,
    byId,
    list() {
      return [...byId.values()].map(role => ({ ...role }))
    },
    get(roleId) {
      const role = byId.get(roleId)
      return role === undefined ? undefined : { ...role }
    },
    resolveCaller(agent) {
      const candidates = typeof agent === 'string'
        ? [agent]
        : [agent?.id, agent?.sessionId, agent?.session?.id].filter(value => typeof value === 'string')
      for (const candidate of candidates) {
        const roleId = sessions.get(candidate)
        if (roleId !== undefined) return roleId
      }
      return undefined
    },
    async hire(templateId, options = {}) {
      calls.hire.push({ templateId, options })
      const template = store.template(templateId)
      if (template === undefined) {
        const error = new Error(`没有角色模板 ${templateId}`)
        error.code = 'E_TEMPLATE_NOT_FOUND'
        throw error
      }
      sequence += 1
      const id = `hired-${sequence}`
      const role = makeRole({
        id,
        name: options.name ?? template.titleZh,
        templateId,
        title: template.title,
        titleZh: template.titleZh,
        group: template.group,
        sessionId: `session-${id}`,
        hiringSessionId: options.parent?.id ?? null,
      })
      byId.set(id, role)
      sessions.set(role.sessionId, id)
      return { ...role }
    },
    retire(roleId) {
      calls.retire.push(roleId)
      const role = byId.get(roleId)
      if (role === undefined) {
        const error = new Error(`没有角色 ${roleId}`)
        error.code = 'E_ROLE_NOT_FOUND'
        throw error
      }
      if (role.sessionId !== null) sessions.delete(role.sessionId)
      role.retired = true
      role.state = 'offline'
      role.sessionId = null
      return { ...role }
    },
  }
  return service
}

/**
 * Create a fake plugin context.
 *
 * @param {Record<string, any>} services service map
 * @returns {any} context double
 */
export function createCtx(services) {
  return {
    get(name) {
      return services[name]
    },
    logger: { info() {}, warn() {}, error() {} },
    provide(name, value) {
      services[name] = value
      return () => delete services[name]
    },
  }
}

/**
 * Build one handler environment.
 *
 * @param {object} [options] environment options
 * @returns {any} environment
 */
export function environment({
  store = createFakeStore(),
  roles = undefined,
  agent = { id: 'human-root' },
  config = {},
  withStore = true,
  withRoles = true,
} = {}) {
  const fakeRoles = roles ?? createFakeRoles({ store })
  const services = {}
  if (withStore) services.agentSoftwareStore = store
  if (withRoles) services.agentSoftwareRoles = fakeRoles
  return {
    ctx: createCtx(services),
    store,
    roles: fakeRoles,
    agent,
    getConfig: () => config,
    log: () => {},
  }
}
