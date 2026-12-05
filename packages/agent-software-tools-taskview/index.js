/**
 * agent-software-tools-taskview — company-wide read-only views.
 *
 * Four tools: `company_overview`, `company_roster`, `company_todos`,
 * `company_tasks`. They read `agentSoftwareRoles` when present and fall back to
 * `roles/<id>/profile.json` + `state.json` when it is not. They never write:
 * every handler only uses `readJson` / `readJsonl` / `list` / `companyState`
 * (asserted by the unit tests).
 *
 * This is the P2 fix for P1's `E_NO_ROLE` limitation — the human main session
 * can inspect the company without being mapped to a role.
 *
 * @module agent-software-tools-taskview
 */
import { loadShipped } from './lib/shipped.js'
import {
  DEFAULT_MAX_ROWS, DEFAULT_PREVIEW_CHARS, companyOverview, companyRoster, companyTasks, companyTodos, normalizeConfig,
} from './lib/view.js'
import { createTools, TOOL_NAMES } from './lib/tools.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-tools-taskview'

/** Required services: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. */
export const Config = z.object({
  maxRows: z.number().default(DEFAULT_MAX_ROWS)
    .description('每个视图最多返回多少行（1–2000）；limit 参数不能超过它。'),
  includeRetired: z.boolean().default(false)
    .description('花名册/总览默认是否包含已离职角色；工具参数可以覆盖花名册。'),
  todoPreviewChars: z.number().default(DEFAULT_PREVIEW_CHARS)
    .description('company_todos 里待办正文预览的最大字符数（0–2000）。'),
})

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {object} config live plugin configuration
 * @returns {void}
 */
/**
 * Self-registration descriptor: must match the roles seed exactly. The roles
 * service starts with the seed, so this is an idempotent no-op on a normal
 * load and the fallback for profiles that load this package without roles.
 */
export const TOOL_PROVIDER = Object.freeze({
  "service": "agentSoftwareTaskview",
  "plugin": "agent-software-tools-taskview",
  "tools": [
    "company_overview",
    "company_roster",
    "company_todos",
    "company_tasks"
  ],
  "always": true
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
  "entryId": "agent-software-tools-taskview",
  "service": "agentSoftwareTaskview",
  "page": "tools",
  "method": "panel",
  "takesRole": false,
  "packageName": "agent-software-tools-taskview",
  "zh": "任务总览",
  "en": "Task view"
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-taskview] ${message}`, error)
    else if (level === 'error') console.error(`[tools-taskview] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-taskview] ${message}`, error ?? '')
  }

  const getConfig = () => config
  const normalized = normalizeConfig(config)
  if (ctx.get('agentSoftwareStore') === undefined || ctx.get('agentSoftwareStore') === null) {
    log('warn', 'agentSoftwareStore 不可用：公司视图将返回 E_NO_STORE')
  }
  if (ctx.get('agentSoftwareRoles') === undefined || ctx.get('agentSoftwareRoles') === null) {
    log('warn', 'agentSoftwareRoles 不可用：花名册将退回扫描 roles/*/profile.json + state.json')
  }

  const env = { ctx, getConfig, log }
  const service = {
    plugin: name,
    tools: [...TOOL_NAMES],
    overview(args = {}) {
      return companyOverview(args, env)
    },
    roster(args = {}) {
      return companyRoster(args, env)
    },
    todos(args = {}) {
      return companyTodos(args, env)
    },
    tasks(args = {}) {
      return companyTasks(args, env)
    },
    panel() {
      return {
        plugin: name,
        tools: [...TOOL_NAMES],
        maxRows: normalized.maxRows,
        includeRetired: normalized.includeRetired,
        todoPreviewChars: normalized.todoPreviewChars,
        readOnly: true,
      }
    },
  }

  if (ctx.get('agentSoftwareTaskview') !== undefined) {
    log('warn', 'agentSoftwareTaskview 已存在，跳过重复注册')
  } else {
    try {
      ctx.provide('agentSoftwareTaskview', service)
    } catch (error) {
      log('warn', '注册 agentSoftwareTaskview 失败（工具不受影响）', error)
    }
  }

  const tools = createTools(env)
  for (const tool of tools) ctx.tools.register(tool)
  log('info', `ready；${tools.length} 个只读视图（${TOOL_NAMES.join(', ')}），maxRows=${normalized.maxRows}`)
}
