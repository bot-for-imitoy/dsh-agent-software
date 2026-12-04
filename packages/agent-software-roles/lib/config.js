/**
 * config.js — role settings and validation.
 *
 * `modelProvider`/`model` are the default route for role subagent sessions
 * (empty means inherit the hiring agent's route). `dailyBudgetUsd` is recorded
 * on the panel but never enforced in P1 — the panel shows the number and the
 * day's wake count, and wakes are never refused because of it.
 *
 * @module agent-software-roles/config
 */
import { loadShipped } from './shipped.js'
import { AgentSoftwareError } from './errors.js'

const schemastery = await loadShipped('@deepseek-ai/schemastery')
const z = schemastery.default ?? schemastery

/** Bounds for the daily context summary length. */
export const SUMMARY_MIN_CHARS = 200
/** Upper bound for the daily context summary length. */
export const SUMMARY_MAX_CHARS = 8000

/** Live plugin settings. */
export const Config = z.object({
  subagentProvider: z.string().default('spawn')
    .description('启动角色常驻子代理会话使用的 ctx.subagents provider（默认 spawn）。'),
  modelProvider: z.string().default('')
    .description('角色子代理默认使用的 LLM provider id；与 model 成对设置，留空继承招聘方模型。'),
  model: z.string().default('')
    .description('角色子代理默认模型 id；留空继承招聘方模型。'),
  dailyBudgetUsd: z.number().default(0)
    .description('每日预算（美元）。P1 只记录、不限制：达到或超过也不会拒绝唤醒。0 表示未设置。'),
  contextSummaryChars: z.number().default(800)
    .description(`日终上下文摘要的最大字符数（${SUMMARY_MIN_CHARS}–${SUMMARY_MAX_CHARS}）。`),
  hireTimeoutMs: z.number().default(60_000)
    .description('hire() 等待子代理会话发布完成的超时（毫秒）。'),
  autoDailyWrap: z.boolean().default(true)
    .description('收到 clock 的 shift-end 时，自动为在岗角色写日终总结并压缩上下文。'),
  staffingFallback: z.array(z.string()).default(['reuse-same-group', 'reuse-any-group', 'escalate'])
    .description('招聘失败后的降级链（默认 同组复用 → 跨组借用 → 上报人类）。每一步都会写 roles/staffing-log.jsonl。'),
  autoSeedDefaults: z.boolean().default(true)
    .description('公司初始化时登记管理组（Leadership Group）为 offline 记录；CFO 禁用，其余管理成员进入初始大组；会话由 seed_default_roles 工具补。幂等，已存在的跳过。'),
  managementGroup: z.string().default('Leadership Group')
    .description('管理组名；初始 admitted = 该组成员 − disabledTemplates。'),
  disabledTemplates: z.array(z.string()).default(['CFO'])
    .description('固定名单中禁用的模板 id；默认 CFO 暂停。禁用模板不可招聘/进组/唤醒。'),
  enableRecruitment: z.boolean().default(false)
    .description('是否允许招聘/招聘审批；固定名单阶段默认 false，相关工具返回 E_HIRING_DISABLED。'),
  fixedRoster: z.boolean().default(true)
    .description('固定名单模式：名单来自模板库，不新增员工。'),
  autoCompletionHint: z.boolean().default(true)
    .description('派活时自动在唤醒消息末尾追加"必须调用 complete_task(taskId, ...)"的收口要求，避免交付依赖人记得写。关掉后消息原样发送。'),
  staleAfterHours: z.number().default(2)
    .description('任务超过多少个**虚拟小时**没有 complete_task 收口，就降级为 stale（不是 done）。0 关闭。默认 2。'),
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
 * Normalize and validate role configuration.
 *
 * @param {Record<string, unknown>} config raw plugin configuration
 * @returns {{
 *   subagentProvider: string, modelProvider: string, model: string,
 *   dailyBudgetUsd: number, contextSummaryChars: number, hireTimeoutMs: number, autoDailyWrap: boolean,
 * }} normalized settings
 * @throws {AgentSoftwareError} `E_CONFIG` for invalid values
 */
export function readConfig(config = {}) {
  const subagentProvider = String(setting(config.subagentProvider) ?? 'spawn').trim() || 'spawn'
  const modelProvider = String(setting(config.modelProvider) ?? '').trim()
  const model = String(setting(config.model) ?? '').trim()
  if ((model === '') !== (modelProvider === '')) {
    throw new AgentSoftwareError(
      'E_CONFIG',
      'model 与 modelProvider 必须成对设置为空或非空（角色子代理的模型路由）；留空表示继承招聘方模型。',
    )
  }

  const dailyBudgetUsd = Number(setting(config.dailyBudgetUsd) ?? 0)
  if (!Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd < 0) {
    throw new AgentSoftwareError('E_CONFIG', `dailyBudgetUsd 必须是非负数，收到 ${JSON.stringify(setting(config.dailyBudgetUsd))}。`)
  }

  const contextSummaryChars = Number(setting(config.contextSummaryChars) ?? 800)
  if (!Number.isInteger(contextSummaryChars) || contextSummaryChars < SUMMARY_MIN_CHARS || contextSummaryChars > SUMMARY_MAX_CHARS) {
    throw new AgentSoftwareError(
      'E_CONFIG',
      `contextSummaryChars 必须是 ${SUMMARY_MIN_CHARS}–${SUMMARY_MAX_CHARS} 的整数，收到 ${JSON.stringify(setting(config.contextSummaryChars))}。`,
    )
  }

  const hireTimeoutMs = Number(setting(config.hireTimeoutMs) ?? 60_000)
  if (!Number.isInteger(hireTimeoutMs) || hireTimeoutMs < 1000 || hireTimeoutMs > 600_000) {
    throw new AgentSoftwareError('E_CONFIG', `hireTimeoutMs 必须是 1000–600000 的整数，收到 ${JSON.stringify(setting(config.hireTimeoutMs))}。`)
  }

  const staleAfterHours = Number(setting(config.staleAfterHours) ?? 2)
  if (!Number.isFinite(staleAfterHours) || staleAfterHours < 0 || staleAfterHours > 720) {
    throw new AgentSoftwareError('E_CONFIG', `staleAfterHours 必须 0–720 的数字，收到 ${JSON.stringify(setting(config.staleAfterHours))}。`)
  }

  const staffingFallback = Array.isArray(setting(config.staffingFallback))
    ? setting(config.staffingFallback).filter(step => typeof step === 'string')
    : ['reuse-same-group', 'reuse-any-group', 'escalate']
  const managementGroup = String(setting(config.managementGroup) ?? 'Leadership Group').trim() || 'Leadership Group'
  const disabledTemplates = Array.isArray(setting(config.disabledTemplates))
    ? [...new Set(setting(config.disabledTemplates).filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim()))]
    : ['CFO']
  return {
    staffingFallback,
    managementGroup,
    disabledTemplates,
    enableRecruitment: setting(config.enableRecruitment) === true,
    fixedRoster: setting(config.fixedRoster) !== false,
    autoSeedDefaults: setting(config.autoSeedDefaults) !== false,
    autoCompletionHint: setting(config.autoCompletionHint) !== false,
    staleAfterHours,
    subagentProvider,
    modelProvider,
    model,
    dailyBudgetUsd,
    contextSummaryChars,
    hireTimeoutMs,
    autoDailyWrap: setting(config.autoDailyWrap) !== false,
  }
}
