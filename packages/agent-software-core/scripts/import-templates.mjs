#!/usr/bin/env node
/**
 * import-templates.mjs — convert the upstream AgentSoftware role catalogue into
 * this repository's template format.
 *
 * Source: https://github.com/imitoy/AgentSoftware
 *         src/main/resources/role_templates.json (55 entries, fetched 2026-11-27)
 *
 * The upstream file is a JSON object keyed by role id. Each value carries
 * `name`, `username`, `role_id`, `title`, `responsibilities`, `personality`,
 * `skills`, `interest_keywords`, `system_prompt_extra`, and `group`. We keep
 * those fields (renamed to camelCase where useful), add a Chinese title and a
 * P1 default tool set, and write one JSON file per template so a single bad
 * template can be pointed at by file name.
 *
 * Usage:
 *   node scripts/import-templates.mjs /path/to/role_templates.json
 *
 * This script is development-only; it is not part of the installed plugin.
 *
 * @module agent-software-core/scripts/import-templates
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.resolve(here, '..', 'data', 'templates')
const input = process.argv[2] ?? path.join('/tmp', 'role_templates.json')

/** Chinese titles keyed by upstream role id. */
const TITLE_ZH = {
  architect: '系统架构师',
  fullstack_dev: '全栈工程师',
  reviewer: '代码审查员',
  qa_engineer: '质量工程师',
  ops_engineer: '运维工程师',
  content_marketer: '内容营销',
  data_analyst: '数据分析师',
  support_agent: '客户支持',
  CEO: '首席执行官',
  COO: '首席运营官',
  HR: '人力资源',
  CFO: '首席财务官',
  release_manager: '发布经理',
  CTO: '首席技术官',
  frontend_lead: '前端负责人',
  backend_lead: '后端负责人',
  fullstack_lead: '全栈负责人',
  mobile_lead: '移动端负责人',
  test_lead: '测试负责人',
  business_analyst: '业务分析师',
}

/**
 * Chinese title for one template.
 *
 * @param {string} id upstream role id
 * @param {string} title upstream English title
 * @returns {string} Chinese title
 */
function titleZh(id, title) {
  if (TITLE_ZH[id] !== undefined) return TITLE_ZH[id]
  const numbered = /^(frontend_dev|backend_dev|mobile_dev|fullstack_dev|tester|attacker)_(\d+)$/.exec(id)
  if (numbered !== null) {
    const base = {
      frontend_dev: '前端工程师',
      backend_dev: '后端工程师',
      mobile_dev: '移动端工程师',
      fullstack_dev: '全栈工程师',
      tester: '测试工程师',
      attacker: '安全测试工程师',
    }[numbered[1]]
    return `${base} ${numbered[2]}`
  }
  return title
}

/**
 * Default P1 tool set for one role.
 *
 * P1 tools are the ones listed in docs/SPEC-P1.md section 4: talk, talk_group,
 * list_roles, talk_to_client, todo_*, note_*, get_time, take_rest,
 * set_reminder. The defaults express a tendency, not a hard limit; a role may
 * still be given more tools at hire time.
 *
 * @param {object} template upstream template
 * @returns {string[]} tool names
 */
function defaultTools(template) {
  const tools = [
    'talk',
    'list_roles',
    'todo_add',
    'todo_list',
    'todo_update',
    'note_write',
    'note_read',
    'note_list',
    'get_time',
    'set_reminder',
    'take_rest',
  ]
  const title = String(template.title ?? '')
  const id = String(template.role_id ?? '')
  const leadership = /lead|CEO|COO|CTO|CFO|HR|manager|architect|analyst/i.test(`${id} ${title}`)
  if (leadership) tools.push('talk_group', 'note_search', 'todo_delete')
  if (leadership || /support|marketer|business/i.test(`${id} ${title}`)) tools.push('talk_to_client')
  return [...new Set(tools)].sort()
}

const raw = JSON.parse(readFileSync(input, 'utf8'))
const entries = Array.isArray(raw)
  ? raw
  : Object.entries(raw).map(([id, value]) => ({ role_id: id, ...value }))

if (entries.length !== 55) {
  throw new Error(`expected 55 upstream templates, got ${entries.length}`)
}

mkdirSync(outDir, { recursive: true })
const written = []
for (const entry of entries) {
  const id = String(entry.role_id ?? entry.id ?? '').trim()
  if (id === '') throw new Error('an upstream template has no role_id')
  const template = {
    id,
    title: entry.title,
    titleZh: titleZh(id, entry.title),
    personaName: entry.name,
    username: entry.username,
    group: entry.group,
    responsibilities: entry.responsibilities,
    personality: entry.personality,
    skills: entry.skills ?? [],
    interestKeywords: entry.interest_keywords ?? [],
    defaultTools: defaultTools(entry),
    systemPromptExtra: entry.system_prompt_extra,
    isDefault: entry.is_default === true,
    source: 'https://github.com/imitoy/AgentSoftware/blob/master/src/main/resources/role_templates.json',
  }
  writeFileSync(path.join(outDir, `${id}.json`), `${JSON.stringify(template, null, 2)}\n`)
  written.push(id)
}

writeFileSync(
  path.join(outDir, '..', 'TEMPLATES.md'),
  [
    '# Role templates',
    '',
    `Imported from [imitoy/AgentSoftware](https://github.com/imitoy/AgentSoftware) `,
    '`src/main/resources/role_templates.json` (55 entries) on 2026-11-27.',
    '',
    'Differences from upstream:',
    '',
    '- one JSON file per template (`data/templates/<id>.json`) instead of a single keyed object;',
    '- `role_id` → `id`, `name` → `personaName`, `interest_keywords` → `interestKeywords`,',
    '  `system_prompt_extra` → `systemPromptExtra`;',
    '- added `titleZh` (Chinese job title) and `defaultTools` (P1 tool tendency);',
    '- upstream `is_default` retained as `isDefault` when present.',
    '',
    'Regenerate with `node scripts/import-templates.mjs <role_templates.json>`.',
    '',
  ].join('\n'),
)
console.log(`wrote ${written.length} templates to ${outDir}`)
