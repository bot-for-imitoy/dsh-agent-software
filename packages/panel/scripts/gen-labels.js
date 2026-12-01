/**
 * gen-labels.js — build the panel's label table from the family packages'
 * shipped locale files.
 *
 * Every AgentSoftware package already exports `locale/*.json` with a `settings`
 * object keyed by Config field. The panel reuses those labels so one wording
 * serves both the (former) generated page and the panel, in Chinese and
 * English, without duplicating text in `client.js`.
 *
 * Run from the repository root:
 *
 *   node packages/panel/scripts/gen-labels.js
 *
 * The output is committed as `lib/labels.js`; `test/labels.test.mjs` asserts it
 * stays in sync with the locale files.
 *
 * @module agent-software-panel/scripts/gen-labels
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const packagesDir = path.resolve(here, '..', '..')

/** Packages whose settings labels the panel shows. */
const SOURCES = [
  'agent-software-core',
  'agent-software-clock',
  'agent-software-roles',
  'agent-software-computers',
  'agent-software-tools-talk',
  'agent-software-tools-client',
  'agent-software-tools-todo',
  'agent-software-tools-note',
  'agent-software-tools-time',
  'agent-software-app',
  'panel',
]

/**
 * Read one locale file.
 *
 * @param {string} packageDir package directory
 * @param {string} locale locale file name
 * @returns {object} parsed locale
 */
function readLocale(packageDir, locale) {
  try {
    return JSON.parse(readFileSync(path.join(packagesDir, packageDir, 'locale', locale), 'utf8'))
  } catch {
    return {}
  }
}

const labels = {}
for (const pkg of SOURCES) {
  const entryId = pkg === 'panel' ? 'agent-software-panel' : pkg
  const zh = readLocale(pkg, 'zh-CN.json')
  const en = readLocale(pkg, 'en.json')
  const zhSettings = zh.settings ?? {}
  const enSettings = en.settings ?? {}
  const fields = {}
  for (const key of new Set([...Object.keys(zhSettings), ...Object.keys(enSettings)])) {
    if (key === 'title') continue
    const zhValue = zhSettings[key]
    const enValue = enSettings[key]
    const text = value => (typeof value === 'string' ? { label: value } : value ?? {})
    const zhField = text(zhValue)
    const enField = text(enValue)
    fields[key] = {
      zh: zhField.label ?? key,
      en: enField.label ?? key,
      zhDescription: zhField.description ?? '',
      enDescription: enField.description ?? '',
    }
  }
  labels[entryId] = { zhTitle: zhSettings.title ?? entryId, enTitle: enSettings.title ?? entryId, fields }
}

// Five packages shipped no `settings` labels. Their FormFields would fall back
// to the Chinese schema description (and to the bare key in English), so the
// panel supplies wording here; a package that later ships its own labels wins.
const OVERRIDES = {
  'agent-software-computers': {
    backendPriority: ['后端优先级', 'Backend priority', '按顺序尝试的后端 id 列表，例如 local。', 'Backend ids tried in order, for example local.'],
    localTimeoutMs: ['本地命令超时', 'Local command timeout', 'local 后端单条命令的超时（毫秒）。', 'Timeout for one local command, in milliseconds.'],
    maxOutputBytes: ['输出上限', 'Output cap', 'stdout/stderr 各自的字节上限，超出截断。', 'Byte cap for stdout and stderr; longer output is truncated.'],
    maxCommandChars: ['命令长度上限', 'Command length cap', '单条命令的字符上限，超出直接拒绝。', 'Character cap for one command; longer commands are refused.'],
    allowFallback: ['允许降级', 'Allow fallback', '首选后端不可用时降级到 local。', 'Fall back to local when the preferred backend is unavailable.'],
    local: ['本地沙箱', 'Local sandbox', 'local 后端的隔离设置：isolation（bwrap / none）、etc、network、envPassthrough。', 'Isolation for the local backend: isolation (bwrap / none), etc, network, envPassthrough.'],
  },
  'agent-software-tools-talk': {
    dedupeWindowMs: ['去重窗口', 'Dedupe window', '重复投递相同内容的去重窗口（毫秒），0 关闭。', 'Window for dropping identical duplicate messages in milliseconds; 0 disables.'],
    wakeMaxChars: ['唤醒摘录长度', 'Wake excerpt length', '唤醒消息里引用原文字数上限。', 'Maximum characters quoted in a wake message.'],
    defaultGroups: ['默认群组', 'Default groups', '首次使用时写入 groups.json 的群组默认值。', 'Group defaults written to groups.json on first use.'],
  },
  'agent-software-tools-client': {
    deliverToSession: ['投递到会话', 'Deliver to session', '客户消息同时投递进 DSH 会话。', 'Also deliver client messages into the DSH session.'],
    notifyEmail: ['客户邮箱', 'Client email', '客户邮箱地址；留空表示不发邮件。', 'Client email address; empty disables email.'],
    defaultTimeoutMs: ['默认等待上限', 'Default wait limit', 'askReply 未指定 timeoutMs 时的等待上限（毫秒）。', 'Wait limit when askReply omits timeoutMs, in milliseconds.'],
    minTimeoutMs: ['等待下限', 'Wait floor', 'timeoutMs 允许的最小值（毫秒）。', 'Smallest accepted timeoutMs, in milliseconds.'],
    maxTimeoutMs: ['等待上限', 'Wait ceiling', 'timeoutMs 允许的最大值（毫秒）。', 'Largest accepted timeoutMs, in milliseconds.'],
    replyPollMs: ['回复轮询间隔', 'Reply poll interval', '轮询 replies.jsonl 的间隔（毫秒）。', 'Polling interval for replies.jsonl, in milliseconds.'],
    maxMessageChars: ['消息长度上限', 'Message length cap', '单条客户消息的字符上限。', 'Character cap for one client message.'],
  },
  'agent-software-tools-todo': {
    defaultRemindMinutes: ['默认提前提醒', 'Default reminder lead', '新增待办默认提前多少分钟提醒。', 'Default reminder lead in minutes for new todos.'],
    maxItems: ['待办上限', 'Todo limit', '每个角色最多保留的待办条数。', 'Maximum todos kept per role.'],
    wakeMaxChars: ['唤醒摘录长度', 'Wake excerpt length', '提醒唤醒消息里引用待办正文的字符上限。', 'Maximum todo text quoted in a reminder wake.'],
  },
  'agent-software-tools-note': {
    maxNoteBytes: ['单条笔记上限', 'Note size cap', '单条笔记正文的 UTF-8 字节上限。', 'UTF-8 byte cap for one note body.'],
    maxNotes: ['笔记数量上限', 'Note count limit', '每个角色最多保留的笔记条数。', 'Maximum notes kept per role.'],
    searchSnippetRadius: ['搜索摘要半径', 'Search snippet radius', '命中位置前后保留的字符数（20–200）。', 'Characters kept around a search hit (20–200).'],
  },
  'agent-software-tools-time': {
    maxReminders: ['提醒上限', 'Reminder limit', '每个角色未触发提醒的上限。', 'Maximum pending reminders per role.'],
    maxTextChars: ['提醒正文上限', 'Reminder text cap', '单条提醒正文的字符上限。', 'Character cap for one reminder text.'],
    maxRestMinutes: ['最长休息', 'Longest rest', 'take_rest 允许的最长休息分钟数。', 'Longest rest accepted by take_rest, in minutes.'],
  },
}

// Five packages also shipped no `settings.title`; name their sections here.
const TITLES = {
  'agent-software-computers': ['电脑后端', 'Computers'],
  'agent-software-tools-talk': ['角色对话', 'Role talk'],
  'agent-software-tools-client': ['客户频道', 'Client channel'],
  'agent-software-tools-todo': ['待办', 'Todos'],
  'agent-software-tools-note': ['笔记', 'Notes'],
  'agent-software-tools-time': ['时间与提醒', 'Time and reminders'],
}

for (const [entryId, [zh, en]] of Object.entries(TITLES)) {
  const row = labels[entryId]
  if (row === undefined) continue
  if (row.zhTitle === entryId) row.zhTitle = zh
  if (row.enTitle === entryId) row.enTitle = en
}

for (const [entryId, overrides] of Object.entries(OVERRIDES)) {
  const row = labels[entryId]
  if (row === undefined) continue
  for (const [key, [zh, en, zhDescription, enDescription]] of Object.entries(overrides)) {
    if (row.fields[key] !== undefined) continue
    row.fields[key] = { zh, en, zhDescription, enDescription }
  }
}


const output = `/**
 * labels.js — GENERATED by scripts/gen-labels.js; do not edit by hand.
 *
 * Field labels and descriptions for every managed namespace, taken from the
 * packages' \`locale/zh-CN.json\` and \`locale/en.json\` \`settings\` sections.
 * \`schema.js\` remains the source of truth for field shape; this table only
 * supplies human wording.
 *
 * @module agent-software-panel/labels
 */

/** @type {Record<string, { zhTitle: string, enTitle: string, fields: Record<string, { zh: string, en: string, zhDescription: string, enDescription: string }> }>} */
export const LABELS = ${JSON.stringify(labels, null, 2)}

/**
 * Look up one field's label.
 *
 * @param {string} ns namespace
 * @param {string} key top-level field key
 * @param {'zh'|'en'} language language
 * @returns {{ label: string|undefined, description: string|undefined }} label pair
 */
export function labelOf(ns, key, language = 'zh') {
  const row = LABELS[ns]?.fields?.[key]
  if (row === undefined) return { label: undefined, description: undefined }
  return language === 'en'
    ? { label: row.en, description: row.enDescription }
    : { label: row.zh, description: row.zhDescription }
}

/**
 * Look up one namespace title.
 *
 * @param {string} ns namespace
 * @param {'zh'|'en'} language language
 * @returns {string|undefined} title
 */
export function titleOf(ns, language = 'zh') {
  const row = LABELS[ns]
  return language === 'en' ? row?.enTitle : row?.zhTitle
}
`

writeFileSync(path.join(here, '..', 'lib', 'labels.js'), output)
console.log(`wrote lib/labels.js (${Object.keys(labels).length} namespaces)`)
