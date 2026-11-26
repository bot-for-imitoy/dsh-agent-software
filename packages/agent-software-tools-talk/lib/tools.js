/**
 * tools.js — the three model-facing tools: `talk`, `talk_group`, `list_roles`.
 *
 * The behaviour lives in `talk.js`; this module only declares schemas and
 * renders results. It is the only module that needs a DSH-shipped package
 * (`defineTool`), so unit tests can exercise every handler without DSH.
 *
 * @module agent-software-tools-talk/tools
 */
import { listRoles, talk, talkGroup } from './talk.js'
import { loadShipped } from './shipped.js'

const toolsModule = await loadShipped('@deepseek-ai/dsh-tools')

/** @type {typeof import('@deepseek-ai/dsh-tools').defineTool} */
export const defineTool = toolsModule.defineTool

/**
 * Render one failure result.
 *
 * @param {any} value failure value
 * @returns {{ type: 'text', text: string }[]} model-facing blocks
 */
function errorRender(value) {
  const lines = [`✗ ${value.code ?? 'E_UNKNOWN'}: ${value.error ?? '未知错误'}`]
  if (Array.isArray(value.available) && value.available.length > 0) {
    lines.push(`  可用：${value.available.join(', ')}`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Create the tool definitions.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any, state: any }} env plugin environment
 * @returns {object[]} registry-ready tool definitions
 */
export function createTools(env) {
  const run = handler => async (args, exec) => handler(args, { ...env, agent: exec?.agent })

  return [
    defineTool({
      name: 'talk',
      description: '给公司里的另一位角色投递一条消息：写入对方收件箱（roles/<roleId>/inbox.jsonl）并唤醒对方。同一发送者短时间内重复发送同样内容会被去重。立即返回，不等对方处理。',
      parameters: {
        to: {
          type: 'string',
          required: true,
          description: '收件角色：角色 id（roleId）或角色名。用 list_roles 查。',
        },
        message: {
          type: 'string',
          required: true,
          description: '消息正文（纯文本）。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        if (value.duplicate === true) {
          return [{ type: 'text', text: `↷ 已去重：同样的内容刚发给 ${value.to}（${value.toName ?? value.to}），本次未重复投递。` }]
        }
        const lines = [
          `✓ 已投递 ${value.to}（${value.toName ?? value.to}）`,
          `  id: ${value.id}`,
          `  时间: ${value.at}`,
        ]
        if (value.woken !== true) {
          lines.push(`  ⚠ 已落盘但唤醒失败：${value.wakeError?.code ?? 'E_WAKE'} ${value.wakeError?.error ?? ''}`.trimEnd())
        }
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return run(talk)(args, exec)
      },
    }),
    defineTool({
      name: 'talk_group',
      description: '给一个预定义群组群发消息：逐个写入成员收件箱并唤醒。群组定义在数据根目录的 groups.json（或插件配置 defaultGroups）。自己不会收到这条消息。',
      parameters: {
        group: {
          type: 'string',
          required: true,
          description: '群组名；用不到时先看 talk_group 返回的 available 列表。',
        },
        message: {
          type: 'string',
          required: true,
          description: '消息正文（纯文本）。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        const lines = [`✓ 群组 ${value.group} 已投递 ${value.delivered.length} 人`]
        if (value.delivered.length > 0) lines.push(`  已投递：${value.delivered.join(', ')}`)
        if (value.duplicates.length > 0) lines.push(`  去重：${value.duplicates.join(', ')}`)
        if (value.missing.length > 0) lines.push(`  不存在/已离职：${value.missing.join(', ')}`)
        for (const failure of value.wakeErrors ?? []) {
          lines.push(`  ⚠ ${failure.roleId} 已落盘但唤醒失败：${failure.code} ${failure.error}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 60_000,
      async execute(args, exec) {
        return run(talkGroup)(args, exec)
      },
    }),
    defineTool({
      name: 'list_roles',
      description: '列出公司里的角色：id、名字、岗位、状态。想知道该跟谁说话时先调用它。',
      parameters: {},
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        const lines = [`共 ${value.count} 个角色（我：${value.me}）`]
        for (const role of value.roles) {
          const mark = role.id === value.me ? '*' : ' '
          lines.push(`  ${mark} ${role.id}  ${role.name}  ${role.title}  [${role.state}]`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(listRoles)(args, exec)
      },
    }),
  ]
}
