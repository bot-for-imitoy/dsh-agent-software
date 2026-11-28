/**
 * tools.js — the four model-facing mailbox tools: `send_email`, `list_email`,
 * `read_email`, and `fetch_email`.
 *
 * The behaviour lives in `mail.js`; this module only declares schemas and
 * renders results. It is the only module that needs a DSH-shipped package
 * (`defineTool`), so unit tests can exercise every handler without DSH.
 *
 * @module agent-software-tools-email/tools
 */
import { fetchEmail, listEmail, readEmail, sendEmail } from './mail.js'
import { loadShipped } from './shipped.js'

const toolsModule = await loadShipped('@deepseek-ai/dsh-tools')

/** @type {typeof import('@deepseek-ai/dsh-tools').defineTool} */
export const defineTool = toolsModule.defineTool

/** Tool names owned by this package. */
export const TOOL_NAMES = Object.freeze(['send_email', 'list_email', 'read_email', 'fetch_email'])

/**
 * Render one failure result.
 *
 * @param {any} value failure value
 * @returns {{ type: 'text', text: string }[]} model-facing blocks
 */
function errorRender(value) {
  const lines = [`✗ ${value?.code ?? 'E_UNKNOWN'}: ${value?.error ?? '未知错误'}`]
  if (typeof value?.notice === 'string' && value.notice !== '') lines.push(`  ${value.notice}`)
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
 * Render one send result.
 *
 * @param {any} value result
 * @returns {{ type: 'text', text: string }[]} blocks
 */
function renderSend(value) {
  if (value?.ok !== true) return errorRender(value)
  const local = value.local ?? {}
  const delivered = Array.isArray(local.delivered) ? local.delivered : []
  const lines = [
    `✓ 邮件已保存 ${value.id}`,
    `  发件: ${value.from?.address ?? ''}`,
    `  收件: ${(value.to ?? []).join(', ')}${(value.cc ?? []).length > 0 ? `（抄送 ${value.cc.join(', ')}）` : ''}`,
    `  主题: ${value.subject}`,
    `  本地投递: ${delivered.length} 个邮箱${delivered.length > 0 ? `（${delivered.map(item => item.address).join(', ')}）` : ''}`,
    `  外部发送: ${value.remote?.mode === 'smtp' ? (value.remote.sent === true ? 'SMTP 已发送' : `SMTP 失败（${value.remote.code}）`) : '本地模式（未配置 SMTP）'}`,
  ]
  if (typeof value.notice === 'string' && value.notice !== '') lines.push(`  ⚠ ${value.notice}`)
  if (typeof value.warning === 'string' && value.warning !== '') lines.push(`  ⚠ ${value.warning}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Create the tool definitions.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any, sendSmtp?: Function, fetchImap?: Function }} env plugin environment
 * @returns {object[]} registry-ready tool definitions
 */
export function createTools(env) {
  const run = handler => async (args, exec) => handler(args, { ...env, agent: exec?.agent })

  return [
    defineTool({
      name: 'send_email',
      description: '以当前公司角色身份发一封邮件：先写入公司本地 outbox 和内部收件人邮箱，再按配置尝试 SMTP 外发。收件人可写角色 id、角色名或完整邮箱（逗号分隔多个）。没有配置 SMTP 时外部邮件只保存在本地并明确提示。',
      parameters: {
        to: {
          type: 'string',
          required: true,
          description: '收件人：角色 id、角色名或邮箱地址；多个用逗号分隔，例如 "ada, boss@example.com"。',
        },
        cc: {
          type: 'string',
          description: '抄送，格式同 to（可选）。',
        },
        subject: {
          type: 'string',
          required: true,
          description: '主题（单行，最多 200 字符）。',
        },
        body: {
          type: 'string',
          required: true,
          description: '正文（纯文本，保留换行；默认上限 20000 字符）。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender(renderSend) },
      timeoutMs: 60_000,
      async execute(args, exec) {
        return run(sendEmail)(args, exec)
      },
    }),
    defineTool({
      name: 'list_email',
      description: '列出当前角色的邮箱：box=inbox（默认）看收到的邮件摘要，box=outbox 看自己发出的邮件；inbox 默认全部，unreadOnly=true 只看未读。',
      parameters: {
        box: {
          type: 'string',
          enum: ['inbox', 'outbox'],
          description: 'inbox（默认）或 outbox。',
        },
        unreadOnly: {
          type: 'boolean',
          description: '只看未读（仅 inbox 有意义）。',
        },
        limit: {
          type: 'integer',
          description: '最多返回多少条，1–200，默认 20。',
        },
        since: {
          type: 'string',
          description: '只保留该 ISO 时间之后（含）的邮件。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const items = Array.isArray(value.items) ? value.items : []
        const lines = [`${value.box === 'outbox' ? '发件箱' : '收件箱'} ${value.address}：${items.length} 封（共 ${value.total ?? items.length}，未读 ${value.unread ?? 0}）`]
        for (const item of items) {
          const who = value.box === 'outbox' ? `→ ${(item.to ?? []).join(', ')}` : `← ${item.from?.name || item.from?.address || ''}`
          const mark = item.read === false ? '●' : ' '
          lines.push(`  ${mark} ${item.id}  ${item.at ?? ''}  ${who}  ${item.subject ?? ''}`)
          if (typeof item.preview === 'string' && item.preview !== '') lines.push(`      ${item.preview}`)
        }
        if (items.length === 0) lines.push('  （没有邮件）')
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(listEmail)(args, exec)
      },
    }),
    defineTool({
      name: 'read_email',
      description: '按 id 读取当前角色邮箱里的一封邮件全文；读 inbox 的邮件会标记为已读。',
      parameters: {
        id: {
          type: 'string',
          required: true,
          description: '邮件 id（list_email 返回的 id）。',
        },
        box: {
          type: 'string',
          enum: ['inbox', 'outbox'],
          description: 'inbox（默认）或 outbox。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const mail = value.mail ?? {}
        const lines = [
          `✉ ${mail.subject ?? ''}`,
          `  发件: ${mail.from?.name ? `${mail.from.name} <${mail.from.address}>` : mail.from?.address ?? ''}`,
          `  收件: ${mail.to ?? ''}`,
          `  时间: ${mail.at ?? ''}`,
          `  状态: ${mail.read === true ? '已读' : '未读'}${mail.status === undefined ? '' : ` / ${mail.status}`}`,
          '',
          String(mail.body ?? ''),
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(readEmail)(args, exec)
      },
    }),
    defineTool({
      name: 'fetch_email',
      description: '从配置的 IMAP 邮箱同步未读邮件到当前角色的公司邮箱。未配置 IMAP 时返回本地模式提示（不报错）；配置了但连接/认证失败会返回错误码，本地邮箱不受影响。',
      parameters: {
        limit: {
          type: 'integer',
          description: '本次最多同步多少封，1–100，默认取配置 imapMaxMessages（20）。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        if (value.mode !== 'imap') {
          return [{ type: 'text', text: `本地模式：${value.notice ?? '未配置 IMAP，只使用本地邮箱。'}` }]
        }
        const messages = Array.isArray(value.messages) ? value.messages : []
        const lines = [
          `✓ IMAP ${value.mailbox} 同步：拉取 ${value.fetched ?? 0} 封，导入 ${value.imported ?? 0} 封，重复 ${value.duplicates ?? 0} 封`,
          `  说明: ${value.markedSeen === true ? '已在服务器标记为已读' : '未改动服务器已读状态'}`,
        ]
        for (const message of messages) {
          lines.push(`  ${message.id}  ${message.from?.address ?? ''}  ${message.subject ?? ''}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 120_000,
      async execute(args, exec) {
        return run(fetchEmail)(args, exec)
      },
    }),
  ]
}

/**
 * Register the four tools in the order above.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any, sendSmtp?: Function, fetchImap?: Function }} env plugin environment
 * @returns {{ registered: string[] }} registration outcome
 */
export function registerEmailTools(env) {
  const registered = []
  for (const tool of createTools(env)) {
    env.ctx.tools.register(tool)
    registered.push(tool.name)
  }
  return { registered }
}
