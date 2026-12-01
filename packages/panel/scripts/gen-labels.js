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
  'agent-software-tools-hr',
  'agent-software-tools-email',
  'agent-software-tools-skill',
  'agent-software-tools-taskview',
  'agent-software-tools-memory',
  'agent-software-tools-mcp',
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
    defaultBackend: ['默认后端', 'Default backend', 'provision 未指定 backend 时使用的后端 id，默认 docker。docker 不可用时按 allowFallback 决定是否降级到 local；留空则回退到 backendPriority 的旧顺序。local 是救急用法。', 'Backend id used when provision names none; docker by default. When docker is unavailable allowFallback decides whether to degrade to local; empty falls back to the legacy backendPriority order. local is the escape hatch.'],
    backendPriority: ['后端优先级', 'Backend priority', '按顺序尝试的后端 id 列表，例如 local。仅在 defaultBackend 留空时生效。', 'Backend ids tried in order, for example local. Only used when defaultBackend is empty.'],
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
    maxPerPairPerHour: ['每小时互发上限', 'Message budget', '同一对角色 1 小时内最多互发多少条（真实时间滑窗），用来挡住无限"确认收到"循环；0 关闭。', 'Messages one pair of roles may exchange per hour in real time; stops endless acknowledgement loops. 0 disables.'],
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
  'agent-software-tools-hr': {
    recruiterTemplates: ['可招聘岗位模板', 'Recruiter templates', '允许招聘/解雇的岗位模板 id。默认为空：只有人类主会话能扩编/裁员。', 'Job template ids that may hire and fire. Empty by default: only the human main session can.'],
    protectedTemplates: ['受保护岗位模板', 'Protected templates', '不可解雇的岗位模板 id；默认保护 CEO。', 'Template ids that can never be fired; CEO by default.'],
    archiveRetired: ['归档离职数据', 'Archive on retire', '解雇时把 profile/state/tasks/笔记名归档到 hr/retired/。', 'Archive profile/state/tasks/note names into hr/retired/ when a role is fired.'],
    purgeOnFire: ['解雇即删目录', 'Purge on fire', '解雇后是否默认删除 roles/<roleId>/ 目录；单个 fire_role 可用 purge 覆盖。', 'Delete roles/<roleId>/ by default when a role is fired; one fire_role call can override with purge.'],
    includeRetired: ['包含离职角色', 'Include retired', 'list_roster 默认是否包含已离职角色；工具参数 includeRetired 可覆盖。', 'Whether list_roster includes retired roles by default; the includeRetired argument overrides it.'],
    maxReasonChars: ['解雇原因上限', 'Reason length cap', '解雇原因的最大字符数（1–10000）。', 'Maximum characters for a firing reason (1–10000).'],
  },
  'agent-software-tools-email': {
    companyDomain: ['公司邮箱域名', 'Company domain', '公司邮箱域名；角色默认地址为 <roleId>@<companyDomain>。', 'Company mail domain; a role address defaults to <roleId>@<companyDomain>.'],
    allowExternal: ['允许外发', 'Allow external', '是否允许发给公司域名之外的地址；false 时外发返回 E_EXTERNAL。', 'Allow recipients outside the company domain; false returns E_EXTERNAL.'],
    wakeRecipients: ['唤醒内部收件人', 'Wake recipients', '内部收件人是否同时写入收件箱并唤醒该角色。', 'Also write internal recipients to their inbox and wake them.'],
    maxBodyChars: ['正文长度上限', 'Body length cap', '单封正文的字符上限；超出返回 E_TOO_LARGE。', 'Character cap for one body; longer mail returns E_TOO_LARGE.'],
    maxRecipients: ['收件人上限', 'Recipient limit', 'to + cc 的收件人总数上限；超出返回 E_RECIPIENT_LIMIT。', 'Cap on to + cc recipients; more returns E_RECIPIENT_LIMIT.'],
    smtpHost: ['SMTP 主机', 'SMTP host', 'SMTP 服务器主机；留空表示本地模式，不尝试外发。', 'SMTP server host; empty keeps local mode and never tries to send.'],
    smtpPort: ['SMTP 端口', 'SMTP port', 'SMTP 端口（默认 587）。', 'SMTP port (587 by default).'],
    smtpSecure: ['SMTP 直连 TLS', 'SMTP implicit TLS', '是否直接使用 TLS 连接（465 常用 true；587 用 STARTTLS 时为 false）。', 'Connect with TLS directly (true for 465; false for 587 with STARTTLS).'],
    smtpStartTls: ['SMTP STARTTLS', 'SMTP STARTTLS', '服务器声明支持时是否升级 STARTTLS。', 'Upgrade with STARTTLS when the server advertises it.'],
    smtpUser: ['SMTP 用户名', 'SMTP user', 'SMTP 认证用户名；留空表示不认证。', 'SMTP auth user; empty disables auth.'],
    smtpPasswordEnv: ['SMTP 密码环境变量', 'SMTP password env', '存放 SMTP 密码的环境变量名；密码本身不写入配置。', 'Environment variable holding the SMTP password; the secret is never stored in config.'],
    smtpFrom: ['发件人地址', 'From address', '外发邮件的 From 地址；留空表示用角色地址。', 'From address for outbound mail; empty uses the role address.'],
    smtpTimeoutMs: ['SMTP 超时', 'SMTP timeout', '单次 SMTP 会话的超时（毫秒）。', 'Timeout for one SMTP session, in milliseconds.'],
    smtpRelayInternal: ['内部邮件走 SMTP', 'Relay internal mail', '内部邮件是否也经 SMTP 投递，而不只是写本地文件。', 'Also deliver internal mail through SMTP instead of only local files.'],
    imapHost: ['IMAP 主机', 'IMAP host', 'IMAP 服务器主机；留空表示不拉取邮件。', 'IMAP server host; empty disables fetching.'],
    imapPort: ['IMAP 端口', 'IMAP port', 'IMAP 端口（默认 993）。', 'IMAP port (993 by default).'],
    imapSecure: ['IMAP 直连 TLS', 'IMAP implicit TLS', '是否直接使用 TLS 连接（993 常用 true）。', 'Connect with TLS directly (true for 993).'],
    imapUser: ['IMAP 用户名', 'IMAP user', 'IMAP 认证用户名；留空表示不认证。', 'IMAP auth user; empty disables auth.'],
    imapPasswordEnv: ['IMAP 密码环境变量', 'IMAP password env', '存放 IMAP 密码的环境变量名；密码本身不写入配置。', 'Environment variable holding the IMAP password; the secret is never stored in config.'],
    imapMailbox: ['IMAP 邮箱', 'IMAP mailbox', '要拉取的邮箱文件夹（默认 INBOX）。', 'Mailbox to fetch (INBOX by default).'],
    imapTimeoutMs: ['IMAP 超时', 'IMAP timeout', '单次 IMAP 会话的超时（毫秒）。', 'Timeout for one IMAP session, in milliseconds.'],
    imapMaxMessages: ['单次拉取上限', 'Fetch limit', '一次 fetch_email 最多拉取多少封邮件。', 'Maximum messages one fetch_email call pulls.'],
    imapMarkSeen: ['标记已读', 'Mark seen', '拉取后是否在服务器上标记为已读。', 'Whether fetched messages are marked seen on the server.'],
    wakeMaxChars: ['唤醒摘录长度', 'Wake excerpt length', '唤醒消息里引用邮件正文的字符上限。', 'Maximum mail body quoted in a wake message.'],
  },
  'agent-software-tools-skill': {
    maxSkillBytes: ['单条技能上限', 'Skill size cap', '单条 SKILL.md 正文的 UTF-8 字节上限；超出返回 E_TOO_LARGE。', 'UTF-8 byte cap for one SKILL.md body; larger returns E_TOO_LARGE.'],
    maxSkills: ['技能数量上限', 'Skill count limit', '技能库最多保留多少条；达到上限后新建返回 E_SKILL_LIMIT。', 'Maximum skills kept; creating past it returns E_SKILL_LIMIT.'],
    searchSnippetRadius: ['搜索摘要半径', 'Search snippet radius', 'skill_search 摘要里命中位置前后保留的字符数（20–200）。', 'Characters kept around a skill_search hit (20–200).'],
    maxIdChars: ['技能 id 长度上限', 'Skill id length cap', '由 name 生成 id 时的最大长度（8–64）。', 'Maximum length of an id generated from a name (8–64).'],
    managerTemplates: ['可管理技能的岗位', 'Skill manager templates', '可以给其他角色挂/摘技能的岗位模板 id；默认为空，只有人类主会话能改其他角色。', 'Template ids that may attach or detach skills for others; empty means only the human main session can.'],
    allowSelfAttach: ['允许自我挂载', 'Allow self attach', '角色是否可以给自己挂/摘技能；默认 false。', 'Whether a role may attach or detach its own skills; false by default.'],
  },
  'agent-software-tools-taskview': {
    maxRows: ['行数上限', 'Row limit', '每个视图最多返回多少行（1–2000）；limit 参数不能超过它。', 'Maximum rows one view returns (1–2000); the limit argument cannot exceed it.'],
    includeRetired: ['包含离职角色', 'Include retired', '花名册/总览默认是否包含已离职角色；工具参数可以覆盖花名册。', 'Whether roster and overview include retired roles by default; the roster argument overrides it.'],
    todoPreviewChars: ['待办预览长度', 'Todo preview length', 'company_todos 里待办正文预览的最大字符数（0–2000）。', 'Maximum characters of a todo preview in company_todos (0–2000).'],
  },
  'agent-software-tools-mcp': {
    servers: ['MCP server allowlist', 'MCP server allowlist', '管理员维护的 server 列表。角色只能 attach 这里已声明的 server，不能自己新增。', 'The operator-maintained server list. A role may attach a server declared here and can never add one.'],
    roleAllowlist: ['可用角色', 'Allowed roles', '允许使用 MCP 工具的角色 id。默认为空：谁都不能用。', 'Role ids allowed to use MCP tools. Empty by default: nobody.'],
    callTimeoutMs: ['调用超时', 'Call timeout', '单次 MCP 工具调用的超时（毫秒）。', 'Timeout for one MCP tool call, in milliseconds.'],
    maxOutputBytes: ['输出上限', 'Output cap', '单次调用结果的字节上限；超出截断并标记 truncated:true。', 'Byte cap for one call result; longer output is truncated and marked truncated:true.'],
    allowInsecureHttp: ['允许公网明文 http', 'Allow public plaintext http', '是否允许明文 http 到公网地址。默认 false：公网 http 一律拒绝（参数会明文传输）。到 loopback/私网的 http 始终允许但会告警。', 'Whether plaintext http to a public address is allowed. False by default: public http is refused because arguments travel in the clear. Loopback/private http is always allowed with a warning.'],
    autoApproveWrite: ['自动批准写操作', 'Auto-approve writes', '是否允许写类工具在提供正确 confirm 时执行。默认 false：写操作一律拒绝。', 'Whether write-class tools may run when the caller supplies the right confirm. False by default: writes are always refused.'],
    maxServers: ['server 数量上限', 'Server count limit', 'servers 的最大条目数；超出的条目被忽略并告警。', 'Maximum entries in servers; extra entries are ignored with a warning.'],
  },
  'agent-software-tools-memory': {
    maxEntries: ['记忆条数上限', 'Memory entry limit', '每个角色最多保留多少条记忆；达到上限后 remember 返回 E_MEMORY_LIMIT。', 'Maximum memories kept per role; remember returns E_MEMORY_LIMIT past it.'],
    maxTextChars: ['记忆正文上限', 'Memory text cap', '单条记忆正文的字符上限；超出返回 E_TOO_LARGE。', 'Character cap for one memory body; longer returns E_TOO_LARGE.'],
    maxTags: ['标签上限', 'Tag limit', '单条记忆的标签上限。', 'Maximum tags on one memory.'],
    maxKeys: ['关键词上限', 'Key limit', '单条记忆的显式关键词上限；自动提取也受此上限约束。', 'Maximum explicit keys on one memory; auto-extraction is bounded by it too.'],
    defaultRecallLimit: ['默认召回条数', 'Default recall limit', 'recall 未给 limit 时的返回条数（1–50）。', 'Entries returned when recall omits limit (1–50).'],
    maxRecallLimit: ['召回条数上限', 'Recall limit', 'recall 允许的最大返回条数（1–50）。', 'Largest limit recall accepts (1–50).'],
    maxExportEntries: ['导出条数上限', 'Export entry limit', '一次导出最多包含多少条记忆。', 'Maximum memories included in one export.'],
    exportDir: ['导出目录', 'Export directory', '默认导出目录（相对数据根），例如 exports/memory。导出只能写到 exports/ 下。', 'Default export directory relative to the data root, for example exports/memory. Exports may only be written under exports/.'],
    dedupeWindowMs: ['去重窗口', 'Dedupe window', '相同正文的去重窗口（毫秒）；0 表示不去重。', 'Window for dropping identical bodies in milliseconds; 0 disables.'],
  },
}

// Five packages also shipped no `settings.title`; name their sections here.
const TITLES = {
  'agent-software-tools-hr': ['人事', 'HR'],
  'agent-software-tools-email': ['邮箱', 'Email'],
  'agent-software-tools-skill': ['技能', 'Skills'],
  'agent-software-tools-taskview': ['任务总览', 'Task view'],
  'agent-software-tools-memory': ['长期记忆', 'Memory'],
  'agent-software-tools-mcp': ['MCP 接入', 'MCP attach'],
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
