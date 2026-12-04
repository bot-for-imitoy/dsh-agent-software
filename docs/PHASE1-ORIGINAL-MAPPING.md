# Phase 1 — 原始 AgentSoftware 研究 + 5 项变更映射（只读）

> 状态：**Phase 1 / 只读**。本文件是唯一新增文件；未修改任何插件代码、配置、运行实例。
> 参考仓库已 clone 到工作区外：
> - `../AgentSoftware-original`（`master`，commit `43c965b`，可运行基线，205 tests）
> - `../AgentSoftware-refactor3`（`refactor3`，commit `78be907`，设计+部分实现，含“进组/客户一等公民”）
> 我方基线：`dsh-agent-software` HEAD `a1c3020`（当前工作区另有他人未提交文件，未触碰）。

---

## 0. TL;DR（给老板的 8 条）

1. **上游有两条线**：`master` 是现在能跑的 47 人旧模型；`refactor3` 是“员工名单 / 当前大组 / 甲方客户”三层新模型的设计分支，**但未完成**（评审记录：主代码 540 编译错误，多项能力为空壳）。
2. 你说的“**进组**”来自 **refactor3**，不是 master：`CompanyRoster`（全部员工）+ `MembershipState(IN_GROUP/OUT_OF_GROUP)` + `RolePool`（当前大组）；默认大组 = 管理组；**原设计只有 COO 能 `draft_in/draft_out`**，不是 HR。你明确改成 HR，这是**有意的偏离**，报告已按“HR 执行、管理层讨论”设计。
3. **原设计里 CFO 已被删除**（refactor3 D13/F5，54 人，管理组 = CEO/COO/HR/CTO/business_analyst），**CTO 保留在管理组**。你的第 3 条写“CTO（首席财务官）”，二者在上游不是同一个人；这是**必须澄清的歧义**，不能自行裁决。
4. **“human main session”在上游不存在**：master 是 `ChatStore + Input(WebInput/StdInput)` 的 Client A 通道；refactor3 把 `Client` 做成一等实体 + `ClientChannel`（同一时间只允许一个角色对话），Web UI 有“客户选目标 + talk/email 模式 + End chat”。你要的“专用客户窗口”是把这套语义搬到 DSH 面板，并**切断把客户消息投进人类 DSH 主会话的旧路径**。
5. 我们的 DSH 版**没有** `CompanyRoster/MembershipState/ClientChannel`；角色只有 profile/state，默认 4 个管理角色（CEO/CFO/COO/HR）会被 `attachDefaultSessions()` 直接激活；任何角色都能被唤醒、建电脑、出现在 talk/mail/panel 列表。
6. 我们的代码里已经有**一半地基**：`roles.groupRoster()`（注释明确写“这是进组的 data 半”）、`request_recruitment/approve/reject`、`reply_to_role`、`agent-software-session-ui`（员工动态 tab）、`tools-mcp`（管理员 allowlist）。这些应复用，不要重写。
7. **第 5 条“开发者选项里编辑角色”上游完全没有**（master/refactor3 都没有角色编辑 API/UI）；这是净新增，需要新建 Host 方法 + 面板表单 + 审计。
8. 建议 **5 个实施轮次 + 1 个澄清轮**：R0 澄清 → R1 名单/大组/分组/CTO 关闭 → R2 进组工具与门禁 → R3 客户窗口 → R4 角色编辑 → R5 迁移/回归。合计约 **20–26 人日**。

---

## 1. 研究范围与方法

- **master**：125 个 Java 文件 + `src/main/resources/web` + README/API 文档；重点读 `AgentSystem/RolePool/AgentRole/Toolkits/ChatWebServer/ChatStore/TalkToClient/TalkTo/ComputerManager/StateStore` 与 README 的 Core Features、Web UI、Groups、Computers 章节。
- **refactor3**：`docs/refactor3-framework.md`、`docs/refactor3-requirements-2.md`、`docs/refactor3-deep-dive.md`、`docs/refactor3-review.md`，以及实际代码 `role/Staffing.java`、`role/CompanyRoster.java`、`role/Employee.java`、`role/RolePool.java`、`client/ClientChannel.java`、`web/ChatWebServer.java`、`web/app.js`、`role_templates.json`。
- **我方**：`packages/agent-software-roles`、`-tools-client`、`-tools-talk`、`-tools-hr`、`-tools-email`、`-tools-taskview`、`-computers`、`panel`、`agent-software-session-ui`、`tools-mcp` 的当前 HEAD 代码与既有审计。
- 只读：没有 checkout 覆盖主 clone，refactor3 用独立 worktree；没有改我方任何文件。

---

## 2. 上游两条线：到底哪个是“原版”？

| 维度 | `master`（43c965b，可运行） | `refactor3`（78be907，设计/半成品） |
|---|---|---|
| 定位 | 旧架构，README 描述的就是它；205 tests | 重写设计，目标是“名单/大组/客户”三层 |
| 默认角色 | 47 人（管理 + 工程/测试/安全） | **54 人，默认大组 = 管理组 5 人** |
| 管理组 | CEO/COO/HR/CTO/business_analyst；CFO 是模板但不在默认队 | CEO/COO/HR/CTO/business_analyst；**CFO 删除** |
| 员工/大组 | 不区分：`RolePool` 就是全部角色 | `CompanyRoster`（全部 54）≠ `RolePool`（当前大组） |
| 进组 | 无；招聘即入职 | `MembershipState` + `Staffing.draftIn/draftOut`，**仅 COO** |
| 客户 | Client A 只是 ChatStore 里的一个名字 + Input 通道 | `Client` 一等实体 + `ClientChannel`（一对一、可客户主动 talk/mail） |
| 分组 | `role.group`；talk 同组（两 group 都非空时）；跨组邮件 | 同部门 ∧ 在组；**管理组豁免部门限制**；`get_role/list_roles` 只列在组 |
| 角色编辑/开发选项 | 无 | 无 |
| 可运行性 | 可 `mvn test` | 评审：主代码 540 错误、测试 1111 错误；多项空壳 |

**判断**：你说的“进组 / 原版不是 HR / 客户一等通信方”**逐条对应 refactor3 的设计文档与代码**，不是 master。因此本报告把 **refactor3 当作语义参照**，把 **master 当作可运行行为参照**；两者冲突处会标注。**“原版”的最终定义需要你确认**（见 §7 Q1）。

---

## 3. 其他 AgentSoftware 机制（与我们差异最大的）

### 3.1 master 的运行时
- 班次日历时钟，1 tick = 1 模拟秒；忙时流动、全员空闲快进、18:00 收工、跨天滚到 08:00（README §How a Day Works）。
- 三层事件过滤：状态掩码 → 关键词显著性 → 唤醒；0-token 丢弃（README §3）。
- 每角色一个虚拟线程 + 优先级任务队列；`AgentRole` 持有 LLM/Context/Computer/tools（README §2）。
- 每角色一个 Podman 容器（默认），`data/computers/<role_id>` 挂 `/home/agent`，共享 `/mnt/drive`；下班关机、上班开机（README §6）。
- 公司邮箱虚拟/真实 SMTP；`mail_address_book` 按组列全部**在池**成员（`MailAddressBook.java`）。
- Web UI：左侧 All Activity + 组频道；右侧消息（talk/client/reason/note/tool/answer）；输入框只在“Leadership 成员正在等客户回复”时可用（README §11）。
- 角色模板 55 个 JSON；`RoleFactory` 用 LLM 按招聘需求生成新角色并登记模板池，`post_job_posting` 招聘即入职。

### 3.2 refactor3 的目标模型（与 5 条需求直接相关）
- **三层**（framework §1）：`CompanyRoster`（名单，纯数据）/ `RolePool`（当前大组，有 Role/电脑/LLM/队列）/ `Client`（真人，不是员工，有邮箱和一条当前会话）。
- **“假死”**：名单里存在，但没有 Role 实例、没有电脑/LLM/Context/队列，不能作为事件 target、收不到邮件；只在名单查询里出现（且按 F2 只显示在组者）。
- **决策**：D13 名单 54 人删 CFO；D14 默认大组=管理组；D15 只有 COO 抽调/移出；D16 客户同时只和一个角色口头对话；D17 talk=同部门∧在组，管理组豁免；D18 移出=电脑关机、数据保留、状态 OUT_OF_GROUP、Role 销毁。
- **客户**：`ClientChannel.talk(roleId,msg,wait)` 客户主动找在组成员并投 TALK 事件；`receiveFrom` 角色→客户；`reply` 客户回复；`release` 结束；同一时间一个对话（F7）。
- **Web UI**：客户条（目标下拉 + talk/mail 模式 + End chat），`/api/talk`、`/api/client_mail`、`/api/client_end`、`/api/state.clientTalk`（`ChatWebServer.java:133-141,195-205,263-320`；`web/app.js:117-140,541-577,661-720`）。
- **实现状态**：Staffing/ClientChannel/roster 有真实代码，但整体编译不过、Web/时钟/工具多处空壳（`docs/refactor3-review.md` §5）。

---

## 4. 5 项需求逐条映射

### 4.1 需求 1：客户与员工的专用对话窗口；移除“人类主会话”

**原版怎么做**
- master：没有“人类主会话”概念。客户是 Web/控制台里的 **Client A**，消息进 `ChatStore`（kind=`client`），输入框只在 Leadership 成员 `talk_to_client` 等待时启用；`TalkToClient` 通过 `Input`（`WebInput`/`StdInput`）读回复，全局 `ClientCommunicationLock` 保证一次一个角色（`TalkToClient.java`、`ChatStore.java`、`README §11`）。客户窗口不是独立窗口，而是 Leadership 频道里的 client 气泡 + 底部输入条。
- refactor3：客户升级为一等 `Client` + `ClientChannel`，客户可主动选目标（限在组）、选 talk/email、End chat；同一时间只一个对话（F7）；UI 仍是同一页面的 client bar，但语义已经是“客户工作台”。

**我们今天**
- `tools-client`：`talk_to_client` 写 `client/inbox.jsonl`，然后 `deliverToSession`（默认 **true**）把消息 `followup` 进一个**顶层 DSH 会话**（人类主会话）；`client/replies.jsonl` 由人类会话调用 `reply_to_role` 或面板服务写入（`tools-client/index.js:28`、`lib/session.js:63-116`、`roles/lib/roles.js:1411-1450`）。
- 面板只有“客户收件箱未读/待回复”统计（`panel/client.js:2475`），**没有会话列表、没有回复输入框**；`agent-software-session-ui` 是“员工动态”tab，不是客户窗口。
- 因此客户体验 = 人类在 DSH 主会话里读消息、用 `reply_to_role`/`approve_recruitment` 回；这正是要移除的耦合。

**建议方向**
- **数据**：保留 `client/inbox.jsonl` / `client/replies.jsonl`，新增 `client/channel.json`（`{ currentRoleId, awaiting, updatedAt }`）实现 F7 锁；会话按 `roleId` 聚合，消息按 `requestId` 关联。
- **服务**：扩展现有 `agentSoftwareClientInbox`（或新 `agentSoftwareCustomer`）：`threads()`（只含 admitted）、`thread(roleId)`、`send({to, mode:'talk'|'mail', text})`、`reply({requestId,text})`、`end()`、`markRead()`。
- **工具**：保留角色侧 `talk_to_client`；把 `reply_to_role` / `approve_recruitment` / `reject_recruitment` 从“人类主会话工具”迁移为**客户窗口/管理窗口的 Host 动作**（可保留工具做兼容，但默认不暴露给人类会话）。
- **面板**：新增 `customer` 页（侧栏“客户窗口”）：左侧 admitted 员工/会话列表（未读 badge），中间对话气泡（talk/mail 区分），底部输入 + 模式切换 + End chat；`devMode` 不需要。客户身份固定“客户/Client A”。
- **行为**：只有 admitted 可被客户寻址；一次一个对话；角色 `talk_to_client` 仍可阻塞等待，回复由窗口注入；`tools-client.deliverToSession` 默认改 **false**，彻底切断人类主会话通道。
- **工作量**：5–6 人日（1 轮）。

### 4.2 需求 2：员工分组

**原版怎么做**
- master：`role.group` 来自 `role_templates.json`，共 12 个组；管理组 Leadership 优先；`talk` 只在“双方 group 都非空且相同”时允许，跨组必须邮件；新招聘角色默认 ungrouped（`TalkTo.java:90-100`、`Toolkits.java:84-86`、`ChatWebServer.GROUP_LABELS`）。
- refactor3：同部门 ∧ 在组；**管理组豁免部门限制**；`get_role/list_roles` 只显示在组；UI 左侧组频道。
- 我们：

**我们昨天/今天**
- 模板有同样的 12 个组（55 个模板），默认 4 人全在 Leadership；`roles.groupRoster()` 已按组聚合、Leadership 优先（`roles.js:1176-1205`），但**只被 `roles.panel()` 和 dev 原始 JSON 使用**。
- 面板角色页是**平铺员工列表**，group 只在展开详情里显示一行（`panel/client.js:2129-2186`）；没有组分区/组筛选。
- `tools-talk` 的 `talk/talk_group` **不校验部门**；`groups.json` 是临时消息组，不是组织组；`list_roles` 返回全部角色。邮件没有地址簿/按组。
- 新招聘沿用模板 group（`roles.js:623`），不是 ungrouped。

**建议方向**
- **数据**：`role.group` 已有；补 `group` 校验（12 个合法值 + `Ungrouped`），roster 条目带 group；默认管理组。
- **行为**：`talk` 改为“同部门 ∧ admitted；管理组豁免跨部门”；跨组走 email；`list_roles`/`get_role` 只列 admitted；`email` 新增 `mail_address_book`（按组，只列 admitted）。
- **面板**：角色页按 `groupRoster()` 分组（标题 + 人数 + 展开），支持组筛选；客户窗口的会话列表按组二级分组。
- **工具**：`list_groups`（只读）；HR/dev `assign_group(roleId, group)`；招聘时选择/继承 group。
- **工作量**：3–4 人日（含 talk/email/面板/测试）。

### 4.3 需求 3：暂时禁用 CTO（歧义：CTO vs 首席财务官）

**原版怎么做**
- master：默认 47 人**包含 CTO**（`RoleLoader.DEFAULT_ROLES`）；CFO 是模板但不在默认队。没有“禁用/停用”开关。
- refactor3：**删除 CFO**（D13/F5），管理组 = CEO/COO/HR/CTO/business_analyst；没有禁用开关。
- 我们：默认 4 人 = CEO/CFO/COO/HR（**有 CFO，没有 CTO/BA**）；CTO 模板存在但 `isDefault:false`；没有 disabled 标记。

**建议方向（待澄清后执行）**
- 配置 `disabledTemplates: ['CTO']`（或 `disabledRoles`）；roster 标记 `disabled`。
- 种子/招聘跳过 disabled；已有实例则 `deactivate`（停会话、关电脑、membership=out、数据保留），不出现在任何列表；dev 可开关。
- **若你指的是 CFO**：由于 refactor3 已删 CFO、我方默认有 CFO，影响面是“预算/审批门禁”角色，需单独确认，不能套用 CTO 方案。
- **工作量**：0.5–1 人日（取决于澄清结果）。

### 4.4 需求 4：“进组”准入

**原版怎么做**
- refactor3：`CompanyRoster` 全员工（54）；`Employee.membership = IN_GROUP | OUT_OF_GROUP`；`Staffing.draftIn(roleId)` 建 Role→setup→start→入池、电脑上电；`draftOut` 停 worker→出池销毁→电脑关机→数据保留→OUT_OF_GROUP；**只有 COO** 有 `draft_in/draft_out/list_employees/list_active` 工具。
- master：没有准入；全部在池；招聘即入职。`mail_address_book` 列在池；Web 组频道列“在池 + 模板未招”合并名单。
- 你明确：**HR** 有准入工具（偏离 COO 设计）；管理层讨论决定；只有 admitted 有电脑、进会话/邮件列表；管理层可看全部，HR 可改。

**我们昨天/今天**
- 没有 membership/admission 字段；`roles.list()` = 全部角色 profile；默认 4 人由 `attachDefaultSessions()` 直接建会话；任何角色可 `wake`、可 `computerManager.provision`、出现在 talk/email/panel/taskview 列表。
- `roles.groupRoster()` 注释已写“这是进组的 data 半，tool/panel 半要读它”；`request_recruitment/approve/reject` 已存在，但批准即 hire、即 active，没有准入层。
- 没有 HR `admit/remove` 工具；没有 management “看全部员工”工具；没有电脑/列表门禁。

**建议方向**
- **数据（二选一，推荐 A）**
  - **A（轻量，推荐）**：`roles/<id>/profile.json` 增加 `membership: 'in'|'out'`、`membershipUpdatedAt/By/Reason`、`group`；未实例化模板视为 `out`。`roster()` = 模板 ∪ 角色 profile，按 templateId 去重。优点：复用现有 `roles.list()`/`patchProfile`；缺点：`roles.list()` 需要新过滤参数。
  - **B（贴近 refactor3）**：新增 `roster.json`（55 条 Employee，纯数据），角色目录只给 in-group；新增 `CompanyRoster` 服务。更干净但改动大。
- **服务**：`roster()`（all）、`isAdmitted(roleId)`、`admit(roleId/templateId,{group,by,reason,decisionRef})`、`remove(roleId)`、`deactivate/reactivate`；`list()` 增加 `{membership}` 过滤。
- **工具**：
  - HR：`admit_employee`、`remove_employee`、`list_all_employees`（可改）；`list_roster` 只列 admitted。
  - 管理层：`list_all_employees`（只读）。
  - 可选 `propose_admission`（任何管理层成员发起，HR 执行）以承载“管理层讨论决定”。
  - `admit_employee` 要求 `decisionRef`（管理层讨论记录/纪要）或 `approvedBy: [CEO,COO,...]`，否则拒绝；把“讨论”落成可审计字段。
- **行为**：
  - 只有 admitted：有会话、可 wake、可 provision 电脑、可收 talk/mail、出现在客户窗口/对话列表/邮件列表/panel 员工页。
  - out：无会话/无电脑，数据保留；`talk/email/assign_task` 目标 out → `E_NOT_ADMITTED`；`computerManager.exec/provision` 拒绝。
  - 管理层可见全部（只读）；HR 可改；所有变更写审计。
- **电脑门禁**：`computerManager`/`tools-pc` 在 provision/exec 前查 `roles.isAdmitted`；`remove` 时 `computerManager.destroy` 或 stop（按 F1 数据保留）。
- **迁移**：现有 4 个默认管理角色置 admitted；其余现有角色（如果有）置 out 或按配置 grandfather；CTO disabled。
- **工作量**：5–6 人日（模型+工具+门禁+测试）。

### 4.5 需求 5：开发者选项下编辑角色信息/提示词/准入等

**原版怎么做**
- master/refactor3：**没有**角色编辑 API/UI/开发选项。角色来自 `role_templates.json` + `StateStore`；改角色要改 JSON/代码并重启。refactor3 有 `Data.getData/loadData`，但没有编辑入口。
- 我们：面板有 `devMode` + 开发者页，但 ops 只有 `raw/logTail/tick.force/import.preview/import.apply/reset`（`panel/lib/dev.js:461-475`）；没有角色编辑；`roles.patchProfile()` 是内部函数，未暴露服务方法/Remote。

**建议方向**
- **Host**：新增 `agentSoftwareRoles.updateProfile(roleId, patch, {revision})`（白名单字段：name/title/titleZh/group/systemPromptExtra/skills/model/defaultTools），`setMembership(roleId,status)`，`setDisabled(roleId,bool)`；校验 group/template；写审计；返回新 revision。
- **面板**：角色详情页在 `devMode` 显示“编辑”按钮 → 表单（基本信息/分组/提示词/技能/模型/准入/禁用）；保存走 Host，冲突用 revision；危险字段（提示词/模型）提示“下次唤醒生效”；准入/禁用即时生效；所有写操作进 `panel/audit.jsonl`。
- **行为**：提示词改动下次 `wake` 生效（`buildWakePrompt` 读 profile）；分组/准入即时影响列表与门禁；不允许改 `id/templateId/createdAt`；不允许非 devMode 调用。
- **工作量**：3–4 人日。

---

## 5. 初步差异清单（seed for final “full comparison”）

> 优先级：P0 = 5 项需求直接依赖；P1 = 影响体验/正确性；P2 = 后续对齐。
> “原版”列优先指 refactor3 语义；master 差异另注。

| ID | 领域 | 原版做法 | 我们今天 | 影响 | 建议方向 | 优先级 |
|---|---|---|---|---|---|---|
| G01 | 组织模型 | CompanyRoster（54 人）≠ RolePool（当前大组） | 只有 roles；无名单/大组分层 | 无法表达“员工但未进组” | 引入 roster/membership（§4.4） | P0 |
| G02 | 准入 | MembershipState IN/OUT；COO draft_in/out | 无；所有角色可唤醒/建电脑 | 无法只让准入者活跃 | HR 准入工具 + 门禁 | P0 |
| G03 | 默认大组 | 管理组 5 人（CEO/COO/HR/CTO/BA） | 默认 4 人（CEO/CFO/COO/HR） | 与需求 3/4 的初始集合不一致 | 明确基线并对齐 | P0 |
| G04 | CTO | refactor3 保留 CTO；master 默认含 CTO | CTO 非默认，无禁用开关 | 需求 3 无法直接实现 | disabled 标记 + 停用流程 | P0 |
| G05 | 分组/talk | 同部门∧在组；管理组豁免 | talk 无部门限制；groups.json 是临时组 | 跨组噪音/越权 | 校验 group；管理组豁免；跨组邮件 | P0 |
| G06 | 邮件地址簿 | 按组列在池成员；客户也在地址簿 | 无地址簿；收件人按 roles.list 全量 | 无法按组寻址/客户收信 | 新增 `mail_address_book` + client 地址 | P1 |
| G07 | 客户实体 | Client 一等实体 + 邮箱 + 一条会话 | 无 Client；client 只是文件 | 无客户身份/会话锁 | Client 实体 + channel.json | P0 |
| G08 | 客户主动通信 | 客户可 talk/mail 在组成员 | 只能角色→客户；客户回复靠人类会话 | 客户不能主动发起 | 客户窗口 send(talk/mail) | P0 |
| G09 | 客户窗口 | Web client bar（目标/模式/End chat） | 面板只有 unread 统计 | 客户体验不成立 | 新 `customer` 面板页 | P0 |
| G10 | 人类主会话 | 不存在；客户是 Input/Web | 默认投递到顶层 DSH 会话；reply/approve 工具 | 客户消息混进人类会话 | `deliverToSession=false`；迁移工具 | P0 |
| G11 | 电脑门禁 | 只有大组成员建电脑；移出关机保留数据 | 任意角色可 provision；remove 不 destroy | 资源/权限泄漏 | admission 门禁 + deactivate | P0 |
| G12 | 移出/重进 | draftOut 停 Role/关电脑/保留数据；可再 draftIn | retire 不可逆；suspend 仍保留会话 | 无法“暂时移出再进” | `deactivate/reactivate` + 稳定 uid | P1 |
| G13 | 角色编辑 | 无 | 无（dev 页只有 raw/import/reset） | 需求 5 缺失 | Host updateProfile + 面板表单 | P0 |
| G14 | 事件过滤 | master 三层过滤；refactor3 不过滤但只广播大组 | 无过滤；assign/wake 驱动 | 成本/噪音 | 先做“只广播 admitted”，过滤后置 | P1 |
| G15 | 时钟 | 忙时流动/空闲快进/跨天/暂停 | 1:1 + 手动跳班；无快进 | 长时间等待/成本 | 后续对齐 | P2 |
| G16 | 对话连续性 | 每角色每日对话 + 压缩 | 依赖 DSH session | 上下文策略不同 | 评估 DSH session 是否足够 | P2 |
| G17 | Provider 管理 | 18 provider 目录 + models | DSH profile 配置 | 配置体验不同 | 不迁，写差异 | P2 |
| G18 | MCP | 角色自助 search/add/remove | 管理员 allowlist + mcp_attach/call | 自助能力弱但更安全 | 保持 allowlist；补面板可见性 | P1 |
| G19 | Skills | add/remove/my_skills；SKILL.md | attach/detach；attach 不影响 prompt | 技能价值打折 | 修 prompt 注入 + my_skills | P1 |
| G20 | Note 提醒 | `remind_tick` 笔记提醒 | 只有 todo 提醒 | 功能缺口 | 后续补 | P2 |
| G21 | 任务工具 | `my_tasks` + 增删改查 | assign/complete/company view | 角色侧任务管理弱 | 补 my_tasks | P1 |
| G22 | PC 工具 | run_command/status/lan_devices/reboot | pc_exec/status/start/stop/logs/destroy | 语义不同 | 按需映射 | P2 |
| G23 | 云盘/uid/网络 | 每角色 podman + /mnt/drive + 稳定 uid | local 默认；docker/podman/lxc/qemu | 文件共享/隔离不同 | 在 admission 后补云盘 | P2 |
| G24 | Web 活动流 | All Activity + reason/tool/answer 卡片 | 面板无 trace；session-ui 有员工动态 | 观察体验不同 | 复用 session-ui | P1 |
| G25 | 暂停/恢复 | 手动 + 余额不足自动暂停 | clock pause；无 quota 自动暂停 | 成本保护弱 | 后续补 | P2 |
| G26 | 持久化 | 单 state.json 快照/恢复 | 每角色 profile/state/tasks + clock.json | 迁移/备份不同 | 写对比文档 | P2 |
| G27 | 多实例 | AgentSystem 自包含；可多实例 | 有 instances.json（prod/r1/lanwan）但服务仍单例 | 多公司运维 | 产品化实例管理 | P2 |
| G28 | 招聘 | master RoleFactory 生成 + 即入职；refactor3 固定名单 | hire 模板 + request/approve + fallback | 流程不同 | 明确“固定名单 vs 可招聘” | P1 |
| G29 | Hermes | master 有 hermes 工具 | 无 | 功能缺口 | 评估是否需要 | P2 |
| G30 | 我们独有 | 面板/审批流/session-ui/docker-qemu-lxc/taskview | 上游没有 | 对比时要标注“我方增强” | 写入 final comparison | — |

---

## 6. 推荐实施顺序（rounds）与工作量

### R0 — 澄清（0.5 人日，必须先做）
- CTO 还是 CFO？（见 §7 Q1）
- “移除人类主会话”是“客户通道不再走 DSH 主会话”，还是“DSH 主会话本身要消失/隐藏”？
- 管理层“讨论决定”的形式：只要 HR 执行 + 记录纪要，还是需要显式投票/多人确认？
- 名单固定 54/55 人，还是保留招聘（refactor3 D13 固定、master 可招聘）？
- 未准入员工是否保留 profile 数据/会话历史？现有 4 个角色如何迁移？

### R1 — 名单/大组/分组/CTO 关闭（4–5 人日）
1. 引入 `membership`（in/out）+ roster 合并（模板 ∪ profile）+ `isAdmitted`。
2. 默认 admitted = 管理组（按澄清后的集合，排除 disabled CTO）；其余 out。
3. `disabledTemplates` + 停用流程；CTO/CFO 按澄清处理。
4. talk/email/list/panel/taskview 的 admitted 过滤；group 校验与管理组豁免。
5. 面板角色页按 `groupRoster()` 分区 + 组筛选；客户窗口列表按组。

### R2 — 进组工具与门禁（4–5 人日）
1. HR `admit_employee` / `remove_employee` / `list_all_employees`；管理层只读 `list_all_employees`。
2. 管理层讨论记录字段（`decisionRef/approvedBy`）+ 提示词规则；HR 执行。
3. `computerManager`/`tools-pc` admission 门禁；remove = stop/destroy + 数据保留；re-admit 复用 profile。
4. 审计 + 测试（admit/remove/re-admit/out-target 拒绝）。

### R3 — 客户窗口（5–6 人日）
1. `Client` 身份 + `client/channel.json` 一对一锁；threads 聚合。
2. 面板 `customer` 页（列表/气泡/输入/talk-mail/End chat）；只列 admitted。
3. 移除 human session：`deliverToSession=false`；`reply_to_role/approve/reject` 改为窗口 Host 动作（保留工具兼容但默认隐藏）。
4. 客户发起的 talk/mail 真正唤醒角色；角色 `talk_to_client` 等待闭环。
5. 与 `agent-software-session-ui` 的员工动态区分：客户窗口是客户↔员工，session-ui 是员工内部动态。

### R4 — 开发者角色编辑（3–4 人日）
1. `roles.updateProfile/setMembership/setDisabled` Host 方法 + 白名单校验 + revision + 审计。
2. 面板角色详情 devMode 编辑表单；提示词/模型/分组/准入/禁用。
3. 权限测试（非 devMode 拒绝）、冲突测试、变更生效测试。

### R5 — 迁移/回归/交付（3–5 人日）
1. 现有 prod（3912）角色迁移策略：默认管理 admitted，其余 out；CTO disabled。
2. 回归：招聘/审批/客户/分组/talk/email/电脑；面板截图。
3. 文档：用户指南、运维手册、对比表 final。
4. 分阶段灰度：先 r1 隔离实例，再 prod。

**总计约 20–26 人日（5 个实施轮 + 1 个澄清轮）。**

> 依赖关系：R2 依赖 R1；R3 依赖 R1/R2（列表/权限）；R4 依赖 R1；R5 最后。R1 内部可先做 group/CTO，再做 admission 数据模型。

---

## 7. 必须澄清的问题（不自行裁决）

1. **CTO vs CFO**：你写“CTO（首席财务官）”。refactor3 已删除 CFO、保留 CTO 在管理组；我们默认有 CFO、CTO 非默认。到底禁用哪一个？如果禁 CFO，预算/审批门禁角色会消失，影响比 CTO 大。
2. **“移除人类主会话”**：是“客户消息不再投进 DSH 主会话”（推荐），还是“DSH 主会话这个 UI 入口要删除/隐藏”？前者不改 DSH 本体，后者需要 DSH 侧改造。
3. **管理层讨论机制**：HR 是唯一执行者，但是否需要显式“多人同意”才允许 admit？还是 HR 自证已讨论（记录 decisionRef）即可？
4. **名单是否固定**：refactor3 D13 固定 54 人、无招聘；master 可 RoleFactory 招聘。你要保留我们现有的 `request_recruitment/approve` 吗？
5. **现有 4 个角色**（CEO/CFO/COO/HR）迁移：全部 admitted？CFO 若禁用如何处理历史数据/预算职责？
6. **未准入员工的可见性**：管理层可看全部（含未准入）——是否包含未入职模板（55 人）还是只含已建 profile 的人？

---

## 8. 证据索引（关键）

| 结论 | 证据 |
|---|---|
| master 三层事件/47 人/组/talk/邮件 | `AgentSoftware-original/README.md:38-63,254-378` |
| master talk 同组限制 | `.../tools/toolkits/talk/TalkTo.java:90-100` |
| master 客户通道（Client A/Input/锁） | `.../tools/toolkits/client/TalkToClient.java:1-140`；`web/ChatStore.java:24-35,169-248` |
| master 组频道/客户输入框 | `.../web/ChatWebServer.java:210-289`；`.../web/app.js:116-140,495-580` |
| master 每角色电脑（懒创建） | `.../role/AgentRole.java:578-590`；`computers/ComputerManager.java:261-305` |
| refactor3 三层/决策 | `docs/refactor3-framework.md:22-61` |
| refactor3 名单/大组/Staffing | `docs/refactor3-framework.md:244-368`；`role/Staffing.java:1-100` |
| refactor3 客户/一对一 | `docs/refactor3-framework.md:582-607`；`client/ClientChannel.java:1-150` |
| refactor3 客户 UI | `web/index.html:47-62`；`web/app.js:117-140,541-577,661-720` |
| refactor3 默认 54/管理 5 | `role_templates.json`；`docs/refactor3-requirements-2.md:108-129` |
| refactor3 未完成 | `docs/refactor3-review.md:100-180` |
| 我方 groupRoster/“进组 data 半” | `packages/agent-software-roles/lib/roles.js:1167-1205` |
| 我方默认 4 角色/无 CTO | `packages/agent-software-core/data/templates/*.json`；`roles.js:1305-1357` |
| 我方客户投递人类会话 | `packages/agent-software-tools-client/index.js:28`；`lib/session.js:63-116` |
| 我方无客户窗口（只有统计） | `packages/panel/client.js:2475`；页面列表 `lib/config.js:28-35` |
| 我方 dev 页无角色编辑 | `packages/panel/lib/dev.js:461-475` |
| 我方 talk 无部门限制 | `packages/agent-software-tools-talk/lib/talk.js`（无 group 比较） |
| 我方电脑无 admission 门禁 | `packages/agent-software-computers/lib/manager.js:365-458` |
| 我方招聘申请/审批 | `packages/agent-software-roles/lib/roles.js:820-940`；`lib/tools.js:622-700` |
| 我方 session-ui 是员工动态 | `packages/agent-software-session-ui/README.md:1-40` |
| 我方 tools-mcp 是 allowlist | `packages/agent-software-tools-mcp/README.md:1-30` |

---

## 9. 只读合规

- 未修改 `dsh-agent-software` 下任何源码、配置、数据；本文件是唯一新增文件。
- 未提交、未 push、未重启任何实例。
- 未修改上游 clone；refactor3 用独立 worktree 阅读。
- 未执行角色/电脑/邮件/MCP 的实际动作。

> 下一步：等你回答 §7 的 6 个问题后，进入 R1（名单/大组/分组/CTO 关闭）实现；在澄清前不动代码。
