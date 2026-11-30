/**
 * delivery.js — hand one wake to a role's persistent session.
 *
 * "Persistent subagent session" has three states in DSH, and the wake path
 * tries them in order:
 *
 * 1. **resident**: `ctx.agents.get(sessionId)` is live → `followup()` queues a
 *    turn and wakes the loop. This is the common case.
 * 2. **cold, same tree**: the hiring parent is still live → `subagents.sendMessage`
 *    resumes the child under the tree root.
 * 3. **cold, no parent**: `ctx.agents.resume()` reloads the session as an
 *    independent agent that this plugin owns; the handle is kept so retire /
 *    unload can dispose it.
 *
 * Delivery waits only for inbox acceptance, never for the turn to finish, so
 * `wake()` does not block the caller.
 *
 * @module agent-software-roles/delivery
 */
import { randomUUID } from 'node:crypto'
import { AgentSoftwareError, messageOf } from './errors.js'

/**
 * Create the delivery adapter.
 *
 * @param {object} options delivery options
 * @param {import('@deepseek-ai/cordis').Context} options.ctx plugin context
 * @param {{ hireTimeoutMs: number }} options.settings normalized settings
 * @param {{ info: Function, warn: Function, error: Function }} [options.logger] logger
 * @returns {{
 *   deliver: (role: object, text: string) => Promise<{ via: string }>,
 *   disposeRole: (roleId: string) => Promise<void>,
 *   dispose: () => Promise<void>,
 *   resumedHandles: Map<string, object>,
 * }} delivery adapter
 */
export function createDelivery(options) {
  const ctx = options.ctx
  const settings = options.settings
  const logger = options.logger ?? console
  /** @type {Map<string, object>} role id → AgentHandle created by resume() */
  const resumedHandles = new Map()

  /**
   * Content blocks for one wake.
   *
   * @param {string} text wake text
   * @returns {object[]} content blocks
   */
  function content(text) {
    return [{ type: 'text', text }]
  }

  /**
   * Build one DSH-shaped user message for a wake.
   *
   * `agent.followup()` takes a *message*, not a bare `{ content }` envelope: the
   * inbox inserts it verbatim and the Session persists it as a `user/message`
   * event whose data must itself be an identified message (`id` non-empty,
   * `role === 'user'`, `source.kind` non-empty, `content` an array). Omitting
   * `id`/`role` produced events that failed Session validation on resume.
   *
   * @param {string} text wake text
   * @returns {{ id: string, role: 'user', content: object[], source: { kind: string } }} message
   */
  function userMessage(text) {
    return {
      id: `msg-${randomUUID()}`,
      role: 'user',
      content: content(text),
      source: { kind: 'agent-software-roles' },
    }
  }

  /**
   * Follow up one live agent.
   *
   * @param {object} agent live agent
   * @param {string} text wake text
   * @returns {Promise<void>} resolves when the inbox accepted the message
   */
  async function followup(agent, text) {
    if (typeof agent.followup !== 'function') {
      throw new AgentSoftwareError('E_SESSION_OFFLINE', `角色会话 ${agent.id} 没有 followup 方法，无法唤醒。`)
    }
    await agent.followup(userMessage(text))
  }

  const delivery = {
    resumedHandles,

    /**
     * Deliver one wake.
     *
     * @param {object} role role with `sessionId`
     * @param {string} text wake text
     * @returns {Promise<{ via: string }>} how it was delivered
     * @throws {AgentSoftwareError} `E_NO_SESSION` / `E_SESSION_OFFLINE`
     */
    async deliver(role, text) {
      const sessionId = role.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new AgentSoftwareError(
          'E_NO_SESSION',
          `角色 ${role.id} 没有子代理会话（招聘时 subagents 不可用）；请重新 hire 或先在 profile 中启用 DSH 子代理。`,
        )
      }

      const agents = ctx.get('agents')
      const live = agents?.get?.(sessionId)
      if (live !== undefined) {
        await followup(live, text)
        return { via: 'followup' }
      }

      const subagents = ctx.get('subagents')
      const parent = role.hiringSessionId === null || role.hiringSessionId === undefined
        ? undefined
        : agents?.get?.(role.hiringSessionId)
      if (parent !== undefined && typeof subagents?.sendMessage === 'function') {
        await subagents.sendMessage(parent, sessionId, content(text), {
          signal: AbortSignal.timeout(settings.hireTimeoutMs),
        })
        return { via: 'sendMessage' }
      }

      if (typeof agents?.resume === 'function') {
        try {
          const handle = await agents.resume({ resumeSessionId: sessionId })
          resumedHandles.set(role.id, handle)
          await followup(handle.agent, text)
          return { via: 'resume' }
        } catch (error) {
          throw new AgentSoftwareError(
            'E_SESSION_OFFLINE',
            `角色 ${role.id} 的会话 ${sessionId} 无法冷启动：${messageOf(error)}`,
            { cause: error },
          )
        }
      }

      throw new AgentSoftwareError(
        'E_SESSION_OFFLINE',
        `角色 ${role.id} 的会话 ${sessionId} 既不在线，也没有可用的冷启动路径（需要 agents.resume 或仍在线的招聘方会话）。`,
      )
    },

    /**
     * Dispose a resumed handle when its role retires.
     *
     * @param {string} roleId role id
     * @returns {Promise<void>} resolves after disposal
     */
    async disposeRole(roleId) {
      const handle = resumedHandles.get(roleId)
      if (handle === undefined) return
      resumedHandles.delete(roleId)
      try {
        await handle.dispose?.()
      } catch (error) {
        logger.warn?.(`[agent-software-roles] 释放角色 ${roleId} 的冷启动会话失败：${messageOf(error)}`, error)
      }
    },

    /**
     * Dispose every resumed handle (plugin unload).
     *
     * @returns {Promise<void>} resolves after disposal
     */
    async dispose() {
      await Promise.all([...resumedHandles.keys()].map(roleId => delivery.disposeRole(roleId)))
    },
  }

  return delivery
}
