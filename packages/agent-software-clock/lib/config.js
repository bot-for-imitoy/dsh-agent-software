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

/** Bounds for the idle poll interval of the automatic day advance. */
export const IDLE_POLL_MIN_MS = 100
/** Upper idle poll bound; five minutes is already far too slow to feel automatic. */
export const IDLE_POLL_MAX_MS = 300_000

/** Bounds for the maximum time to wait for every role to go idle. */
export const MAX_WAIT_MIN_MS = 1_000
/** Upper wait bound (24 h); a longer wait almost certainly means a stuck role. */
export const MAX_WAIT_MAX_MS = 86_400_000

/** Live plugin settings. */
export const Config = z.object({
  tickMs: z.number().default(1000)
    .description(`模拟时钟的 tick 间隔（毫秒，${TICK_MIN_MS}–${TICK_MAX_MS}）。模拟时间按真实时间 1:1 流逝，不做加速。`),
  startHour: z.number().default(8)
    .description('上班时刻（0–23，整点，按 timezone）。也是自动跳天后恢复的时刻。'),
  endHour: z.number().default(18)
    .description('下班时刻（1–24，整点，必须大于 startHour；24 表示当天 24:00）。'),
  timezone: z.string().default('')
    .description('班次用的 IANA 时区（如 Asia/Shanghai）；留空表示宿主时区。'),
  autoStart: z.boolean().default(true)
    .description('插件加载后立即开始计时。'),
  initializeAtShiftStart: z.boolean().default(true)
    .description('首次启动（没有 clock.json）时把虚拟时间设为当天 startHour（默认 08:00），而不是宿主当前时刻；已有 clock.json 时始终恢复持久化时刻。'),
  autoAdvanceDay: z.boolean().default(true)
    .description('下班后等所有未退休角色都离开 working/resting 时，自动把虚拟时间推进到下一天 startHour（不是时间加速）。'),
  autoSkipIdleDay: z.boolean().default(true)
    .description('全员空闲且任务队列为空时，自动生成当日日终总结并跳过当天剩余时间，直接进入下一天（无宽限期：队列检查通过立即跳）。'),
  autoPauseWithoutWork: z.boolean().default(true)
    .description('每天上班（shift-start）时任务队列没有待办任务，就自动暂停公司（时钟停止，面板显示“等待任务”）；新任务或客户消息到达时自动恢复。'),
  idlePollMs: z.number().default(5_000)
    .description(`自动跳天等待期间检查角色状态的间隔（毫秒，${IDLE_POLL_MIN_MS}–${IDLE_POLL_MAX_MS}）。`),
  maxWaitMs: z.number().default(1_800_000)
    .description(`自动跳天等待全员空闲的上限（毫秒，${MAX_WAIT_MIN_MS}–${MAX_WAIT_MAX_MS}，默认 30 分钟）；超时记警告后按当前状态强制推进。`),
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
 *   initializeAtShiftStart: boolean, autoAdvanceDay: boolean, autoSkipIdleDay: boolean,
 *   autoPauseWithoutWork: boolean, idlePollMs: number, maxWaitMs: number,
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
  const initializeAtShiftStart = setting(config.initializeAtShiftStart) !== false
  const autoAdvanceDay = setting(config.autoAdvanceDay) !== false
  const autoSkipIdleDay = setting(config.autoSkipIdleDay) !== false
  const autoPauseWithoutWork = setting(config.autoPauseWithoutWork) !== false

  const idlePollMs = Number(setting(config.idlePollMs) ?? 5_000)
  if (!Number.isInteger(idlePollMs) || idlePollMs < IDLE_POLL_MIN_MS || idlePollMs > IDLE_POLL_MAX_MS) {
    throw new AgentSoftwareError(
      'E_CONFIG',
      `idlePollMs 必须是 ${IDLE_POLL_MIN_MS}–${IDLE_POLL_MAX_MS} 的整数，收到 ${JSON.stringify(setting(config.idlePollMs))}。`,
    )
  }

  const maxWaitMs = Number(setting(config.maxWaitMs) ?? 1_800_000)
  if (!Number.isInteger(maxWaitMs) || maxWaitMs < MAX_WAIT_MIN_MS || maxWaitMs > MAX_WAIT_MAX_MS) {
    throw new AgentSoftwareError(
      'E_CONFIG',
      `maxWaitMs 必须是 ${MAX_WAIT_MIN_MS}–${MAX_WAIT_MAX_MS} 的整数，收到 ${JSON.stringify(setting(config.maxWaitMs))}。`,
    )
  }

  return {
    tickMs,
    startHour,
    endHour,
    timezone,
    autoStart,
    initializeAtShiftStart,
    autoAdvanceDay,
    autoSkipIdleDay,
    autoPauseWithoutWork,
    idlePollMs,
    maxWaitMs,
  }
}
