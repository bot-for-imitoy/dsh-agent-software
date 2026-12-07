/**
 * toolset.js — resolve a role's tool set at wake time.
 *
 * The role's company tools come from optional tool plugins. Nothing is
 * cached: every wake re-reads `ctx.get('tools')` and asks each provider
 * whether its plugin is present. A missing provider contributes no tool to
 * the model's schema and its tool names are reported in `missing`.
 *
 * Availability has two signals, because a tool plugin may or may not expose a
 * service:
 *
 * 1. the provider service (`agentSoftwareTalk`, `agentSoftwareTodo`, …) exists, or
 * 2. the provider's tool is registered in `ctx.tools`.
 *
 * The second signal lets the P1 tools packages work even if they never add the
 * optional service. The first lets a plugin declare presence before its tools
 * are lazily registered.
 *
 * @module agent-software-roles/toolset
 */

/**
 * Tool providers. `service` is optional on the provider side; `tools` are the
 * names from docs/SPEC-P1.md section 4 and the P2 packages.
 *
 * `always: true` marks P2 capabilities that did not exist when the 55 role
 * templates were written: a role sees them whenever the plugin is installed,
 * even though its template's `defaultTools` only lists P1 names. P1 providers
 * keep the template-tendency behaviour.
 *
 * @type {{ service: string, plugin: string, tools: string[], always?: boolean }[]}
 */
export const TOOL_PROVIDERS = [
  // The task lifecycle is intrinsic to being a role: delegated work and closing
  // it must be visible to every role, not only to templates that happened to
  // list these names (they did not exist when the 55 templates were written).
  { service: 'agentSoftwareRoles', plugin: 'agent-software-roles', tools: ['assign_task', 'complete_task', 'my_tasks', 'create_task', 'list_tasks', 'update_task', 'delete_task'], always: true },
  { service: 'agentSoftwareTalk', plugin: 'agent-software-tools-talk', tools: ['talk', 'talk_group', 'list_roles'] },
  { service: 'agentSoftwareClient', plugin: 'agent-software-tools-client', tools: ['talk_to_client'] },
  { service: 'agentSoftwareTodo', plugin: 'agent-software-tools-todo', tools: ['todo_add', 'todo_list', 'todo_update', 'todo_delete'] },
  { service: 'agentSoftwareNote', plugin: 'agent-software-tools-note', tools: ['note_write', 'note_read', 'note_list', 'note_search', 'note_edit', 'note_delete'] },
  { service: 'agentSoftwareTime', plugin: 'agent-software-tools-time', tools: ['get_time', 'take_rest', 'set_reminder'] },
  {
    service: 'agentSoftwareHr',
    plugin: 'agent-software-tools-hr',
    tools: ['hire_role', 'fire_role', 'list_roster', 'list_job_templates'],
    always: true,
  },
  {
    service: 'agentSoftwareEmail',
    plugin: 'agent-software-tools-email',
    tools: ['send_email', 'list_email', 'read_email', 'fetch_email'],
    always: true,
  },
  {
    service: 'agentSoftwareSkill',
    plugin: 'agent-software-tools-skill',
    tools: ['skill_write', 'skill_read', 'skill_list', 'skill_search', 'skill_attach', 'skill_detach'],
    always: true,
  },
  {
    service: 'agentSoftwareTaskview',
    plugin: 'agent-software-tools-taskview',
    tools: ['company_overview', 'company_roster', 'company_todos', 'company_tasks'],
    always: true,
  },
  {
    service: 'agentSoftwareMemory',
    plugin: 'agent-software-tools-memory',
    tools: ['remember', 'recall', 'memory_list', 'memory_export', 'forget'],
    always: true,
  },
  {
    service: 'agentSoftwareMcp',
    plugin: 'agent-software-tools-mcp',
    tools: ['mcp_attach', 'mcp_list', 'mcp_call'],
    always: true,
  },
]

/** Every company tool name in the shipped seed (compat export). */
export const COMPANY_TOOL_NAMES = new Set(TOOL_PROVIDERS.flatMap(provider => provider.tools))

/**
 * Validate one tool-provider descriptor.
 *
 * @param {object} provider candidate
 * @returns {{ service: string, plugin: string, tools: string[], always?: boolean }} frozen clone
 * @throws {TypeError} malformed descriptor
 */
export function normalizeToolProvider(provider) {
  if (provider === null || typeof provider !== 'object') throw new TypeError('tool provider must be an object')
  const service = String(provider.service ?? '').trim()
  const plugin = String(provider.plugin ?? '').trim()
  const tools = Array.isArray(provider.tools) ? provider.tools.map(tool => String(tool).trim()).filter(Boolean) : []
  if (service === '') throw new TypeError('tool provider service is required')
  if (plugin === '') throw new TypeError('tool provider plugin is required')
  if (tools.length === 0) throw new TypeError(`tool provider ${plugin} needs at least one tool`)
  if (new Set(tools).size !== tools.length) throw new TypeError(`tool provider ${plugin} has duplicate tools`)
  return Object.freeze({ service, plugin, tools: Object.freeze(tools), always: provider.always === true })
}

/**
 * Create one per-service tool-provider registry.
 *
 * The shipped `TOOL_PROVIDERS` array is the seed and the static fallback:
 * packages self-register their optional descriptor, but a package that has not
 * been updated yet still works through the seed. Registration is idempotent
 * by plugin id; identical re-registration is a no-op.
 *
 * @param {readonly object[]} [seed] seed descriptors
 * @returns {{ register: Function, unregister: Function, list: Function, get: Function, has: Function }} registry
 */
export function createToolProviderRegistry(seed = TOOL_PROVIDERS) {
  /** @type {Map<string, object>} plugin id → descriptor */
  const entries = new Map()
  for (const provider of seed) {
    const normalized = normalizeToolProvider(provider)
    entries.set(normalized.plugin, normalized)
  }
  return {
    /**
     * @param {object} provider descriptor
     * @returns {{ ok: true, added: boolean, changed: boolean, plugin: string }} outcome
     */
    register(provider) {
      const next = normalizeToolProvider(provider)
      const previous = entries.get(next.plugin)
      if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(next)) {
        return { ok: true, added: false, changed: false, plugin: next.plugin }
      }
      entries.set(next.plugin, next)
      return { ok: true, added: previous === undefined, changed: previous !== undefined, plugin: next.plugin }
    },
    /**
     * @param {string} plugin plugin id
     * @returns {boolean} removed
     */
    unregister(plugin) {
      return entries.delete(String(plugin))
    },
    /** @returns {object[]} effective providers (seed + registered) */
    list() {
      return [...entries.values()].map(provider => ({ ...provider, tools: [...provider.tools] }))
    },
    /**
     * @param {string} plugin plugin id
     * @returns {object|undefined} provider
     */
    get(plugin) {
      const provider = entries.get(String(plugin))
      return provider === undefined ? undefined : { ...provider, tools: [...provider.tools] }
    },
    /**
     * @param {string} plugin plugin id
     * @returns {boolean} present
     */
    has(plugin) {
      return entries.has(String(plugin))
    },
  }
}

/**
 * Set of company tool names for a provider list.
 *
 * @param {readonly object[]} [providers] providers
 * @returns {Set<string>} names
 */
export function companyToolNames(providers = TOOL_PROVIDERS) {
  return new Set(providers.flatMap(provider => provider.tools))
}

/** Prefix the MCP client gives every server tool (`mcp__<server>__<tool>`). */
export const MCP_TOOL_PREFIX = 'mcp__'

/**
 * Filter the `mcp__*` tool names a role may see.
 *
 * Every MCP tool is a spawn or a network call on the role's behalf, so the
 * allow-list is computed from the administrator's `servers` map intersected
 * with what the role actually attached — never from what is merely registered
 * in `ctx.tools`. A tool that exists because some other role attached it must
 * not become visible here.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {{ id?: string }} role role
 * @returns {Set<string>} allowed `mcp__*` names (empty when MCP is unavailable)
 */
export function allowedMcpToolNames(ctx, role) {
  const service = ctx.get('agentSoftwareMcp')
  if (service === undefined || service === null || typeof service.panel !== 'function') return new Set()
  let panel
  try {
    panel = service.panel()
  } catch {
    return new Set()
  }
  if (panel?.ok !== true) return new Set()
  const roleId = typeof role?.id === 'string' ? role.id : ''
  // The role must be allowed *and* have attached the server.
  if (!Array.isArray(panel.roleAllowlist) || !panel.roleAllowlist.includes(roleId)) return new Set()
  const attached = Array.isArray(panel.attached) ? panel.attached : []
  const servers = new Set(attached.filter(name => typeof name === 'string' && name !== ''))
  if (servers.size === 0) return new Set()
  return new Set([...servers].map(server => `${MCP_TOOL_PREFIX}${server}__`))
}

/**
 * Whether one tool name is an MCP tool the role may see.
 *
 * @param {string} name tool name
 * @param {Set<string>} prefixes allowed `mcp__<server>__` prefixes
 * @returns {boolean} allowed
 */
function mcpAllowed(name, prefixes) {
  if (!name.startsWith(MCP_TOOL_PREFIX)) return true
  for (const prefix of prefixes) {
    if (name.startsWith(prefix)) return true
  }
  return false
}

/**
 * Resolve which company tools a role may use right now.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {{ defaultTools?: string[] }} role role (or template) with a tool tendency
 * @returns {{
 *   available: string[], missing: string[], providers: string[],
 *   discovered: string[], hasToolsRegistry: boolean,
 * }} resolution
 */
export function resolveRoleTools(ctx, role, providerList = TOOL_PROVIDERS) {
  const tools = ctx.get('tools')
  const hasToolsRegistry = tools !== undefined && typeof tools.get === 'function'
  const wanted = Array.isArray(role?.defaultTools) ? role.defaultTools.filter(name => typeof name === 'string') : []
  const available = []
  const missing = []
  const providers = []
  const discovered = []

  for (const provider of providerList) {
    const servicePresent = ctx.get(provider.service) !== undefined
    let providerUsed = false
    for (const name of provider.tools) {
      const registered = hasToolsRegistry && tools.get(name) !== undefined
      if (registered) discovered.push(name)
      const present = servicePresent || registered
      if (!present) {
        if (wanted.includes(name)) missing.push(name)
        continue
      }
      providerUsed = true
      // An empty tendency means "everything this provider offers"; P2
      // providers marked `always` are visible regardless of the template.
      if (wanted.length === 0 || wanted.includes(name) || provider.always === true) available.push(name)
    }
    if (providerUsed) providers.push(provider.service)
  }

  return { available, missing, providers, discovered, hasToolsRegistry }
}

/**
 * Compute the allow-list for one role child.
 *
 * Standard DSH tools stay visible; company tools are narrowed to the ones the
 * role's template tends to use and that are available right now.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {{ defaultTools?: string[] }} role role
 * @param {string[]} assigned company tools the role keeps
 * @returns {string[]} names for `agent.ctx.tools.restrict({ allow })`
 */
export function allowedToolNames(ctx, role, assigned, providers = TOOL_PROVIDERS) {
  const tools = ctx.get('tools')
  const definitions = typeof tools?.definitions === 'function' ? tools.definitions() : []
  const keep = new Set(assigned)
  const companyNames = companyToolNames(providers)
  // MCP tools are filtered by server, not by the company-tool list: their names
  // are generated per server and cannot be enumerated in advance.
  const mcpPrefixes = allowedMcpToolNames(ctx, role)
  const names = []
  for (const definition of definitions) {
    const name = definition?.name
    if (typeof name !== 'string') continue
    if (companyNames.has(name) && !keep.has(name)) continue
    if (!mcpAllowed(name, mcpPrefixes)) continue
    names.push(name)
  }
  return [...new Set(names)].sort()
}

/**
 * Apply the role's current restriction to a live child agent.
 *
 * Restriction is re-computed on every wake (requirement: no caching). The
 * caller owns the returned disposer and must release the previous one.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {{ defaultTools?: string[], sessionId?: string | null }} role role
 * @param {object | undefined} [agent] the role's live agent
 * @returns {{ applied: boolean, allow: string[], release?: () => void, reason?: string }} outcome
 */
export function applyRoleToolRestriction(ctx, role, agent, providers = TOOL_PROVIDERS) {
  const liveAgent = agent ?? ctx.get('agents')?.get?.(role.sessionId)
  const scopedTools = liveAgent?.ctx?.tools
  if (scopedTools === undefined || typeof scopedTools.restrict !== 'function') {
    return { applied: false, allow: [], reason: 'no-live-agent' }
  }
  const resolution = resolveRoleTools(ctx, role, providers)
  const allow = allowedToolNames(ctx, role, resolution.available, providers)
  if (allow.length === 0) {
    return { applied: false, allow, reason: 'empty-allow-list' }
  }
  try {
    const release = scopedTools.restrict({ allow })
    return { applied: true, allow, release }
  } catch (error) {
    return { applied: false, allow, reason: `restrict failed: ${error?.message ?? error}` }
  }
}
