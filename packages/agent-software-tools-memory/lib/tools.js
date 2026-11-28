/**
 * tools.js — the five model-facing memory tools: `remember`, `recall`,
 * `memory_list`, `memory_export`, `forget`.
 *
 * The behaviour lives in `memory.js`; this module only declares schemas and
 * renders results. It is the only module that needs a DSH-shipped package
 * (`defineTool`), so unit tests can exercise every handler without DSH.
 *
 * @module agent-software-tools-memory/tools
 */
import { forget, memoryExport, memoryList, recall, remember } from './memory.js'
import { loadShipped } from './shipped.js'

const toolsModule = await loadShipped('@deepseek-ai/dsh-tools')

/** @type {typeof import('@deepseek-ai/dsh-tools').defineTool} */
export const defineTool = toolsModule.defineTool

/** Tool names owned by this package. */
export const TOOL_NAMES = Object.freeze(['remember', 'recall', 'memory_list', 'memory_export', 'forget'])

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
 * Keep a rendered export preview bounded.
 *
 * @param {string} content export text
 * @param {number} [max] maximum characters
 * @returns {string} preview
 */
function preview(content, max = 4000) {
  const text = typeof content === 'string' ? content : ''
  return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断，完整内容见文件）`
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
      name: 'remember',
      description: '把一条长期记忆写进当前角色的 memory.jsonl（追加写、不覆盖旧记忆）：结论、决定、踩过的坑、客户偏好等。自动提取关键词建倒排索引，可选标签/关键词/重要度。相同正文在去重窗口内不会重复写入。',
      parameters: {
        text: {
          type: 'string',
          required: true,
          description: '要记住的内容（纯文本，默认上限 4000 字符）。写结论和关键依据，不要贴大段原文。',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选标签，例如 ["客户", "部署"]；recall 可按标签过滤。',
        },
        keys: {
          type: 'array',
          items: { type: 'string' },
          description: '可选显式关键词；系统也会从 text 里自动提取。',
        },
        importance: {
          type: 'integer',
          description: '重要度 1–5（默认 3）；检索评分会略微加权。',
        },
        source: {
          type: 'string',
          description: '来源备注（可选），例如任务 id、会议日期。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        if (value.duplicate === true) {
          return [{ type: 'text', text: `↷ 已存在同样的记忆 ${value.id}（去重窗口内未重复写入）；当前共 ${value.count} 条` }]
        }
        return [{
          type: 'text',
          text: `✓ 已记住 ${value.id}\n  关键词: ${(value.keys ?? []).slice(0, 12).join(', ') || '（无）'}\n  标签: ${(value.tags ?? []).join(', ') || '（无）'}\n  重要度: ${value.importance}\n  当前共 ${value.count} 条`,
        }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(remember)(args, exec)
      },
    }),
    defineTool({
      name: 'recall',
      description: '按关键词检索当前角色的长期记忆（倒排索引；中文按二字词匹配）。mode=or（默认）命中任一关键词，and 要求全部命中；可按标签过滤。返回摘要、标签、重要度和评分。',
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '检索词，例如 "部署 回滚" 或 "客户偏好"；中文至少 1 个字，英文至少 2 个字符。',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '只保留含这些标签之一的记忆（可选）。',
        },
        mode: {
          type: 'string',
          enum: ['or', 'and'],
          description: 'or（默认）或 and。',
        },
        limit: {
          type: 'integer',
          description: '最多返回多少条，1–50，默认 10。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const results = Array.isArray(value.results) ? value.results : []
        const lines = [`检索「${value.query}」（${value.mode}）：${value.count} 条 / 共 ${value.total} 条命中`]
        for (const item of results) {
          lines.push(`  ${item.id}  ${item.at}  ★${item.importance}  [${(item.tags ?? []).join(', ')}]  分数 ${item.score}`)
          lines.push(`    ${item.snippet}`)
        }
        if (results.length === 0) lines.push('  （没有匹配的记忆）')
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(recall)(args, exec)
      },
    }),
    defineTool({
      name: 'memory_list',
      description: '按时间倒序列出当前角色的长期记忆（最近优先），可按标签和起始时间过滤。',
      parameters: {
        tag: {
          type: 'string',
          description: '只保留含该标签的记忆。',
        },
        since: {
          type: 'string',
          description: '只保留该 ISO 时间之后（含）写入的记忆。',
        },
        limit: {
          type: 'integer',
          description: '最多返回多少条，1–200，默认 20。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const items = Array.isArray(value.items) ? value.items : []
        const lines = [`记忆 ${value.count} 条（共 ${value.total} 条）`]
        for (const item of items) {
          lines.push(`  ${item.id}  ${item.at}  ★${item.importance}  [${(item.tags ?? []).join(', ')}]`)
          lines.push(`    ${String(item.text ?? '').replace(/\s+/g, ' ').slice(0, 200)}`)
        }
        if (items.length === 0) lines.push('  （还没有记忆）')
        return [{ type: 'text', text: lines.join('\n') }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(memoryList)(args, exec)
      },
    }),
    defineTool({
      name: 'memory_export',
      description: '把当前角色的长期记忆导出到数据目录内的文件（默认 exports/memory/<roleId>-<时间>.json），支持 json / jsonl / markdown。返回路径、条数、字节数和内容（截断预览）。',
      parameters: {
        format: {
          type: 'string',
          enum: ['json', 'jsonl', 'markdown'],
          description: '导出格式，默认 json。',
        },
        destPath: {
          type: 'string',
          description: '数据目录内的相对路径（例如 exports/memory/ada.md）；省略时自动命名。不能是绝对路径或包含 ..。',
        },
        limit: {
          type: 'integer',
          description: '最多导出多少条（默认取配置 maxExportEntries=5000）。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        return [{
          type: 'text',
          text: `✓ 已导出 ${value.entries} 条记忆（${value.format}，${value.bytes} 字节）\n  路径: ${value.path}\n\n${preview(value.content)}`,
        }]
      }) },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return run(memoryExport)(args, exec)
      },
    }),
    defineTool({
      name: 'forget',
      description: '删除当前角色的一条长期记忆（按 id）。会用原子重写整个 memory.jsonl，不会留下半截文件。',
      parameters: {
        id: {
          type: 'string',
          required: true,
          description: '记忆 id（recall / memory_list 返回的 id）。',
        },
      },
      output: { schema: { type: 'json' }, render: safeRender((_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        return [{ type: 'text', text: `✓ 已删除记忆 ${value.id}；剩余 ${value.count} 条` }]
      }) },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(forget)(args, exec)
      },
    }),
  ]
}

/**
 * Register the five tools.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any }} env plugin environment
 * @returns {{ registered: string[] }} outcome
 */
export function registerMemoryTools(env) {
  const registered = []
  for (const tool of createTools(env)) {
    env.ctx.tools.register(tool)
    registered.push(tool.name)
  }
  return { registered }
}
