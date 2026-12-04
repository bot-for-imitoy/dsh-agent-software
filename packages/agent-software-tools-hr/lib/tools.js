/**
 * tools.js — the four model-facing HR tools: `hire_role`, `fire_role`,
 * `list_roster`, `list_job_templates`.
 *
 * The behaviour lives in `hr.js`; this module only declares schemas and renders
 * results. It is the only module that needs a DSH-shipped package
 * (`defineTool`), so unit tests can exercise every handler without DSH.
 *
 * `hire_role` is registered only when the tool name is still free. P1's
 * `agent-software-roles` also ships a bootstrap `hire_role`; in a full profile
 * that tool wins (one name, one implementation of `hire()`), and this package
 * contributes `fire_role`, `list_roster`, and `list_job_templates`.
 *
 * @module agent-software-tools-hr/tools
 */
import { fireRole, hireRole, listJobTemplates, listRoster } from './hr.js'
import { admitEmployee, listAllEmployees, removeEmployee } from './admission.js'
import { loadShipped } from './shipped.js'

const toolsModule = await loadShipped('@deepseek-ai/dsh-tools')

/** @type {typeof import('@deepseek-ai/dsh-tools').defineTool} */
export const defineTool = toolsModule.defineTool

/** Tool names owned by this package (in registration order). */
export const TOOL_NAMES = Object.freeze(['hire_role', 'fire_role', 'list_roster', 'list_job_templates', 'admit_employee', 'remove_employee', 'list_all_employees'])

/**
 * Render one failure result.
 *
 * @param {any} value failure value
 * @returns {{ type: 'text', text: string }[]} model-facing blocks
 */
function errorRender(value) {
  const lines = [`✗ ${value?.code ?? 'E_UNKNOWN'}: ${value?.error ?? '未知错误'}`]
  if (typeof value?.roleId === 'string' && value.roleId !== '') {
    lines.push(`  相关角色：${value.roleId}（已登记，可能为 offline 状态）`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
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
      name: 'hire_role',
      description: '招聘一个角色：按岗位模板创建角色目录并启动常驻子代理会话（复用 agentSoftwareRoles.hire()）。由人类主会话调用；普通角色会话调用返回 E_ROLE_CALLER（除非岗位模板在 recruiterTemplates 里）。先用 list_job_templates 挑 templateId。',
      parameters: {
        templateId: {
          type: 'string',
          required: true,
          description: '岗位模板 id，例如 architect、tester_1；用 list_job_templates 查。',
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
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const lines = [
          `✓ 已招聘 ${value.name}（${value.template?.titleZh ?? value.template?.title ?? value.roleId}）`,
          `  roleId: ${value.roleId}`,
          `  状态: ${value.state}`,
          `  会话: ${value.session?.id ?? '（未建立，角色已登记为 offline）'}`,
          `  招聘方: ${value.via === 'human' ? '人类主会话' : `角色 ${value.hiredBy}`}`,
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 120_000,
      async execute(args, exec) {
        return run(hireRole)(args, exec)
      },
    }),
    defineTool({
      name: 'fire_role',
      description: '解雇一个角色：调用 agentSoftwareRoles.retire() 释放常驻会话与工具限制，写离职期刊，归档员工档案，并可选清理角色目录。只能由人类主会话（或 recruiterTemplates 里的岗位）执行；不能解雇自己，受保护模板会被拒绝。',
      parameters: {
        roleId: {
          type: 'string',
          required: true,
          description: '要解雇的角色 id（list_roster 可查）。',
        },
        reason: {
          type: 'string',
          description: '解雇原因（可选，写入期刊/档案/审计）。',
        },
        purge: {
          type: 'boolean',
          description: 'true 表示归档后删除 roles/<roleId>/ 目录；默认 false（保留收件箱/笔记/任务历史）。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const lines = [
          `✓ 已解雇 ${value.name ?? value.roleId}（${value.roleId}）`,
          `  会话: ${value.session?.id === undefined ? '（无）' : `${value.session.id}（已释放）`}`,
          `  档案: ${value.archive ?? '（未归档）'}`,
          `  目录: ${value.purged === true ? '已清理' : '保留'}`,
        ]
        if (typeof value.reason === 'string' && value.reason !== '') lines.push(`  原因: ${value.reason}`)
        if (typeof value.warning === 'string' && value.warning !== '') lines.push(`  ⚠ ${value.warning}`)
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 60_000,
      async execute(args, exec) {
        return run(fireRole)(args, exec)
      },
    }),
    defineTool({
      name: 'list_roster',
      description: '只读花名册：列出公司角色的 id、名字、岗位、分组、状态、会话、技能、最近唤醒和当前任务。人类主会话和角色会话都可以调用；默认不含已离职角色。',
      parameters: {
        group: {
          type: 'string',
          description: '只看某个分组（不区分大小写，精确匹配 group）。',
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
        limit: {
          type: 'integer',
          description: '最多返回多少条，1–500，默认 200。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const lines = [`花名册 ${value.count} 人（公司共 ${value.total} 条记录）`]
        for (const role of value.roles ?? []) {
          const mark = role.retired === true ? '×' : role.state === 'working' ? '*' : ' '
          const task = role.currentTask?.title === undefined ? '' : `  任务: ${role.currentTask.title}`
          lines.push(`  ${mark} ${role.id}  ${role.name}  ${role.title ?? ''}  [${role.state}]  ${role.group ?? ''}${task}`)
        }
        if ((value.roles ?? []).length === 0) lines.push('  （没有符合条件的角色）')
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(listRoster)(args, exec)
      },
    }),
    defineTool({
      name: 'list_job_templates',
      description: '只读岗位模板库（55 个）：按分组/关键词筛选，返回 id、中英文岗位名、分组和技能；detail=true 时附带职责、性格、默认工具和额外要求。挑好 templateId 后调用 hire_role。',
      parameters: {
        group: {
          type: 'string',
          description: '只看某个分组（不区分大小写，精确匹配 group）。',
        },
        keyword: {
          type: 'string',
          description: '在 id、岗位名、分组、职责和技能里做不区分大小写的包含匹配。',
        },
        detail: {
          type: 'boolean',
          description: '是否返回完整模板字段（默认只返回选择所需字段）。',
        },
        limit: {
          type: 'integer',
          description: '最多返回多少条，1–200，默认 100。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const lines = [`共 ${value.count} 个岗位模板（库内 ${value.total} 个）`]
        for (const template of value.templates ?? []) {
          const skills = Array.isArray(template.skills) && template.skills.length > 0
            ? `  技能: ${template.skills.slice(0, 6).join('、')}`
            : ''
          lines.push(`  ${template.id}  ${template.titleZh ?? template.title}${template.group ? `（${template.group}）` : ''}${skills}`)
        }
        if ((value.templates ?? []).length === 0) lines.push('  （没有匹配的模板）')
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(listJobTemplates)(args, exec)
      },
    }),
    defineTool({
      name: 'admit_employee',
      description: 'HR 直接让一名员工进组（admission）：固定名单里的员工变为 admitted，必要时由 HR 当前会话作 parent 建常驻会话。写 membership 审计。只有 HR（或人类管理员）可调用。',
      parameters: {
        roleId: { type: 'string', required: true, description: '员工 roleId 或模板 id（list_all_employees 可查）。' },
        reason: { type: 'string', description: '原因（写入审计，可选）。' },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        return [{ type: 'text', text: `✓ 已进组：${value.roleId}（${value.name}，${value.group}）\n  会话：${value.sessionId ?? '无'}\n  状态：${value.state}` }]
      }) },
      timeoutMs: 120_000,
      async execute(args, exec) { return run(admitEmployee)(args, exec) },
    }),
    defineTool({
      name: 'remove_employee',
      description: 'HR 把一名员工移出当前大组（membership=out）：停会话/电脑，数据保留；之后可再次 admit。只有 HR（或人类管理员）可调用。',
      parameters: {
        roleId: { type: 'string', required: true, description: '员工 roleId（list_all_employees 可查）。' },
        reason: { type: 'string', description: '原因（写入审计，可选）。' },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        return [{ type: 'text', text: `✓ 已移出：${value.roleId}\n  状态：${value.state}\n  会话：${value.sessionId ?? '已释放'}` }]
      }) },
      timeoutMs: 60_000,
      async execute(args, exec) { return run(removeEmployee)(args, exec) },
    }),
    defineTool({
      name: 'list_all_employees',
      description: '管理层/HR/管理员只读查看全部员工（含未进组、禁用、退休）：roleId、模板、组、membership、状态。普通员工不可调用。',
      parameters: {
        group: { type: 'string', description: '只看某个组（不区分大小写，精确匹配）。' },
        membership: { type: 'string', enum: ['in', 'out'], description: '只看 in 或 out。' },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const lines = [`全部员工 ${value.count}/${value.total}（admitted ${value.counts.admitted} / out ${value.counts.out} / disabled ${value.counts.disabled}）`]
        for (const employee of value.employees ?? []) {
          lines.push(`  ${employee.roleId}  ${employee.name}  ${employee.group}  [${employee.membership}${employee.disabled ? '/disabled' : ''}${employee.retired ? '/retired' : ''}]  ${employee.state}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      execute(args, exec) { return listAllEmployees(args, exec) },
    }),
  ]
}

/**
 * Register the HR tools, skipping `hire_role` when another plugin already owns
 * it (P1 bootstrap) so one tool name never has two registrations.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any }} env plugin environment
 * @returns {{ registered: string[], skipped: string[] }} registration outcome
 */
export function registerHrTools(env) {
  const registry = env.ctx?.tools
  const registered = []
  const skipped = []
  for (const tool of createTools(env)) {
    let existing
    try {
      existing = registry?.get?.(tool.name)
    } catch {
      existing = undefined
    }
    if (existing !== undefined) {
      skipped.push(tool.name)
      env.log?.('info', `工具 ${tool.name} 已由其他插件注册，HR 复用现有实现`)
      continue
    }
    registry.register(tool)
    registered.push(tool.name)
  }
  return { registered, skipped }
}
