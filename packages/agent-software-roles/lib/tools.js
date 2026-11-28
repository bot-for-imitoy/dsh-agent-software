/**
 * tools.js — the bootstrap tools `hire_role` and `list_templates`.
 *
 * P1 has no HR plugin (that is P2), so without these two tools a fresh
 * installation could never create its first role: `hire()` needs a parent
 * Agent, and only a model-facing tool called from a human session can supply
 * one. They are deliberately the *only* tools registered by this package.
 *
 * `hire_role` is callable by an unmapped session (the human's root session);
 * a role session that resolves through `resolveCaller` is refused with
 * `E_ROLE_CALLER` so a role cannot expand the company by itself. P2's
 * `agent-software-tools-hr` takes over the model-facing recruitment flow but
 * keeps calling the same `hire()`.
 *
 * The behaviour lives in exported handlers so tests can call them without a
 * DSH tool registry; only `createRoleTools()` needs `defineTool`.
 *
 * @module agent-software-roles/tools
 */
import { AgentSoftwareError, messageOf } from './errors.js'
import { loadShipped } from './shipped.js'

const toolsModule = await loadShipped('@deepseek-ai/dsh-tools')

/** @type {typeof import('@deepseek-ai/dsh-tools').defineTool} */
export const defineTool = toolsModule.defineTool

/** Error codes surfaced by `hire_role`, mapped from the service's own codes. */
export const HIRE_ERROR_CODES = {
  E_TEMPLATE_NOT_FOUND: 'E_UNKNOWN_TEMPLATE',
  E_CONFIG: 'E_CONFIG',
  E_HIRE_TIMEOUT: 'E_HIRE_TIMEOUT',
  E_NO_SUBAGENTS: 'E_NO_SUBAGENTS',
  E_NO_PARENT: 'E_NO_PARENT',
  E_SESSION_START: 'E_SESSION_START',
  E_SERVICE_EXISTS: 'E_SERVICE_EXISTS',
}

/**
 * Shape one failure value.
 *
 * @param {string} code stable code
 * @param {string} error human-readable message
 * @param {Record<string, unknown>} [extra] extra fields
 * @returns {{ ok: false, code: string, error: string }} failure
 */
export function failure(code, error, extra = {}) {
  return { ok: false, code, error, ...extra }
}

/**
 * Map one service error code to the tool's public code.
 *
 * @param {unknown} code service code
 * @returns {string} tool code
 */
export function mapHireErrorCode(code) {
  return HIRE_ERROR_CODES[String(code)] ?? 'E_HIRE'
}

/**
 * Render one tool result as text blocks.
 *
 * @param {object} value tool value
 * @returns {{ type: 'text', text: string }[]} blocks
 */
function render(value) {
  if (value.ok !== true) {
    const lines = [`✗ ${value.code}: ${value.error}`]
    if (typeof value.roleId === 'string') lines.push(`  已登记角色：${value.roleId}（offline）`)
    return [{ type: 'text', text: lines.join('\n') }]
  }
  if (Array.isArray(value.templates)) {
    const lines = [`共 ${value.count} 个岗位模板：`]
    for (const template of value.templates) {
      lines.push(`  ${template.id}  ${template.titleZh ?? template.title}${template.group ? `（${template.group}）` : ''}`)
    }
    lines.push('挑好 templateId 后调用 hire_role。')
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const lines = [
    `✓ 已招聘 ${value.name}（${value.template?.titleZh ?? value.template?.title ?? value.roleId}）`,
    `  roleId: ${value.roleId}`,
    `  状态: ${value.state}`,
    `  会话: ${value.session?.id ?? '（未建立，角色已登记为 offline）'}`,
    '用 list_roles / talk 开始协作。',
  ]
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Run one `hire_role` call.
 *
 * @param {{ templateId?: unknown, name?: unknown, modelProvider?: unknown, model?: unknown }} args tool arguments
 * @param {{ agent?: object } | undefined} exec tool execution context
 * @param {{ service: object, store: object, logger?: object }} env plugin environment
 * @returns {Promise<object>} `{ ok:true, roleId, name, template, state, session }` or `{ ok:false, code, error }`
 */
export async function hireRole(args = {}, exec, env) {
  const agent = exec?.agent
  let callerRole
  try {
    callerRole = env.service.resolveCaller(agent)
  } catch {
    callerRole = undefined
  }
  if (callerRole !== undefined) {
    // P2: when the HR package is mounted it owns the recruitment policy. Ask it
    // whether this role's template is an allowed recruiter; without HR the P1
    // behaviour (roles never hire) is unchanged.
    const hr = env.ctx?.get?.('agentSoftwareHr')
    const allowed = typeof hr?.canRecruit === 'function' && hr.canRecruit(callerRole) === true
    if (!allowed) {
      return failure(
        'E_ROLE_CALLER',
        `角色 ${callerRole} 不能招聘新角色；公司扩编只能由人类主会话执行（或把岗位模板加入 HR 的 recruiterTemplates）。`,
      )
    }
  }

  const templateId = String(args?.templateId ?? '').trim()
  if (templateId === '') {
    return failure('E_UNKNOWN_TEMPLATE', 'templateId 不能为空；先调用 list_templates 查看岗位模板。')
  }
  if (typeof env.store?.template === 'function' && env.store.template(templateId) === undefined) {
    return failure('E_UNKNOWN_TEMPLATE', `没有岗位模板 ${JSON.stringify(templateId)}；先调用 list_templates 查看可用模板。`)
  }

  const options = { strictSession: true }
  if (typeof args.name === 'string' && args.name.trim() !== '') options.name = args.name.trim()
  if (typeof args.modelProvider === 'string' && args.modelProvider.trim() !== '') options.modelProvider = args.modelProvider.trim()
  if (typeof args.model === 'string' && args.model.trim() !== '') options.model = args.model.trim()
  if (agent !== null && typeof agent === 'object' && typeof agent.id === 'string') options.parent = agent

  try {
    const role = await env.service.hire(templateId, options)
    return {
      ok: true,
      roleId: role.id,
      name: role.name,
      template: { id: role.templateId, title: role.title, titleZh: role.titleZh },
      state: role.state,
      session: role.sessionId === null || role.sessionId === undefined ? null : { id: role.sessionId },
    }
  } catch (error) {
    const code = mapHireErrorCode(error instanceof AgentSoftwareError ? error.code : 'E_HIRE')
    const details = error instanceof AgentSoftwareError ? error.details : {}
    return failure(code, messageOf(error), details?.roleId === undefined ? {} : { roleId: details.roleId })
  }
}

/**
 * Run one `list_templates` call. Only the four selection fields are returned;
 * the full template bodies would flood the model context.
 *
 * @param {{}} _args unused
 * @param {object} env plugin environment
 * @returns {{ ok: true, count: number, templates: { id: string, title: string, titleZh: string, group: string }[] }} templates
 */
export function listTemplates(_args, env) {
  const all = typeof env.store?.templates === 'function' ? env.store.templates() : []
  const templates = all.map(template => ({
    id: template.id,
    title: template.title,
    titleZh: template.titleZh ?? template.title,
    group: template.group ?? '',
  }))
  return { ok: true, count: templates.length, templates }
}

/**
 * Create the two tool definitions.
 *
 * @param {{ service: object, store: object, logger?: object, hireTimeoutMs?: number }} env plugin environment
 * @returns {object[]} registry-ready definitions
 */
export function createRoleTools(env) {
  const timeoutMs = Number.isFinite(env.hireTimeoutMs) ? env.hireTimeoutMs + 30_000 : 90_000
  return [
    defineTool({
      name: 'hire_role',
      description: '招聘一个角色（P1 起步工具）：按岗位模板创建角色目录，并启动一个常驻子代理会话。由人类主会话调用；角色会话调用会被拒绝（E_ROLE_CALLER）。先用 list_templates 挑 templateId。P2 由 agent-software-tools-hr 接管同一 hire()。',
      parameters: {
        templateId: {
          type: 'string',
          required: true,
          description: '岗位模板 id，例如 architect、tester_1；用 list_templates 查。',
        },
        name: {
          type: 'string',
          description: '角色显示名；留空用模板的中文岗位名。同名会自动加序号。',
        },
        modelProvider: {
          type: 'string',
          description: '该角色子代理使用的 LLM provider id；与 model 成对，留空继承插件配置/招聘方。',
        },
        model: {
          type: 'string',
          description: '该角色子代理使用的模型 id；与 modelProvider 成对。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => render(value) },
      timeoutMs,
      async execute(args, exec) {
        return hireRole(args, exec, env)
      },
    }),
    defineTool({
      name: 'list_templates',
      description: '列出可招聘的岗位模板（id、中英文岗位名、分组），共 55 个。只返回选择所需的字段；挑好 templateId 后再调用 hire_role。',
      parameters: {},
      output: { schema: { type: 'json' }, render: (_args, value) => render(value) },
      timeoutMs: 15_000,
      execute(args, exec) {
        return listTemplates(args, env)
      },
    }),
  ]
}

/**
 * Register both tools when the `tools` service is present.
 *
 * In a pure server-side composition (no `tools` service) this is a no-op and
 * logs one warning: the `agentSoftwareRoles` service still works for scripts,
 * but no model can hire. Registration failures are contained per tool, so one
 * name collision cannot take down the service.
 *
 * @param {{ ctx: object, service: object, store: object, logger?: object, hireTimeoutMs?: number }} options registration options
 * @returns {{ registered: string[], reason: string }} registration outcome
 */
export function registerRoleTools(options) {
  const { ctx, service, store } = options
  const logger = options.logger ?? console
  const registry = ctx.get('tools')
  if (registry === undefined || registry === null || typeof registry.register !== 'function') {
    logger.warn?.(
      '[agent-software-roles] tools 服务不可用：不注册 hire_role/list_templates；agentSoftwareRoles 服务照常提供（纯服务端模式）。',
    )
    return { registered: [], reason: 'no-tools-service' }
  }

  const definitions = createRoleTools({ service, store, logger, hireTimeoutMs: options.hireTimeoutMs })
  const registered = []
  for (const definition of definitions) {
    try {
      registry.register(definition)
      registered.push(definition.name)
    } catch (error) {
      logger.warn?.(`[agent-software-roles] 注册工具 ${definition.name} 失败：${messageOf(error)}`, error)
    }
  }
  logger.info?.(`[agent-software-roles] 已注册工具：${registered.join(', ') || '（无）'}`)
  return {
    registered,
    reason: registered.length === definitions.length ? 'ok' : registered.length === 0 ? 'failed' : 'partial',
  }
}
