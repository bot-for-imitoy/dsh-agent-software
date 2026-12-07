/**
 * tools.js — the six model-facing tools: `note_write`, `note_read`,
 * `note_list`, `note_search`, `note_edit`, `note_delete`.
 *
 * The behaviour lives in `note.js`; this module only declares schemas and
 * renders results. It is the only module that needs a DSH-shipped package
 * (`defineTool`), so unit tests can exercise every handler without DSH.
 *
 * Every `render` is a pure function of `(args, value)`: it never reads the
 * filesystem and never throws, even for a malformed value.
 *
 * @module agent-software-tools-note/tools
 */
import { noteDelete, noteEdit, noteList, noteRead, noteSearch, noteWrite } from './note.js'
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
  const lines = [`✗ ${value?.code ?? 'E_UNKNOWN'}: ${value?.error ?? '未知错误'}`]
  if (Array.isArray(value?.available) && value.available.length > 0) {
    lines.push(`  可用：${value.available.join(', ')}`)
  }
  if (Array.isArray(value?.candidates) && value.candidates.length > 0) {
    lines.push(`  候选：${value.candidates.join(', ')}`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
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
      name: 'note_write',
      description: '写一条 Markdown 笔记到当前角色的笔记目录（roles/<roleId>/notes/<slug>.md）。标题会生成文件名；同名标题自动追加 -2、-3，不会覆盖旧笔记。正文原样保存。',
      parameters: {
        title: {
          type: 'string',
          required: true,
          description: '笔记标题（单行，最多 200 字符）；用于生成文件名。',
        },
        content: {
          type: 'string',
          required: true,
          description: '正文 Markdown，原样保存；默认最多 64 KiB（UTF-8）。',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选标签列表，例如 ["会议", "计划"]。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        return [{
          type: 'text',
          text: `✓ 已写入笔记 ${value.name}\n  标题: ${value.title}\n  路径: ${value.path}\n  创建: ${value.created}\n  更新: ${value.updated}`,
        }]
      } },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return run(noteWrite)(args, exec)
      },
    }),
    defineTool({
      name: 'note_read',
      description: '按文件名或标题读取一条笔记的完整内容（frontmatter + 正文）。name 优先；只给 title 时要求标题唯一，重名会返回 E_AMBIGUOUS 和候选文件名。',
      parameters: {
        name: {
          type: 'string',
          description: '笔记文件名（可省略 .md），例如 "项目计划" 或 "项目计划.md"。',
        },
        title: {
          type: 'string',
          description: '笔记标题（不区分大小写、忽略首尾空白）；name 与 title 至少给一个。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const tags = Array.isArray(value.tags) && value.tags.length > 0 ? value.tags.join(', ') : '（无）'
        return [{
          type: 'text',
          text: `📝 ${value.title}\n  文件: ${value.name}\n  标签: ${tags}\n  创建: ${value.created}\n  更新: ${value.updated}\n  正文: ${value.bytes} 字节\n\n${value.content}`,
        }]
      } },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return run(noteRead)(args, exec)
      },
    }),
    defineTool({
      name: 'note_list',
      description: '列出当前角色的笔记（文件名、标题、标签、更新时间、字节数），按更新时间倒序。空目录返回空列表。',
      parameters: {
        limit: {
          type: 'number',
          description: '最多返回多少条（1–200，默认 50）。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const notes = Array.isArray(value.notes) ? value.notes : []
        const lines = [`共 ${value.count ?? notes.length} 条笔记`]
        for (const note of notes) {
          const tags = Array.isArray(note?.tags) && note.tags.length > 0 ? note.tags.join(', ') : '无标签'
          lines.push(`  - ${note?.name}  ${note?.title}  [${tags}]  ${note?.updated}  ${note?.bytes}B`)
        }
        if (notes.length === 0) lines.push('  （空）')
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return run(noteList)(args, exec)
      },
    }),
    defineTool({
      name: 'note_search',
      description: '在当前角色的笔记里搜索：不区分大小写地匹配标题和正文，返回命中笔记的文件名、标题、单行摘要和命中位置（title/body/both）。',
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '搜索词（不能为空）。',
        },
        limit: {
          type: 'number',
          description: '最多返回多少条（1–50，默认 20）。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        const matches = Array.isArray(value.matches) ? value.matches : []
        const lines = [`找到 ${value.count ?? matches.length} 条`]
        for (const match of matches) {
          lines.push(`  - ${match?.name}  ${match?.title}  (${match?.where})\n    ${match?.snippet}`)
        }
        if (matches.length === 0) lines.push('  （没有匹配）')
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return run(noteSearch)(args, exec)
      },
    }),
    defineTool({
      name: 'note_edit',
      description: '编辑当前角色的一条笔记（按文件名或标题定位）：可改标题、正文、标签；created 保留、updated 刷新；改标题会重命名文件，目标重名则拒绝。',
      parameters: {
        name: { type: 'string', description: '笔记文件名（可省略 .md）。' },
        title: { type: 'string', description: '按当前标题定位；与 name 至少给一个。若同时要改标题，请用 name 定位。' },
        content: { type: 'string', description: '新正文 Markdown（可选）。' },
        tags: { type: 'array', items: { type: 'string' }, description: '新标签列表（可选；整体替换）。' },
        newTitle: { type: 'string', description: '新标题（可选；用于改名，避免与定位用的 title 冲突）。' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        return [{ type: 'text', text: `✓ 已更新笔记 ${value.name}
  标题: ${value.title}
  路径: ${value.path}
  更新: ${value.updated}${value.renamed ? '\n  （已重命名）' : ''}` }]
      } },
      timeoutMs: 30_000,
      async execute(args, exec) {
        const mapped = { ...args }
        if (args?.title !== undefined) { mapped.fromTitle = args.title; delete mapped.title }
        return run(noteEdit)(mapped, exec)
      },
    }),
    defineTool({
      name: 'note_delete',
      description: '软删除当前角色的一条笔记：移入 notes/.trash/，可从列表/读取/搜索中消失，但文件保留；写审计。按文件名或唯一标题定位。',
      parameters: {
        name: { type: 'string', description: '笔记文件名（可省略 .md）。' },
        title: { type: 'string', description: '按唯一标题定位；与 name 至少给一个。' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value?.ok !== true) return errorRender(value)
        return [{ type: 'text', text: `✓ 已删除笔记 ${value.name}（软删除）\n  标题: ${value.title}\n  回收站: ${value.trash}` }]
      } },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return run(noteDelete)(args, exec)
      },
    }),
  ]
}
