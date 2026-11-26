/**
 * agent-software-clock — the simulated company clock.
 *
 * Provides `companyClock`. Time runs 1:1 with real time; the shift phase comes
 * from `startHour`/`endHour` in the configured time zone. Boundary events
 * (`shift-start`, `shift-end`, `hour`, `day-change`, `timer`) are delivered only
 * through the service's own `.on()` and are persisted to
 * `events/<YYYY-MM-DD>.jsonl` for `timeline()` replay.
 *
 * Depends on `agentSoftwareStore`; it owns no files of its own.
 *
 * @module agent-software-clock
 */
import { AgentSoftwareError, messageOf } from './lib/errors.js'
import { Config, readConfig } from './lib/config.js'
import { createClock } from './lib/clock.js'

/** Cordis diagnostic name (must match the package name). */
export const name = 'agent-software-clock'

/** Required services: the core data store owns the data directory. */
export const inject = ['agentSoftwareStore']

export { Config }

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {Record<string, unknown>} config live plugin configuration
 * @returns {void}
 * @throws {AgentSoftwareError} `E_CONFIG` for invalid settings, `E_SERVICE_EXISTS` for a duplicate service
 */
export function apply(ctx, config) {
  const settings = readConfig(config)

  if (ctx.get('companyClock') !== undefined) {
    throw new AgentSoftwareError(
      'E_SERVICE_EXISTS',
      'companyClock 已被另一个插件注册；请只启用一个 agent-software-clock（或先卸载重复的插件）。',
    )
  }

  const store = ctx.get('agentSoftwareStore')
  if (store === undefined) {
    throw new AgentSoftwareError(
      'E_CONFIG',
      'agent-software-clock 需要 agentSoftwareStore：请先加载 agent-software-core（事件与时间线写在它的数据目录里）。',
    )
  }

  const clock = createClock({ settings, store, logger: ctx.logger })
  try {
    ctx.provide('companyClock', clock)
  } catch (error) {
    throw new AgentSoftwareError(
      'E_SERVICE_EXISTS',
      `注册 companyClock 失败（同名服务已存在）：${messageOf(error)}`,
      { cause: error },
    )
  }

  ctx.effect?.(() => () => clock.dispose())

  if (settings.autoStart) clock.start()

  try {
    ctx.logger?.info?.(
      `[agent-software-clock] ready; ${settings.startHour}:00–${settings.endHour}:00 ${settings.timezone}, tick=${settings.tickMs}ms, autoStart=${settings.autoStart}`,
    )
  } catch {}
}
