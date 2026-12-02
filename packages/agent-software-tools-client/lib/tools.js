/**
 * tools.js — the single model-facing tool, `talk_to_client`.
 *
 * Behaviour lives in `client.js`; this module declares the schema and renders
 * the result. It is the only module that needs a DSH-shipped package.
 *
 * @module agent-software-tools-client/tools
 */
import { talkToClient } from './client.js'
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
  return [{ type: 'text', text: `✗ ${value.code ?? 'E_UNKNOWN'}: ${value.error ?? '未知错误'}` }]
}

/**
 * One short line describing where the message went.
 *
 * @param {any} value successful result
 * @returns {string} delivery summary
 */
function deliveryLine(value) {
  const session = value.session?.delivered === true
    ? `会话已投递${value.session.sessionId ? `（${value.session.sessionId}）` : ''}`
    : `会话未投递（${value.session?.code ?? 'E_NO_SESSION'}）`
  const email = value.email?.sent === true
    ? `邮件已发往 ${value.email.to}`
    : `邮件未发（${value.email?.code ?? 'E_NO_EMAIL'}）`
  return `收件箱已记录；${session}；${email}`
}

/**
 * Create the tool definitions.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any }} env plugin environment
 * @returns {object[]} registry-ready tool definitions
 */
export function createTools(env) {
  return [
    defineTool({
      name: 'talk_to_client',
      description: '向"客户"（真人）汇报或提问：消息写进客户收件箱（client/inbox.jsonl），并尽量同时投递到 DSH 会话、按配置发邮件。**默认 askReply=true**（会出现在公司的"待人类回复"计数里）；纯知会请显式 askReply=false。等待回复超时返回 replied:false，不报错。',
      parameters: {
        message: {
          type: 'string',
          required: true,
          description: '发给客户的正文（纯文本）。',
        },
        askReply: {
          type: 'boolean',
          description: '是否等待/期待客户回复，默认 true（进"待人类回复"）。纯知会设 false。',
        },
        waitReply: {
          type: 'boolean',
          description: '是否阻塞等待客户回复，默认 false（不阻塞，只登记"待回复"）。',
        },
        timeoutMs: {
          type: 'number',
          description: '给定时会阻塞等待回复（毫秒）；夹在 minTimeoutMs–maxTimeoutMs 之间。不给且 waitReply=false 则不等待。',
        },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => {
          if (value.ok !== true) return errorRender(value)
          const lines = [`✓ 已发给客户${value.roleName ? `（${value.roleName}）` : ''}`, `  ${deliveryLine(value)}`]
          if (value.replied === true) {
            lines.push('', '客户回复：', String(value.reply?.message ?? ''))
          } else if (value.replied === false) {
            lines.push('', `客户在 ${Math.round(Number(value.waitedMs ?? 0) / 1000)} 秒内没有回复；消息已在收件箱，可稍后用客户收件箱服务查看。`)
          }
          if (value.warning !== undefined) lines.push(`  注意：${value.warning}`)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      timeoutMs: 660_000,
      async execute(args, exec) {
        return talkToClient(args, { ...env, agent: exec?.agent })
      },
    }),
  ]
}
