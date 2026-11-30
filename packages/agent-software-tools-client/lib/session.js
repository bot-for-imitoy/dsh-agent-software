/**
 * session.js — best-effort delivery of a client message into the DSH session
 * the human is looking at.
 *
 * The company lives inside subagent Sessions; the human reads the top-level
 * Session. Delivery walks the caller's `parentSession` chain to the nearest
 * live Agent, falls back to any live top-level Agent, and appends one
 * user-role message through `agent.followup()`. Nothing here is required for
 * correctness: the durable client inbox is written first, and a missing
 * `agents` service is reported as `E_NO_SESSION` rather than thrown.
 *
 * @module agent-software-tools-client/session
 */
import { randomUUID } from 'node:crypto'
import { loadShipped } from './shipped.js'

/** Message source tag for client deliveries. */
export const CLIENT_SOURCE = 'agent-software-client'

/**
 * Find the nearest live Agent above one caller.
 *
 * @param {any} ctx plugin context
 * @param {any} agent caller agent
 * @param {any} agents `agents` registry service
 * @returns {any | undefined} parent or top-level agent
 */
export function findClientAgent(ctx, agent, agents) {
  const sessions = ctx.get('sessions')
  const seen = new Set()
  let session = agent?.session
  while (session?.header?.parentSession !== undefined && session?.header?.parentSession !== null) {
    const parentId = session.header.parentSession
    if (seen.has(parentId)) break
    seen.add(parentId)
    try {
      const parent = agents.get(parentId)
      if (parent !== undefined && parent !== null) return parent
    } catch {}
    try {
      session = sessions?.get?.(parentId)
    } catch {
      session = undefined
    }
    if (session === undefined || session === null) break
  }

  let list = []
  try {
    list = agents.list?.() ?? []
  } catch {
    list = []
  }
  const topLevel = list.filter(candidate => candidate !== agent && candidate?.session?.header?.origin !== 'subagent')
  const idle = topLevel.find(candidate => candidate?.status === 'idle')
  return idle ?? topLevel[0]
}

/**
 * Compose one client message. The DSH `createUserMessage` helper is used when
 * it can be loaded; otherwise a structurally equivalent plain object is sent,
 * which the Agent loop accepts the same way.
 *
 * @param {{ text: string, roleId: string, roleName: string, id?: string }} input message fields
 * @returns {Promise<object>} user-role message
 */
export async function createClientMessage(input) {
  const text = input.text
  try {
    const llm = await loadShipped('@deepseek-ai/dsh-llm')
    if (typeof llm.createUserMessage === 'function') {
      return llm.createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: CLIENT_SOURCE, roleId: input.roleId, roleName: input.roleName },
      })
    }
  } catch {}
  return {
    id: `msg-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: CLIENT_SOURCE, roleId: input.roleId, roleName: input.roleName },
  }
}

/**
 * Deliver one message into the human-facing DSH session.
 *
 * @param {{ ctx: any, agent?: any, text: string, roleId: string, roleName: string, id?: string }} options delivery fields
 * @returns {Promise<{ delivered: boolean, sessionId?: string, code?: string, error?: string }>} delivery result
 */
export async function deliverToClientSession(options) {
  const { ctx, agent, text, roleId, roleName } = options
  if (typeof text !== 'string' || text === '') {
    return { delivered: false, code: 'E_BAD_ARGS', error: '消息正文为空' }
  }
  const agents = ctx.get('agents')
  if (agents === undefined || agents === null || typeof agents.get !== 'function') {
    return { delivered: false, code: 'E_NO_SESSION', error: 'agents 服务不可用：消息只写入客户收件箱' }
  }
  const target = findClientAgent(ctx, agent, agents)
  if (target === undefined || target === null) {
    return { delivered: false, code: 'E_NO_SESSION', error: '没有可投递的 DSH 会话：消息只写入客户收件箱' }
  }
  if (typeof target.followup !== 'function') {
    return { delivered: false, code: 'E_NO_SESSION', error: '目标 Agent 不支持 followup：消息只写入客户收件箱' }
  }
  let message
  try {
    const build = options.createMessage ?? createClientMessage
    message = await build({ text, roleId, roleName, id: options.id })
  } catch (error) {
    return { delivered: false, code: 'E_SESSION', error: `构造会话消息失败：${error instanceof Error ? error.message : String(error)}` }
  }
  try {
    await target.followup(message)
  } catch (error) {
    return { delivered: false, code: 'E_SESSION', error: `投递会话失败：${error instanceof Error ? error.message : String(error)}` }
  }
  const sessionId = target.id ?? target.session?.id
  return { delivered: true, sessionId: sessionId === undefined ? '' : String(sessionId) }
}
