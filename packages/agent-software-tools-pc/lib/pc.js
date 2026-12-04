/**
 * pc.js — behaviour behind the `pc_*` tools.
 *
 * This module has no DSH imports; every handler reads its services through the
 * injected context, so unit tests can exercise identity, policy, auditing and
 * error mapping without a Host. The only hard dependency at call time is
 * `computerManager`; `agentSoftwareRoles` supplies the caller identity and
 * `agentSoftwareStore` supplies the audit file (both optional, with stable
 * error codes when missing).
 *
 * All role scoping is derived from `agentSoftwareRoles.resolveCaller(exec.agent)`
 * — the tool never trusts an argument-supplied role id.
 *
 * @module agent-software-tools-pc/pc
 */
import { decidePolicy } from './policy.js'
import { CODES, fail, fromThrown, messageOf } from './errors.js'

/** Tool names registered by this plugin. */
export const TOOL_NAMES = Object.freeze(['pc_exec', 'pc_status', 'pc_start', 'pc_stop', 'pc_logs', 'pc_destroy'])

/**
 * Trim one string to a byte cap.
 *
 * @param {string} text text
 * @param {number} maxBytes cap
 * @returns {{ text: string, truncated: boolean }} result
 */
export function trimOutput(text, maxBytes) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (Buffer.byteLength(value) <= maxBytes) return { text: value, truncated: false }
  return { text: Buffer.from(value).subarray(0, maxBytes).toString('utf8'), truncated: true }
}

/**
 * Create the tool handlers.
 *
 * @param {object} options handler options
 * @param {{ get: (name: string) => any, logger?: any }} options.ctx plugin context
 * @param {() => any} options.getConfig live settings
 * @param {(level: string, message: string, error?: unknown) => void} [options.log] logger
 * @param {() => number} [options.now] clock (tests)
 * @returns {Record<string, Function>} handlers keyed by tool name
 */
export function createHandlers(options) {
  const ctx = options.ctx
  const getConfig = options.getConfig
  const log = options.log ?? (() => {})
  const now = options.now ?? Date.now

  /**
   * Resolve the caller's role id.
   *
   * @param {{ agent?: unknown } | undefined} exec tool execution context
   * @returns {{ roleId: string } | { failure: object }} identity
   */
  function identity(exec) {
    const roles = ctx.get('agentSoftwareRoles')
    if (roles === undefined || roles === null || typeof roles.resolveCaller !== 'function') {
      return { failure: fail(CODES.NO_ROLE, '没有角色身份：agentSoftwareRoles 不可用；pc_* 工具只能由角色会话调用。') }
    }
    let roleId
    try {
      roleId = roles.resolveCaller(exec?.agent)
    } catch (error) {
      return { failure: fail(CODES.NO_ROLE, `无法解析调用角色：${messageOf(error)}`) }
    }
    if (typeof roleId !== 'string' || roleId === '') {
      return { failure: fail(CODES.NO_ROLE, '调用方没有对应的公司角色；pc_* 工具拒绝人类主会话调用。') }
    }
    if (typeof roles.isAdmitted === 'function' && roles.isAdmitted(roleId) !== true) {
      return { failure: fail(CODES.NOT_ADMITTED, `角色 ${roleId} 未进组（或已禁用），不能使用电脑。`) }
    }
    return { roleId }
  }

  /**
   * Resolve the computer manager.
   *
   * @returns {{ manager: any } | { failure: object }} manager
   */
  function managerOf() {
    const manager = ctx.get('computerManager')
    if (manager === undefined || manager === null || typeof manager.exec !== 'function') {
      return {
        failure: fail(
          CODES.NO_COMPUTER,
          '没有可用的电脑后端：computerManager 未注册。请先安装/启用 agent-software-computers，以及至少一个电脑后端（local 随 computers 提供）。',
        ),
      }
    }
    return { manager }
  }

  /**
   * Snapshot of registered backends.
   *
   * @param {any} manager computerManager
   * @returns {{ id: string, available: boolean, detail: string }[]} backends
   */
  function backendList(manager) {
    try {
      const list = typeof manager.backends === 'function' ? manager.backends() : []
      return Array.isArray(list)
        ? list.map(backend => ({ id: String(backend?.id ?? ''), available: backend?.available === true, detail: String(backend?.detail ?? '') }))
        : []
    } catch (error) {
      log('warn', `读取电脑后端列表失败：${messageOf(error)}`)
      return []
    }
  }

  /**
   * Require at least one available backend before a mutating call.
   *
   * @param {any} manager computerManager
   * @returns {{ backends: object[] } | { failure: object }} preflight
   */
  function requireBackend(manager) {
    const backends = backendList(manager)
    if (backends.length === 0) {
      return { failure: fail(CODES.NO_BACKEND, '没有已注册的电脑后端；请安装一个电脑后端插件（local 随 agent-software-computers 提供）。') }
    }
    if (!backends.some(backend => backend.available)) {
      return {
        failure: fail(CODES.NO_BACKEND, `没有可用的电脑后端：${backends.map(backend => `${backend.id}（${backend.detail || '不可用'}）`).join('、')}`),
      }
    }
    return { backends }
  }

  /**
   * Append one audit record; never lets an audit failure break the tool.
   *
   * @param {string} roleId role id
   * @param {Record<string, unknown>} record record
   * @returns {void}
   */
  function audit(roleId, record) {
    const settings = getConfig()
    if (settings.audit !== true) return
    const store = ctx.get('agentSoftwareStore')
    if (store === undefined || store === null || typeof store.appendJsonl !== 'function') return
    try {
      store.appendJsonl(`roles/${roleId}/pc-audit.jsonl`, {
        ts: new Date(now()).toISOString(),
        roleId,
        ...record,
      })
    } catch (error) {
      log('warn', `写 pc 审计记录失败（不影响命令）：${messageOf(error)}`)
    }
  }

  /**
   * Project the analysis into a small, model-facing policy summary.
   *
   * @param {any} analysis policy analysis
   * @returns {object} summary
   */
  function policySummary(analysis) {
    return {
      commands: analysis?.commands ?? [],
      danger: analysis?.danger ?? [],
      hardDeny: analysis?.hardDeny ?? [],
      blockedBy: analysis?.blockedBy ?? [],
    }
  }

  /**
   * `pc_exec` handler.
   *
   * @param {{ command?: unknown, timeoutMs?: unknown, confirm?: unknown }} args arguments
   * @param {{ agent?: unknown }} exec execution context
   * @returns {Promise<object>} result
   */
  async function pcExec(args = {}, exec) {
    const identityResult = identity(exec)
    if (identityResult.failure !== undefined) return identityResult.failure
    const { roleId } = identityResult
    const settings = getConfig()
    const command = typeof args.command === 'string' ? args.command : ''
    const decision = decidePolicy(command, settings, { confirm: args.confirm === true })
    if (decision.ok !== true) {
      audit(roleId, {
        kind: 'exec',
        command: command.slice(0, settings.maxAuditChars),
        decision: decision.decision,
        code: decision.code,
        reason: decision.error,
      })
      return fail(decision.code ?? CODES.PC, decision.error ?? '命令被拒绝', {
        roleId,
        decision: decision.decision,
        policy: policySummary(decision.analysis),
      })
    }

    const managerResult = managerOf()
    if (managerResult.failure !== undefined) {
      audit(roleId, { kind: 'exec', command: command.slice(0, settings.maxAuditChars), decision: 'deny', code: managerResult.failure.code })
      return managerResult.failure
    }
    const { manager } = managerResult
    const preflight = requireBackend(manager)
    if (preflight.failure !== undefined) {
      audit(roleId, { kind: 'exec', command: command.slice(0, settings.maxAuditChars), decision: 'deny', code: preflight.failure.code })
      return preflight.failure
    }

    const requested = Number(args.timeoutMs)
    const timeoutMs = Number.isFinite(requested) && requested > 0
      ? Math.min(settings.maxTimeoutMs, Math.max(100, Math.trunc(requested)))
      : settings.defaultTimeoutMs
    const started = now()
    let result
    try {
      result = await manager.exec(roleId, command, { timeoutMs, maxBytes: settings.maxOutputBytes })
    } catch (error) {
      const failure = fromThrown(error)
      audit(roleId, {
        kind: 'exec',
        command: command.slice(0, settings.maxAuditChars),
        decision: 'allow',
        code: failure.code,
        error: failure.error,
        durationMs: now() - started,
      })
      return failure
    }

    const stdout = trimOutput(result?.stdout, settings.maxOutputBytes)
    const stderr = trimOutput(result?.stderr, settings.maxOutputBytes)
    const durationMs = now() - started
    const truncated = result?.truncated === true || stdout.truncated || stderr.truncated
    const value = {
      ok: true,
      roleId,
      backend: typeof result?.backend === 'string' ? result.backend : null,
      code: Number.isFinite(result?.code) ? result.code : 1,
      stdout: stdout.text,
      stderr: stderr.text,
      durationMs,
      policy: policySummary(decision.analysis),
    }
    if (truncated) value.truncated = true
    if (result?.timedOut === true) value.timedOut = true
    if (result?.fallback === true) {
      value.fallback = true
      value.warning = '首选电脑后端执行失败，已降级到 local；请检查后端日志。'
    }
    audit(roleId, {
      kind: 'exec',
      command: command.slice(0, settings.maxAuditChars),
      decision: 'allow',
      backend: value.backend,
      code: value.code,
      timedOut: value.timedOut === true,
      truncated,
      durationMs,
    })
    return value
  }

  /**
   * `pc_status` handler.
   *
   * @param {{}} _args unused
   * @param {{ agent?: unknown }} exec execution context
   * @returns {Promise<object>} status
   */
  async function pcStatus(_args = {}, exec) {
    const identityResult = identity(exec)
    if (identityResult.failure !== undefined) return identityResult.failure
    const { roleId } = identityResult
    const managerResult = managerOf()
    if (managerResult.failure !== undefined) return managerResult.failure
    const { manager } = managerResult
    const backends = backendList(manager)
    const settings = getConfig()
    let status
    try {
      status = await manager.status(roleId)
    } catch (error) {
      return { ...fromThrown(error), roleId, backends }
    }
    return {
      ok: true,
      roleId,
      backend: String(status?.backend ?? ''),
      ready: status?.ready === true,
      detail: String(status?.detail ?? ''),
      backends,
      policy: {
        dangerPolicy: settings.dangerPolicy,
        allowlist: settings.allowlist,
        denylist: settings.denylist,
        allowDestroy: settings.allowDestroy,
        defaultTimeoutMs: settings.defaultTimeoutMs,
        maxTimeoutMs: settings.maxTimeoutMs,
        maxOutputBytes: settings.maxOutputBytes,
      },
    }
  }

  /**
   * `pc_start` handler.
   *
   * @param {{}} _args unused
   * @param {{ agent?: unknown }} exec execution context
   * @returns {Promise<object>} start result
   */
  async function pcStart(_args = {}, exec) {
    const identityResult = identity(exec)
    if (identityResult.failure !== undefined) return identityResult.failure
    const { roleId } = identityResult
    const managerResult = managerOf()
    if (managerResult.failure !== undefined) return managerResult.failure
    const { manager } = managerResult
    const preflight = requireBackend(manager)
    if (preflight.failure !== undefined) return preflight.failure
    try {
      const result = await manager.start(roleId)
      audit(roleId, { kind: 'start', backend: result?.backend, code: 'OK' })
      return {
        ok: true,
        roleId,
        backend: String(result?.backend ?? ''),
        running: result?.running !== false,
        changed: result?.changed === true,
        detail: String(result?.detail ?? ''),
        ...(result?.fallback === true ? { fallback: true, warning: result?.warning } : {}),
      }
    } catch (error) {
      const failure = fromThrown(error)
      audit(roleId, { kind: 'start', code: failure.code, error: failure.error })
      return failure
    }
  }

  /**
   * `pc_stop` handler.
   *
   * @param {{}} _args unused
   * @param {{ agent?: unknown }} exec execution context
   * @returns {Promise<object>} stop result
   */
  async function pcStop(_args = {}, exec) {
    const identityResult = identity(exec)
    if (identityResult.failure !== undefined) return identityResult.failure
    const { roleId } = identityResult
    const managerResult = managerOf()
    if (managerResult.failure !== undefined) return managerResult.failure
    const { manager } = managerResult
    const preflight = requireBackend(manager)
    if (preflight.failure !== undefined) return preflight.failure
    try {
      const result = await manager.stop(roleId)
      audit(roleId, { kind: 'stop', backend: result?.backend, stopped: result?.stopped === true })
      return {
        ok: true,
        roleId,
        backend: String(result?.backend ?? ''),
        stopped: result?.stopped === true,
        detail: String(result?.detail ?? ''),
      }
    } catch (error) {
      const failure = fromThrown(error)
      audit(roleId, { kind: 'stop', code: failure.code, error: failure.error })
      return failure
    }
  }

  /**
   * `pc_logs` handler.
   *
   * @param {{ tail?: unknown }} args arguments
   * @param {{ agent?: unknown }} exec execution context
   * @returns {Promise<object>} logs
   */
  async function pcLogs(args = {}, exec) {
    const identityResult = identity(exec)
    if (identityResult.failure !== undefined) return identityResult.failure
    const { roleId } = identityResult
    const managerResult = managerOf()
    if (managerResult.failure !== undefined) return managerResult.failure
    const { manager } = managerResult
    const requested = Number(args.tail)
    const tail = Number.isFinite(requested) ? Math.max(1, Math.min(10_000, Math.trunc(requested))) : undefined
    try {
      const result = await manager.logs(roleId, tail === undefined ? {} : { tail })
      const trimmed = trimOutput(result?.logs, getConfig().maxOutputBytes)
      return {
        ok: true,
        roleId,
        backend: String(result?.backend ?? ''),
        logs: trimmed.text,
        truncated: result?.truncated === true || trimmed.truncated,
        ...(result?.detail === undefined ? {} : { detail: String(result.detail) }),
      }
    } catch (error) {
      return fromThrown(error)
    }
  }

  /**
   * `pc_destroy` handler.
   *
   * @param {{ confirm?: unknown }} args arguments
   * @param {{ agent?: unknown }} exec execution context
   * @returns {Promise<object>} destroy result
   */
  async function pcDestroy(args = {}, exec) {
    const identityResult = identity(exec)
    if (identityResult.failure !== undefined) return identityResult.failure
    const { roleId } = identityResult
    const settings = getConfig()
    if (!settings.allowDestroy) {
      return fail(CODES.DENIED, '删除电脑被禁用（allowDestroy=false）。')
    }
    if (String(args.confirm ?? '').trim() !== settings.destroyConfirmation) {
      // The expected word is deliberately not echoed: a description or error
      // that spells it out makes `confirm` a formality the model can satisfy by
      // reading rather than by being told (PC-2). It comes from the operator's
      // config, so the caller has to obtain it out of band.
      return fail(CODES.DESTROY_CONFIRM, '删除电脑需要确认：confirm 与运维配置的确认词不一致。')
    }
    const managerResult = managerOf()
    if (managerResult.failure !== undefined) return managerResult.failure
    const { manager } = managerResult
    const preflight = requireBackend(manager)
    if (preflight.failure !== undefined) return preflight.failure
    try {
      await manager.destroy(roleId)
      audit(roleId, { kind: 'destroy', code: 'OK' })
      return { ok: true, roleId, destroyed: true }
    } catch (error) {
      const failure = fromThrown(error)
      audit(roleId, { kind: 'destroy', code: failure.code, error: failure.error })
      return failure
    }
  }

  return { pcExec, pcStatus, pcStart, pcStop, pcLogs, pcDestroy }
}
