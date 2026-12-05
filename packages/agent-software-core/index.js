/**
 * agent-software-core — the data spine of the AgentSoftware plugin family.
 *
 * Provides one Cordis service, `agentSoftwareStore`, and no model-facing
 * tools. It owns the data root (`~/.dsh/agent-software` by default), atomic
 * JSON/JSONL IO, the journal, company state, the 55-entry role template
 * library imported from the upstream Java project, and a dependency-free
 * tar/tar.gz export used by the settings page.
 *
 * The service is the only supported way for the other `agent-software-*`
 * plugins to reach the data directory; they never compute paths themselves.
 *
 * @module agent-software-core
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentSoftwareError, CODES, messageOf } from './lib/errors.js'
import { Config, readConfig } from './lib/config.js'
import { loadTemplates } from './lib/templates.js'
import { createStore } from './lib/store.js'

/** Cordis diagnostic name (must match the package name). */
export const name = 'agent-software-core'

/** Required services: none. Everything this plugin needs is Node built-ins. */
export const inject = []

export { Config }

/**
 * Main plugin entry.
 *
 * Configuration is validated before anything is created, so an invalid
 * `dataDir`/`language`/`backupFormat` throws here instead of surfacing on the
 * first write. Templates are loaded and validated next: a malformed template
 * names its file and field. Only then is the service provided.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {Record<string, unknown>} config live plugin configuration
 * @returns {void}
 * @throws {AgentSoftwareError} `E_CONFIG`, `E_TEMPLATE`, or `E_SERVICE_EXISTS`
 */
/**
 * Self-registration descriptor for the unified panel. Must match the panel
 * seed exactly; registration is an idempotent no-op on a normal profile.
 */
export const PANEL_ENTRY = Object.freeze({
  "entryId": "agent-software-core",
  "service": "agentSoftwareStore",
  "page": "overview",
  "method": "panel",
  "takesRole": false,
  "packageName": "agent-software-core",
  "zh": "公司数据",
  "en": "Company data"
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
  ctx.inject?.(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  const settings = readConfig(config)
  const templates = loadTemplates(settings.templateDir)
  if (templates.length !== 55 && settings.templateDir === defaultTemplateDir()) {
    throw new AgentSoftwareError(
      CODES.TEMPLATE,
      `自带模板库应有 55 条，实际 ${templates.length} 条（${settings.templateDir}）。`,
    )
  }

  if (ctx.get('agentSoftwareStore') !== undefined) {
    throw new AgentSoftwareError(
      CODES.SERVICE_EXISTS,
      'agentSoftwareStore 已被另一个插件注册；请只启用一个 agent-software-core（或先卸载重复的插件）。',
    )
  }

  const store = createStore({
    root: settings.dataDir,
    language: settings.language,
    templates,
    getClock: () => ctx.get('companyClock'),
    backupFormat: settings.backupFormat,
    defaultBackupDir: settings.backupDir,
    logger: ctx.logger,
  })

  try {
    store.ensureLayout()
  } catch (error) {
    throw new AgentSoftwareError(CODES.IO, `无法初始化数据目录 ${settings.dataDir}：${messageOf(error)}`, { cause: error })
  }

  try {
    ctx.provide('agentSoftwareStore', store)
  } catch (error) {
    throw new AgentSoftwareError(
      CODES.SERVICE_EXISTS,
      `注册 agentSoftwareStore 失败（同名服务已存在）：${messageOf(error)}`,
      { cause: error },
    )
  }

  try {
    ctx.logger?.info?.(
      `[agent-software-core] ready; root=${settings.dataDir}, templates=${templates.length}, language=${settings.language}`,
    )
  } catch {}
}

/**
 * Absolute path of the bundled template directory.
 *
 * @returns {string} path
 */
function defaultTemplateDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'data', 'templates')
}
