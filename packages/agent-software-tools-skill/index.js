/**
 * agent-software-tools-skill — the company skill library (SKILL.md).
 *
 * Six role-facing tools: `skill_write`, `skill_read`, `skill_list`,
 * `skill_search`, `skill_attach`, `skill_detach`. Skills live under
 * `<data root>/skills/<id>/SKILL.md`; attach/detach updates the target role's
 * `profile.json` `skills` array while preserving the rest of the profile.
 *
 * Security: ids are restricted to one safe path segment, every resolved file is
 * checked with `path.relative` plus `realpath` (symlinks cannot escape
 * `skills/`), and SKILL.md writes are atomic.
 *
 * @module agent-software-tools-skill
 */
import { loadShipped } from './lib/shipped.js'
import {
  DEFAULT_MAX_SKILLS, DEFAULT_MAX_SKILL_BYTES, DEFAULT_SNIPPET_RADIUS,
  listSkillIds, normalizeConfig, readAllSkills, skillsForRole,
} from './lib/skill.js'
import { createTools, TOOL_NAMES } from './lib/tools.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Cordis diagnostic name. */
export const name = 'agent-software-tools-skill'

/** Required services: the tool registry. Everything else is optional. */
export const inject = ['tools']

/** Live plugin settings. */
export const Config = z.object({
  maxSkillBytes: z.number().default(DEFAULT_MAX_SKILL_BYTES)
    .description('单条 SKILL.md 正文的 UTF-8 字节上限；超出返回 E_TOO_LARGE。'),
  maxSkills: z.number().default(DEFAULT_MAX_SKILLS)
    .description('技能库最多保留多少条；达到上限后新建返回 E_SKILL_LIMIT。'),
  searchSnippetRadius: z.number().default(DEFAULT_SNIPPET_RADIUS)
    .description('skill_search 摘要里命中位置前后保留的字符数（20–200）。'),
  maxIdChars: z.number().default(64)
    .description('由 name 生成 id 时的最大长度（8–64）。'),
  managerTemplates: z.array(z.string()).default([])
    .description('可以给其他角色挂/摘技能的岗位模板 id（例如 ["HR"]）；默认为空：只有人类主会话能改其他角色。'),
  allowSelfAttach: z.boolean().default(false)
    .description('角色是否可以给自己挂/摘技能；默认 false（只有人类主会话/管理者）。'),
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
  "service": "agentSoftwareSkill",
  "plugin": "agent-software-tools-skill",
  "tools": [
    "skill_write",
    "skill_read",
    "skill_list",
    "skill_search",
    "skill_attach",
    "skill_detach"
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
  "entryId": "agent-software-tools-skill",
  "service": "agentSoftwareSkill",
  "page": "tools",
  "method": "panel",
  "takesRole": false,
  "packageName": "agent-software-tools-skill",
  "zh": "技能",
  "en": "Skills"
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
    if (typeof sink === 'function') sink.call(ctx.logger, `[tools-skill] ${message}`, error)
    else if (level === 'error') console.error(`[tools-skill] ${message}`, error ?? '')
    else if (level === 'warn') console.warn(`[tools-skill] ${message}`, error ?? '')
  }

  const getConfig = () => config
  const normalized = normalizeConfig(config)
  const store = ctx.get('agentSoftwareStore')
  if (store === undefined || store === null) {
    log('warn', 'agentSoftwareStore 不可用：skill_* 将返回 E_NO_STORE')
  }
  const roles = ctx.get('agentSoftwareRoles')
  if (roles === undefined || roles === null) {
    log('warn', 'agentSoftwareRoles 不可用：skill_attach/skill_detach 需要角色档案，可能返回 E_NO_ROLE')
  }

  const service = {
    plugin: name,
    tools: [...TOOL_NAMES],
    list({ tag, limit = 100 } = {}) {
      const currentStore = ctx.get('agentSoftwareStore')
      if (currentStore === undefined || currentStore === null) {
        return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用', skills: [] }
      }
      try {
        const wanted = typeof tag === 'string' ? tag.trim().toLowerCase() : ''
        const capped = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100
        const skills = readAllSkills(currentStore, () => {})
          .filter(entry => wanted === '' || entry.skill.tags.some(item => item.toLowerCase() === wanted))
          .slice(0, capped)
          .map(entry => ({
            id: entry.id,
            name: entry.skill.name,
            description: entry.skill.description,
            tags: entry.skill.tags,
            updated: entry.skill.updated,
          }))
        return { ok: true, count: skills.length, skills }
      } catch (error) {
        return { ok: false, code: 'E_STORE', error: error instanceof Error ? error.message : String(error), skills: [] }
      }
    },
    forRole(roleId) {
      const currentStore = ctx.get('agentSoftwareStore')
      if (currentStore === undefined || currentStore === null) {
        return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用', skills: [] }
      }
      return skillsForRole(currentStore, ctx.get('agentSoftwareRoles'), roleId)
    },
    panel() {
      const currentStore = ctx.get('agentSoftwareStore')
      if (currentStore === undefined || currentStore === null) {
        return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用', count: 0, skills: [] }
      }
      try {
        const ids = listSkillIds(currentStore)
        return {
          ok: true,
          count: ids.length,
          maxSkills: normalized.maxSkills,
          maxSkillBytes: normalized.maxSkillBytes,
          allowSelfAttach: normalized.allowSelfAttach,
          managerTemplates: normalized.managerTemplates,
          skills: ids.slice(0, 50),
        }
      } catch (error) {
        return { ok: false, code: 'E_STORE', error: error instanceof Error ? error.message : String(error), count: 0, skills: [] }
      }
    },
  }

  if (ctx.get('agentSoftwareSkill') !== undefined) {
    log('warn', 'agentSoftwareSkill 已存在，跳过重复注册')
  } else {
    try {
      ctx.provide('agentSoftwareSkill', service)
    } catch (error) {
      log('warn', '注册 agentSoftwareSkill 失败（工具不受影响）', error)
    }
  }

  const tools = createTools({ ctx, getConfig, log })
  for (const tool of tools) ctx.tools.register(tool)
  log('info', `ready；${tools.length} 个工具，技能上限 ${normalized.maxSkills} 条，正文上限 ${normalized.maxSkillBytes} 字节`)
}
