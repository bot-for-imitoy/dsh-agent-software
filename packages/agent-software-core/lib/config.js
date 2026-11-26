/**
 * config.js — live plugin settings for the core store.
 *
 * `Config` is the schema DSH renders on the plugin settings page (data
 * directory, language, backup options). `readConfig` normalizes and validates
 * the same values for `apply()` and for tests, so an invalid configuration
 * fails at activation instead of halfway through a write.
 *
 * @module agent-software-core/config
 */
import { existsSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadShipped } from './shipped.js'
import { CODES, AgentSoftwareError } from './errors.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Supported UI languages. */
export const LANGUAGES = ['zh-CN', 'en']

/** Supported archive formats (both are built from Node built-ins). */
export const BACKUP_FORMATS = ['tar.gz', 'tar']

/** Default data root relative to the user's home. */
export const DEFAULT_DATA_DIR = path.join('.dsh', 'agent-software')

/** Live plugin settings. */
export const Config = z.object({
  dataDir: z.string().default('')
    .description('数据根目录；留空表示 ~/.dsh/agent-software。支持 ~ 展开，相对路径按用户主目录解析。'),
  language: z.union([z.const('zh-CN'), z.const('en')]).default('zh-CN')
    .description('界面与期刊等面向用户文本的语言。'),
  templateDir: z.string().default('')
    .description('角色模板目录；留空表示插件自带的 data/templates（55 个模板）。'),
  backupDir: z.string().default('')
    .description('默认备份目录；留空表示每次导出都必须显式给出目标路径。'),
  backupFormat: z.union([z.const('tar.gz'), z.const('tar')]).default('tar.gz')
    .description('备份归档格式；tar.gz 用 gzip 压缩，tar 不压缩。'),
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
 * Expand `~` and resolve a configured path.
 *
 * An empty string maps to `fallback`. Relative paths resolve against the user's
 * home directory, not the process working directory: plugin configuration must
 * not change meaning when DSH is started elsewhere.
 *
 * @param {unknown} value raw setting
 * @param {string} home user home directory
 * @param {string} fallback absolute fallback
 * @returns {string} absolute path
 */
export function resolveConfiguredPath(value, home, fallback) {
  const text = String(value ?? '').trim()
  if (text === '') return fallback
  if (text.includes('\0')) {
    throw new AgentSoftwareError(CODES.CONFIG, `路径包含 NUL 字节，不能作为数据目录：${JSON.stringify(text)}`)
  }
  if (text === '~') return home
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.resolve(home, text.slice(2))
  return path.resolve(home, text)
}

/**
 * Normalize and validate plugin configuration.
 *
 * @param {Record<string, unknown>} config raw plugin configuration
 * @param {{ home?: string, bundledTemplateDir?: string }} [options] test seams
 * @returns {{
 *   dataDir: string, language: string, templateDir: string,
 *   backupDir: string, backupFormat: string,
 * }} normalized settings
 * @throws {AgentSoftwareError} when a value is invalid
 */
export function readConfig(config = {}, options = {}) {
  const home = path.resolve(options.home ?? os.homedir())
  const bundledTemplateDir = path.resolve(
    options.bundledTemplateDir ?? path.join(import.meta.dirname, '..', 'data', 'templates'),
  )

  const dataDir = resolveConfiguredPath(setting(config.dataDir), home, path.join(home, DEFAULT_DATA_DIR))
  if (dataDir === path.parse(dataDir).root) {
    throw new AgentSoftwareError(CODES.CONFIG, 'dataDir 不能是文件系统根目录，请指定一个专属子目录。')
  }
  if (existsSync(dataDir) && !statSync(dataDir).isDirectory()) {
    throw new AgentSoftwareError(CODES.CONFIG, `dataDir 已存在但不是目录：${dataDir}`)
  }

  const language = String(setting(config.language) ?? 'zh-CN').trim()
  if (!LANGUAGES.includes(language)) {
    throw new AgentSoftwareError(
      CODES.CONFIG,
      `language 必须是 ${LANGUAGES.map(item => `"${item}"`).join(' 或 ')}，收到 ${JSON.stringify(language)}。`,
    )
  }

  const backupFormat = String(setting(config.backupFormat) ?? 'tar.gz').trim()
  if (!BACKUP_FORMATS.includes(backupFormat)) {
    throw new AgentSoftwareError(
      CODES.CONFIG,
      `backupFormat 必须是 ${BACKUP_FORMATS.map(item => `"${item}"`).join(' 或 ')}，收到 ${JSON.stringify(backupFormat)}。`,
    )
  }

  const configuredTemplateDir = String(setting(config.templateDir) ?? '').trim()
  const templateDir = configuredTemplateDir === ''
    ? bundledTemplateDir
    : resolveConfiguredPath(configuredTemplateDir, home, bundledTemplateDir)
  if (!existsSync(templateDir) || !statSync(templateDir).isDirectory()) {
    throw new AgentSoftwareError(CODES.CONFIG, `templateDir 不存在或不是目录：${templateDir}`)
  }

  const backupDir = resolveConfiguredPath(setting(config.backupDir), home, '')

  return { dataDir, language, templateDir, backupDir, backupFormat }
}
