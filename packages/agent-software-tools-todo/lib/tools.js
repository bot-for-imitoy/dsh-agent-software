/**
 * tools.js — the four model-facing tools: `todo_add`, `todo_list`,
 * `todo_update`, `todo_delete`.
 *
 * The behaviour lives in `todo.js`; this module only declares schemas and
 * renders results. It is the only module that needs a DSH-shipped package
 * (`defineTool`), so unit tests can exercise every handler without DSH.
 *
 * Every renderer is a pure function that never throws: a malformed value falls
 * back to a generic text block instead of failing the tool call twice.
 *
 * @module agent-software-tools-todo/tools
 */
import { todoAdd, todoDelete, todoList, todoUpdate } from './todo.js'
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
  try {
    return [{ type: 'text', text: `✗ ${value?.code ?? 'E_UNKNOWN'}: ${value?.error ?? '未知错误'}` }]
  } catch {
    return [{ type: 'text', text: '✗ E_UNKNOWN: 工具返回了无法渲染的错误' }]
  }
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
 * Render a due date, or a dash when absent.
 *
 * @param {unknown} dueAt due timestamp
 * @returns {string} display text
 */
function dueText(dueAt) {
  return typeof dueAt === 'string' && dueAt !== '' ? dueAt : '—'
}

/**
 * Render one todo line for `todo_list`.
 *
 * @param {any} item todo item
 * @returns {string} display line
 */
function itemLine(item) {
  const mark = item?.done === true ? 'x' : ' '
  const title = typeof item?.title === 'string' && item.title !== '' ? item.title : '(无标题)'
  const tags = Array.isArray(item?.tags) && item.tags.length > 0 ? `  #${item.tags.join(' #')}` : ''
  return `  [${mark}] ${title}  截止 ${dueText(item?.dueAt)}${tags}  (${item?.id ?? '?'})`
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
      name: 'todo_add',
      description: '给自己（当前公司角色）新增一条待办，可选截止时间和提前提醒。待办按角色隔离，存放在 roles/<roleId>/todos.json。有 dueAt 且 companyClock 可用时会注册提醒，到点写入收件箱并唤醒自己。',
      parameters: {
        title: {
          type: 'string',
          required: true,
          description: '待办标题（纯文本，不能为空）。',
        },
        body: {
          type: 'string',
          description: '详细说明（纯文本，可选）。',
        },
        dueAt: {
          type: 'string',
          description: '截止时间，ISO 8601，例如 2026-03-02T10:00:00.000Z（可选）。',
        },
        remindMinutes: {
          type: 'number',
          description: '提前多少分钟提醒，0–10080 的整数；默认取插件配置 defaultRemindMinutes（15）。',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '标签列表（可选），会自动去空白、去重。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const item = value.item ?? {}
        const lines = [`✓ 已添加待办 ${value.id ?? item.id ?? ''}`]
        lines.push(`  标题: ${item.title ?? ''}`)
        lines.push(`  截止: ${dueText(item.dueAt)}`)
        if (Array.isArray(item.tags) && item.tags.length > 0) lines.push(`  标签: ${item.tags.join(', ')}`)
        if (item.reminder?.at !== null && item.reminder?.at !== undefined) {
          const degraded = item.reminder.registered === false ? `（未注册${item.reminder.code ? `：${item.reminder.code}` : ''}）` : ''
          lines.push(`  提醒: ${item.reminder.at}${degraded}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(todoAdd)(args, exec)
      },
    }),
    defineTool({
      name: 'todo_list',
      description: '列出自己的待办，可按状态和截止时间过滤。默认只列未完成（status=open），按截止时间升序、无截止时间的排在最后。同时返回未完成/已完成/逾期数量。',
      parameters: {
        status: {
          type: 'string',
          enum: ['open', 'done', 'all'],
          description: 'open（默认）/ done / all。',
        },
        dueBefore: {
          type: 'string',
          description: '只保留在这个 ISO 时间之前（含）到期的待办；无截止时间的待办会被过滤掉。',
        },
        limit: {
          type: 'integer',
          description: '最多返回多少条，1–200，默认 50。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const items = Array.isArray(value.items) ? value.items : []
        const counts = value.counts ?? {}
        const lines = [`待办 ${items.length} 条（未完成 ${counts.open ?? 0}，已完成 ${counts.done ?? 0}，逾期 ${counts.overdue ?? 0}）`]
        if (items.length === 0) lines.push('  （没有符合条件的待办）')
        for (const item of items) lines.push(itemLine(item))
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(todoList)(args, exec)
      },
    }),
    defineTool({
      name: 'todo_update',
      description: '修改自己的一条待办：标题、说明、截止时间、提前提醒、完成状态或标签。改截止时间/提醒/完成状态会重排（或取消）提醒。dueAt 传空字符串表示清除截止时间。',
      parameters: {
        id: {
          type: 'string',
          required: true,
          description: '待办 id（todo_add/todo_list 返回的 id）。',
        },
        title: {
          type: 'string',
          description: '新标题（不能为空）。',
        },
        body: {
          type: 'string',
          description: '新说明。',
        },
        dueAt: {
          type: 'string',
          description: '新截止时间（ISO 8601）；传空字符串清除截止时间。',
        },
        remindMinutes: {
          type: 'number',
          description: '新的提前提醒分钟数，0–10080 的整数。',
        },
        done: {
          type: 'boolean',
          description: 'true 表示完成（取消提醒），false 表示重新打开。',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '新标签列表（整体替换）。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const item = value.item ?? {}
        const mark = item.done === true ? '已完成' : '未完成'
        const lines = [`✓ 已更新待办 ${item.id ?? ''}（${mark}）`]
        lines.push(`  标题: ${item.title ?? ''}`)
        lines.push(`  截止: ${dueText(item.dueAt)}`)
        if (Array.isArray(item.tags) && item.tags.length > 0) lines.push(`  标签: ${item.tags.join(', ')}`)
        if (item.reminder?.at !== null && item.reminder?.at !== undefined) {
          const degraded = item.reminder.registered === false ? `（未注册${item.reminder.code ? `：${item.reminder.code}` : ''}）` : ''
          lines.push(`  提醒: ${item.reminder.at}${degraded}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(todoUpdate)(args, exec)
      },
    }),
    defineTool({
      name: 'todo_delete',
      description: '删除自己的一条待办，并取消它已注册的提醒。',
      parameters: {
        id: {
          type: 'string',
          required: true,
          description: '待办 id（todo_add/todo_list 返回的 id）。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        return [{ type: 'text', text: `✓ 已删除待办 ${value.id ?? ''}` }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(todoDelete)(args, exec)
      },
    }),
  ]
}
