/**
 * config.js — meta-package settings.
 *
 * @module agent-software-app/config
 */
import { loadShipped } from './shipped.js'
import { AgentSoftwareError } from './errors.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Live plugin settings. */
export const Config = z.object({
  language: z.union([z.const('zh-CN'), z.const('en')]).default('zh-CN')
    .description('自检报告使用的语言。'),
  strict: z.boolean().default(false)
    .description('为 true 时，缺少任一元包视为必需的包就拒绝激活；默认只记录警告并在面板/日志里报告影响。'),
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
 * Normalize and validate meta-package configuration.
 *
 * @param {Record<string, unknown>} config raw plugin configuration
 * @returns {{ language: string, strict: boolean }} normalized settings
 * @throws {AgentSoftwareError} `E_CONFIG` for an unsupported language
 */
export function readConfig(config = {}) {
  const language = String(setting(config.language) ?? 'zh-CN').trim()
  if (language !== 'zh-CN' && language !== 'en') {
    throw new AgentSoftwareError('E_CONFIG', `language 必须是 "zh-CN" 或 "en"，收到 ${JSON.stringify(language)}。`)
  }
  return { language, strict: setting(config.strict) === true }
}
