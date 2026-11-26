/**
 * companions.js — the core composition and its self-check.
 *
 * The meta package has no runtime behaviour of its own; its job is to declare
 * what "the core combination" is and to say, at activation time, which part is
 * missing and what stops working. A companion is installed when its service is
 * present, or — for tool-only packages — when its tools are registered in
 * `ctx.tools`. Either signal is enough.
 *
 * @module agent-software-app/companions
 */

/**
 * The P1 core composition.
 *
 * `required` companions have no graceful degradation: without core there is no
 * data directory, without roles there is no identity, without clock there are
 * no shift events. The rest are optional capabilities.
 *
 * @type {{
 *   package: string,
 *   required: boolean,
 *   service?: string,
 *   tools?: string[],
 *   impact: { 'zh-CN': string, en: string },
 * }[]}
 */
export const COMPANIONS = [
  {
    package: 'agent-software-core',
    required: true,
    service: 'agentSoftwareStore',
    impact: {
      'zh-CN': '没有数据目录、原子写、期刊和角色模板；clock/roles 及全部工具插件都会停摆。',
      en: 'No data directory, atomic IO, journal, or templates; clock/roles and every tool plugin stall.',
    },
  },
  {
    package: 'agent-software-clock',
    required: true,
    service: 'companyClock',
    impact: {
      'zh-CN': '没有模拟时间与班次事件；日终总结、上下班状态切换、get_time 都不会工作。',
      en: 'No simulated time or shift events; daily wrap, shift transitions, and get_time stop working.',
    },
  },
  {
    package: 'agent-software-roles',
    required: true,
    service: 'agentSoftwareRoles',
    impact: {
      'zh-CN': '不能招聘/唤醒角色，也不存在会话到角色的身份映射；所有角色工具会返回 E_NO_ROLE。',
      en: 'No hiring, waking, or session-to-role identity; every role tool returns E_NO_ROLE.',
    },
  },
  {
    package: 'agent-software-tools-talk',
    required: false,
    service: 'agentSoftwareTalk',
    tools: ['talk', 'talk_group', 'list_roles'],
    impact: {
      'zh-CN': '角色之间不能谈话、群发或列出同事。',
      en: 'Roles cannot talk, broadcast, or list colleagues.',
    },
  },
  {
    package: 'agent-software-tools-client',
    required: false,
    service: 'agentSoftwareClient',
    tools: ['talk_to_client'],
    impact: {
      'zh-CN': '角色不能向真人客户汇报或提问。',
      en: 'Roles cannot report to or ask the human client.',
    },
  },
  {
    package: 'agent-software-tools-todo',
    required: false,
    service: 'agentSoftwareTodo',
    tools: ['todo_add', 'todo_list', 'todo_update', 'todo_delete'],
    impact: {
      'zh-CN': '角色没有待办列表。',
      en: 'Roles have no todo list.',
    },
  },
  {
    package: 'agent-software-tools-note',
    required: false,
    service: 'agentSoftwareNote',
    tools: ['note_write', 'note_read', 'note_list', 'note_search'],
    impact: {
      'zh-CN': '角色不能写/查 Markdown 笔记。',
      en: 'Roles cannot write or search Markdown notes.',
    },
  },
  {
    package: 'agent-software-tools-time',
    required: false,
    service: 'agentSoftwareTime',
    tools: ['get_time', 'take_rest', 'set_reminder'],
    impact: {
      'zh-CN': '角色不能读公司时间、休息或设提醒。',
      en: 'Roles cannot read company time, take a rest, or set reminders.',
    },
  },
  {
    package: 'agent-software-computers',
    required: false,
    service: 'computerManager',
    impact: {
      'zh-CN': '角色没有电脑后端；P1 的 local 命令执行入口不可用。',
      en: 'Roles have no computer backend; the P1 local command entry point is unavailable.',
    },
  },
]

/**
 * Check one companion against the live context.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {object} companion companion entry
 * @returns {{ installed: boolean, reason: string }} result
 */
export function checkCompanion(ctx, companion) {
  if (companion.service !== undefined && ctx.get(companion.service) !== undefined) {
    return { installed: true, reason: `service ${companion.service}` }
  }
  if (Array.isArray(companion.tools) && companion.tools.length > 0) {
    const tools = ctx.get('tools')
    if (tools !== undefined && typeof tools.get === 'function' && companion.tools.every(name => tools.get(name) !== undefined)) {
      return { installed: true, reason: `tools ${companion.tools.join(', ')}` }
    }
  }
  if (companion.service !== undefined) {
    return { installed: false, reason: `缺少服务 ${companion.service}` }
  }
  return { installed: false, reason: '未注册任何工具' }
}

/**
 * Run the whole self-check.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {{ language?: string }} [options] report language
 * @returns {{
 *   ok: boolean,
 *   language: string,
 *   installed: { package: string, reason: string }[],
 *   missing: { package: string, required: boolean, reason: string, impact: string }[],
 *   summary: string,
 * }} report
 */
export function selfCheck(ctx, options = {}) {
  const language = options.language === 'en' ? 'en' : 'zh-CN'
  const installed = []
  const missing = []
  for (const companion of COMPANIONS) {
    const result = checkCompanion(ctx, companion)
    if (result.installed) {
      installed.push({ package: companion.package, reason: result.reason })
    } else {
      missing.push({
        package: companion.package,
        required: companion.required,
        reason: result.reason,
        impact: companion.impact[language],
      })
    }
  }
  const lines = []
  if (missing.length === 0) {
    lines.push(language === 'en'
      ? `Core combination complete: ${installed.length} packages present.`
      : `核心组合齐全：${installed.length} 个包都在。`)
  } else {
    const required = missing.filter(item => item.required)
    const optional = missing.filter(item => !item.required)
    lines.push(language === 'en'
      ? `Core combination incomplete: ${missing.length} package(s) missing (${required.length} required, ${optional.length} optional).`
      : `核心组合不完整：缺 ${missing.length} 个包（必需 ${required.length} 个，可选 ${optional.length} 个）。`)
    for (const item of missing) {
      lines.push(language === 'en'
        ? `- ${item.package} (${item.required ? 'required' : 'optional'}): ${item.impact} [${item.reason}]`
        : `- ${item.package}（${item.required ? '必需' : '可选'}）：${item.impact}［${item.reason}］`)
    }
  }
  return { ok: missing.length === 0, language, installed, missing, summary: lines.join('\n') }
}
