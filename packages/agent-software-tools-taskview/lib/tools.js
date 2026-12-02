/**
 * tools.js — the four read-only model-facing company views:
 * `company_overview`, `company_roster`, `company_todos`, `company_tasks`.
 *
 * The behaviour lives in `view.js`; this module only declares schemas and
 * renders results. These tools intentionally have no role-identity requirement:
 * the human's main session is the primary reader (the P1 `E_NO_ROLE` gap).
 *
 * @module agent-software-tools-taskview/tools
 */
import { companyOverview, companyRoster, companyTasks, companyTodos } from './view.js'
import { loadShipped } from './shipped.js'

const toolsModule = await loadShipped('@deepseek-ai/dsh-tools')

/** @type {typeof import('@deepseek-ai/dsh-tools').defineTool} */
export const defineTool = toolsModule.defineTool

/** Tool names owned by this package. */
export const TOOL_NAMES = Object.freeze(['company_overview', 'company_roster', 'company_todos', 'company_tasks'])

/**
 * Render one failure result.
 *
 * @param {any} value failure value
 * @returns {{ type: 'text', text: string }[]} model-facing blocks
 */
function errorRender(value) {
  return [{ type: 'text', text: `✗ ${value?.code ?? 'E_UNKNOWN'}: ${value?.error ?? '未知错误'}` }]
}

/**
 * Wrap a renderer so a malformed value can never throw during rendering.
 *
 * @param {(args: any, value: any) => { type: 'text', text: string }[]} render renderer
 * @returns {(args: any, value: any) => { type: 'text', text: string }[]} safe renderer
 */
function safeRender(render) {
  return (args, value) => {
    try {
      return render(args, value)
    } catch {
      return [{ type: 'text', text: '⚠ 结果渲染失败，请以工具返回的原始值为准。' }]
    }
  }
}

/**
 * Create the tool definitions.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any }} env plugin environment
 * @returns {object[]} registry-ready tool definitions
 */
export function createTools(env) {
  const run = handler => async (args, exec) => handler(args, { ...env, agent: exec?.agent })

  return [
    defineTool({
      name: 'company_overview',
      description: '公司总览（只读）：角色总数/在岗/离职/各状态人数、待办未完成/逾期数、任务看板各状态数量、最近唤醒。人类主会话和角色会话都能调用；不写任何数据。',
      parameters: {},
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const roles = value.roles ?? {}
        const todos = value.todos ?? {}
        const tasks = value.tasks ?? {}
        const lines = [
          `🏢 ${value.company?.name ?? 'AgentSoftware'}${value.company?.day === null || value.company?.day === undefined ? '' : ` 第 ${value.company.day} 天`}`,
          `角色 ${roles.total ?? 0} 人：在岗 ${roles.active ?? 0}，离职 ${roles.retired ?? 0}；` +
            `idle ${roles.byState?.idle ?? 0} / working ${roles.byState?.working ?? 0} / resting ${roles.byState?.resting ?? 0} / offline ${roles.byState?.offline ?? 0}`,
          `待办 ${todos.total ?? 0} 条：未完成 ${todos.open ?? 0}，已完成 ${todos.done ?? 0}，逾期 ${todos.overdue ?? 0}`,
          value.client === null || value.client === undefined
            ? '客户通道：未安装 agent-software-tools-client'
            : `客户通道：待人类回复 ${value.client.awaitingReply} 条 / 未读 ${value.client.unread} 条（用 reply_to_role(repliedTo=…) 回复）`,
          value.recruitment === null || value.recruitment === undefined
            ? '招聘通道：roles 服务未暴露招聘申请'
            : `招聘通道：待人类批准 ${value.recruitment.pending} 条（用 approve_recruitment(requestId) / reject_recruitment(requestId) 处理；降级链 ${value.recruitment.fallback.join(' → ')}）`,
          `任务 ${tasks.total ?? 0} 条：in_progress ${tasks.in_progress ?? 0}，done ${tasks.done ?? 0}（已交付 ${tasks.delivered ?? 0}），stale ${tasks.stale ?? 0}，failed ${tasks.failed ?? 0}`,
        ]
        const wakes = Array.isArray(value.recentWakes) ? value.recentWakes : []
        if (wakes.length > 0) {
          lines.push('最近唤醒：')
          for (const wake of wakes.slice(0, 5)) lines.push(`  ${wake.at}  ${wake.roleId}  ${wake.name ?? ''}`)
        }
        lines.push(`（只读快照；来源 ${roles.source === 'disk' ? '磁盘' : 'roles 服务'}）`)
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(companyOverview)(args, exec)
      },
    }),
    defineTool({
      name: 'company_roster',
      description: '公司花名册（只读）：角色 id、名字、岗位、分组、状态、会话、模型、技能、最近唤醒、当前任务，以及每人的待办/任务计数。可按分组/状态过滤；默认不含离职。',
      parameters: {
        group: {
          type: 'string',
          description: '只看某个分组（不区分大小写，精确匹配）。',
        },
        state: {
          type: 'string',
          enum: ['all', 'idle', 'working', 'resting', 'offline', 'retired'],
          description: '按状态过滤；默认 all。',
        },
        includeRetired: {
          type: 'boolean',
          description: '是否包含已离职角色；默认取插件配置（false）。',
        },
        grouped: {
          type: 'boolean',
          description: '按组返回花名册（upstream /api/state 的 group roster）：groups 数组，Leadership Group 排第一。',
        },
        limit: {
          type: 'integer',
          description: '最多返回多少条（受 maxRows 限制）。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const lines = [`花名册 ${value.count} 人（匹配 ${value.total} 条）`]
        for (const role of value.roles ?? []) {
          const task = role.currentTask?.title === undefined ? '' : `  当前: ${role.currentTask.title}`
          lines.push(
            `  ${role.retired === true ? '×' : role.state === 'working' ? '*' : ' '} ${role.id}  ${role.name}  ${role.title ?? ''}  [${role.state}]  ${role.group ?? ''}` +
            `  待办 ${role.todos?.open ?? 0}（逾期 ${role.todos?.overdue ?? 0}）/ 任务 ${role.tasks?.open ?? 0}${task}`,
          )
        }
        if ((value.roles ?? []).length === 0) lines.push('  （没有符合条件的角色）')
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(companyRoster)(args, exec)
      },
    }),
    defineTool({
      name: 'company_todos',
      description: '公司待办看板（只读）：跨角色列出待办，显示角色、标题、截止时间、是否逾期和标签。可按角色/状态过滤或只看逾期；默认只看未完成。',
      parameters: {
        roleId: {
          type: 'string',
          description: '只看某个角色的待办；省略表示全公司。',
        },
        status: {
          type: 'string',
          enum: ['open', 'done', 'all'],
          description: 'open（默认）/ done / all。',
        },
        overdueOnly: {
          type: 'boolean',
          description: '只看已逾期且未完成的待办。',
        },
        limit: {
          type: 'integer',
          description: '最多返回多少条（受 maxRows 限制）。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const counts = value.counts ?? {}
        const lines = [`待办 ${value.count} 条（匹配 ${value.total}；未完成 ${counts.open ?? 0}，已完成 ${counts.done ?? 0}，逾期 ${counts.overdue ?? 0}）`]
        for (const todo of value.todos ?? []) {
          const mark = todo.overdue === true ? '!' : todo.done === true ? 'x' : ' '
          lines.push(`  [${mark}] ${todo.roleId}  ${todo.title}  截止 ${todo.dueAt ?? '—'}${todo.tags?.length ? `  #${todo.tags.join(' #')}` : ''}`)
          if (todo.preview) lines.push(`      ${todo.preview}`)
        }
        if ((value.todos ?? []).length === 0) lines.push('  （没有符合条件的待办）')
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(companyTodos)(args, exec)
      },
    }),
    defineTool({
      name: 'company_tasks',
      description: '公司任务看板（只读）：从各角色 tasks.json 聚合任务，显示角色、标题、状态、时间与失败原因。可按角色/状态过滤，按更新时间倒序。',
      parameters: {
        roleId: {
          type: 'string',
          description: '只看某个角色的任务；省略表示全公司。',
        },
        status: {
          type: 'string',
          enum: ['all', 'queued', 'working', 'done', 'failed', 'cancelled'],
          description: '按任务状态过滤；默认 all。',
        },
        limit: {
          type: 'integer',
          description: '最多返回多少条（受 maxRows 限制）。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const byStatus = value.byStatus ?? {}
        const lines = [
          `任务 ${value.count} 条（匹配 ${value.total}；` +
          `queued ${byStatus.queued ?? 0} / working ${byStatus.working ?? 0} / done ${byStatus.done ?? 0} / failed ${byStatus.failed ?? 0}）`,
        ]
        for (const task of value.tasks ?? []) {
          const mark = task.status === 'failed' ? '!' : task.status === 'done' ? 'x' : ' '
          lines.push(`  [${mark}] ${task.roleId}  ${task.title}  [${task.status}]  ${task.updatedAt ?? task.createdAt ?? ''}`)
          if (typeof task.error === 'string' && task.error !== '') lines.push(`      失败：${task.error}`)
        }
        if ((value.tasks ?? []).length === 0) lines.push('  （没有符合条件的任务）')
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(companyTasks)(args, exec)
      },
    }),
  ]
}

/**
 * Register the four tools.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any }} env plugin environment
 * @returns {{ registered: string[] }} outcome
 */
export function registerTaskviewTools(env) {
  const registered = []
  for (const tool of createTools(env)) {
    env.ctx.tools.register(tool)
    registered.push(tool.name)
  }
  return { registered }
}
