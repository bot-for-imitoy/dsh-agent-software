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
  if (value.task !== undefined && value.ok === true) {
    return [{
      type: 'text',
      text: [
        `✓ 任务已派给 ${value.name}（${value.roleId}，${value.state ?? '?'}）`,
        `  taskId: ${value.task.id}`,
        `  标题: ${value.task.title}`,
        `  状态: ${value.task.status}`,
        '派活只是投递：wake() 只等到收件箱接收，不等对方做完。要验收就去看对方交付的文件 / talk 回信。',
      ].join('\n'),
    }]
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
  if (env.service?.recruitmentEnabled !== true) {
    return failure('E_HIRING_DISABLED', '招聘当前关闭（固定名单阶段）；如需重新开启，请打开 enableRecruitment。')
  }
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
export function listTemplates(args = {}, env) {
  const group = typeof args.group === 'string' ? args.group.trim().toLowerCase() : ''
  const all = typeof env.store?.templates === 'function' ? env.store.templates() : []
  const templates = all
    .filter(template => group === '' || String(template.group ?? '').toLowerCase() === group)
    .map(template => ({
      id: template.id,
      title: template.title,
      titleZh: template.titleZh ?? template.title,
      group: template.group ?? '',
      isDefault: template.isDefault === true,
    }))
  return { ok: true, count: templates.length, templates, group: group === '' ? null : group }
}


/**
 * Resolve a role reference (role id or unique role name) to a role id.
 *
 * The human session knows roles by name ("前端工程师") as often as by id
 * (`frontend_dev`), so `assign_task` accepts both. An ambiguous name is a
 * failure, never a guess.
 *
 * @param {object} service `agentSoftwareRoles` service
 * @param {string} ref role id or role name
 * @returns {{ ok: true, roleId: string } | { ok: false, code: string, error: string }} resolution
 */
export function resolveRoleRef(service, ref) {
  const wanted = String(ref ?? '').trim()
  if (wanted === '') return failure('E_BAD_ARGS', 'assign_task 需要 roleId（角色 id 或角色名）。')
  const roles = typeof service?.list === 'function' ? service.list() : []
  const byId = roles.find(role => role.id === wanted)
  if (byId !== undefined) return { ok: true, roleId: byId.id }
  const byName = roles.filter(role => role.name === wanted)
  if (byName.length === 1) return { ok: true, roleId: byName[0].id }
  if (byName.length > 1) {
    return failure(
      'E_AMBIGUOUS_ROLE',
      `角色名 ${JSON.stringify(wanted)} 匹配到多个角色（${byName.map(role => role.id).join(', ')}）；请改用 roleId。`,
    )
  }
  return failure('E_ROLE_NOT_FOUND', `公司里没有 id 或名字为 ${JSON.stringify(wanted)} 的角色；先调用 list_roster 查。`)
}

/**
 * Run one `assign_task` call.
 *
 * This is the missing human-session half of `roles.assign()`: `talk` and
 * `todo_add` both require a role identity (`E_NO_ROLE`), so before this tool a
 * freshly hired company could not be given its first task from the session that
 * hired it. It stays out of the way of roles: a role can delegate to a *peer*
 * (so a PM role can hand work down with a durable task record) but never to
 * itself, and an unmapped human session can assign to anyone.
 *
 * @param {{ roleId?: unknown, title?: unknown, body?: unknown }} args tool arguments
 * @param {{ agent?: object } | undefined} exec tool execution context
 * @param {{ service: object }} env plugin environment
 * @returns {Promise<object>} `{ ok: true, roleId, role, task }` or a failure value
 */
export async function assignTask(args = {}, exec, env) {
  const ref = typeof args.roleId === 'string' ? args.roleId : String(args.roleId ?? '')
  const target = resolveRoleRef(env.service, ref)
  if (target.ok !== true) return target

  const title = String(args.title ?? '').trim()
  if (title === '') return failure('E_BAD_ARGS', 'assign_task 需要非空的 title（一句话说清要交付什么）。')
  const body = typeof args.body === 'string' ? args.body : ''

  let callerRole
  try {
    callerRole = env.service.resolveCaller(exec?.agent)
  } catch {
    callerRole = undefined
  }
  if (callerRole !== undefined && callerRole === target.roleId) {
    return failure('E_SELF_ASSIGN', `角色 ${callerRole} 不能给自己派活；请直接开始工作，或请人类主会话派发。`)
  }

  let task
  try {
    task = await env.service.assign(target.roleId, { title, body })
  } catch (error) {
    const code = String(error?.code ?? 'E_TASK')
    return failure(code, messageOf(error), { roleId: target.roleId })
  }

  const role = typeof env.service.get === 'function' ? env.service.get(target.roleId) : undefined
  if (task.duplicateSuppressed === true) {
    // Idempotent dispatch: the same task was already assigned to this role and
    // is still open. Never a second record, never a second wake — tell the
    // caller which task to talk about instead.
    return {
      ok: true,
      duplicate: true,
      roleId: target.roleId,
      name: role?.name ?? target.roleId,
      state: role?.state ?? null,
      assignedBy: callerRole ?? 'human',
      task: { id: task.id, title: task.title, status: task.status, createdAt: task.createdAt },
      message: `相同任务已在进行中（${task.id}：${task.title}），未重复派单、未再次唤醒。`
        + `如需改口，请先 complete_task(taskId="${task.id}") 收口旧任务再派。`,
    }
  }
  return {
    ok: true,
    roleId: target.roleId,
    name: role?.name ?? target.roleId,
    state: role?.state ?? null,
    assignedBy: callerRole ?? 'human',
    task: { id: task.id, title: task.title, status: task.status, createdAt: task.createdAt },
  }
}


/**
 * Run one `start_episode` call: archive the current project's tasks and open a
 * new episode. Human-only — a role must not be able to wipe the board it is
 * working on.
 *
 * @param {{ reason?: unknown }} args tool arguments
 * @param {{ agent?: object } | undefined} exec tool execution context
 * @param {{ service: object }} env plugin environment
 * @returns {Promise<object>} `{ ok:true, episode, archived, tasks }` or a failure
 */
export async function startEpisodeTool(args = {}, exec, env) {
  let callerRole
  try {
    callerRole = env.service.resolveCaller(exec?.agent)
  } catch {
    callerRole = undefined
  }
  if (callerRole !== undefined) {
    return failure('E_ROLE_CALLER', `角色 ${callerRole} 不能开新 episode（会清空当前看板）。`)
  }
  let outcome
  try {
    outcome = env.service.startEpisode()
  } catch (error) {
    return failure(String(error?.code ?? 'E_EPISODE'), messageOf(error))
  }
  const view = typeof env.service.episode === 'function' ? env.service.episode() : null
  return {
    ok: true,
    episode: outcome.episode.id,
    previous: outcome.previous?.id ?? null,
    archived: outcome.archived,
    archivedTasks: outcome.tasks,
    projectDay: view?.projectDay ?? null,
    dayIndex: view?.dayIndex ?? null,
    label: view?.label ?? null,
    reason: typeof args.reason === 'string' ? args.reason : null,
  }
}

/**
 * Run one `request_recruitment` call (HR asks, human approves).
 *
 * @param {{ templateId?: unknown, group?: unknown, justification?: unknown }} args tool arguments
 * @param {{ agent?: object } | undefined} exec tool execution context
 * @param {{ service: object }} env plugin environment
 * @returns {Promise<object>} the pending request or a failure
 */
export async function requestRecruitmentTool(args = {}, exec, env) {
  if (env.service?.recruitmentEnabled !== true) {
    return failure('E_HIRING_DISABLED', '招聘当前关闭（固定名单阶段）；如需重新开启，请打开 enableRecruitment。')
  }
  const templateId = String(args.templateId ?? '').trim()
  if (templateId === '') return failure('E_BAD_ARGS', 'request_recruitment 需要 templateId。')
  let callerRole
  try {
    callerRole = env.service.resolveCaller(exec?.agent)
  } catch {
    callerRole = undefined
  }
  try {
    const request = env.service.requestRecruitment({
      templateId,
      group: args.group,
      justification: args.justification,
      requestedBy: callerRole ?? 'human',
    })
    return { ok: true, ...request, requestedBy: request.requestedBy || callerRole || 'human' }
  } catch (error) {
    return failure(String(error?.code ?? 'E_TASK'), messageOf(error))
  }
}

/**
 * Run one `approve_recruitment` call (human only): hire, or fall back.
 *
 * @param {{ requestId?: unknown }} args tool arguments
 * @param {{ agent?: object } | undefined} exec tool execution context
 * @param {{ service: object }} env plugin environment
 * @returns {Promise<object>} outcome
 */
export async function approveRecruitmentTool(args = {}, exec, env) {
  if (env.service?.recruitmentEnabled !== true) {
    return failure('E_HIRING_DISABLED', '招聘当前关闭（固定名单阶段）；如需重新开启，请打开 enableRecruitment。')
  }
  const requestId = String(args.requestId ?? '').trim()
  if (requestId === '') return failure('E_BAD_ARGS', 'approve_recruitment 需要 requestId。')
  let callerRole
  try {
    callerRole = env.service.resolveCaller(exec?.agent)
  } catch {
    callerRole = undefined
  }
  if (callerRole !== undefined) return failure('E_ROLE_CALLER', `角色 ${callerRole} 不能批准招聘申请（人类主会话批准）。`)
  try {
    const outcome = await env.service.approveRecruitment(requestId, { parent: exec?.agent, approvedBy: 'human' })
    return {
      ok: true,
      requestId,
      action: outcome.action,
      roleId: outcome.roleId,
      fallback: outcome.fallback ?? null,
      hireError: outcome.hireError ?? null,
    }
  } catch (error) {
    return failure(String(error?.code ?? 'E_TASK'), messageOf(error))
  }
}

/**
 * Run one `reject_recruitment` call (human only).
 *
 * @param {{ requestId?: unknown, reason?: unknown }} args tool arguments
 * @param {{ agent?: object } | undefined} exec tool execution context
 * @param {{ service: object }} env plugin environment
 * @returns {Promise<object>} outcome
 */
export async function rejectRecruitmentTool(args = {}, exec, env) {
  if (env.service?.recruitmentEnabled !== true) {
    return failure('E_HIRING_DISABLED', '招聘当前关闭（固定名单阶段）；如需重新开启，请打开 enableRecruitment。')
  }
  const requestId = String(args.requestId ?? '').trim()
  if (requestId === '') return failure('E_BAD_ARGS', 'reject_recruitment 需要 requestId。')
  let callerRole
  try {
    callerRole = env.service.resolveCaller(exec?.agent)
  } catch {
    callerRole = undefined
  }
  if (callerRole !== undefined) return failure('E_ROLE_CALLER', `角色 ${callerRole} 不能驳回招聘申请（人类主会话驳回）。`)
  try {
    const request = env.service.rejectRecruitment(requestId, { reason: args.reason })
    return { ok: true, requestId, status: request.status, reason: request.reason ?? null }
  } catch (error) {
    return failure(String(error?.code ?? 'E_TASK'), messageOf(error))
  }
}

/**
 * Create the tool definitions.

/**
 * Run one `reply_to_role` call.
 *
 * A reply is not a task: it must not flip the role to `working` unless the
 * caller explicitly asks for a wake. This is the missing channel from round 2,
 * where the client could only *assign work* to answer the product manager's
 * question, or write a file the role might never read.
 *
 * @param {{ roleId?: unknown, text?: unknown, wake?: unknown }} args tool arguments
 * @param {{ agent?: object } | undefined} exec tool execution context
 * @param {{ service: object }} env plugin environment
 * @returns {Promise<object>} `{ ok:true, roleId, name, kind, woken }` or a failure value
 */
export async function replyToRole(args = {}, exec, env) {
  const ref = typeof args.roleId === 'string' ? args.roleId : String(args.roleId ?? '')
  const target = resolveRoleRef(env.service, ref)
  if (target.ok !== true) return target
  const text = String(args.text ?? '').trim()
  if (text === '') return failure('E_BAD_ARGS', 'reply_to_role 需要非空 text（回复正文）。')
  let callerRole
  try {
    callerRole = env.service.resolveCaller(exec?.agent)
  } catch {
    callerRole = undefined
  }
  if (callerRole !== undefined) {
    return failure('E_ROLE_CALLER', `角色 ${callerRole} 不能使用 reply_to_role（这是人类→角色的通道）；角色之间请用 talk。`)
  }
  const wake = args.wake === true
  const repliedTo = typeof args.repliedTo === 'string' ? args.repliedTo.trim() : ''
  let outcome
  try {
    outcome = await env.service.reply(target.roleId, text, { wake, repliedTo })
  } catch (error) {
    return failure(String(error?.code ?? 'E_REPLY'), messageOf(error), { roleId: target.roleId })
  }
  const role = typeof env.service.get === 'function' ? env.service.get(target.roleId) : undefined
  return {
    ok: true,
    roleId: target.roleId,
    name: role?.name ?? target.roleId,
    state: role?.state ?? null,
    kind: 'reply',
    woken: outcome.woken === true,
    via: outcome.via ?? null,
    at: outcome.record?.at ?? null,
    atVirtual: outcome.record?.atVirtual ?? null,
    clientReply: outcome.clientReply ?? null,
  }
}

/**
 * Run one `complete_task` call.
 *
 * Completion is explicit on purpose: the first trial's board said "queued"
 * forever, and inferring "done" from a process event would have made the board
 * lie instead. A role may only close its **own** task; the human main session
 * may close any task (it is the reviewer). Closing a `stale` task is allowed and
 * moves it to `done`.
 *
 * @param {{ taskId?: unknown, result?: unknown, artifacts?: unknown }} args tool arguments
 * @param {{ agent?: object } | undefined} exec tool execution context
 * @param {{ service: object }} env plugin environment
 * @returns {Promise<object>} `{ ok:true, task, ... }` or a failure value
 */
export async function completeTaskTool(args = {}, exec, env) {
  const taskId = String(args.taskId ?? '').trim()
  if (taskId === '') return failure('E_BAD_ARGS', 'complete_task 需要 taskId（assign_task 返回的 id，或面板/任务列表里的 id）。')
  let callerRole
  try {
    callerRole = env.service.resolveCaller(exec?.agent)
  } catch {
    callerRole = undefined
  }
  const result = args.result === undefined ? undefined : String(args.result)
  const artifacts = args.artifacts
  let task
  try {
    task = callerRole === undefined
      ? completeAsHuman(env.service, taskId, { result, artifacts })
      : env.service.completeTask(callerRole, taskId, { result, artifacts, by: callerRole })
  } catch (error) {
    return failure(String(error?.code ?? 'E_TASK'), messageOf(error), { taskId })
  }
  const role = typeof env.service.get === 'function' ? env.service.get(task.roleId) : undefined
  return {
    ok: true,
    taskId: task.id,
    roleId: task.roleId,
    name: role?.name ?? task.roleId,
    status: task.status,
    completedVirtual: task.completedVirtual ?? null,
    artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
  }
}

/**
 * Close a task on behalf of the human main session, which owns no role.
 *
 * @param {object} service `agentSoftwareRoles` service
 * @param {string} taskId task id
 * @param {{ result?: string, artifacts?: unknown }} options completion details
 * @returns {object} the updated task
 */
export function completeAsHuman(service, taskId, options = {}) {
  const roles = typeof service.list === 'function' ? service.list() : []
  for (const role of roles) {
    const candidates = typeof service.tasks === 'function' ? service.tasks().rows : []
    for (const row of candidates) {
      if (row.id !== taskId) continue
      return service.completeTask(row.roleId, taskId, { ...options, by: 'human' })
    }
  }
  throw Object.assign(new Error(`没有 id 为 ${JSON.stringify(taskId)} 的任务。`), { code: 'E_TASK_NOT_FOUND' })
}

/**
 * Create the two tool definitions.
 *
 * @param {{ service: object, store: object, logger?: object, hireTimeoutMs?: number }} env plugin environment
 * @returns {object[]} registry-ready definitions
 */
export function createRoleTools(env) {
  const timeoutMs = Number.isFinite(env.hireTimeoutMs) ? env.hireTimeoutMs + 30_000 : 90_000
  const callerOf = exec => {
    try { return env.service.resolveCaller(exec?.agent) } catch { return undefined }
  }
  const isManager = roleId => roleId !== undefined && typeof env.service.isManagement === 'function' && env.service.isManagement(roleId)
  const allowedFor = (caller, target) => {
    if (caller === undefined || caller === target) return true
    if (isManager(caller)) return true
    const a = env.service.get(caller); const b = env.service.get(target)
    return a !== undefined && b !== undefined && a.group === b.group
  }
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
      name: 'assign_task',
      description: '给一个角色派活：登记任务（roles/<id>/tasks.json）并唤醒对方。人类主会话和角色会话都能调用（角色可给同伴派活，但不能派给自己）。只等到收件箱接收，不等对方做完——验收要自己看产物。先用 list_roster 查 roleId。',
      parameters: {
        roleId: {
          type: 'string',
          required: true,
          description: '目标角色：roleId 或角色名（角色名重复时必须用 roleId）。',
        },
        title: {
          type: 'string',
          required: true,
          description: '一句话说清要交付什么，例如"做网页版贪吃蛇"。',
        },
        body: {
          type: 'string',
          description: '详细要求（纯文本/Markdown）：交付路径、验收标准、技术约束。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => render(value) },
      timeoutMs: 60_000,
      async execute(args, exec) {
        return assignTask(args, exec, env)
      },
    }),
    defineTool({
      name: 'start_episode',
      description: '开一个新项目（episode）：把当前所有角色的任务**归档**到 `<root>/archive/tasks-<ts>.json`，清空当前任务列表，并写入新的 episode 记录。仅人类主会话可调用。之后新任务都带新 episode，看板不再混着上一单。',
      parameters: {
        reason: {
          type: 'string',
          description: '开新项目的原因（写入日志/交付记录，可选）。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) {
          return [{ type: 'text', text: `✗ ${value.code ?? 'E_EPISODE'}: ${value.error ?? '未知错误'}` }]
        }
        const lines = [
          `✓ 已开新 episode：${value.episode}（上一个 ${value.previous ?? '无'}）`,
          `  时间轴：${value.label ?? '（未知）'}`,
          `  归档任务：${value.archivedTasks ?? 0} 条 → ${value.archived ?? '（没有任务，未归档）'}`,
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return startEpisodeTool(args, exec, env)
      },
    }),
    defineTool({
      name: 'request_recruitment',
      description: 'HR 发起招聘申请（岗位/组/理由）：写 roles/HR/recruitment-requests.jsonl，status=pending，等人类批准。角色可以调用；人类主会话批准后会真正 hire。',
      parameters: {
        templateId: { type: 'string', required: true, description: '要招的岗位模板 id（先 list_templates({group}) 挑）。' },
        group: { type: 'string', description: '所属组（默认取模板的 group）。' },
        justification: { type: 'string', description: '用人理由。' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return [{ type: 'text', text: `✗ ${value.code ?? 'E_TASK'}: ${value.error ?? '未知错误'}` }]
        return [{ type: 'text', text: [
          `✓ 招聘申请已提交：${value.id}`,
          `  岗位：${value.templateId}（${value.group || '未分组'}）`,
          `  状态：${value.status}`,
          '  等人类主会话 approve_recruitment；批准前不会建角色。',
        ].join('\n') }]
      } },
      timeoutMs: 20_000,
      async execute(args, exec) { return requestRecruitmentTool(args, exec, env) },
    }),
    defineTool({
      name: 'approve_recruitment',
      description: '人类批准一条招聘申请并真正招聘；若招聘失败（如 DSH runtime 限制）按降级链自动决定（同组空闲→跨组借用→上报人类），并写 roles/staffing-log.jsonl。重复批准幂等。',
      parameters: { requestId: { type: 'string', required: true, description: '招聘申请 id。' } },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return [{ type: 'text', text: `✗ ${value.code ?? 'E_TASK'}: ${value.error ?? '未知错误'}` }]
        const lines = [`✓ 招聘申请 ${value.requestId} 处理完成：${value.action}`]
        if (value.roleId) lines.push(`  承接人/新角色：${value.roleId}`)
        if (value.hireError) lines.push(`  招聘失败原因：${value.hireError}`)
        if (value.fallback) lines.push(`  降级：${value.fallback.action}（${value.fallback.reason}）`)
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 180_000,
      async execute(args, exec) { return approveRecruitmentTool(args, exec, env) },
    }),
    defineTool({
      name: 'reject_recruitment',
      description: '人类驳回一条招聘申请（不创建角色），记录原因。',
      parameters: {
        requestId: { type: 'string', required: true, description: '招聘申请 id。' },
        reason: { type: 'string', description: '驳回原因。' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return [{ type: 'text', text: `✗ ${value.code ?? 'E_TASK'}: ${value.error ?? '未知错误'}` }]
        return [{ type: 'text', text: `✓ 已驳回 ${value.requestId}${value.reason ? `：${value.reason}` : ''}` }]
      } },
      timeoutMs: 20_000,
      async execute(args, exec) { return rejectRecruitmentTool(args, exec, env) },
    }),
    defineTool({
      name: 'reply_to_role',
      description: '给角色投递一条"回复"（不是任务）：默认只写进 roles/<id>/inbox.jsonl（kind=reply）**不唤醒**，等角色下一轮自己看到；wake=true 才立即唤醒/打断。人类主会话用它回答角色提问，避免用 assign_task 把"回答"变成"干活"。',
      parameters: {
        roleId: {
          type: 'string',
          required: true,
          description: '目标角色：roleId 或角色名（重名时必须用 roleId）。',
        },
        text: {
          type: 'string',
          required: true,
          description: '回复正文（纯文本）。',
        },
        wake: {
          type: 'boolean',
          description: 'true 表示立即唤醒/打断角色去读这条回复；默认 false（只投递）。',
        },
        repliedTo: {
          type: 'string',
          description: '要回复的客户请求 id（角色 talk_to_client 返回的 id）。填了就会同时写 client/replies.jsonl（带 repliedTo）并把该请求标为已读，形成闭环。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) {
          return [{ type: 'text', text: `✗ ${value.code ?? 'E_REPLY'}: ${value.error ?? '未知错误'}` }]
        }
        const lines = [
          `✓ 回复已投递给 ${value.name}（${value.roleId}），kind=reply`,
          `  唤醒：${value.woken === true ? `是（via ${value.via ?? 'wake'}）` : '否（等角色下一轮自己看到）'}`,
          `  时间：${value.atVirtual ?? value.at ?? '—'}`,
        ]
        if (value.clientReply !== null && value.clientReply !== undefined) {
          lines.push(`  客户回执：已写入 client/replies.jsonl（repliedTo=${value.clientReply.repliedTo ?? value.clientReply.requestId}）`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return replyToRole(args, exec, env)
      },
    }),
    defineTool({
      name: 'complete_task',
      description: '显式收口一个任务：调用即把任务置为 done 并记录 result/artifacts。角色只能收口自己的任务；人类主会话可以收口任何任务。没有调用就一直是 in_progress，超过 staleAfterHours（默认 2 个虚拟小时）会被降级为 stale（不等于交付）。',
      parameters: {
        taskId: {
          type: 'string',
          required: true,
          description: '任务 id：assign_task 返回值里的 task.id。',
        },
        result: {
          type: 'string',
          description: '一句话结果（做了什么/交付了什么）。',
        },
        artifacts: {
          type: 'array',
          items: { type: 'string' },
          description: '产物路径清单（可为空）。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) {
          return [{ type: 'text', text: `✗ ${value.code ?? 'E_TASK'}: ${value.error ?? '未知错误'}` }]
        }
        const lines = [
          `✓ 任务已收口：${value.taskId} → ${value.status}`,
          `  角色：${value.name}（${value.roleId}）`,
        ]
        if (value.completedVirtual !== null) lines.push(`  完成于：${value.completedVirtual}`)
        for (const artifact of value.artifacts ?? []) lines.push(`  产物：${artifact}`)
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 20_000,
      async execute(args, exec) {
        return completeTaskTool(args, exec, env)
      },
    }),
    defineTool({
      name: 'my_tasks',
      description: '查看我自己的任务：队列中未完成、已排期未到期、以及最近完成/失败历史。',
      parameters: {
        scope: { type: 'string', description: 'all（默认）/ scheduled / open / done / failed。' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return [{ type: 'text', text: `✗ ${value.code ?? 'E_TASK'}: ${value.error ?? '未知错误'}` }]
        const lines = [`我的任务（scheduled ${value.counts.scheduled} / open ${value.counts.open} / done ${value.counts.done} / failed ${value.counts.failed}）`]
        for (const task of value.tasks) lines.push(`  [${task.id}] ${task.status} ${task.title}${task.dueAt ? ` @ ${task.dueAt}` : ''}`)
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 20_000,
      execute(args, exec) {
        const roleId = callerOf(exec)
        if (roleId === undefined) return failure('E_NO_ROLE', '当前调用方没有公司角色。')
        const scope = String(args?.scope ?? 'all')
        const tasks = env.service.roleTasks(roleId)
        const wanted = scope === 'scheduled' ? t => t.status === 'scheduled'
          : scope === 'open' ? t => t.status === 'in_progress' || t.status === 'queued'
            : scope === 'done' ? t => t.status === 'done'
              : scope === 'failed' ? t => t.status === 'failed'
                : () => true
        const rows = tasks.filter(t => t && wanted(t))
        const counts = {
          scheduled: tasks.filter(t => t.status === 'scheduled').length,
          open: tasks.filter(t => t.status === 'in_progress' || t.status === 'queued').length,
          done: tasks.filter(t => t.status === 'done').length,
          failed: tasks.filter(t => t.status === 'failed').length,
        }
        return { ok: true, roleId, counts, tasks: rows.map(t => ({ id: t.id, title: t.title, status: t.status, dueAt: t.dueAt ?? null, result: t.result ?? null })) }
      },
    }),
    defineTool({
      name: 'create_task',
      description: '给自己或同组同事排一个未来任务：到点后自动唤醒对方并进入任务板。用 inMinutes（从现在起多少分钟）或 dueAt（ISO 时间）。不要用 take_rest 空转等时间。',
      parameters: {
        title: { type: 'string', required: true, description: '任务标题。' },
        body: { type: 'string', description: '详细要求（可选）。' },
        inMinutes: { type: 'integer', description: '从现在起多少模拟分钟（>0）。' },
        dueAt: { type: 'string', description: '绝对 ISO 时间；与 inMinutes 二选一。' },
        roleId: { type: 'string', description: '目标角色；省略为自己。' },
        priority: { type: 'string', description: 'low/normal/high/emergency（默认 normal）。' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return [{ type: 'text', text: `✗ ${value.code ?? 'E_TASK'}: ${value.error ?? '未知错误'}` }]
        return [{ type: 'text', text: `✓ 已排期 ${value.id} → ${value.roleId}\n  ${value.title}\n  到点：${value.dueAt}` }]
      } },
      timeoutMs: 20_000,
      execute(args, exec) {
        const caller = callerOf(exec)
        const target = String(args?.roleId ?? caller ?? '').trim()
        if (target === '') return failure('E_NO_ROLE', '没有调用角色，也没有 roleId。')
        if (!allowedFor(caller, target)) return failure('E_FORBIDDEN', '只能给自己或同组同事排任务；跨组需管理组。')
        try {
          const task = env.service.createScheduledTask({
            roleId: target,
            title: args?.title,
            body: args?.body,
            inMinutes: args?.inMinutes,
            dueAt: args?.dueAt,
            priority: args?.priority,
            createdBy: caller ?? 'human',
          })
          return { ok: true, id: task.id, roleId: task.roleId, title: task.title, dueAt: task.dueAt }
        } catch (error) {
          return failure(String(error?.code ?? 'E_TASK'), messageOf(error))
        }
      },
    }),
    defineTool({
      name: 'list_tasks',
      description: '列出一个角色的任务板（含 scheduled 未到期）；默认自己，管理组可看别人。',
      parameters: {
        roleId: { type: 'string', description: '目标角色；省略为自己。' },
        status: { type: 'string', description: 'scheduled / in_progress / done / failed / cancelled / all（默认 all）。' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return [{ type: 'text', text: `✗ ${value.code ?? 'E_TASK'}: ${value.error ?? '未知错误'}` }]
        return [{ type: 'text', text: `任务板 ${value.roleId}（${value.tasks.length}）\n${value.tasks.map(t => `  [${t.id}] ${t.status} ${t.title}${t.dueAt ? ` @ ${t.dueAt}` : ''}`).join('\n')}` }]
      } },
      timeoutMs: 20_000,
      execute(args, exec) {
        const caller = callerOf(exec)
        const target = String(args?.roleId ?? caller ?? '').trim()
        if (target === '') return failure('E_NO_ROLE', '没有调用角色，也没有 roleId。')
        if (!allowedFor(caller, target)) return failure('E_FORBIDDEN', '只能看自己或同组同事；跨组需管理组。')
        const status = String(args?.status ?? 'all')
        const tasks = env.service.roleTasks(target).filter(t => status === 'all' || t.status === status)
        return { ok: true, roleId: target, tasks: tasks.map(t => ({ id: t.id, title: t.title, status: t.status, dueAt: t.dueAt ?? null })) }
      },
    }),
    defineTool({
      name: 'update_task',
      description: '修改一个还没到期的 scheduled 任务（标题/正文/时间/优先级）；只有创建者、承接者或管理组可以改。',
      parameters: {
        taskId: { type: 'string', required: true, description: '任务 id。' },
        roleId: { type: 'string', description: '任务所属角色；省略为自己。' },
        title: { type: 'string' }, body: { type: 'string' },
        inMinutes: { type: 'integer' }, dueAt: { type: 'string' }, priority: { type: 'string' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return [{ type: 'text', text: `✗ ${value.code ?? 'E_TASK'}: ${value.error ?? '未知错误'}` }]
        return [{ type: 'text', text: `✓ 已改期/更新 ${value.id} → ${value.dueAt}` }]
      } },
      timeoutMs: 20_000,
      execute(args, exec) {
        const caller = callerOf(exec)
        const target = String(args?.roleId ?? caller ?? '').trim()
        if (target === '') return failure('E_NO_ROLE', '没有调用角色，也没有 roleId。')
        const task = env.service.roleTasks(target).find(t => t.id === args?.taskId)
        if (task === undefined) return failure('E_TASK_NOT_FOUND', '任务不存在。')
        if (caller !== undefined && caller !== target && task.createdBy !== caller && !isManager(caller)) return failure('E_FORBIDDEN', '只有创建者、承接者或管理组可以改。')
        try {
          const next = env.service.updateScheduledTask(target, args.taskId, { title: args?.title, body: args?.body, inMinutes: args?.inMinutes, dueAt: args?.dueAt, priority: args?.priority })
          return { ok: true, id: next.id, dueAt: next.dueAt }
        } catch (error) { return failure(String(error?.code ?? 'E_TASK'), messageOf(error)) }
      },
    }),
    defineTool({
      name: 'delete_task',
      description: '取消一个还没到期的 scheduled 任务；只有创建者、承接者或管理组可以取消。',
      parameters: {
        taskId: { type: 'string', required: true, description: '任务 id。' },
        roleId: { type: 'string', description: '任务所属角色；省略为自己。' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return [{ type: 'text', text: `✗ ${value.code ?? 'E_TASK'}: ${value.error ?? '未知错误'}` }]
        return [{ type: 'text', text: `✓ 已取消 ${value.id}` }]
      } },
      timeoutMs: 20_000,
      execute(args, exec) {
        const caller = callerOf(exec)
        const target = String(args?.roleId ?? caller ?? '').trim()
        if (target === '') return failure('E_NO_ROLE', '没有调用角色，也没有 roleId。')
        const task = env.service.roleTasks(target).find(t => t.id === args?.taskId)
        if (task === undefined) return failure('E_TASK_NOT_FOUND', '任务不存在。')
        if (caller !== undefined && caller !== target && task.createdBy !== caller && !isManager(caller)) return failure('E_FORBIDDEN', '只有创建者、承接者或管理组可以取消。')
        try {
          const next = env.service.cancelScheduledTask(target, args.taskId, { reason: 'cancelled by tool' })
          return { ok: true, id: next.id }
        } catch (error) { return failure(String(error?.code ?? 'E_TASK'), messageOf(error)) }
      },
    }),
    defineTool({
      name: 'seed_default_roles',
      description: '补齐初始大组（管理组 CEO/COO/HR/CTO/business_analyst，CFO 禁用）的常驻会话：公司初始化时它们已被登记为 offline，这个工具把会话建起来（幂等，已有会话的跳过）。人类主会话调用。',
      parameters: {},
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) {
          return [{ type: 'text', text: `✗ ${value.code ?? 'E_SEED'}: ${value.error ?? '未知错误'}` }]
        }
        const lines = [
          `✓ 默认角色会话：新建 ${value.hired.length} 个，跳过 ${value.skipped.length} 个`,
        ]
        if (value.hired.length > 0) lines.push(`  新建：${value.hired.join(', ')}`)
        if (value.skipped.length > 0) lines.push(`  跳过（已有会话）：${value.skipped.join(', ')}`)
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 300_000,
      async execute(args, exec) {
        let callerRole
        try {
          callerRole = env.service.resolveCaller(exec?.agent)
        } catch {
          callerRole = undefined
        }
        if (callerRole !== undefined) return failure('E_ROLE_CALLER', `角色 ${callerRole} 不能补默认角色会话。`)
        try {
          const outcome = await env.service.attachDefaultSessions({ parent: exec?.agent })
          return { ok: true, hired: outcome.hired, skipped: outcome.skipped }
        } catch (error) {
          return failure(String(error?.code ?? 'E_SEED'), messageOf(error))
        }
      },
    }),
    defineTool({
      name: 'list_templates',
      description: '列出可招聘的岗位模板（id、中英文岗位名、分组、是否默认角色），共 55 个。可用 group 过滤（例如 "Leadership Group"）。挑好 templateId 后再调用 hire_role。',
      parameters: {
        group: {
          type: 'string',
          description: '只看某个分组（不区分大小写，精确匹配）；例如 Leadership Group、Testing Group。',
        },
      },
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

  // `ctx` must travel with the tools: hire_role asks the HR service whether this
  // caller may recruit, and without ctx `env.ctx.get('agentSoftwareHr')` is always
  // undefined — which silently refused every role-initiated hire.
  const definitions = createRoleTools({ ctx, service, store, logger, hireTimeoutMs: options.hireTimeoutMs })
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
