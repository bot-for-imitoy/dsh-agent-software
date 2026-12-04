# DIFF — refactor3 原版 vs DSH 移植（v1）

> 参考：`AgentSoftware-refactor3`（commit `78be907`，branch `refactor3`）。
> 我方：`dsh-agent-software`（R1–R4 后）。
> 说明：refactor3 是设计+部分实现分支（评审记录：主代码 540 编译错误），因此“原版行为”以设计文档 + 已落地类为准；master 仅在能澄清时引用。
> 分类：**对齐** / **差异** / **未实现** / **我方增强**。每行给证据，不写无出处结论。

## 0. 5 项需求覆盖

| 需求 | 状态 | 证据 |
|---|---|---|
| 1 单一人类窗口 | **已实现（v1）**：一个客户页，只列员工→人类的请求与人类回复；无目标选择器/客户邮件模式/全局锁/system session | `panel/client.js:2673` CustomerWindow；`panel/lib/customer.js`；`tools-client/index.js:28` deliverToSession=false |
| 2 员工分组 | **已实现（R1）**：roster/groupRoster 按 12 组，Leadership 优先；talk 同组、管理组豁免、跨组 `E_CROSS_GROUP` | `roles.js:1506 roster`、`:1590 groupRoster`；`tools-talk/lib/talk.js:29,140` |
| 3 CFO 暂时禁用 | **已实现（R1）**：CFO template disabled/out；CTO admitted | `roles/lib/config.js` disabledTemplates；`roles.js:get/defaultMembership` |
| 4 进组（admission） | **已实现（R2）**：Management−CFO 初始 admitted；HR admit/remove/list_all；out 无会话/电脑、列表/寻址过滤；电脑门禁 | `roles.js:290 admit`、`:316 remove`、`:256 deactivate`；`tools-hr/lib/admission.js`；`computers/lib/manager.js:178` |
| 5 开发者编辑角色 | **已实现（R4）**：devMode 下角色页编辑 name/title/group/prompt/admission；Host 白名单 + 审计 | `panel/client.js:2169 RoleEditor`；`roles.js:201 updateProfile`；`panel/index.js roles.update/membership` |

## 1. 组织 / 准入

| # | 维度 | refactor3 | DSH 现状 | 分类 | 证据 |
|---|---|---|---|---|---|
| O1 | 名单模型 | CompanyRoster（54 Employee，纯数据）≠ RolePool（当前大组） | roster = 55 模板 ∪ 角色 profile；in/out 在 profile；无独立 Role 实例层 | 差异 | refactor3 `docs/refactor3-framework.md:22-31,244-274`；DSH `roles.js:1506` |
| O2 | 全员名单 | 54 人，CFO 删除 | 55 人，CFO 保留但 disabled | 差异（老板决定） | refactor3 D13；DSH `disabledTemplates=['CFO']` |
| O3 | 初始大组 | 管理组 5（CEO/COO/HR/CTO/BA） | 管理组 − CFO = 5（CEO/COO/HR/CTO/BA）；CFO out | 对齐 | refactor3 D14；DSH `roles.js:initialAdmittedTemplates` |
| O4 | 准入执行者 | 仅 COO `draft_in/out` | HR `admit_employee/remove_employee` | 差异（老板决定） | refactor3 `Staffing.java`；DSH `admission.js` |
| O5 | 准入决策 | COO 单方 | HR 直接 + 简单审计；管理层讨论是行为约定 | 差异（老板决定） | refactor3 D15；DSH `membership/log.jsonl` |
| O6 | 假死语义 | 不在组 = 无 Role/电脑/LLM/队列/邮件/talk | out = 无会话/电脑/状态 offline；列表/寻址/电脑门禁拦截；数据保留 | 对齐 | refactor3 framework §1；DSH `roles.js:isAdmitted`、`manager.js:requireAdmitted` |
| O7 | 移出/重进 | draftOut 停 Role/关电脑/保留数据；draftIn 可重进 | `remove` dispose 会话+stop 电脑+数据保留；`admit` 复用 profile | 对齐 | refactor3 `Staffing.java:40-80`；DSH `roles.js:256-330` |
| O8 | 稳定 uid | 按员工固定 uid | 无容器 uid 概念（DSH 会话/电脑不同模型） | 未实现 | refactor3 `Role.uid`；DSH 无 |
| O9 | 招聘 | refactor3 固定名单、无招聘 | `enableRecruitment=false`；`hire_role/request/approve/reject` 返回 `E_HIRING_DISABLED`；内部 `hire()` 仅供 seed/admit | 对齐（老板决定） | DSH `roles/lib/tools.js`；`config.js enableRecruitment` |
| O10 | 管理层看全部 | list_employees（COO） | `list_all_employees`（管理/HR/管理员只读全量） | 对齐（角色改了） | DSH `admission.js:118` |

## 2. 客户窗口

| # | 维度 | refactor3 | DSH 现状 | 分类 | 证据 |
|---|---|---|---|---|---|
| C1 | 客户实体 | Client（id/name/email）+ ClientChannel | 无独立 Client 类；`Client A` 身份在窗口/配置中 | 差异（简化） | refactor3 framework §3.8；DSH `panel/lib/customer.js` |
| C2 | 窗口数量 | 一个页面内 client bar（目标选择/talk-mail/End chat） | **一个独立客户页**，只列员工→人类请求与人类回复 | 差异（老板要求） | refactor3 `web/app.js:117-140,541-577`；DSH `panel/client.js:2673` |
| C3 | 客户主动发起 | 可主动找任一在组成员（talk/mail） | **不支持**；只有员工 talk_to_client 后人类回复 | 未实现（老板要求） | refactor3 `ClientChannel.talk`；DSH CustomerWindow 无 send/picker |
| C4 | 并发会话 | 全局一对一（F7） | 无全局锁；多个员工 request 可并存，按员工分组 | 差异（老板要求） | refactor3 `ClientChannel`；DSH `customer.js` |
| C5 | 人类会话投递 | 无 | `deliverToSession=false` 默认；不再把客户消息 followup 进 DSH 顶层会话 | 对齐 | DSH `tools-client/index.js:28`；`session.js` |
| C6 | 回复闭环 | ClientChannel.reply + ChatStore | 窗口 reply → `roles.reply(...,{repliedTo})` → 角色 inbox/wake + `client/replies.jsonl` | 对齐 | DSH `panel/lib/customer.js:reply`；`roles.js:reply` |
| C7 | 邮件通道 | 客户可发邮件给员工 | 不实现客户邮件模式（老板要求） | 未实现 | refactor3 `/api/client_mail`；DSH 无 |

## 3. 分组 / 通信

| # | 维度 | refactor3 | DSH 现状 | 分类 | 证据 |
|---|---|---|---|---|---|
| G1 | 分组来源 | 模板 group；12 组 | 模板 group；12 组 | 对齐 | 双方 role_templates |
| G2 | talk 范围 | 同部门 ∧ 在组；管理组豁免 | 同组 + admitted；管理组豁免；跨组 `E_CROSS_GROUP` | 对齐 | refactor3 D17；DSH `talk.js:29,140` |
| G3 | 列表可见性 | get_role/list_roles 只显示在组 | list_roles/findRole/email 收件人只 admitted | 对齐 | DSH `talk.js`、`mail.js` |
| G4 | 跨组通信 | 邮件 | talk 拒绝并提示 send_email；邮件按 admitted 过滤 | 对齐 | DSH `talk.js E_CROSS_GROUP` |
| G5 | Web 组频道 | 左侧组频道 + 未读 | 面板员工页按组分区 + 徽标；无聊天频道 | 差异（UI 形态） | DSH `panel/client.js:2216` |
| G6 | 客户寻址豁免部门 | 客户可找在组成员，豁免部门 | 客户只能在员工发起后回复；无主动寻址 | 未实现（老板要求） | 见 C3 |

## 4. 角色运行时 / 时钟 / 事件

| # | 维度 | refactor3 | DSH 现状 | 分类 | 证据 |
|---|---|---|---|---|---|
| R1 | 事件模型 | EventBus/TimeBus，事件只广播大组，无过滤 | DSH 会话 + roles.wake/assign；无事件总线 | 差异（架构） | refactor3 framework §1,§4；DSH `roles.js` |
| R2 | 时钟 | 忙时流动/空闲快进/跨天/暂停 | 1:1 时钟 + 手动跳班/自动跳天；无快进（另有实现） | 差异 | refactor3 TimeBus；DSH `clock/lib/clock.js` |
| R3 | 角色状态 | IDLE/BUSY/WAIT | idle/working/resting/offline | 差异 | refactor3 RoleState；DSH SPEC |
| R4 | 对话连续性 | 每角色每日对话 + 压缩 + 下班关闭 | DSH 常驻子代理会话；roles 日终 context 摘要 | 差异 | refactor3 Conversation；DSH `roles.js dailyWrap` |
| R5 | 工具循环 | Role 内 request→invokeTool→append | DSH 工具注册表/agent loop | 差异（平台） | refactor3 Role；DSH 平台 |
| R6 | 角色编辑 | 无 | devMode 角色编辑（name/title/group/prompt/admission）+ 审计 | **我方增强** | DSH `RoleEditor`、`updateProfile` |
| R7 | 会话命名 | 无 | session-ui 员工名映射 | **我方增强** | `agent-software-session-ui` |

## 5. 工具 / 电脑 / 邮件 / MCP

| # | 维度 | refactor3 | DSH 现状 | 分类 | 证据 |
|---|---|---|---|---|---|
| T1 | 工具集 | time/task/note/todo/memory/pc/mcp/skill/email/client/talk/staffing/hr | 对应插件包；taskview 是公司只读，非 my_tasks | 差异 | 双方包清单 |
| T2 | 招聘工具 | 固定名单，HR 工具删除/回退 | HR hire/fire 保留但 recruitment flag off；admission 新工具 | 对齐（老板决定） | DSH `tools-hr` |
| T3 | 调度工具 | COO draft_in/out/list_employees/list_active | HR admit/remove/list_all；无 list_active（roster 可查） | 差异（角色改了） | DSH `admission.js` |
| T4 | MCP | 角色自助 search/add/remove | 管理员 allowlist + mcp_attach/list/call；角色不能扩边界 | 差异（更安全） | DSH `tools-mcp/README` |
| T5 | 技能 | add/remove/my_skills；SKILL.md | attach/detach/list/search/read/write；attach 仍不注入 prompt（历史缺口） | 差异 + 未实现 | DSH `tools-skill` |
| T6 | 笔记 | write/read/edit/delete/list + 提醒 | write/read/list/search；无 edit/delete | 未实现 | DSH `tools-note` |
| T7 | 待办 | todo 4 工具 | todo 4 工具；提醒重启不重排（已知） | 差异 | DSH `tools-todo` |
| T8 | 任务看板 | my_tasks（角色队列/历史） | company_tasks 公司级只读 | 差异 | DSH `tools-taskview` |
| T9 | 电脑 | Podman/SSH/local；每角色容器/云盘/uid | local/docker/podman/lxc/qemu；admission 门禁；无云盘/uid | 差异 | refactor3 computers；DSH `computers` |
| T10 | 邮件 | 虚拟邮箱 + SMTP + 地址簿 | 本地邮箱 + 可选 SMTP/IMAP；无地址簿工具；外部默认关闭 | 差异 | DSH `tools-email` |
| T11 | 客户邮件 | 客户可发邮件 | 不实现 | 未实现（老板要求） | 见 C7 |

## 6. 数据 / 持久化 / 多实例

| # | 维度 | refactor3 | DSH 现状 | 分类 | 证据 |
|---|---|---|---|---|---|
| D1 | 持久化 | Data/DataRegistry + 各 store | core store 原子 JSON/JSONL + 每角色 profile/state/tasks | 差异 | 双方 |
| D2 | 名单持久化 | roster/State | profile.membership + membership/log.jsonl | 差异 | DSH `roles.js` |
| D3 | 多实例 | AgentSystem 自包含，可多实例 | 有 `instances.json` 运维清单；服务仍单例（profile 级隔离） | 差异 | DSH instances.json（未提交） |
| D4 | 客户会话 | ClientChannel 状态 | client/inbox+replies 派生 threads；无 channel 文件 | 差异（简化） | DSH `panel/lib/customer.js` |
| D5 | 审计 | 招聘/调度日志 | membership/log.jsonl + profile-audit.jsonl + panel audit | 对齐（简化） | DSH roles |

## 7. 我方独有 / 明确未做

| # | 项 | 状态 | 说明 |
|---|---|---|---|
| X1 | 面板（总览/时钟/角色/电脑/工具/客户/设置/开发者） | 已实现 | refactor3 只有一个 Web 页 |
| X2 | 招聘审批/降级链 | 保留但 flag off | 固定名单阶段不启用 |
| X3 | session-ui 员工动态 | 已实现 | refactor3 无 |
| X4 | 事件过滤/显著性 | 未实现 | DSH 用 wake/assign，不做 0-token 过滤 |
| X5 | 云盘/稳定 uid/容器内 MCP | 未实现 | 电脑模型差异，R5 后另立 |
| X6 | RoleFactory LLM 生成角色 | 未实现 | 固定名单/招聘关闭 |
| X7 | Hermes | 未实现 | 原 refactor3 删除 |
| X8 | provider 目录 | 未实现（用 DSH provider） | 平台差异 |

## 8. 回归与迁移（R5）

- 全量测试：`node --test packages/*/test/*.test.mjs test/integration/*.test.mjs` → **1066 pass / 0 fail**。
- 隔离回归：使用临时数据根的 integration fixtures（`test/integration/*`），不触碰 3912。
- 迁移策略：现有 profile 首次加载 `migrateMembership()`：管理组 − CFO → in；CFO disabled/out；其余 out（数据保留；R2 hard cleanup 会停会话/电脑）。
- 未做真机 DSH 启动（避免影响 3912）；以临时 store + Cordis 集成测试作为隔离回归。

> 备注：refactor3 的 `CompanyRoster/Staffing/ClientChannel` 是设计/部分实现；本表“对齐”指语义对齐，不等于原版可运行。凡是老板明确改过的点（HR 准入、CFO 禁用、单一人类窗口），本表标“老板决定”，不冒充 refactor3。

## 9. 隔离回归与 Company-root bootstrap

- 隔离实例：`DSH_HOME=/tmp/dsh-r6`，独立 `dataDir=/tmp/dsh-r6/agent-software`，22 个包，`dsh web --port 3989` 启动成功。
- 启动后 `roles/` = CEO/COO/HR/CTO/business_analyst；`membership/log.jsonl` = 5 条 bootstrap；CFO 无目录；5 个角色均 `idle` 且有 `sessionId`。
- **Bootstrap 实现**：`roles.bootstrapSessions()` 在初始化时用 `ctx.agents.create()` 创建 company root，再以它为 parent 调 `roles.hire(...,{reuseRoleId})`；root id 持久化在 `company-root.json`，重启用 `agents.resume`。
- **UI 隐藏**：company root 是普通顶层会话但 `blank`（无 turn）；DSH `sessionVisible` 对 blank 非当前会话返回 false，故不进侧栏；它不是员工、不是客户、不是 system session。
- 5 个角色 session 的 `parentSession` 均指向 company root；没有 human main session。
- 未做真实 3912 迁移；未推送。招聘重开时 parent 仍是 open item（不建 system session）。
