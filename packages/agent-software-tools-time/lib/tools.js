/**
 * tools.js — the three model-facing tools: `get_time`, `take_rest`,
 * `set_reminder`.
 *
 * The behaviour lives in `time.js`; this module only declares schemas and
 * renders results. It is the only module that needs a DSH-shipped package
 * (`defineTool`), so unit tests can exercise every handler without DSH.
 *
 * @module agent-software-tools-time/tools
 */
import { getTime, setClock, setReminder, takeRest } from './time.js'
import { loadShipped } from './shipped.js'

const toolsModule = await loadShipped('@deepseek-ai/dsh-tools')

/** @type {typeof import('@deepseek-ai/dsh-tools').defineTool} */
export const defineTool = toolsModule.defineTool

/**
 * Render one failure result.
 *
 * @param {any} value failure value
 * @returns {{ type: 'text', text: string }[]} model-facing blocks
 */
function errorRender(value) {
  return [{ type: 'text', text: `✗ ${value.code ?? 'E_UNKNOWN'}: ${value.error ?? '未知错误'}` }]
}

/**
 * Render a pending reminder line.
 *
 * @param {{ at: string, text: string }} reminder pending reminder
 * @returns {string} one line
 */
function reminderLine(reminder) {
  return `    ${reminder.at}  ${reminder.text}`
}

/**
 * Create the tool definitions.
 *
 * @param {{ ctx: any, getConfig: () => any, log: any, state: any }} env plugin environment
 * @returns {object[]} registry-ready tool definitions
 */
export function createTools(env) {
  const run = handler => async (args, exec) => handler(args, { ...env, agent: exec?.agent })

  return [
    defineTool({
      name: 'get_time',
      description: '查看公司模拟时钟的当前日期、时间、班次阶段（班内/班外/暂停）和待触发提醒。不要求角色身份：拿不到调用角色时仍返回时间，只是 reminders 为空。',
      parameters: {},
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        const lines = [`✓ ${value.human}`]
        if (value.roleId !== null && value.roleId !== undefined) lines.push(`  角色：${value.roleId}`)
        if (value.shift !== null) {
          const shift = value.shift
          if (shift.startHour !== null || shift.endHour !== null) {
            lines.push(`  班次：${shift.startHour ?? '?'}:00–${shift.endHour ?? '?'}:00`)
          }
          if (shift.nextShiftStart !== null) lines.push(`  下次上班：${shift.nextShiftStart}`)
          if (shift.nextShiftEnd !== null) lines.push(`  下次下班：${shift.nextShiftEnd}`)
        }
        if (value.reminders.length === 0) {
          lines.push('  待触发提醒：无')
        } else {
          lines.push(`  待触发提醒（${value.reminders.length}）：`)
          for (const reminder of value.reminders) lines.push(reminderLine(reminder))
        }
        if (value.remindersError !== undefined) {
          lines.push(`  注意：提醒读取失败（${value.remindersError.code}），已按空列表降级。`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(getTime)(args, exec)
      },
    }),
    defineTool({
      name: 'take_rest',
      description: '休息 N 分钟：把角色状态置为 resting，并把模拟时钟直接跳到休息结束（模拟时间是 1:1 的，不会真的等 N 分钟），结束后恢复原状态。休息期间到期的定时器会在跳时间时立刻触发。',
      parameters: {
        minutes: {
          type: 'number',
          required: true,
          description: '休息时长（分钟），1 到配置上限（默认 480）之间的整数。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        const lines = [`✓ 休息 ${value.minutes} 分钟（${value.from} → ${value.to}）`]
        lines.push(`  模拟时钟已推进：${value.restedFrom} → ${value.restedTo}`)
        lines.push(`  角色状态：${value.stateApplied ? '已置为 resting' : `未能置为 resting（${value.stateCode ?? '未知原因'}）`}；${value.stateRestored ? '已恢复原状态' : '未能恢复原状态'}`)
        lines.push(`  休息记录：共 ${value.restCount} 条（roles/<roleId>/rest.json）`)
        if (value.warning !== undefined) lines.push(`  警告：${value.warning.code} ${value.warning.error}`)
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 30_000,
      async execute(args, exec) {
        return run(takeRest)(args, exec)
      },
    }),
    defineTool({
      name: 'set_reminder',
      description: '设置一条到点提醒：到时间后写入角色收件箱（roles/<roleId>/inbox.jsonl）并唤醒角色。时间用 ISO 字符串；已经过去的时间会被时钟立刻触发。',
      parameters: {
        at: {
          type: 'string',
          required: true,
          description: '提醒时间，ISO 8601 字符串，例如 2026-11-27T15:30:00+08:00。',
        },
        text: {
          type: 'string',
          required: true,
          description: '提醒内容（纯文本），上限由配置 maxTextChars 决定（默认 500 字）。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        const lines = [`✓ 提醒已创建：${value.at}`, `  id: ${value.id}`, `  内容：${value.text}`]
        lines.push(value.immediate === true ? '  该时间已经过去，时钟会立即触发。' : '  到点后会写入收件箱并唤醒角色。')
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(setReminder)(args, exec)
      },
    }),
    defineTool({
      name: 'set_clock',
      description: '设置公司模拟时钟（只有人类主会话可调用，角色调用返回 E_ROLE_CALLER）：action=set 用 at 指定 ISO 时间；skipToShiftEnd 跳到当天下班；skipToNextShift 跳到下一个上班时刻（会跨天）；pause/resume 暂停或恢复计时。模拟时间按真实时间 1:1 流逝，所以"一天"的推进要靠这个工具，而不是真的等。',
      parameters: {
        action: {
          type: 'string',
          enum: ['set', 'skipToShiftEnd', 'skipToNextShift', 'pause', 'resume'],
          description: 'set（默认）/ skipToShiftEnd / skipToNextShift / pause / resume。',
        },
        at: {
          type: 'string',
          description: 'action=set 时的目标时间，ISO 8601 字符串，例如 2026-12-01T08:00:00+08:00。',
        },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => {
        if (value.ok !== true) return errorRender(value)
        const before = value.before ?? {}
        const after = value.after ?? {}
        const lines = [
          `✓ 时钟已更新（${value.action}）`,
          `  ${before.date ?? '?'} ${before.time ?? '?'}（第 ${before.dayIndex ?? '?'} 天，${before.phase ?? '?'}）`,
          `→ ${after.date ?? '?'} ${after.time ?? '?'}（第 ${after.dayIndex ?? '?'} 天，${after.phase ?? '?'}）`,
        ]
        if (value.action === 'set' && value.target !== null) lines.push(`  目标：${value.target}`)
        return [{ type: 'text', text: lines.join('\n') }]
      } },
      timeoutMs: 15_000,
      async execute(args, exec) {
        return run(setClock)(args, exec)
      },
    }),
  ]
}
