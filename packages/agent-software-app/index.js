/**
 * agent-software-app — the meta bundle for the P1 core combination.
 *
 * It has no working behaviour: no tools, no data, no clock. Its package
 * manifest declares the composition (as optional peer dependencies, so
 * installing it never reaches a registry) and `apply()` runs one self-check
 * that names every missing package and what stops working.
 *
 * @module agent-software-app
 */
import { AgentSoftwareError, messageOf } from './lib/errors.js'
import { Config, readConfig } from './lib/config.js'
import { COMPANIONS, selfCheck } from './lib/companions.js'

/** Cordis diagnostic name (must match the package name). */
export const name = 'agent-software-app'

/** Required services: none — the whole point is to run and report what is absent. */
export const inject = []

export { Config, COMPANIONS }

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {Record<string, unknown>} config live plugin configuration
 * @returns {void}
 * @throws {AgentSoftwareError} `E_CONFIG`, `E_SERVICE_EXISTS`, or `E_COMPANIONS` in strict mode
 */
/**
 * Self-registration descriptor for the unified panel. Must match the panel
 * seed exactly; registration is an idempotent no-op on a normal profile.
 */
export const PANEL_ENTRY = Object.freeze({
  "entryId": "agent-software-app",
  "service": "agentSoftwareApp",
  "page": "overview",
  "method": "check",
  "takesRole": false,
  "packageName": "agent-software-app",
  "zh": "组合自检",
  "en": "Composition check"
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

  if (ctx.get('agentSoftwareApp') !== undefined) {
    throw new AgentSoftwareError(
      'E_SERVICE_EXISTS',
      'agentSoftwareApp 已被另一个插件注册；请只启用一个 agent-software-app。',
    )
  }

  const report = selfCheck(ctx, { language: settings.language })
  if (settings.strict && report.missing.some(item => item.required)) {
    throw new AgentSoftwareError(
      'E_COMPANIONS',
      `核心组合缺少必需包（strict=true）：\n${report.summary}`,
      { details: { missing: report.missing } },
    )
  }

  const service = {
    /**
     * Re-run the self-check against the current profile (never cached).
     *
     * @returns {object} report
     */
    check() {
      return selfCheck(ctx, { language: settings.language })
    },

    /**
     * One human-readable line per companion and its state.
     *
     * @returns {string} report text
     */
    summary() {
      return selfCheck(ctx, { language: settings.language }).summary
    },

    /** Composition metadata without touching the live context. */
    companions: COMPANIONS.map(companion => ({ ...companion })),
  }

  try {
    ctx.provide('agentSoftwareApp', service)
  } catch (error) {
    throw new AgentSoftwareError(
      'E_SERVICE_EXISTS',
      `注册 agentSoftwareApp 失败（同名服务已存在）：${messageOf(error)}`,
      { cause: error },
    )
  }

  try {
    if (report.ok) {
      ctx.logger?.info?.(`[agent-software-app] ${report.summary}`)
    } else {
      ctx.logger?.warn?.(`[agent-software-app] ${report.summary}`)
    }
  } catch {}
}
