/**
 * prompt.js — the text a role session receives.
 *
 * A role is a persistent subagent session: the hire prompt establishes the
 * identity and tells it to wait, and each wake carries one task summary. The
 * prompt states the tools that are actually available, so a missing optional
 * plugin is visible to the role instead of silently absent.
 *
 * @module agent-software-roles/prompt
 */

/**
 * Build the hire prompt.
 *
 * @param {object} input prompt input
 * @param {object} input.role role profile
 * @param {object} input.template role template
 * @param {string[]} input.availableTools company tools available now
 * @param {string[]} input.missingTools company tools whose plugin is absent
 * @param {{ startHour: number, endHour: number, timezone: string, date: string, time: string,
 *   dayIndex: number, phase: string, nextShiftStart?: string, nextShiftEnd?: string } | null} input.clock clock snapshot
 * @returns {string} prompt text
 */
export function buildRolePrompt({ role, template, availableTools, missingTools, clock }) {
  const lines = []
  lines.push(`你是「${role.name}」，岗位：${role.titleZh ?? role.title}（${role.title}）。`)
  if (typeof template?.responsibilities === 'string' && template.responsibilities !== '') {
    lines.push(`职责：${template.responsibilities}`)
  }
  if (typeof template?.personality === 'string' && template.personality !== '') {
    lines.push(`工作方式：${template.personality}`)
  }
  if (Array.isArray(template?.skills) && template.skills.length > 0) {
    lines.push(`擅长技能：${template.skills.join('、')}`)
  }
  if (typeof template?.systemPromptExtra === 'string' && template.systemPromptExtra.trim() !== '') {
    lines.push(`额外要求：${template.systemPromptExtra.trim()}`)
  }
  lines.push(`公司可用工具：${availableTools.length > 0 ? availableTools.join('、') : '（当前没有已加载的工具插件）'}`)
  if (missingTools.length > 0) {
    lines.push(`暂时不可用的工具（对应插件未加载）：${missingTools.join('、')}`)
  }
  if (clock !== null && clock !== undefined) {
    const nextStart = typeof clock.nextShiftStart === 'string' ? `，下次上班 ${clock.nextShiftStart}` : ''
    const nextEnd = typeof clock.nextShiftEnd === 'string' ? `，下次下班 ${clock.nextShiftEnd}` : ''
    lines.push(
      `公司日期：第 ${clock.dayIndex ?? 1} 天（${clock.date} ${clock.time}），班次 ${clock.startHour ?? 8}:00–${clock.endHour ?? 18}:00 ${clock.timezone ?? ''}，当前状态 ${clock.phase ?? 'off'}${nextStart}${nextEnd}。用 get_time 查看准确时间。`,
    )
  }
  lines.push('这是常驻会话：收到任务摘要后再开始工作；完成后用一段文字汇报结论、改动和风险。')
  lines.push('没有任务时不要主动轮询、不要虚构任务，也不要在回复里重复本段设定。')
  return lines.join('\n')
}

/**
 * Build one wake message.
 *
 * @param {object} input wake input
 * @param {string} input.title short task title
 * @param {string} input.body task body
 * @param {string} input.at ISO timestamp of the wake
 * @param {string[]} input.availableTools company tools available now
 * @param {{ date: string, time: string, dayIndex: number, phase: string } | null} [input.clock] virtual clock snapshot
 * @returns {string} wake text
 */
export function buildWakePrompt({ title, body, at, availableTools, clock }) {
  const lines = [
    `【任务】${title}`,
    `投递时间：${at}`,
  ]
  if (clock !== null && clock !== undefined) {
    lines.push(`公司日期：第 ${clock.dayIndex ?? 1} 天（${clock.date} ${clock.time}，${clock.phase ?? 'off'}）`)
  }
  lines.push(
    '',
    body,
    '',
    `可用公司工具：${availableTools.length > 0 ? availableTools.join('、') : '（无）'}`,
    '要求：先给结论，再给关键依据；完成后用一段话汇报结果与风险。',
  )
  return lines.join('\n')
}
