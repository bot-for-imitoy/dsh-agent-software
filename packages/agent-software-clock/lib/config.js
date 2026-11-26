/**
 * config.js — clock settings and validation.
 *
 * @module agent-software-clock/config
 */
import { loadShipped } from './shipped.js'
import { AgentSoftwareError } from './errors.js'
import { resolveTimeZone } from './time.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Tick bounds in milliseconds (100 ms is the fastest useful simulation step). */
export const TICK_MIN_MS = 100
/** Upper tick bound; beyond one minute the clock feels unresponsive. */
export const TICK_MAX_MS = 60_000

/** Live plugin settings. */
export const Config = z.object({
  tickMs: z.number().default(1000)
    .description(`模拟时钟的 tick 间隔（毫秒，${TICK_MIN_MS}–${TICK_MAX_MS}）。模拟时间按真实时间 1:1 流逝，不做加速。`),
  startHour: z.number().default(8)
    .description('上班时刻（0–23，整点，按 timezone）。'),
  endHour: z.number().default(18)
    .description('下班时刻（1–24，整点，必须大于 startHour；24 表示当天 24:00）。'),
  timezone: z.string().default('')
    .description('班次用的 IANA 时区（如 Asia/Shanghai）；留空表示宿主时区。'),
  autoStart: z.boolean().default(true)
    .description('插件加载后立即开始计时。'),
})

/**
 * Read one config value, unwrapping reactive `.get()` wrappers.
 *
 * @param {unknown} value raw setting
 * @returns {unknown} the plain value
 */
function setting(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

/**
 * Normalize and validate clock configuration.
 *
 * @param {Record<string, unknown>} config raw plugin configuration
 * @returns {{
 *   tickMs: number, startHour: number, endHour: number, timezone: string, autoStart: boolean,
 * }} normalized settings
 * @throws {AgentSoftwareError} `E_CONFIG` for every invalid value
 */
export function readConfig(config = {}) {
  const tickMs = Number(setting(config.tickMs) ?? 1000)
  if (!Number.isInteger(tickMs) || tickMs < TICK_MIN_MS || tickMs > TICK_MAX_MS) {
    throw new AgentSoftwareError(
      'E_CONFIG',
      `tickMs 必须是 ${TICK_MIN_MS}–${TICK_MAX_MS} 的整数，收到 ${JSON.stringify(setting(config.tickMs))}。`,
    )
  }

  const startHour = Number(setting(config.startHour) ?? 8)
  const endHour = Number(setting(config.endHour) ?? 18)
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
    throw new AgentSoftwareError('E_CONFIG', `startHour 必须是 0–23 的整数，收到 ${JSON.stringify(setting(config.startHour))}。`)
  }
  if (!Number.isInteger(endHour) || endHour < 1 || endHour > 24) {
    throw new AgentSoftwareError('E_CONFIG', `endHour 必须是 1–24 的整数，收到 ${JSON.stringify(setting(config.endHour))}。`)
  }
  if (endHour <= startHour) {
    throw new AgentSoftwareError('E_CONFIG', `endHour（${endHour}）必须大于 startHour（${startHour}）；P1 不支持跨夜班次。`)
  }

  let timezone
  try {
    timezone = resolveTimeZone(String(setting(config.timezone) ?? ''))
  } catch (error) {
    throw new AgentSoftwareError(
      'E_CONFIG',
      `timezone ${JSON.stringify(setting(config.timezone))} 不是合法的 IANA 时区：${error.message}`,
      { cause: error },
    )
  }

  const autoStart = setting(config.autoStart) !== false
  return { tickMs, startHour, endHour, timezone, autoStart }
}
