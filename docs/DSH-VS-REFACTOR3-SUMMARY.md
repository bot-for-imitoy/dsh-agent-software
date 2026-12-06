# dsh-agent-software 全貌 & 与 refactor3 的区别（老板版）

> 给老板直接读的摘要。详细证据在 `docs/DIFF-ORIGIN-vs-DSH.md`（逐行对比）、`docs/REFACTOR3-DEEPDIVE.md`（原版深读）。
> 当前仓库：`47f152a`，`origin/master` 已推送；**1089 个测试全绿**（2026-12-06 实测）。
> 一句话：**refactor3 是一套“公司运行模型”的 Java 设计/半实现；dsh-agent-software 是把这套公司模型落到 DSH 插件平台上的可运行版本，并按您的决定改了准入、客户窗口和 CFO 策略。**

---

## 1. dsh-agent-software 有什么

### 1.1 规模

- **23 个插件包**：1 个 core、1 个 clock、1 个 roles、1 个 app、12 个 tools、1 个 computers + 4 个电脑后端、1 个 panel、1 个 session-ui。
- **1089 个测试**（`node --test packages/*/test/*.test.mjs test/integration/*.test.mjs`，0 失败）。
- **11 个提交已推送到 GitHub**（从对齐基线 `a1c3020` 起；HEAD `47f152a`）。
- 固定名单：55 个模板；**初始 admitted = 管理组 − CFO = 5 人**（CEO/COO/HR/CTO/BA）；CFO 保留但禁用/out。

### 1.2 运行时核心（core / clock / roles）

**core**
- 公司数据根 `dataDir`、原子写、JSON/JSONL、模板库、备份/恢复原语。
- 所有插件通过 `agentSoftwareStore` 共享同一家公司数据；这是“公司”而不是“每个 agent 一个私有库”。

**clock**
- 1:1 模拟时钟（`tickMs` 可配）；虚拟日期从首次启动的 08:00 开始；`clock.json` 持久化，重启不重置。
- 上班/下班、日切、空闲跳天、无任务自动暂停（“等待任务”）、手动跳班。
- 事件只做服务定向投递（`.on('shift-start')` 等），**不做 token 过滤层**。

**roles（公司的心脏）**
- **名单 vs 大组**：`roster` 是“55 模板 ∪ 角色 profile”；`membership: in|out` 是准入状态；out 的人没有常驻会话/电脑，列表/寻址/电脑门禁都会拦截；数据保留，可再次 admit。
- 每个 admitted 角色一个 DSH 常驻子代理会话；`hire()` 内部创建、`wake/assign/reply` 唤醒、`remove/deactivate` 释放。
- **准入审计**：`membership/log.jsonl` 追加式记录 `{seq,action,from,to,by,via,reason,...}`；dev 编辑另有 `profile-audit.jsonl`。
- 招聘默认关闭：`enableRecruitment=false`，`hire_role/request/approve/reject` 返回 `E_HIRING_DISABLED`；内部 `hire()` 只给 seed/admit 用。
- 固定名单：模板就是员工，不再“招聘即入职”。

### 1.3 Bootstrap（新公司开箱即用）

- 公司初始化时登记 5 个 admitted 管理角色（CFO 禁用）。
- **company root**：用 `ctx.agents.create()` 以配置模型（或 DSH `agentDefaultModel`）创建；root 是 blank 顶层会话，不出现在侧栏；角色会话以它为 parent。
- **没有专门的 human main session，没有 system session**；正常 DSH 操作会话仍存在，但不是公司客户通道。root 不是员工、不是客户、不是 system actor。
- 修复了“新实例首轮 `no provider/model`”：root 和每个角色会话都显式带 `agentOptions`；老 root 恢复时也会补模型路由。
- root id 持久化在 `company-root.json`，重启 `agents.resume`。

### 1.4 客户窗口（单一人类窗口）

- 一个独立 `customer` 页面：列出**员工→人类的请求**与**人类回复**，按员工分 thread。
- 没有人类主会话通道；没有客户目标选择器、客户邮件模式、全局锁、system session。
- 客户只能在员工 `talk_to_client` 后回复；回复经 `roles.reply(...,{repliedTo})` 写回执并唤醒角色。
- `tools-client.deliverToSession=false`：客户消息不再 followup 进 DSH 顶层会话。

### 1.5 HR / 管理层工具

- HR：`admit_employee`（直接进组，必要时用 HR 当前会话作 parent 建会话）、`remove_employee`（出组 + 停会话/电脑，数据保留）、`list_all_employees`（管理/HR/管理员只读全量，含 out/disabled/retired）。
- 管理组可看全部；普通角色只看 admitted。
- 准入/移出写审计；不做多级审批。
- 招聘工具仍在包里，但被 flag 关死；固定名单阶段不会新增员工。

### 1.6 12 个工具包

| 包 | 作用 |
|---|---|
| `tools-talk` | `talk`（同组，管理组豁免，跨组 `E_CROSS_GROUP`）、`talk_group`、`list_roles` |
| `tools-email` | 本地邮箱 + 可选 SMTP/IMAP；收件人只 admitted；外部默认关闭；无地址簿工具 |
| `tools-todo` | 4 个 todo 工具；按角色持久化 |
| `tools-note` | 笔记 write/read/list/search；**没有 edit/delete** |
| `tools-time` | 时间/休息/提醒/改时钟 |
| `tools-memory` | `remember/recall/memory_list/memory_export/forget`，关键词倒排索引（不是向量语义） |
| `tools-skill` | 技能库 CRUD + attach/detach；**attach 仍不注入 prompt**（历史缺口） |
| `tools-taskview` | 公司级只读总览/花名册/待办/任务；不是角色的 `my_tasks` |
| `tools-hr` | 招聘/解雇/花名册 + 上述 admission 三工具 |
| `tools-mcp` | 管理员 allowlist + `mcp_attach/list/call`；角色不能扩边界 |
| `tools-pc` | `pc_exec/status/start/stop/logs`；admission 门禁 |
| `tools-client` | `talk_to_client` + 客户 inbox/reply 服务 |

### 1.7 电脑与 4 个后端

- `computers`：后端注册表 + `computerManager`；准入门禁（out 角色不能 provision/exec）。
- **4 个后端**：Docker、Podman、QEMU（libvirt/SSH）、LXC（LXD）；另有 local 快速路径。
- 每个角色一台电脑实例；支持启停/执行/日志；admission 拒绝 out 角色。
- 与 refactor3 的差异：没有“每角色云盘 + 稳定 uid + 容器内 MCP”；DSH 用会话/工具/电脑抽象替代。

### 1.8 统一面板（panel）

8 个页面：总览、时钟、角色、客户、电脑、工具、开发者、设置。

- 角色页按组分区（Leadership 优先），显示 admitted/out/disabled 徽标，支持“只看已进组/显示全部”。
- 客户页：上面的单一人类窗口。
- 开发者模式：编辑角色 name/title/group/prompt/admission；Host 白名单 + revision + `profile-audit.jsonl`。
- 设置页：按包命名空间的 Config 表单；标签由脚本从各包 locale 生成。
- 工具/电脑页：服务快照 + 健康状态；不直接暴露危险操作。

### 1.9 session-ui 员工活动页

- 在 DSH 会话界面里加一个 employee activity tab：把某个员工会话里的对话、思考、工具调用渲染成可筛选气泡。
- 员工↔DSH session 的名字映射；不是新的数据源，只读。
- refactor3 没有这个 UI。

### 1.10 多实例隔离

- `instances.json`（**运行时清单，未提交**）记录两个 profile：
  - `prod`：`DSH_HOME=~/.dsh-as-home`、端口 3912、`dataDir=~/.dsh-as-home/agent-software`（现有正式公司，只读基线）。
  - `r1`：`DSH_HOME=~/.dsh-as-home-r1`、端口 3913（第一轮隔离回归，idle）。
- 每个实例独立 `DSH_HOME`/`dataDir`/进程；隔离回归用临时 `DSH_HOME=/tmp/dsh-r6` + 独立 dataDir。
- 所有注册表（tool provider / panel entry）都在**每个 Cordis context 的 service 实例**上，不是模块全局；有双 context 隔离测试。
- 这是 **profile 级隔离**（独立进程/数据根），不是“单进程多公司租户”。

### 1.11 架构自注册 + 防回归

- **R3**：每个 tool 包 export `TOOL_PROVIDER`，通过 `ctx.inject(['agentSoftwareRoles'])` 调 `registerToolProvider`；seed 12 providers/43 tools 仍是 fallback；重复注册幂等。
- **R4**：每个包 export `PANEL_ENTRY`，通过 `ctx.inject(['agentSoftwarePanel'])` 调 `registerEntry`；seed 17 entries 仍是 fallback；派生列表（snapshot/settings/dev）从 registry 读。
- **R0 guard tests**：跨包 import 白名单（只有 qemu/lxc → computers remote）、文件大小预算（client.js/roles.js 例外注明）、registry 唯一性、标签/目录覆盖、R1–R5 feature baseline。
- 结果：加一个工具/面板条目不再需要改 roles/panel 两个中心文件；改坏会红。

### 1.12 试运行记录（exam / 贪吃蛇第一轮）

- `docs/TRIAL-2026-12-01.md`：3 个角色（PM/前端/QA）在 1 个虚拟工作日内交付网页版贪吃蛇；`verify-snake.mjs` **19/19 PASS**；18:00 下班后自动跳次日 08:00。
- 这是 R1–R5 之前的真实端到端记录；当时仍有“人类 headless 主会话”作为客户通道，后来按您的决定改成了单一客户窗口。记录的价值是“公司能真的协作交付”，不是当前 UI 形态。

### 1.13 测试与 GitHub

- **1089 pass / 0 fail**；覆盖 core/clock/roles/computers/panel/tools/integration，含双 context、admission、bootstrap model、customer adapter、dev edit、registry 等。
- 11 个提交已推送：R1、R2–R4、R5 docs、bootstrap、model fix、R0、R3、R4、R5 protocol、refactor3 deep-dive；HEAD `47f152a`。

---

## 2. 与 refactor3 的四个桶

> 完整 50+ 行在 `docs/DIFF-ORIGIN-vs-DSH.md`。这里只做可读归纳；括号里是那张表的行号。

### 2.1 对齐（语义一致，实现不同）

- 初始大组 = 管理组 5 人，CFO 不在（O3）。
- out = 无会话/电脑/LLM/队列，数据保留，可再进组（O6/O7）。
- 招聘关闭（O9）；HR/管理层看全量（O10）；`talk` 同组、管理组豁免、跨组拒绝（G2/G3/G4）。
- 客户回复闭环：`client/inbox` + `replies` + 角色 inbox/wake（C6）；不再投递到人类主会话（C5）。
- 准入/移出/改角色写审计（D5）；任务/电脑 admission 门禁（O6/T9）。
- 角色模板 54/55 与 12 组一致（G1）。

### 2.2 平台/设计不同（不是谁对谁错）

- **名单模型**：refactor3 是 `CompanyRoster`（纯数据）+ `RolePool`（有 Role 实例）；DSH 是“模板 ∪ profile”，membership 在 profile 里，没有单独 Role 实例层（O1）。
- **准入角色**：refactor3 只有 COO 能 `draft_in/out`；DSH 按您的决定改成 HR `admit/remove/list_all`（O4/O5）。
- **客户形态**：refactor3 是一个页面里的 client bar + target picker + talk/mail；DSH 是一个独立 customer 页，只收“员工→人类”请求与回复，无目标选择/邮件模式/全局锁（C1/C2/C4，按您的决定）。
- **通信**：refactor3 有 EventBus/TimeBus 广播、下班暂存、优先级；DSH 用 DSH 会话 + `wake/assign` + clock 事件，没有事件总线（R1/R2）。
- **角色状态/上下文**：refactor3 有 `IDLE/BUSY/WAIT`、每日上下文、工具循环在 Role；DSH 用 DSH 常驻会话 + 工具注册表/agent loop（R3/R4/R5）。
- **任务**：refactor3 有每角色 `my_tasks/create_task/list/update/delete` 与任务看板；DSH `taskview` 是公司级只读，另有 assign/complete（T1/T8）。
- **电脑/邮件**：refactor3 是 Podman/SSH/local + 云盘 + 稳定 uid + 容器内 MCP；DSH 是 4 个后端 + admission 门禁，无云盘/uid/容器内 MCP（T9/T10）。
- **持久化**：refactor3 有 `Data/DataRegistry` 设计和部分 store；DSH 用原子 JSON/JSONL + profile/state/tasks，设计更 DSH 原生（D1/D2）。
- **多实例**：refactor3 是单进程 `AgentSystem` 自包含；DSH 是 profile/进程级隔离 + 每 context 注册表（D3）。

### 2.3 未实现（有些是您明确不要）

- 客户主动发起 talk / 客户邮件模式 / 目标选择器（C3/C7/G6——**您明确要求不要**）。
- 稳定容器 uid、云盘、容器内 MCP（O8/X5——DSH 电脑模型不同）。
- 角色 `my_tasks` + 未来任务 CRUD（T8——DSH 用 assign/complete/taskview）。
- 笔记 edit/delete、语义向量记忆、技能 attach 注入 prompt（T5/T6，X4 语义记忆）。
- 0-token 事件过滤/显著性（X4——DSH 不做 token 过滤层）。
- RoleFactory LLM 生成员工 / 招聘（X6——固定名单关闭）。
- Hermes、provider 目录（X7/X8——平台不需要）。
- 注意：这些“未实现”里，**客户主动发起/邮件模式是老板决定不做**，**招聘是老板决定关闭**，不是能力缺口。

### 2.4 我方独有（refactor3 没有）

- 统一面板 8 页 + 开发者角色编辑（R6/X1）。
- 单一客户窗口 + 回复闭环（X1/C2/C6）。
- session-ui 员工活动页（R7/X3）。
- 准入审计 `membership/log.jsonl` + profile 审计（D5）。
- 工具/面板自注册 + architecture guards + feature baseline（`ARCH-REFACTOR.md`）。
- profile/进程级多实例 + 每 context 注册表（D3）。
- company-root bootstrap + 显式模型路由（无 human/system session）。
- **1089 个测试**（refactor3 旧评审 540 编译错；当前 HEAD 测试未验证）。
- 4 个电脑后端（Docker/Podman/QEMU/LXC，refactor3 是 Podman/SSH/local 且 SSH 是桩）。
- MCP 管理员 allowlist（更安全，T4）；邮件可选 SMTP/IMAP（refactor3 SMTP 是桩）。

---

## 3. 双向“对方没有”清单

### 3.1 refactor3 有、我们（当前）没有

1. **每角色电脑的云盘 + 稳定 uid + 容器内用户/sudo + 容器内 MCP**（T9）。我们的电脑是 4 后端执行面，没有这套“公司电脑”语义。
2. **EventBus/TimeBus 的广播、下班暂存、优先级事件调度**（R1/R2）。我们用 DSH 会话 + wake/assign + clock，调度模型不同。
3. **语义记忆（embedding + 自动淘汰 + search_memory 检索被移出 prompt 的消息）**。我们的 memory 是关键词倒排索引，不做向量。
4. **更厚的运行提示词**：云盘/Git/邮件/笔记/talk 规则、COO staffing 段、52 个模板的 `system_prompt_extra`。我们的 prompt 更短，工具列表是动态的，但没有同等厚度的公司运行手册。
5. **每角色未来任务 CRUD + 任务看板分组**（T8）。我们只有 assign/complete + 公司只读 taskview。
6. **笔记 edit/delete**（T6）。
7. **RoleFactory 用 LLM 生成员工档案**（X6）。我们固定名单、招聘关闭。
8. **客户可主动找任意在组成员（talk/mail）**（C3/C7/G6）。这是原版能力，但**您明确要求当前不做**。
9. **SSH 电脑 / SMTP 邮件**——原版也只是桩/未完成，不算真实能力（见 §4）。

### 3.2 我们有、refactor3 没有

1. **统一面板**（总览/时钟/角色/客户/电脑/工具/开发者/设置）。
2. **开发者模式角色编辑**（name/title/group/prompt/admission + 审计）。
3. **session-ui 员工活动页**。
4. **单一客户窗口 + 回复闭环**（原版有 client bar，但不是这个形态）。
5. **HR admission 三工具 + membership 审计**（原版是 COO staffing，且 HR 的 `draft_in=true` 反而能越权拉人）。
6. **tool/panel 自注册 + guard tests + feature baseline**。
7. **profile/进程级多实例隔离 + 每 context 注册表**（原版单进程 `AgentSystem` 自包含）。
8. **company-root bootstrap + 显式模型路由**（原版没有 DSH 会话 parent 问题）。
9. **1089 个测试**（原版旧评审 540 编译错；当前 HEAD 未验证）。
10. **4 个电脑后端**（Docker/Podman/QEMU/LXC；原版 Podman/SSH/local，SSH 桩）。
11. **MCP 管理员 allowlist**（原版角色可自助扩边界）。
12. **邮件可选 SMTP/IMAP**（原版 SMTP 未实现）。
13. **技能 attach/detach 到 profile**（原版 skill_add 是直接加 Tool；各有取舍）。

---

## 4. 诚实脚注（读“区别”时必须知道）

1. **refactor3 不是完成品。** `docs/refactor3-review.md` 对更早提交 `2a85ce8` 记录 540 主代码编译错误；当前 HEAD `78be907` 已补了很多（Role 1329 行、Toolkits/EventBus/TimeBus/Podman），但**本次没有 JDK/Maven，不能证明当前 HEAD 0 错/测试全绿**。所以“refactor3 有”经常只是“设计/源码里有”，不等于可运行。
2. **refactor3 的 SMTP、SSH、StateStore、RetryArbiter、ProviderManager、Hermes、3-layer filter、每日总结**等是 README/旧设计里的名字；源码里没有或只是桩。不要把 README 当能力清单。
3. **refactor3 自己的半成品**：MCP 执行链断（`startMcpServers` 无调用）、`draftOut` 注释说保留容器但实际 `destroy`、HR `draft_in=true` 绕过 COO、`talk_to_client(wait=false)` 仍等待、Input 通道未接线。详见 `REFACTOR3-DEEPDIVE.md` §11。
4. **“未实现”不都是差距**：客户主动发起/邮件模式、招聘、0-token 过滤，有些是您明确不要，或 DSH 平台不需要；真正的能力缺口看 §3.1。
5. **DIFF 文档的测试数是 1066**（它写作时的基线）；当前实测 **1089**。以本文/当前仓库为准。
6. **多实例是 profile 级**：独立 `DSH_HOME`/`dataDir`/进程 + 每 context 注册表；不是单进程多租户。`instances.json` 是运行时清单，未提交。
7. **试运行记录早于当前 v1**：`TRIAL-2026-12-01` 还有人类 headless 主会话；当前已改为单一客户窗口。它证明“公司能交付”，不代表当前 UI 形态。

---

## 5. 给老板的一句话

**refactor3 给了“公司应该怎么运转”的完整设计（名单/大组、班次事件、角色电脑、客户、工具、提示词、语义记忆）；dsh-agent-software 把它变成了 DSH 上可运行、可测试、可多实例、带面板和审计的插件家族，并按您的决定改了 HR 准入、CFO 禁用和单一客户窗口。当前真正的差距集中在：每角色云盘/uid/容器内 MCP、语义记忆、厚提示词、每角色未来任务 CRUD，以及客户主动发起（后者是您明确不要）。**

---

### 参考

- `docs/DIFF-ORIGIN-vs-DSH.md`（50+ 行逐项对比）
- `docs/REFACTOR3-DEEPDIVE.md`（refactor3 源码深读）
- `docs/ARCH-REFACTOR.md`（自注册/guard）
- `docs/ALIGN-DESIGN.md`（v1 决策与 R1–R5）
- `docs/TRIAL-2026-12-01.md`（贪吃蛇端到端）
- `instances.json`（运行时实例清单，未提交）
