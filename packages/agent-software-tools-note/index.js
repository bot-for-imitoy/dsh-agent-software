/**
 * agent-software-tools-note — role-scoped Markdown notes for the simulated
 * company: `note_write`, `note_read`, `note_list`, and `note_search`.
 *
 * Identity comes only from `agentSoftwareRoles.resolveCaller(agent)`; notes
 * live under `roles/<roleId>/notes/*.md` and are reached through
 * `agentSoftwareStore` for the data root (see `lib/note.js` for why Markdown
 * uses `node:fs`).
 *
 * @module agent-software-tools-note
 */
import { loadShipped } from './lib/shipped.js'
import { createTools } from './lib/tools.js'
import { listNoteNames, noteDetail, noteIndex, ROLE_ID_PATTERN } from './lib/note.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-tools-note'

/** Required services: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. */
export const Config = z.object({
  maxNoteBytes: z.number().default(65_536)
    .description('单条笔记正文的 UTF-8 字节上限；超出返回 E_TOO_LARGE。'),
  maxNotes: z.number().default(200)
    .description('每个角色最多保留的笔记条数；写满后返回 E_NOTE_LIMIT。'),
  searchSnippetRadius: z.number().default(60).min(20).max(200)
    .description('note_search 摘要里命中位置前后保留的字符数（20–200）。'),
})

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {{ maxNoteBytes: number, maxNotes: number, searchSnippetRadius: number }} config live plugin configuration
 * @returns {void}
 */
/**
 * Self-registration descriptor: must match the roles seed exactly. The roles
 * service starts with the seed, so this is an idempotent no-op on a normal
 * load and the fallback for profiles that load this package without roles.
 */
export const TOOL_PROVIDER = Object.freeze({
  "service": "agentSoftwareNote",
  "plugin": "agent-software-tools-note",
  "tools": [
    "note_write",
    "note_read",
    "note_list",
    "note_search",
    "note_edit",
    "note_delete"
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
  "entryId": "agent-software-tools-note",
  "service": "agentSoftwareNote",
  "page": "tools",
  "method": "panel",
  "takesRole": true,
  "packageName": "agent-software-tools-note",
  "zh": "笔记",
  "en": "Notes"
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-note] ${message}`, error)
    else if (level === 'error') console.error(`[tools-note] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-note] ${message}`, error ?? '')
  }

  const getConfig = () => config

  // The tools resolve both optional services per call, so a missing service
  // degrades to a stable error code instead of breaking plugin activation.
  if (ctx.get('agentSoftwareStore') === undefined || ctx.get('agentSoftwareStore') === null) {
    log('warn', 'agentSoftwareStore 不可用：笔记工具将返回 E_NO_STORE')
  }
  if (ctx.get('agentSoftwareRoles') === undefined || ctx.get('agentSoftwareRoles') === null) {
    log('warn', 'agentSoftwareRoles 不可用：笔记工具将返回 E_NO_ROLE')
  }

  // Optional provider service: the roles plugin probes `agentSoftwareNote`
  // when it resolves a role's tool set; the company panel uses `panel()` for
  // note counts, `list()` for metadata + summaries (no bodies), and `read()`
  // only when the user expands one note.
  const provider = {
    plugin: name,
    tools: ['note_write', 'note_read', 'note_list', 'note_search', 'note_edit', 'note_delete'],
    panel(roleId) {
      if (typeof roleId !== 'string' || roleId === '') {
        return { ok: false, code: 'E_BAD_ARGS', error: 'roleId 不能为空', notes: [] }
      }
      const store = ctx.get('agentSoftwareStore')
      if (store === undefined || store === null) {
        return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用', notes: [] }
      }
      try {
        const notes = listNoteNames(store, roleId)
        return { ok: true, count: notes.length, notes }
      } catch (error) {
        return { ok: false, code: 'E_STORE', error: error instanceof Error ? error.message : String(error), notes: [] }
      }
    },
    /**
     * Read-only note index for the company panel.
     *
     * @param {string} roleId role id
     * @param {{ limit?: number, summaryChars?: number }} [options] page and summary sizes
     * @returns {object} `{ ok, count, notes }`, never throws
     */
    list(roleId, options = {}) {
      if (typeof roleId !== 'string' || !ROLE_ID_PATTERN.test(roleId)) {
        return { ok: false, code: 'E_BAD_ARGS', error: 'roleId 不是合法的角色 id', notes: [], count: 0 }
      }
      const store = ctx.get('agentSoftwareStore')
      if (store === undefined || store === null) {
        return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用', notes: [], count: 0 }
      }
      try {
        return { ok: true, ...noteIndex(store, roleId, options) }
      } catch (error) {
        return { ok: false, code: 'E_STORE', error: error instanceof Error ? error.message : String(error), notes: [], count: 0 }
      }
    },
    /**
     * Read one note's full body on demand.
     *
     * @param {string} roleId role id
     * @param {string} name note file name
     * @returns {object} `{ ok, name, title, tags, created, updated, content, bytes }`, never throws
     */
    read(roleId, name) {
      if (typeof roleId !== 'string' || !ROLE_ID_PATTERN.test(roleId)) {
        return { ok: false, code: 'E_BAD_ARGS', error: 'roleId 不是合法的角色 id' }
      }
      const store = ctx.get('agentSoftwareStore')
      if (store === undefined || store === null) {
        return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用' }
      }
      try {
        return { ok: true, ...noteDetail(store, roleId, name) }
      } catch (error) {
        return {
          ok: false,
          code: error?.code ?? 'E_STORE',
          error: error instanceof Error ? error.message : String(error),
          ...(error?.extra ?? {}),
        }
      }
    },
  }
  if (ctx.get('agentSoftwareNote') !== undefined) {
    log('warn', 'agentSoftwareNote 已存在，跳过重复注册')
  } else {
    try {
      ctx.provide('agentSoftwareNote', provider)
    } catch (error) {
      log('warn', '注册 agentSoftwareNote 失败（工具不受影响）', error)
    }
  }

  const tools = createTools({ ctx, getConfig, log })
  for (const tool of tools) ctx.tools.register(tool)
  log('info', `ready；${tools.length} 个工具，单条上限 ${config?.maxNoteBytes ?? 65_536} 字节，每角色 ${config?.maxNotes ?? 200} 条`)
}
