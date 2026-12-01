/**
 * actions.js — the panel's safe, non-destructive Host actions.
 *
 * Safe actions never require developer mode: they only read state, pause or
 * resume the simulated clock, or export configuration with secrets already
 * stripped. Every call appends one audit record.
 *
 * @module agent-software-panel/actions
 */
import { loadShipped } from './shipped.js'

const protocol = await loadShipped('@deepseek-ai/dsh-typert-protocol')
const { RemoteError } = protocol

/**
 * Create the action dispatcher.
 *
 * @param {object} ctx Cordis context of the panel plugin
 * @param {{ snapshot: Function, describe: Function, audit: object, timeline?: object, getConfig: Function }} deps collaborators
 * @returns {{ dispatch: (name: string, payload?: object) => Promise<object>, health: () => object }} action API
 */
export function createActions(ctx, deps) {
  const { snapshot, describe, audit, timeline } = deps

  /**
   * Run one health check without letting a broken service fail the report.
   *
   * @param {string} id check id
   * @param {() => { level?: 'ok'|'warn'|'fail', message: string, detail?: object }} probe probe
   * @returns {object} check row
   */
  function check(id, probe) {
    try {
      const result = probe()
      return { id, level: result.level ?? 'ok', ok: result.level !== 'fail', message: result.message, detail: result.detail }
    } catch (error) {
      return { id, level: 'fail', ok: false, message: messageOf(error) }
    }
  }

  /**
   * Collect service, data and configuration health.
   *
   * @returns {{ ok: boolean, checks: object[], summary: string }} report
   */
  function health() {
    const checks = []
    checks.push(check('core', () => {
      const store = ctx.get('agentSoftwareStore')
      if (store === undefined || store === null) return { level: 'fail', message: 'agentSoftwareStore 未加载：数据目录不可用。' }
      const panel = store.panel()
      return {
        level: 'ok',
        message: `数据目录 ${panel.dataDir}`,
        detail: { dataDir: panel.dataDir, roles: panel.roles, templates: panel.templateCount },
      }
    }))
    checks.push(check('clock', () => {
      const clock = ctx.get('companyClock')
      if (clock === undefined || clock === null) return { level: 'warn', message: 'companyClock 未加载：时间与提醒功能不可用。' }
      const panel = clock.panel()
      return { level: panel.paused ? 'warn' : 'ok', message: `模拟时间 ${panel.now?.iso ?? panel.now}`, detail: { running: panel.running, paused: panel.paused } }
    }))
    checks.push(check('roles', () => {
      const roles = ctx.get('agentSoftwareRoles')
      if (roles === undefined || roles === null) return { level: 'warn', message: 'agentSoftwareRoles 未加载：没有角色功能。' }
      const panel = roles.panel()
      return { level: 'ok', message: `${panel.count ?? 0} 个角色`, detail: { count: panel.count ?? 0 } }
    }))
    checks.push(check('config-editor', () => {
      const editor = ctx.get('configEditor')
      return editor === undefined || editor === null
        ? { level: 'fail', message: 'configEditor 未挂载：面板无法保存配置。' }
        : { level: 'ok', message: '配置编辑器可用。' }
    }))
    checks.push(check('settings', () => {
      const settings = ctx.get('settings')
      return settings === undefined || settings === null
        ? { level: 'warn', message: 'settings 服务未挂载：volatile 字段无法实时更新。' }
        : { level: 'ok', message: '设置服务可用。' }
    }))
    checks.push(check('templates', () => {
      const store = ctx.get('agentSoftwareStore')
      const count = store?.panel?.().templateCount
      return count === 55
        ? { level: 'ok', message: '55 个角色模板已加载。' }
        : { level: 'warn', message: `角色模板数量为 ${String(count)}（预期 55）。`, detail: { count } }
    }))
    checks.push(check('panel', () => ({ level: 'ok', message: '面板 Remote 服务可用。' })))
    const failed = checks.filter(row => row.level === 'fail').length
    const warned = checks.filter(row => row.level === 'warn').length
    const summary = failed > 0
      ? `${failed} 项失败，${warned} 项警告`
      : warned > 0 ? `${warned} 项警告，其余正常` : '全部正常'
    return { ok: failed === 0, checks, summary, checkedAt: new Date().toISOString() }
  }

  /**
   * Export every managed namespace's redacted configuration.
   *
   * @returns {{ filename: string, json: string, bytes: number }} export payload
   */
  function exportConfig() {
    const description = describe()
    const namespaces = description.namespaces.map(view => ({
      ns: view.ns,
      available: view.available,
      source: view.source,
      applies: view.applies,
      revision: view.revision,
      value: view.value,
      user: view.user,
      secrets: (view.secrets ?? []).map(secret => ({ path: secret.path, set: secret.set === true })),
    }))
    const document = {
      schema: 'agent-software-config-export@1',
      generatedAt: new Date().toISOString(),
      note: 'Secret values are stripped; only their positions and whether they are set are exported.',
      namespaces,
    }
    const json = `${JSON.stringify(document, null, 2)}\n`
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    return { filename: `agent-software-config-${stamp}.json`, json, bytes: Buffer.byteLength(json, 'utf8') }
  }

  /**
   * Pause or resume the clock.
   *
   * @param {'pause'|'resume'} mode action
   * @returns {Promise<object>} fresh snapshot
   */
  async function clockMode(mode) {
    const clock = ctx.get('companyClock')
    if (clock === undefined || clock === null) {
      throw new RemoteError('agentSoftware/not-available', 'companyClock 未加载，无法暂停/继续。', {})
    }
    const method = mode === 'pause' ? clock.pause : clock.resume
    if (typeof method !== 'function') {
      throw new RemoteError('agentSoftware/not-available', `companyClock 没有 ${mode}()。`, {})
    }
    const result = method.call(clock)
    // Some clock implementations return the new state; ignore it and report the
    // authoritative snapshot instead.
    void result
    return await snapshot()
  }

  /**
   * Dispatch one safe action.
   *
   * @param {string} name action name
   * @param {object} [payload] action payload
   * @returns {Promise<object>} action result
   */
  async function dispatch(name, payload = {}) {
    const action = String(name ?? '')
    let result
    try {
      switch (action) {
        case 'refresh':
          result = { snapshot: await snapshot(), description: describe() }
          break
        case 'health':
          result = { health: health() }
          break
        case 'export':
          result = exportConfig()
          break
        case 'clock.pause':
          result = { snapshot: await clockMode('pause') }
          break
        case 'clock.resume':
          result = { snapshot: await clockMode('resume') }
          break
        default:
          throw new RemoteError('agentSoftware/unknown-action', `未知的安全动作：${JSON.stringify(action)}`, { action })
      }
    } catch (error) {
      audit.record({ action: action || 'unknown', target: 'action', outcome: 'error', detail: { message: messageOf(error) } })
      throw error
    }
    audit.record({
      action,
      target: typeof payload?.target === 'string' ? payload.target : 'panel',
      outcome: 'ok',
      detail: action === 'export' ? { bytes: result.bytes, filename: result.filename } : undefined,
    })
    timeline?.push('panel', `action:${action}`)
    return result
  }

  return { dispatch, health }
}

/**
 * @param {unknown} error caught value
 * @returns {string} message
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
