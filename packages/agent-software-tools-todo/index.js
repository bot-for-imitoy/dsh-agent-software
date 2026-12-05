/**
 * agent-software-tools-todo — a per-role todo list for the simulated company:
 * `todo_add`, `todo_list`, `todo_update`, and `todo_delete`.
 *
 * Identity comes only from `agentSoftwareRoles.resolveCaller(agent)`; todos are
 * stored only through `agentSoftwareStore`; reminders go through
 * `companyClock.scheduleTimer`. All three services are optional at the Cordis
 * level — a missing one degrades the tool with a stable error code instead of
 * crashing the Host. Reminders are best-effort: an item is always saved, even
 * when no clock is available.
 *
 * @module agent-software-tools-todo
 */
import { loadShipped } from './lib/shipped.js'
import { createTools } from './lib/tools.js'
import { panel } from './lib/panel.js'
import { DEFAULT_MAX_ITEMS, DEFAULT_REMIND_MINUTES, DEFAULT_WAKE_MAX_CHARS, resumeReminders } from './lib/todo.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-tools-todo'

/** Required services: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. */
export const Config = z.object({
  defaultRemindMinutes: z.number().default(DEFAULT_REMIND_MINUTES)
    .description('新增待办时默认提前多少分钟提醒（0–10080）。待办自己的 remindMinutes 优先。'),
  maxItems: z.number().default(DEFAULT_MAX_ITEMS)
    .description('每个角色最多保留多少条待办；达到上限后 todo_add 返回 E_TODO_LIMIT。'),
  wakeMaxChars: z.number().default(DEFAULT_WAKE_MAX_CHARS)
    .description('提醒唤醒消息里引用待办正文的字符上限；完整提醒始终写入收件箱。'),
})

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {{ defaultRemindMinutes: number, maxItems: number, wakeMaxChars: number }} config live plugin configuration
 * @returns {void}
 */
/**
 * Self-registration descriptor: must match the roles seed exactly. The roles
 * service starts with the seed, so this is an idempotent no-op on a normal
 * load and the fallback for profiles that load this package without roles.
 */
export const TOOL_PROVIDER = Object.freeze({
  "service": "agentSoftwareTodo",
  "plugin": "agent-software-tools-todo",
  "tools": [
    "todo_add",
    "todo_list",
    "todo_update",
    "todo_delete"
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
  "entryId": "agent-software-tools-todo",
  "service": "agentSoftwareTodo",
  "page": "tools",
  "method": "panel",
  "takesRole": true,
  "packageName": "agent-software-tools-todo",
  "zh": "待办",
  "en": "Todos"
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-todo] ${message}`, error)
    else if (level === 'error') console.error(`[tools-todo] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-todo] ${message}`, error ?? '')
  }

  /** Item id → clock timer id, so unload can cancel every pending reminder. */
  const state = { timers: new Map() }

  const store = ctx.get('agentSoftwareStore')
  if (store === undefined || store === null) {
    log('warn', 'agentSoftwareStore 不可用：todo_* 将返回 E_NO_STORE')
  }
  const roles = ctx.get('agentSoftwareRoles')
  if (roles === undefined || roles === null) {
    log('warn', 'agentSoftwareRoles 不可用：todo_* 将返回 E_NO_ROLE')
  }
  const clock = ctx.get('companyClock')
  if (clock === undefined || clock === null) {
    log('warn', 'companyClock 不可用：待办仍可保存，但提醒不会注册（reminder.code = E_NO_CLOCK）')
  }

  // Optional provider service: the roles plugin probes `agentSoftwareTodo`
  // when it resolves a role's tool set, and a future panel can read one role's
  // todos without duplicating the storage rules.
  const provider = {
    plugin: name,
    tools: ['todo_add', 'todo_list', 'todo_update', 'todo_delete'],
    panel(roleId) {
      return panel({ store: ctx.get('agentSoftwareStore'), roleId, clock: ctx.get('companyClock') })
    },
  }
  if (ctx.get('agentSoftwareTodo') !== undefined) {
    log('warn', 'agentSoftwareTodo 已存在，跳过重复注册')
  } else {
    try {
      ctx.provide('agentSoftwareTodo', provider)
    } catch (error) {
      log('warn', '注册 agentSoftwareTodo 失败（工具不受影响）', error)
    }
  }

  const tools = createTools({ ctx, getConfig: () => config, log, state })
  for (const tool of tools) ctx.tools.register(tool)

  // Cancel pending timers when the plugin unloads. The clock may disappear
  // between registrations, so every lookup and call is guarded.
  ctx.effect?.(() => () => {
    for (const timerId of [...state.timers.values()]) {
      try {
        const current = ctx.get('companyClock')
        if (typeof current?.cancelTimer === 'function') current.cancelTimer(timerId)
      } catch (error) {
        log('warn', `卸载时取消定时器 ${timerId} 失败`, error)
      }
    }
    state.timers.clear()
  })

  // TODO-1: rebuild every role's reminder timers. Timers live only in the
  // clock's memory, so a reload would otherwise leave a future reminder
  // unscheduled and a past one silently undelivered. Future items are re-armed;
  // past ones get `reminder.code = 'E_MISSED'` and stay visible in `panel()`.
  const resumeAll = () => {
    const liveStore = ctx.get('agentSoftwareStore')
    if (liveStore === undefined || liveStore === null) return
    const liveClock = ctx.get('companyClock')
    const liveRoles = ctx.get('agentSoftwareRoles')
    let roleIds = []
    try {
      const listed = typeof liveStore.list === 'function' ? liveStore.list('roles') : []
      roleIds = Array.isArray(listed) ? listed.filter(id => typeof id === 'string' && id !== '') : []
    } catch (error) {
      log('warn', '重排待办提醒时无法列出角色目录', error)
      return
    }
    let armed = 0
    let missed = 0
    for (const roleId of roleIds) {
      try {
        const counts = resumeReminders({
          store: liveStore,
          clock: liveClock,
          roles: liveRoles,
          timers: state.timers,
          config,
          log,
          roleId,
        })
        armed += counts.armed
        missed += counts.missed
      } catch (error) {
        log('warn', `重排角色 ${roleId} 的待办提醒失败`, error)
      }
    }
    if (armed > 0 || missed > 0) {
      log('info', `启动重排待办提醒：${armed} 条重新注册，${missed} 条标记 E_MISSED（停机期间已过期）`)
    }
  }
  try {
    resumeAll()
  } catch (error) {
    log('warn', '启动重排待办提醒失败（工具不受影响）', error)
  }

  log('info', `ready；${tools.length} 个工具，默认提前 ${config.defaultRemindMinutes} 分钟提醒，上限 ${config.maxItems} 条`)
}
