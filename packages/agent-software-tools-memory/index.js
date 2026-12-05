/**
 * agent-software-tools-memory — per-role long-term memory.
 *
 * Five role-scoped tools: `remember`, `recall`, `memory_list`,
 * `memory_export`, `forget`. Memories live in
 * `roles/<roleId>/memory.jsonl` (the SPEC data layout), retrieval uses an
 * in-memory keyword inverted index (ASCII words + CJK bigrams), appends are
 * durable through the store, and deletes/exports are atomic rewrites.
 *
 * The optional `agentSoftwareMemory` service exposes the same operations by
 * role id for panels/scripts, without a model tool call.
 *
 * @module agent-software-tools-memory
 */
import { loadShipped } from './lib/shipped.js'
import {
  DEFAULT_DEDUPE_WINDOW_MS, DEFAULT_EXPORT_DIR, DEFAULT_LIST_LIMIT, DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_EXPORT_ENTRIES, DEFAULT_MAX_TEXT_CHARS, DEFAULT_RECALL_LIMIT, MAX_RECALL_LIMIT,
  ROLE_ID_PATTERN, exportForRole, forget, memoryCount, memoryExport, memoryForRole, memoryList,
  normalizeConfig, recall, remember,
} from './lib/memory.js'
import { createTools, TOOL_NAMES } from './lib/tools.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-tools-memory'

/** Required services: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. */
export const Config = z.object({
  maxEntries: z.number().default(DEFAULT_MAX_ENTRIES)
    .description('每个角色最多保留多少条记忆；达到上限后 remember 返回 E_MEMORY_LIMIT。'),
  maxTextChars: z.number().default(DEFAULT_MAX_TEXT_CHARS)
    .description('单条记忆正文的字符上限；超出返回 E_TOO_LARGE。'),
  maxTags: z.number().default(20)
    .description('单条记忆的标签上限。'),
  maxKeys: z.number().default(32)
    .description('单条记忆的显式关键词上限；自动提取也受此上限约束。'),
  defaultRecallLimit: z.number().default(DEFAULT_RECALL_LIMIT)
    .description('recall 未给 limit 时的返回条数（1–50）。'),
  maxRecallLimit: z.number().default(MAX_RECALL_LIMIT)
    .description('recall 允许的最大返回条数（1–50）。'),
  maxExportEntries: z.number().default(DEFAULT_MAX_EXPORT_ENTRIES)
    .description('一次导出最多包含多少条记忆。'),
  exportDir: z.string().default(DEFAULT_EXPORT_DIR)
    .description('默认导出目录（相对数据根），例如 exports/memory。'),
  dedupeWindowMs: z.number().default(DEFAULT_DEDUPE_WINDOW_MS)
    .description('相同正文的去重窗口（毫秒）；0 表示不去重。'),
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
  "service": "agentSoftwareMemory",
  "plugin": "agent-software-tools-memory",
  "tools": [
    "remember",
    "recall",
    "memory_list",
    "memory_export",
    "forget"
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
  "entryId": "agent-software-tools-memory",
  "service": "agentSoftwareMemory",
  "page": "tools",
  "method": "panel",
  "takesRole": false,
  "packageName": "agent-software-tools-memory",
  "zh": "长期记忆",
  "en": "Memory"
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-memory] ${message}`, error)
    else if (level === 'error') console.error(`[tools-memory] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-memory] ${message}`, error ?? '')
  }

  const getConfig = () => config
  const normalized = normalizeConfig(config)
  if (ctx.get('agentSoftwareStore') === undefined || ctx.get('agentSoftwareStore') === null) {
    log('warn', 'agentSoftwareStore 不可用：memory_* 将返回 E_NO_STORE')
  }
  if (ctx.get('agentSoftwareRoles') === undefined || ctx.get('agentSoftwareRoles') === null) {
    log('warn', 'agentSoftwareRoles 不可用：memory_* 将返回 E_NO_ROLE')
  }

  const env = { ctx, getConfig, log }
  const service = {
    plugin: name,
    tools: [...TOOL_NAMES],
    remember(roleId, input = {}) {
      return remember(input, { ...env, roleId })
    },
    recall(roleId, query, options = {}) {
      return recall({ ...options, query }, { ...env, roleId })
    },
    list(roleId, options = {}) {
      return memoryList(options, { ...env, roleId })
    },
    export(roleId, options = {}) {
      return memoryExport(options, { ...env, roleId })
    },
    forget(roleId, id) {
      return forget({ id }, { ...env, roleId })
    },
    /** Read-only view of one role's memories (panel helper). */
    forRole(roleId, limit = 20) {
      const store = ctx.get('agentSoftwareStore')
      if (store === undefined || store === null) {
        return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用', entries: [] }
      }
      return memoryForRole(store, roleId, limit)
    },
    /** Export content without writing a file (panel helper). */
    exportForRole(roleId, options = {}) {
      const store = ctx.get('agentSoftwareStore')
      if (store === undefined || store === null) {
        return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用' }
      }
      return exportForRole(store, roleId, options)
    },
    panel() {
      const store = ctx.get('agentSoftwareStore')
      const roles = ctx.get('agentSoftwareRoles')
      if (store === undefined || store === null) {
        return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用', count: 0, roles: [] }
      }
      let entries = []
      if (typeof roles?.list === 'function') {
        try {
          entries = roles.list()
        } catch {
          entries = []
        }
      }
      const counts = []
      for (const role of Array.isArray(entries) ? entries : []) {
        if (!ROLE_ID_PATTERN.test(String(role?.id ?? ''))) continue
        counts.push({ roleId: role.id, name: role.name, count: memoryCount(store, role.id) })
      }
      return {
        ok: true,
        total: counts.reduce((sum, role) => sum + role.count, 0),
        roles: counts,
        maxEntries: normalized.maxEntries,
        maxTextChars: normalized.maxTextChars,
        defaultRecallLimit: normalized.defaultRecallLimit,
        exportDir: normalized.exportDir,
        dedupeWindowMs: normalized.dedupeWindowMs,
      }
    },
  }

  if (ctx.get('agentSoftwareMemory') !== undefined) {
    log('warn', 'agentSoftwareMemory 已存在，跳过重复注册')
  } else {
    try {
      ctx.provide('agentSoftwareMemory', service)
    } catch (error) {
      log('warn', '注册 agentSoftwareMemory 失败（工具不受影响）', error)
    }
  }

  const tools = createTools(env)
  for (const tool of tools) ctx.tools.register(tool)
  log(
    'info',
    `ready；${tools.length} 个工具（${TOOL_NAMES.join(', ')}）；每角色上限 ${normalized.maxEntries} 条，`
    + `正文上限 ${normalized.maxTextChars} 字，导出目录 ${normalized.exportDir}`,
  )
}
