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
  { service: 'agentSoftwareTalk', plugin: 'agent-software-tools-talk', tools: ['talk', 'talk_group', 'list_roles'] },
  { service: 'agentSoftwareClient', plugin: 'agent-software-tools-client', tools: ['talk_to_client'] },
  { service: 'agentSoftwareTodo', plugin: 'agent-software-tools-todo', tools: ['todo_add', 'todo_list', 'todo_update', 'todo_delete'] },
  { service: 'agentSoftwareNote', plugin: 'agent-software-tools-note', tools: ['note_write', 'note_read', 'note_list', 'note_search'] },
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
]

/** Every company tool name the role restriction knows about. */
export const COMPANY_TOOL_NAMES = new Set(TOOL_PROVIDERS.flatMap(provider => provider.tools))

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
export function resolveRoleTools(ctx, role) {
  const tools = ctx.get('tools')
  const hasToolsRegistry = tools !== undefined && typeof tools.get === 'function'
  const wanted = Array.isArray(role?.defaultTools) ? role.defaultTools.filter(name => typeof name === 'string') : []
  const available = []
  const missing = []
  const providers = []
  const discovered = []

  for (const provider of TOOL_PROVIDERS) {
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
export function allowedToolNames(ctx, role, assigned) {
  const tools = ctx.get('tools')
  const definitions = typeof tools?.definitions === 'function' ? tools.definitions() : []
  const keep = new Set(assigned)
  const names = []
  for (const definition of definitions) {
    const name = definition?.name
    if (typeof name !== 'string') continue
    if (COMPANY_TOOL_NAMES.has(name) && !keep.has(name)) continue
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
export function applyRoleToolRestriction(ctx, role, agent) {
  const liveAgent = agent ?? ctx.get('agents')?.get?.(role.sessionId)
  const scopedTools = liveAgent?.ctx?.tools
  if (scopedTools === undefined || typeof scopedTools.restrict !== 'function') {
    return { applied: false, allow: [], reason: 'no-live-agent' }
  }
  const resolution = resolveRoleTools(ctx, role)
  const allow = allowedToolNames(ctx, role, resolution.available)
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
