/**
 * tools.js — the three role-facing tools.
 *
 * The surface is deliberately tiny: attach a server, see what is attached, and
 * call one tool. There is no "add a server" tool — servers come only from the
 * administrator's `servers` map, so a role cannot widen its own reach.
 *
 * @module agent-software-tools-mcp/tools
 */
import { messageOf } from './config.js'
import { loadShipped } from './shipped.js'

const toolsModule = await loadShipped('@deepseek-ai/dsh-tools')

/** @type {typeof import('@deepseek-ai/dsh-tools').defineTool} */
export const defineTool = toolsModule.defineTool

/** Tool names owned by this package. */
export const TOOL_NAMES = Object.freeze(['mcp_attach', 'mcp_list', 'mcp_call'])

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
 * Build the three tool definitions.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any, state: any, manager: any, resolveRole: (agent: any) => string | undefined }} env plugin environment
 * @returns {object[]} tool definitions
 */
export function createTools(env) {
  const run = handler => async (args, exec) => handler(args, { ...env, agent: exec?.agent })

  return [
    defineTool({
      name: 'mcp_attach',
      description: '把管理员 allowlist 中列出的 MCP server 挂到当前角色上。只能 attach 管理员已配置的 server；不在 allowlist 的一律拒绝。挂上后该 server 的工具以 mcp__<server>__* 形式出现。',
      parameters: {
        servers: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: '要挂载的 server 名称数组（必须是管理员在插件配置 servers 中已声明的名字）。',
        },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => {
          if (value.ok !== true) return errorRender(value)
          const lines = [`✓ 已挂载 ${value.attached.length} 个 server`]
          if (value.attached.length > 0) lines.push(`  ${value.attached.join(', ')}`)
          if (Array.isArray(value.refused) && value.refused.length > 0) {
            for (const item of value.refused) lines.push(`  ✗ ${item.server}: ${item.error}`)
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      timeoutMs: 60_000,
      async execute(args, exec) {
        return run((callArgs, callEnv) => {
          const roleId = callEnv.resolveRole(callEnv.agent)
          if (roleId === undefined) {
            return { ok: false, code: 'E_NO_ROLE', error: '当前调用方没有对应的公司角色，无法挂载 MCP server' }
          }
          const result = callEnv.manager.attach(roleId, callArgs?.servers)
          if (result.ok === true || result.attached.length > 0) {
            // Persist the *union*: attaching a second server must not forget
            // the first one, and the document is what `toolset.js` consults
            // after a restart.
            const store = callEnv.ctx.get('agentSoftwareStore')
            const persisted = callEnv.manager.persist?.(store, roleId, result.attached)
            if (persisted !== undefined && persisted.ok !== true) {
              // The attach itself succeeded, so report it — but say the record
              // did not stick, because that is what a restart will lose.
              return { ...result, warning: `已挂载但记录写入失败：${persisted.error}` }
            }
          }
          return result
        })(args, exec)
      },
    }),

    defineTool({
      name: 'mcp_list',
      description: '列出当前角色已挂载的 MCP server，以及管理员 allowlist 中可用但尚未挂载的 server。不返回任何凭据或子进程环境。',
      parameters: {},
      output: {
        schema: { type: 'json' },
        render: (_args, value) => {
          if (value.ok !== true) return errorRender(value)
          const attached = Array.isArray(value.attached) ? value.attached : []
          const available = Array.isArray(value.available) ? value.available : []
          const lines = [`已挂载 ${attached.length} 个：${attached.join(', ') || '（无）'}`]
          const pending = available.filter(name => !attached.includes(name))
          if (pending.length > 0) lines.push(`可挂载 ${pending.length} 个：${pending.join(', ')}`)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run((_callArgs, callEnv) => {
          const roleId = callEnv.resolveRole(callEnv.agent)
          if (roleId === undefined) {
            return { ok: false, code: 'E_NO_ROLE', error: '当前调用方没有对应的公司角色' }
          }
          const settings = callEnv.manager.settingsOf()
          return {
            ok: true,
            roleId,
            attached: callEnv.manager.attached(),
            available: [...settings.servers.keys()],
            allowed: settings.roleAllowlist.includes(roleId),
          }
        })(args, exec)
      },
    }),

    defineTool({
      name: 'mcp_call',
      description: '调用已挂载 server 上的一个工具。每次调用都有超时与输出上限；输出被截断时结果带 truncated:true。写类工具默认不自动批准。',
      parameters: {
        server: {
          type: 'string',
          required: true,
          description: '已挂载的 server 名称。',
        },
        tool: {
          type: 'string',
          required: true,
          description: 'server 上的工具名（不带 mcp__ 前缀）。',
        },
        args: {
          type: 'object',
          // An MCP tool's arguments are free-form by definition, so the schema
          // has to say so explicitly (DSH rejects an implicit
          // additionalProperties).
          additionalProperties: true,
          description: '传给该工具的参数对象（形状由该 MCP 工具自己定义）。',
        },
        write: {
          type: 'boolean',
          description: '该调用是否为写操作。写操作需要运维开启 autoApproveWrite 并提供 confirm。',
        },
        confirm: {
          type: 'string',
          description: '写操作的确认词，由运维配置提供；不写死在描述里。',
        },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => {
          if (value.ok !== true) return errorRender(value)
          const suffix = value.truncated === true ? `\n（输出已截断，原长 ${value.bytes} 字节）` : ''
          return [{ type: 'text', text: `${value.content ?? ''}${suffix}` }]
        },
      },
      timeoutMs: 120_000,
      async execute(args, exec) {
        return run(async (callArgs, callEnv) => {
          const roleId = callEnv.resolveRole(callEnv.agent)
          if (roleId === undefined) {
            return { ok: false, code: 'E_NO_ROLE', error: '当前调用方没有对应的公司角色' }
          }
          if (typeof callArgs?.server !== 'string' || callArgs.server === '') {
            return { ok: false, code: 'E_BAD_ARGS', error: 'server 不能为空' }
          }
          if (typeof callArgs?.tool !== 'string' || callArgs.tool === '') {
            return { ok: false, code: 'E_BAD_ARGS', error: 'tool 不能为空' }
          }
          try {
            return await callEnv.manager.call({
              roleId,
              server: callArgs.server,
              tool: callArgs.tool,
              args: callArgs.args,
              write: callArgs.write === true,
              confirm: callArgs.confirm,
            })
          } catch (error) {
            return { ok: false, code: 'E_MCP_CALL', error: messageOf(error) }
          }
        })(args, exec)
      },
    }),
  ]
}
