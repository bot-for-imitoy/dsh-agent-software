/**
 * agent-software-tools-time — time, rest, and reminders for the simulated
 * company: `get_time`, `take_rest`, and `set_reminder`.
 *
 * `companyClock` is the only hard service at call time; `agentSoftwareStore`
 * and `agentSoftwareRoles` are optional and degrade to stable error codes or
 * empty reminder lists. Timers registered by this plugin are tracked in
 * `state.timers` and cancelled when the plugin unloads.
 *
 * @module agent-software-tools-time
 */
import { loadShipped } from './lib/shipped.js'
import { createTools } from './lib/tools.js'
import { CODES, groupReminders, readReminderDoc, resumeReminders, shiftOf } from './lib/time.js'
import { limitsOf, serviceOf } from './lib/time.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-tools-time'

/** Required services: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. */
export const Config = z.object({
  maxReminders: z.number().default(100)
    .description('每个角色未触发提醒的上限；超过时 set_reminder 返回 E_REMINDER_LIMIT。已触发的旧记录会先被清理。'),
  maxTextChars: z.number().default(500)
    .description('单条提醒正文的长度上限（字符）；超长时 set_reminder 返回 E_BAD_ARGS。'),
  maxRestMinutes: z.number().default(480)
    .description('take_rest 允许的最长休息分钟数；超出时返回 E_BAD_ARGS。'),
})

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {{ maxReminders: number, maxTextChars: number, maxRestMinutes: number }} config live plugin configuration
 * @returns {void}
 */
/**
 * Self-registration descriptor: must match the roles seed exactly. The roles
 * service starts with the seed, so this is an idempotent no-op on a normal
 * load and the fallback for profiles that load this package without roles.
 */
export const TOOL_PROVIDER = Object.freeze({
  "service": "agentSoftwareTime",
  "plugin": "agent-software-tools-time",
  "tools": [
    "get_time",
    "take_rest",
    "set_reminder"
  ]
})

/**
 * Register this package's tools with the roles service when it appears.
 *
 * @param {any} ctx plugin context
 * @returns {void}
 */
function registerToolProvider(ctx) {
  const bind = target => {
    try {
      const roles = target?.get?.('agentSoftwareRoles')
      if (typeof roles?.registerToolProvider === 'function') roles.registerToolProvider(TOOL_PROVIDER)
    } catch {}
  }
  bind(ctx)
  if (ctx?.get?.('agentSoftwareRoles') === undefined) ctx.inject?.(['agentSoftwareRoles'], bind)
}

/**
 * Self-registration descriptor for the unified panel. Must match the panel
 * seed exactly; registration is an idempotent no-op on a normal profile.
 */
export const PANEL_ENTRY = Object.freeze({
  "entryId": "agent-software-tools-time",
  "service": "agentSoftwareTime",
  "page": "tools",
  "method": "panel",
  "takesRole": true,
  "packageName": "agent-software-tools-time",
  "zh": "时间与提醒",
  "en": "Time and reminders"
})

/**
 * Register this package's panel entry when the panel service appears.
 *
 * @param {any} ctx plugin context
 * @returns {void}
 */
function registerPanelEntry(ctx) {
  const bind = target => {
    try {
      const panel = target?.get?.('agentSoftwarePanel')
      if (typeof panel?.registerEntry === 'function') panel.registerEntry(PANEL_ENTRY)
    } catch {}
  }
  bind(ctx)
  if (ctx?.get?.('agentSoftwarePanel') === undefined) ctx.inject?.(['agentSoftwarePanel'], bind)
}

export function apply(ctx, config) {
  registerPanelEntry(ctx)
  registerToolProvider(ctx)
  ctx.inject?.(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  const log = (level, message, error) => {
    const sink = ctx.logger?.[level]
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-time] ${message}`, error)
    else if (level === 'error') console.error(`[tools-time] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-time] ${message}`, error ?? '')
  }

  const getConfig = () => config
  const state = { timers: new Set() }
  const limits = limitsOf(config)

  const store = serviceOf(ctx, 'agentSoftwareStore')
  if (store === undefined || store === null) {
    log('warn', 'agentSoftwareStore 不可用：take_rest/set_reminder 将返回 E_NO_STORE，get_time 仍可用（reminders 为空）')
  }
  const clock = serviceOf(ctx, 'companyClock')
  if (clock === undefined || clock === null) {
    log('warn', 'companyClock 不可用：三个工具都会返回 E_NO_CLOCK')
  }

  // Cancel every timer this plugin registered. The clock may already be gone
  // during unload, in which case its own dispose() clears the timers anyway.
  ctx.effect?.(() => () => {
    const live = serviceOf(ctx, 'companyClock')
    for (const id of [...state.timers]) {
      try {
        live?.cancelTimer?.(id)
      } catch (error) {
        log('warn', `取消提醒定时器 ${id} 失败`, error)
      }
      state.timers.delete(id)
    }
  })

  // Optional provider service: the roles plugin probes `agentSoftwareTime`
  // when it resolves a role's tool set; panel() is the time/reminder snapshot.
  const provider = {
    plugin: name,
    tools: ['get_time', 'take_rest', 'set_reminder'],
    panel(roleId) {
      const clock = ctx.get('companyClock')
      const usable = clock !== undefined && clock !== null && typeof clock.now === 'function'
      let now = null
      if (usable) {
        try {
          now = clock.now()
        } catch {
          now = null
        }
      }
      let reminders = []
      let missed = []
      let remindersError
      const store = ctx.get('agentSoftwareStore')
      if (typeof roleId === 'string' && roleId !== '' && store !== undefined && store !== null) {
        const read = readReminderDoc(store, roleId)
        if (read.ok) {
          const groups = groupReminders(read.doc.items, now?.iso ?? new Date().toISOString())
          reminders = groups.pending
          missed = groups.missed
        } else remindersError = { code: read.code, error: read.error }
      }
      const result = {
        ok: usable,
        now,
        shift: usable ? shiftOf(clock, log) : null,
        reminders,
        missed,
        missedCount: missed.length,
      }
      if (!usable) result.error = 'companyClock 不可用'
      if (!usable) result.code = 'E_NO_CLOCK'
      if (remindersError !== undefined) result.remindersError = remindersError
      return result
    },
  }
  if (ctx.get('agentSoftwareTime') !== undefined) {
    log('warn', 'agentSoftwareTime 已存在，跳过重复注册')
  } else {
    try {
      ctx.provide('agentSoftwareTime', provider)
    } catch (error) {
      log('warn', '注册 agentSoftwareTime 失败（工具不受影响）', error)
    }
  }

  const tools = createTools({ ctx, getConfig, log, state })
  for (const tool of tools) ctx.tools.register(tool)

  // TIME-2: rebuild every role's reminder timers. Timers live only in the
  // clock's memory, so after a reload/restart a future reminder would never
  // fire and a past one would stay invisible. `resumeReminders` re-arms the
  // future ones and stamps `E_MISSED` on the rest so they stay listed.
  // A missing store/clock is a degraded mode, not an error: the tools already
  // report E_NO_STORE / E_NO_CLOCK themselves.
  const resumeAll = () => {
    const liveStore = serviceOf(ctx, 'agentSoftwareStore')
    if (liveStore === undefined || liveStore === null) return
    const liveClock = serviceOf(ctx, 'companyClock')
    const liveRoles = serviceOf(ctx, 'agentSoftwareRoles')
    let roleIds = []
    try {
      const listed = typeof liveStore.list === 'function' ? liveStore.list('roles') : []
      roleIds = Array.isArray(listed) ? listed.filter(id => typeof id === 'string' && id !== '') : []
    } catch (error) {
      log('warn', '重排提醒时无法列出角色目录', error)
      return
    }
    let armed = 0
    let missed = 0
    let failed = 0
    for (const roleId of roleIds) {
      try {
        const counts = resumeReminders({
          store: liveStore,
          clock: liveClock,
          roles: liveRoles,
          state,
          log,
          roleId,
        })
        armed += counts.armed
        missed += counts.missed
        failed += counts.failed
      } catch (error) {
        log('warn', `重排角色 ${roleId} 的提醒失败`, error)
      }
    }
    if (armed > 0 || missed > 0 || failed > 0) {
      log('info', `启动重排提醒：${armed} 条重新注册，${missed} 条标记 ${CODES.MISSED}（停机期间已过期），${failed} 条失败`)
    }
  }
  try {
    resumeAll()
  } catch (error) {
    log('warn', '启动重排提醒失败（工具不受影响）', error)
  }

  log('info', `ready；${tools.length} 个工具，提醒上限 ${limits.maxReminders} 条/角色，正文上限 ${limits.maxTextChars} 字，休息上限 ${limits.maxRestMinutes} 分钟`)
}
