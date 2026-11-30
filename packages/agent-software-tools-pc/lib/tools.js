/**
 * tools.js — DSH tool definitions for `pc_exec`, `pc_status`, `pc_start`,
 * `pc_stop`, `pc_logs` and `pc_destroy`.
 *
 * Only this module imports a DSH-shipped package (`defineTool`); the behaviour
 * and policy live in `pc.js`/`policy.js`, so unit tests do not need a Host.
 *
 * @module agent-software-tools-pc/tools
 */
import { createHandlers, TOOL_NAMES } from './pc.js'
import { loadShipped } from './shipped.js'

const toolsModule = await loadShipped('@deepseek-ai/dsh-tools')

/** @type {typeof import('@deepseek-ai/dsh-tools').defineTool} */
export const defineTool = toolsModule.defineTool

/**
 * Render one failure.
 *
 * @param {any} value failure value
 * @returns {{ type: 'text', text: string }[]} blocks
 */
function errorRender(value) {
  const lines = [`✗ ${value.code ?? 'E_PC'}: ${value.error ?? '未知错误'}`]
  if (value.roleId !== undefined) lines.push(`  角色：${value.roleId}`)
  if (Array.isArray(value.policy?.danger) && value.policy.danger.length > 0) lines.push(`  危险原因：${value.policy.danger.join('；')}`)
  if (Array.isArray(value.policy?.hardDeny) && value.policy.hardDeny.length > 0) lines.push(`  拒绝项：${value.policy.hardDeny.join('、')}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Append one stream section.
 *
 * @param {string[]} lines output lines
 * @param {string} label section label
 * @param {string} text stream text
 * @returns {void}
 */
function stream(lines, label, text) {
  if (typeof text !== 'string' || text === '') return
  lines.push(`  ${label}:`)
  for (const line of text.replace(/\n$/, '').split('\n')) lines.push(`    ${line}`)
}

/**
 * Create all tool definitions.
 *
 * @param {{ ctx: any, getConfig: () => any, log?: Function, now?: Function }} env plugin environment
 * @returns {object[]} definitions
 */
export function createTools(env) {
  const handlers = createHandlers(env)
  const run = (name, handler) => async (args, exec) => handler(args, { agent: exec?.agent })

  const definitions = [
    defineTool({
      name: 'pc_exec',
      description: '在调用角色的电脑里执行一条 shell 命令。角色身份来自会话，不接受 roleId 参数；工作目录是角色自己的电脑目录。命令先过插件自己的 denylist/allowlist 与危险命令策略（默认拒绝危险命令，可配置为需要 confirm），再交给 computerManager 执行；超时与输出上限由配置控制。退出码非 0 仍返回 ok:true，请检查 code/stderr。',
      parameters: {
        command: {
          type: 'string',
          required: true,
          description: '要执行的 shell 命令（非空，长度受 maxCommandChars 限制）。',
        },
        timeoutMs: {
          type: 'number',
          description: '本次执行的超时（毫秒）；默认 defaultTimeoutMs，上限 maxTimeoutMs。',
        },
        confirm: {
          type: 'boolean',
          description: 'dangerPolicy=confirm 时，核对危险原因后设为 true 才会执行；默认 false。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        const lines = [
          `✓ ${value.backend ?? 'computer'} 退出码 ${value.code}（${value.durationMs}ms）`,
          `  角色：${value.roleId}`,
        ]
        stream(lines, 'stdout', value.stdout)
        stream(lines, 'stderr', value.stderr)
        if (value.timedOut === true) lines.push('  已超时终止。')
        if (value.truncated === true) lines.push('  输出已按上限截断。')
        if (value.warning !== undefined) lines.push(`  警告：${value.warning}`)
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 660_000,
      async execute(args, exec) {
        return run('pc_exec', handlers.pcExec)(args, exec)
      },
    }),
    defineTool({
      name: 'pc_status',
      description: '查看调用角色电脑的后端、是否就绪、详情，以及已注册后端的可用性。要求角色身份；没有 computerManager 时返回 E_NO_COMPUTER。',
      parameters: {},
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        const lines = [
          `✓ ${value.ready ? '就绪' : '未就绪'}：${value.backend || '（未知后端）'}`,
          `  角色：${value.roleId}`,
          `  详情：${value.detail || '（无）'}`,
        ]
        if (Array.isArray(value.backends) && value.backends.length > 0) {
          lines.push('  后端：')
          for (const backend of value.backends) lines.push(`    ${backend.id}  ${backend.available ? '可用' : '不可用'}  ${backend.detail}`)
        }
        const policy = value.policy ?? {}
        lines.push(`  策略：${policy.dangerPolicy}；allowlist ${policy.allowlist?.length ?? 0} 条；denylist ${policy.denylist?.length ?? 0} 条`)
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return run('pc_status', handlers.pcStatus)(args, exec)
      },
    }),
    defineTool({
      name: 'pc_start',
      description: '启动（必要时创建）调用角色的电脑。容器/VM 已存在则复用，已运行则不变；后端不可用时返回 E_NO_BACKEND。',
      parameters: {},
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        const lines = [
          `✓ 已启动：${value.backend}`,
          `  角色：${value.roleId}`,
          `  详情：${value.detail || '（无）'}`,
          `  本次有变更：${value.changed ? '是' : '否'}`,
        ]
        if (value.warning !== undefined) lines.push(`  警告：${value.warning}`)
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 180_000,
      async execute(args, exec) {
        return run('pc_start', handlers.pcStart)(args, exec)
      },
    }),
    defineTool({
      name: 'pc_stop',
      description: '停止调用角色的电脑，但保留实例和文件；local 后端没有可停止的进程，返回 E_UNSUPPORTED。',
      parameters: {},
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        return [{ type: 'text', text: [
          `✓ 已停止：${value.backend}`,
          `  角色：${value.roleId}`,
          `  详情：${value.detail || '（无）'}`,
        ].join('\n') }]
      } },
      timeoutMs: 90_000,
      async execute(args, exec) {
        return run('pc_stop', handlers.pcStop)(args, exec)
      },
    }),
    defineTool({
      name: 'pc_logs',
      description: '读取调用角色电脑的最近日志（容器/VM 后端）。未创建实例返回 E_NOT_PROVISIONED，后端不支持日志返回 E_UNSUPPORTED。',
      parameters: {
        tail: {
          type: 'number',
          description: '最近多少行；默认由后端决定（通常 200），上限 10000。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        const lines = [`✓ ${value.backend} 日志`, `  角色：${value.roleId}`]
        stream(lines, 'logs', value.logs)
        if (value.truncated === true) lines.push('  日志已按上限截断。')
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 60_000,
      async execute(args, exec) {
        return run('pc_logs', handlers.pcLogs)(args, exec)
      },
    }),
    defineTool({
      name: 'pc_destroy',
      description: '删除调用角色的电脑实例（容器/VM/记录）；文件是否保留由后端决定。必须提供 confirm，值等于配置的 destroyConfirmation（默认 DELETE）。allowDestroy=false 时直接拒绝。',
      parameters: {
        confirm: {
          type: 'string',
          required: true,
          description: '确认词，默认 DELETE；与配置 destroyConfirmation 完全一致才会删除。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        return [{ type: 'text', text: `✓ 已删除 ${value.roleId} 的电脑实例` }]
      } },
      timeoutMs: 180_000,
      async execute(args, exec) {
        return run('pc_destroy', handlers.pcDestroy)(args, exec)
      },
    }),
  ]
  return definitions
}

export { TOOL_NAMES }
