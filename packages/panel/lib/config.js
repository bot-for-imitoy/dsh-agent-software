/**
 * config.js — the panel's own settings and its page catalogue.
 *
 * The panel keeps exactly two live settings:
 *
 * - `hiddenPanels`: page ids the user chose to hide. The empty array means
 *   "hide nothing"; the semantic is therefore *which pages are hidden*, not
 *   which are shown. A page id that no longer exists is ignored.
 * - `devMode`: reveals the developer page and admits `dev()` calls on the Host.
 *
 * Both fields are `.volatile()`, so DSH renders an automatic settings page for
 * this plugin as a fallback: visibility and devMode stay editable even when the
 * panel UI itself is broken. The panel's own settings page edits the same two
 * fields through its settings proxy, so the values stay in sync at both places.
 *
 * @module agent-software-panel/config
 */
import { loadShipped } from './shipped.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/**
 * Pages the panel can render, in tab order. `dev` is not listed as hideable:
 * `devMode` alone decides whether it exists. `settings` is never hideable — it
 * is the page that lets the user restore every other page.
 */
export const PANEL_PAGES = Object.freeze([
  Object.freeze({ id: 'overview', zh: '总览', en: 'Overview', hideable: true }),
  Object.freeze({ id: 'clock', zh: '时钟', en: 'Clock', hideable: true }),
  Object.freeze({ id: 'roles', zh: '角色', en: 'Roles', hideable: true }),
  Object.freeze({ id: 'customer', zh: '客户', en: 'Customer', hideable: true }),
  Object.freeze({ id: 'computers', zh: '电脑', en: 'Computers', hideable: true }),
  Object.freeze({ id: 'tools', zh: '工具', en: 'Tools', hideable: true }),
  Object.freeze({ id: 'dev', zh: '开发者', en: 'Developer', hideable: false }),
  Object.freeze({ id: 'settings', zh: '设置', en: 'Settings', hideable: false }),
])

/** Page ids that `hiddenPanels` may contain. */
export const HIDEABLE_PAGE_IDS = Object.freeze(
  PANEL_PAGES.filter(page => page.hideable && page.id !== 'settings').map(page => page.id),
)

/** Every known page id. */
export const PAGE_IDS = Object.freeze(PANEL_PAGES.map(page => page.id))

/** Live plugin settings. */
export const Config = z.object({
  hiddenPanels: z.array(z.string()).default([])
    .volatile()
    .description('隐藏的面板页 id（默认 [] 表示谁都不隐藏）。可选：overview、clock、roles、computers、tools。设置页与开发者页不受此字段影响。'),
  devMode: z.boolean().default(false)
    .volatile()
    .description('开发者模式：显示开发者页，并允许面板调用 Host 的 dev() 危险操作。关闭时 Host 直接拒绝 dev()。'),
})

/**
 * Read one value, unwrapping a schemastery volatile reference.
 *
 * @param {unknown} value raw setting
 * @returns {unknown} plain value
 */
export function setting(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

/**
 * Normalize the panel's live configuration.
 *
 * Unknown, duplicate, non-string and non-hideable page ids are dropped rather
 * than rejected: a stale value left by an older panel version must not stop the
 * panel from opening.
 *
 * @param {Record<string, unknown>} [config] live plugin configuration
 * @returns {{ hiddenPanels: string[], devMode: boolean }} normalized settings
 */
export function readPanelConfig(config = {}) {
  const raw = setting(config?.hiddenPanels)
  const seen = new Set()
  const hiddenPanels = []
  if (Array.isArray(raw)) {
    for (const value of raw) {
      if (typeof value !== 'string' || seen.has(value) || !HIDEABLE_PAGE_IDS.includes(value)) continue
      seen.add(value)
      hiddenPanels.push(value)
    }
  }
  return { hiddenPanels, devMode: setting(config?.devMode) === true }
}
