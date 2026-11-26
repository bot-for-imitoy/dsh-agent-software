/**
 * templates.js — load and validate the role template library.
 *
 * Each template is one JSON file under `data/templates/` (the 55 entries were
 * imported from the upstream AgentSoftware project; see `data/TEMPLATES.md`).
 * Validation names the offending file and, for multi-entry inputs, the index,
 * so a broken template is actionable instead of failing with `undefined is not
 * a string` later during hire.
 *
 * @module agent-software-core/templates
 */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { AgentSoftwareError, CODES, messageOf } from './errors.js'

/** Fields every template must have. */
export const REQUIRED_STRING_FIELDS = ['id', 'title', 'responsibilities']
/** Fields that must be arrays of non-empty strings when present. */
export const STRING_ARRAY_FIELDS = ['skills', 'interestKeywords', 'defaultTools']

/** Template id shape (used for file names and journal paths). */
export const TEMPLATE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

/**
 * Validate one template object.
 *
 * @param {unknown} candidate parsed JSON value
 * @param {string} source human-readable origin (file name) for errors
 * @returns {object} the template, unchanged
 * @throws {AgentSoftwareError} `E_TEMPLATE` listing every problem
 */
export function validateTemplate(candidate, source) {
  const problems = []
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new AgentSoftwareError(CODES.TEMPLATE, `模板 ${source} 必须是 JSON 对象，收到 ${Array.isArray(candidate) ? 'array' : typeof candidate}。`)
  }
  for (const field of REQUIRED_STRING_FIELDS) {
    const value = candidate[field]
    if (typeof value !== 'string' || value.trim() === '') problems.push(`缺少非空字符串字段 ${field}`)
  }
  if (typeof candidate.id === 'string' && !TEMPLATE_ID_PATTERN.test(candidate.id)) {
    problems.push(`id ${JSON.stringify(candidate.id)} 不匹配 ${TEMPLATE_ID_PATTERN}`)
  }
  for (const field of STRING_ARRAY_FIELDS) {
    const value = candidate[field]
    if (value === undefined) continue
    if (!Array.isArray(value)) {
      problems.push(`${field} 必须是字符串数组`)
      continue
    }
    const bad = value.findIndex(item => typeof item !== 'string' || item.trim() === '')
    if (bad >= 0) problems.push(`${field}[${bad}] 必须是非空字符串`)
  }
  for (const field of ['titleZh', 'personaName', 'group', 'personality', 'systemPromptExtra']) {
    const value = candidate[field]
    if (value !== undefined && typeof value !== 'string') problems.push(`${field} 必须是字符串`)
  }
  if (problems.length > 0) {
    throw new AgentSoftwareError(
      CODES.TEMPLATE,
      `模板 ${source}（id=${JSON.stringify(candidate.id ?? null)}）字段非法：${problems.join('；')}`,
      { details: { source, id: candidate.id, problems } },
    )
  }
  return candidate
}

/**
 * Load every `*.json` template from one directory.
 *
 * @param {string} dir absolute template directory
 * @param {{ expectedCount?: number, readFile?: typeof readFileSync, readdir?: typeof readdirSync }} [options] test seams
 * @returns {object[]} templates sorted by id
 * @throws {AgentSoftwareError} when the directory is empty, a file is invalid, or ids collide
 */
export function loadTemplates(dir, options = {}) {
  const readdir = options.readdir ?? readdirSync
  const readFile = options.readFile ?? readFileSync
  let files
  try {
    files = readdir(dir).filter(name => typeof name === 'string' && name.endsWith('.json')).sort()
  } catch (error) {
    throw new AgentSoftwareError(CODES.TEMPLATE, `无法读取模板目录 ${dir}：${messageOf(error)}`, { cause: error })
  }
  if (files.length === 0) {
    throw new AgentSoftwareError(CODES.TEMPLATE, `模板目录 ${dir} 里没有任何 .json 模板。`)
  }

  const templates = []
  const seen = new Map()
  for (const file of files) {
    const fullPath = path.join(dir, file)
    let parsed
    try {
      parsed = JSON.parse(readFile(fullPath, 'utf8'))
    } catch (error) {
      throw new AgentSoftwareError(CODES.TEMPLATE, `模板文件 ${fullPath} 不是合法 JSON：${messageOf(error)}`, { cause: error })
    }
    const template = validateTemplate(parsed, file)
    if (seen.has(template.id)) {
      throw new AgentSoftwareError(
        CODES.TEMPLATE,
        `模板 id 重复：${template.id}（${seen.get(template.id)} 与 ${file}）`,
        { details: { id: template.id, files: [seen.get(template.id), file] } },
      )
    }
    seen.set(template.id, file)
    templates.push(template)
  }

  if (options.expectedCount !== undefined && templates.length !== options.expectedCount) {
    throw new AgentSoftwareError(
      CODES.TEMPLATE,
      `模板数量应为 ${options.expectedCount}，实际 ${templates.length}（目录 ${dir}）。`,
      { details: { expected: options.expectedCount, actual: templates.length } },
    )
  }

  return templates.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
}
