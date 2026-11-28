/**
 * tools.js — the six model-facing skill tools: `skill_write`, `skill_read`,
 * `skill_list`, `skill_search`, `skill_attach`, and `skill_detach`.
 *
 * The behaviour lives in `skill.js`; this module only declares schemas and
 * renders results. It is the only module that needs a DSH-shipped package
 * (`defineTool`), so unit tests can exercise every handler without DSH.
 *
 * @module agent-software-tools-skill/tools
 */
import { skillAttach, skillDetach, skillList, skillRead, skillSearch, skillWrite } from './skill.js'
import { loadShipped } from './shipped.js'

const toolsModule = await loadShipped('@deepseek-ai/dsh-tools')

/** @type {typeof import('@deepseek-ai/dsh-tools').defineTool} */
export const defineTool = toolsModule.defineTool

/** Tool names owned by this package. */
export const TOOL_NAMES = Object.freeze([
  'skill_write', 'skill_read', 'skill_list', 'skill_search', 'skill_attach', 'skill_detach',
])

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
 * @param {{ ctx: any, getConfig: () => any, log: any, now?: () => Date }} env plugin environment
 * @returns {object[]} registry-ready tool definitions
 */
export function createTools(env) {
  const run = handler => async (args, exec) => handler(args, { ...env, agent: exec?.agent })

  return [
    defineTool({
      name: 'skill_write',
      description: '写一条公司技能（SKILL.md，存到 <数据目录>/skills/<id>/SKILL.md）：说明它做什么、什么时候用、具体步骤。id 可省略（由 name 生成）；已存在时默认拒绝，传 overwrite: true 才覆盖。所有路径限制在数据目录内。',
      parameters: {
        name: {
          type: 'string',
          required: true,
          description: '技能名（单行，最多 200 字符），例如 "发布检查"。',
        },
        description: {
          type: 'string',
          required: true,
          description: '一句话用途（单行，最多 500 字符），给其他角色判断何时使用。',
        },
        content: {
          type: 'string',
          required: true,
          description: 'SKILL.md 正文（Markdown）：适用场景、步骤、检查项、示例。默认上限 64 KiB。',
        },
        id: {
          type: 'string',
          description: '技能 id（小写字母/数字开头，只含 a-z 0-9 . _ -，最长 64）；省略时由 name 生成。',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选标签，例如 ["release", "checklist"]。',
        },
        overwrite: {
          type: 'boolean',
          description: 'true 表示覆盖已存在的同名技能；默认 false 返回 E_SKILL_EXISTS。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        return [{
          type: 'text',
          text: `✓ 已${value.replaced === true ? '更新' : '创建'}技能 ${value.id}\n  名称: ${value.name}\n  说明: ${value.description}\n  标签: ${(value.tags ?? []).join(', ') || '（无）'}\n  路径: ${value.path}\n  正文: ${value.bytes} 字节`,
        }]
      }) },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return run(skillWrite)(args, exec)
      },
    }),
    defineTool({
      name: 'skill_read',
      description: '读取一条技能的完整 SKILL.md（名称、说明、标签、正文）。做完 skill_list/skill_search 后用它看具体步骤。',
      parameters: {
        id: {
          type: 'string',
          required: true,
          description: '技能 id（skill_list 返回的 id）。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const tags = (value.tags ?? []).join(', ') || '（无）'
        return [{
          type: 'text',
          text: `📚 ${value.name}（${value.id}）\n  说明: ${value.description}\n  标签: ${tags}\n  创建: ${value.created}\n  更新: ${value.updated}\n  正文: ${value.bytes} 字节\n\n${value.content}`,
        }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(skillRead)(args, exec)
      },
    }),
    defineTool({
      name: 'skill_list',
      description: '列出公司技能库（id、名称、说明、标签、更新时间、是否已挂给当前角色），可按标签/前缀过滤；attachedOnly=true 只看自己已挂的技能。',
      parameters: {
        tag: {
          type: 'string',
          description: '只保留含该标签的技能（不区分大小写）。',
        },
        prefix: {
          type: 'string',
          description: '只保留 id 以该前缀开头的技能。',
        },
        attachedOnly: {
          type: 'boolean',
          description: '只列当前角色已挂的技能（需要角色身份）。',
        },
        limit: {
          type: 'integer',
          description: '最多返回多少条，1–500，默认 100。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const skills = Array.isArray(value.skills) ? value.skills : []
        const lines = [`技能库：${value.count} 条（共 ${value.total} 条）`]
        for (const skill of skills) {
          const mark = skill.attached === true ? '*' : ' '
          lines.push(`  ${mark} ${skill.id}  ${skill.name}  [${(skill.tags ?? []).join(', ')}]  ${skill.updated}`)
          if (typeof skill.description === 'string' && skill.description !== '') lines.push(`      ${skill.description}`)
        }
        if (skills.length === 0) lines.push('  （没有符合条件的技能）')
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(skillList)(args, exec)
      },
    }),
    defineTool({
      name: 'skill_search',
      description: '在公司技能库里搜索：不区分大小写地匹配名称、说明、标签和正文，返回命中位置（name/description/tags/content）和摘要。',
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '搜索词（不能为空）。',
        },
        limit: {
          type: 'integer',
          description: '最多返回多少条，1–100，默认 20。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const matches = Array.isArray(value.matches) ? value.matches : []
        const lines = [`找到 ${value.count} 条技能（共 ${value.total} 条命中）`]
        for (const match of matches) {
          lines.push(`  ${match.id}  ${match.name}  (${match.where})\n    ${match.snippet}`)
        }
        if (matches.length === 0) lines.push('  （没有匹配）')
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(skillSearch)(args, exec)
      },
    }),
    defineTool({
      name: 'skill_attach',
      description: '把一条技能挂到角色的 profile.skills 上（默认挂给当前角色）。人类主会话可指定 roleId；角色只能改自己（且需 allowSelfAttach=true）或是配置里的管理者。技能正文仍通过 skill_read 读取。',
      parameters: {
        skillId: {
          type: 'string',
          required: true,
          description: '技能 id（skill_list 返回的 id）。',
        },
        roleId: {
          type: 'string',
          description: '目标角色 id；人类主会话必填，角色省略时默认自己。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        return [{
          type: 'text',
          text: `${value.changed === true ? '✓ 已挂载' : '↷ 已存在'}：技能 ${value.skillId}（${value.name ?? ''}）→ 角色 ${value.roleId}\n  角色技能: ${(value.skills ?? []).join(', ') || '（空）'}`,
        }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(skillAttach)(args, exec)
      },
    }),
    defineTool({
      name: 'skill_detach',
      description: '从角色的 profile.skills 里摘掉一条技能（默认当前角色）。权限规则同 skill_attach。',
      parameters: {
        skillId: {
          type: 'string',
          required: true,
          description: '技能 id。',
        },
        roleId: {
          type: 'string',
          description: '目标角色 id；人类主会话必填，角色省略时默认自己。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        return [{
          type: 'text',
          text: `${value.changed === true ? '✓ 已摘除' : '↷ 本来就没有'}：技能 ${value.skillId} ↔ 角色 ${value.roleId}\n  角色技能: ${(value.skills ?? []).join(', ') || '（空）'}`,
        }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(skillDetach)(args, exec)
      },
    }),
  ]
}

/**
 * Register the six tools.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any }} env plugin environment
 * @returns {{ registered: string[] }} outcome
 */
export function registerSkillTools(env) {
  const registered = []
  for (const tool of createTools(env)) {
    env.ctx.tools.register(tool)
    registered.push(tool.name)
  }
  return { registered }
}
