/**
 * config.js — live settings for agent-software-session-ui.
 *
 * Three tunables, all validated by the exported `Config` schema so a bad
 * `cordis.patch.yml` value fails loudly instead of silently paging wrong:
 *
 * - `pageSize`: how many events one `activity.page` call returns (10–200).
 * - `titleSync`: whether the Host may pin employee session titles to the
 *   employee name through the `sessionTitle` service. Owners can turn the
 *   rename behavior off entirely without losing the activity page.
 * - `maxBodyChars`: per-bubble body truncation. The bubble always reports the
 *   original length (`bodyChars`) so a truncation is visible, never silent.
 *
 * @module agent-software-session-ui/config
 */
import { loadShipped } from './shipped.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Live plugin settings schema (exported for loader-side validation). */
export const Config = z.object({
  pageSize: z.number().default(50)
    .description('员工动态页每次加载的事件条数（范围 10–200；越界回退默认 50）。“加载更早”按同一大小翻页。'),
  titleSync: z.boolean().default(true)
    .description('允许本插件把员工会话的标题固定为员工名（角色 id，例如 CEO）。关闭后只显示映射，不改标题。'),
  titleSyncIntervalMs: z.number().default(60000)
    .description('会话名自动对齐的周期（毫秒，范围 10000–3600000；0 关闭周期对齐）。激活时立即对齐一次，之后按此周期补漏（例如试跑中途新招聘的会话）。'),
  maxBodyChars: z.number().default(2000)
    .description('单条气泡正文的最大字符数（范围 200–20000；越界回退默认 2000）；超出时截断并显示原始长度。'),
})

/** Defaults, used when a field is absent or unusable. */
export const DEFAULTS = Object.freeze({ pageSize: 50, titleSync: true, titleSyncIntervalMs: 60000, maxBodyChars: 2000 })

/**
 * Read one live configuration value off either a plain object or a reactive
 * holder (`value.get()`), the same shape the panel tolerates.
 *
 * @param {unknown} value config value or holder
 * @returns {unknown} plain value
 */
export function setting(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

/**
 * Normalize the live configuration.
 *
 * A missing or out-of-range field falls back to the default rather than
 * rejecting: a stale value left by an older bundle version must not stop the
 * plugin from activating.
 *
 * @param {Record<string, unknown>} [config] live plugin configuration
 * @returns {{ pageSize: number, titleSync: boolean, maxBodyChars: number }} normalized settings
 */
export function readConfig(config = {}) {
  const pageSize = Number(setting(config?.pageSize))
  const maxBodyChars = Number(setting(config?.maxBodyChars))
  const interval = Number(setting(config?.titleSyncIntervalMs))
  return {
    pageSize: Number.isInteger(pageSize) && pageSize >= 10 && pageSize <= 200 ? pageSize : DEFAULTS.pageSize,
    titleSync: setting(config?.titleSync) !== false,
    titleSyncIntervalMs: Number.isInteger(interval)
      && (interval === 0 || (interval >= 10_000 && interval <= 3_600_000))
      ? interval
      : DEFAULTS.titleSyncIntervalMs,
    maxBodyChars: Number.isInteger(maxBodyChars) && maxBodyChars >= 200 && maxBodyChars <= 20000
      ? maxBodyChars
      : DEFAULTS.maxBodyChars,
  }
}
