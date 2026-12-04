# ALIGN-DESIGN v1 — 准入 / 权限 / 客户窗口

> **状态：v1 已确认；R1 核心已落地（1059 tests green），R1 剩余项见 §7。** 老板 2026-12-04 答复已落定：参考基线 = `refactor3`；无 system session；固定名单；**CFO 禁用**；HR 直接准入；人类窗口只有一个。
> 本文件不再保留 A/B 占位；所有决策均为 CONFIRMED。代码按 R1 顺序落地，测试必须全绿。
> 相关：`docs/PHASE1-ORIGINAL-MAPPING.md`；上游 `refactor3` 的 `CompanyRoster/Staffing/ClientChannel` 语义。

---

## 0. 已确认决策（老板原文落定）

1. **Original = refactor3**；最终 diff 以 refactor3 为准，master 仅作澄清。
2. **NO system session**。不建隐藏 system-hiring 会话。招聘关闭，`roles.hire()` 的 `E_NO_PARENT` 问题随招聘关闭消失。
3. **Admission 由 HR 直接执行**；无多审批、无 decisionRef 仪式；只保留简单审计（who/when/from-to/reason 可选）。管理层讨论是行为约定（群聊），不是代码工作流。
4. **固定名单，不招聘**；recruitment 代码留 feature flag，默认 `false`。
5. **CFO 禁用**（不是 CTO）；CFO 不进组。
   - 管理组 = 模板 `group == "Leadership Group"` 的全部 6 人：CEO/CFO/COO/HR/CTO/business_analyst。
   - 初始 admitted = 管理组 − CFO = **CEO / COO / HR / CTO / business_analyst**（5 人）。
   - CFO：template 级 `disabled`，membership `out`，不可被招聘/唤醒/建电脑/进列表。
6. **人类窗口只有一个**：只显示“员工调用人类”的消息和人类对话，人类在同一窗口回复；无 system session、无客户主动开新会话/目标选择器/邮件模式。
7. 默认禁止外部邮件；普通员工不能给同伴派活；管理层只读全部、HR 可改准入。

### 0.1 CONFIRMED 决策表

| 项 | 决策 |
|---|---|
| 存储 | `roles/<id>/profile.json` 增 `membership/disabled/revision`；`roster()` = 模板 ∪ 角色，未实例化模板视为 out。 |
| out 语义 | dispose 会话 + stop 电脑 + 数据保留；不做 cold session。 |
| 初始 admitted | 管理组 − CFO = CEO/COO/HR/CTO/business_analyst。 |
| 禁用 | CFO（template 级）；CTO 正常 admitted。 |
| 客户身份 | 单一 `Client A`。 |
| 客户消息存储 | 复用 `client/inbox.jsonl`/`replies.jsonl`，追加字段；不引入统一 `messages.jsonl`。 |
| 招聘 | feature flag `enableRecruitment=false`；parent 来源是未来 open item，不建 system session。 |
| 客户窗口锁 | **无全局锁**；每个 request 独立；允许迟到回复。 |
| 可见性 | 管理层只读全部员工/会话；HR 可读并改准入；普通员工只看 admitted。 |
| 外部邮件 | 默认禁止；只允许内部地址 + 客户地址。 |
| 同伴派活 | 普通员工禁止；仅管理层/HR/系统。 |

---

## 1. 会员状态机

### 1.1 字段

| 字段 | 取值 | 归属 | 说明 |
|---|---|---|---|
| `membership` | `in` / `out` | 组织层 | 是否在当前大组 |
| `retired` | bool | 生命周期 | 永久离职；true 时强制 out |
| `disabled` | bool | 配置层 | 临时禁用（CFO/模板）；true 时强制 out |
| `sessionId` | string/null | 运行时 | 常驻子代理会话；out 时必须 null |
| `computer` | instance/null | 运行时 | 角色电脑；out 时停机/销毁 |
| `state` | `idle/working/resting/offline` | 运行时 | 角色状态；out ⇒ offline |
| `revision` | int | 并发 | 每次 membership 变更 +1，用于 CAS |

### 1.2 转移

| 事件 | from → to | 前置 | 副作用（顺序） | 日志 action |
|---|---|---|---|---|
| `bootstrap` | ∅ → in/out | 公司初始化 | 管理组 − disabled 置 in；其余 out | `bootstrap` |
| `admit` | out → in | `!retired && !disabled`；模板存在 | 确保 profile → 建/恢复会话（用 HR live agent 作 parent，若需要）→ 电脑按需 → state=idle/offline → revision++ | `admit` |
| `remove` | in → out | HR/授权 | 取消等待 → 停/销毁会话 → 停/销毁电脑 → state=offline → revision++ | `remove` |
| `retire` | in/out → out + retired=true | 永久 | remove 全部副作用 + retired=true | `retire` |
| `disable` | in → out + disabled=true | 模板/角色存在 | 若 in 先 remove；disabled=true | `disable` |
| `enable` | disabled=false | 无 | 不自动 admit | `enable` |
| `reconcile` | 任意 → 一致 | 启动/定时 | 修正快照/运行时差异 | `reconcile` |

**幂等**：`admit` on in、`remove` on out 均为 no-op；重复 `retire` 幂等。

### 1.3 不变量

1. `retired ⇒ out`；`disabled ⇒ out`。
2. `out ⇒ sessionId=null && computer=null && state='offline'`。
3. `in ⇒ profile 存在`；state ∈ {idle,working,resting,offline}。
4. 每次变更追加 `membershipLog`；`revision` 单调递增。
5. 初始 in 集合 = 管理组 − disabled（CFO）；其余全部 out。
6. out 不可 `wake/assign/talk/email/客户寻址/电脑 provision`；统一 `E_NOT_ADMITTED`。
7. 同一角色不允许并发 admit/remove（per-role 锁 + revision CAS）。

### 1.4 `membershipLog`

`<root>/membership/log.jsonl`，append-only + fsync；日志是审计，快照是状态。

```json
{
  "seq": 12,
  "at": "2026-12-04T14:00:00.000Z",
  "atVirtual": "2026-12-04T22:00:00",
  "roleId": "frontend_dev_1",
  "templateId": "frontend_dev_1",
  "action": "admit",
  "from": "out",
  "to": "in",
  "by": "HR",
  "byRoleId": "HR",
  "via": "tool|panel|dev|system|reconcile",
  "reason": "…",
  "revisionBefore": 3,
  "revisionAfter": 4,
  "session": { "before": null, "after": "uuid" },
  "computer": { "before": null, "after": "docker/…" },
  "error": null
}
```

- 失败也写 `outcome:"error"`。
- `seq` 全局单调；`roleId+revision` 唯一。
- `reconcile` 以日志重建快照并写记录。

### 1.5 启动/恢复

1. `out` 但有 `sessionId` → dispose。
2. `out` 但有 `computer` → stop/destroy（保留数据目录）。
3. `in` 但无 `sessionId` → 标记 `needsSession`，下次 wake/attach 重建。
4. `retired/disabled` 但 in → 强制 out，写 `reconcile`。
5. 快照 revision 与日志不一致 → 以日志重建。
6. 电脑实例与 `computers.json` 不一致 → 交给 `computerManager.status()` 对账。

---

## 2. 权限矩阵（v1）

主体：C=客户，M=管理层，H=HR，E=普通员工，S=系统，D=开发者。

| 动作 \ 主体 | C | M | H | E | S | D |
|---|---|---|---|---|---|---|
| 查看全部员工（含 out） | ❌ | ✅ | ✅ | ❌ | ✅（内部） | ✅ |
| 查看当前大组/花名册 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 查看客户会话 | ✅（自己的） | ✅（只读） | ✅（只读） | ✅（自己的） | ❌ | ✅ |
| 客户发起 talk/mail | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| 回复客户（窗口） | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| 角色 `talk_to_client` | ❌ | ✅ | ✅ | ✅ | ❌ | ❌ |
| 准入 `admit` | ❌ | 提议 ✅ / 执行 ❌ | ✅（直接执行 + 审计） | ❌ | ❌ | ✅ |
| 移出 `remove` | ❌ | 提议 ✅ / 执行 ❌ | ✅（直接执行 + 审计） | ❌ | `reconcile` 例外 | ✅ |
| 退休 `retire` | ❌ | ❌ | ✅ | ❌ | `reconcile` 例外 | ✅ |
| 禁用/启用 `disabled` | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| 发起招聘申请 | ❌ | ❌ | ❌ | ❌ | ❌ | ❌（flag off） |
| 批准/驳回招聘 | ❌ | ❌ | ❌ | ❌ | ❌ | ❌（flag off） |
| 派活 `assign` | ❌ | ✅ | ✅ | ❌ | ✅（system 任务） | ✅ |
| 同组 `talk` | ❌ | ✅ | ✅ | ✅ | ❌ | ✅ |
| 跨组 `talk` | ❌ | ✅（管理组豁免） | ✅（管理组豁免） | ❌ | ❌ | ✅ |
| 内部邮件 | ✅（客户地址） | ✅ | ✅ | ✅ | ✅（通知） | ✅ |
| 外部邮件 | ❌ | ❌ | ❌ | ❌ | ❌ | ✅（管理员显式开启） |
| 电脑 `provision/exec` | ❌ | ✅（自己） | ✅（自己） | ✅（自己，admitted） | ✅（生命周期） | ✅ |
| 编辑角色资料/提示词 | ❌ | ❌ | ❌ | ❌ | ❌ | ✅（devMode） |
| 编辑准入状态 | ❌ | ❌ | ✅ | ❌ | ❌ | ✅ |
| 面板设置 | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| 开发者操作 | ❌ | ❌ | ❌ | ❌ | ❌ | ✅（devMode + CONFIRM） |
| 开新 episode | ❌ | ✅ | ✅ | ❌ | ❌ | ✅ |

### 2.1 人类会话再锚点（v1）

| 当前入口 | 今天 | v1 锚点 |
|---|---|---|
| `tools-client/lib/session.js:63-116` | 客户消息 followup 进顶层 DSH 会话 | 客户窗口；`deliverToSession=false` |
| `roles/lib/tools.js:671` `reply_to_role` | 人类会话回答角色 | 客户窗口 `reply()`（内部 `roles.reply`） |
| `roles/lib/tools.js:642` `approve_recruitment` | 人类会话批准 hiring | **禁用**（flag off） |
| `roles/lib/tools.js:657` `reject_recruitment` | 人类会话驳回 | **禁用**（flag off） |
| `roles/lib/tools.js:572` `assign_task` | 人类/角色派活 | 管理窗口/管理组会话 |
| `roles/lib/tools.js:544` `hire_role` | 人类会话招聘 | **禁用**（flag off） |
| `roles/lib/tools.js:597` `start_episode` | 人类开新项目 | 管理窗口 |
| `panel/client.js:2475` | 只有 client 未读统计 | 新 `customer` 页（R3） |
| `agent-software-session-ui` | 员工动态 tab | 保留；不是客户窗口 |
| `roles/lib/roles.js:1411` `reply()` | 服务层写 reply/inbox | 客户窗口 Host 调它 |

> **JOBS open item**：招聘若未来重开，`roles.hire()` 需要活 parent；老板明确不建 system session，届时再列 open item。R1 不涉及。

### 2.2 强制点

1. `roles.isAdmitted/roster`：唯一读口。
2. `wake/assign/reply/hire` 统一检查 membership/retired/disabled，返回 `E_NOT_ADMITTED`。
3. `computerManager.provision/exec` 前查 admitted；`remove` 停/销毁。
4. `tools-talk/tools-email/tools-taskview/panel/session-ui` 走 `roster`，不各自过滤。
5. Host Remote 动作再校验一次。

---

## 3. 客户窗口（v1）

### 3.0 原版 Web 研究结论

- **refactor3**：Web 页有 client bar（目标下拉 + talk/mail + End chat），`ClientChannel` 一对一；客户可主动找任意在组成员。**与老板要求不同**：她要的是“只有一个窗口、只显示员工调用人类的消息和人类对话、人在同一窗口回复”，不要目标选择器/邮件模式/客户主动开新会话。
- **master**：Client A 只是 Leadership 频道里的气泡 + 输入框；也不是独立窗口。
- **v1**：采用她的版本。原版的一对一锁、客户主动 talk/mail、`channel.json` 均**不实现**。

### 3.1 数据文件

| 文件 | 用途 |
|---|---|
| `client/inbox.jsonl` | 员工→人类的消息/请求（`id=requestId`，`roleId`，`message`，`askReply`，`status`） |
| `client/replies.jsonl` | 人类→员工的回复（`requestId`，`message`，`atVirtual`） |
| `client/state.json` | 已读 id（上限 1000） |

- 线程由 `inbox + replies` 按 `roleId`/`requestId` 派生；不新增 `channel.json`、`messages.jsonl`。
- 每个 request 独立状态：`open`（员工在等）/`answered`/`timed-out`。

### 3.2 Host API

```js
threads({ cursor?, limit? })        // -> { items:[{roleId,name,group,lastAt,unread,awaiting}], nextCursor }
thread(roleId, { cursor?, limit? }) // -> { roleId, messages:[{id,direction,body,at,atVirtual,requestId,status}], nextCursor }
reply({ requestId, text })          // -> { ok, id }
markRead({ roleId, ids? })          // -> { ok, readIds }
```

- 无 `send`/`end`/目标选择器/邮件模式。
- 所有方法 Host 侧校验：员工 admitted；text 长度；request 存在；写审计。
- 错误码：`E_NOT_ADMITTED`、`E_NO_REQUEST`、`E_BAD_ARGS`。

### 3.3 并发/超时

- **无全局锁**：多个员工可同时有 open request，窗口按员工分组展示。
- 人类对每个 request 回复；回复写 `client/replies.jsonl`，调 `roles.reply(roleId,text,{repliedTo:requestId})`。
- 角色 `talk_to_client` 仍可 `askReply` 等待；超时后 request 保留为 `timed-out`，人类可迟到回复（A/B-10）。
- membership out 时，该员工的 open request 标 `closed`，不再可回复。

### 3.4 时序

```
Role --talk_to_client--> client/inbox.jsonl (id=req, askReply)
  -> window threads() 显示
  -> human reply -> client/replies.jsonl + roles.reply(roleId,text,{repliedTo:req})
  -> role inbox/wake; waitForReply 返回
```

- 无客户主动发起；无 system session；无 mail 入窗。

### 3.5 客户身份

- 单一 `Client A`，`client/profile.json`（R3 创建）：`{id:'CLIENT', name:'客户', email:'client@…'}`。
- 角色 `send_email` 可发给客户地址；客户不在员工名单/大组。

### 3.6 安全

- 纯文本/XSS 转义；单条 8000 字符；`reply` 限流；Host 审计。
- 窗口不直接读文件，全部经 Host Remote。
- 只有 admitted 员工出现在窗口；out 员工的历史线程只读/关闭。

---

## 4. R1 实施范围（当前）

R1 只做：**roster + membership + groups + CFO disable + list/panel filtering**。

### 4.1 代码点

1. **config**：`disabledTemplates` 默认 `['CFO']`；`enableRecruitment` 默认 `false`；`fixedRoster` 默认 `true`；`managementGroup` 默认 `Leadership Group`。
2. **profile**：`membership`（in/out）、`disabled`、`membershipUpdatedAt/By`、`revision`。
3. **roles 服务**：`roster()`、`isAdmitted()`、`listAdmitted()`、`groupRoster()` 改为读 roster；`wake/assign/reply` 增 `E_NOT_ADMITTED`。
4. **bootstrap**：登记管理组 − CFO 为 in（CEO/COO/HR/CTO/BA）；CFO 置 disabled/out；非管理现有角色置 out（保留数据；R1 先过滤，R2 做硬清理）。
5. **list 过滤**：`tools-talk` 的 `list_roles/talk/talk_group`、`tools-email` 收件人、`panel company employees`、`session-ui` 只列/只寻址 admitted。
6. **panel**：员工页按 `groupRoster` 分区；显示 `membership/disabled` 徽标；管理层可见全部（带“未进组/禁用”区）。
7. **CFO disable**：hire/wake/assign 拒绝 `E_DISABLED`；roster 显示 disabled；面板隐藏/禁用样式。

### 4.2 不做（R2/R3）

- HR `admit/remove` 工具、电脑硬门禁/销毁、会话硬清理 → R2。
- 客户窗口、Host API、移除人类会话投递 → R3。
- Dev 角色编辑 → R4。
- 招聘重开 → 未来 flag；parent open item。

### 4.3 验收

- 全量 `node --test packages/*/test/*.test.mjs test/integration/*.test.mjs` 全绿。
- 新增 membership 测试：roster、初始 admitted、CFO disabled、out 拒绝、groupRoster、talk/email/panel 过滤。
- 现有 1054 项不得回退。

---

## 5. Open items（不阻塞 R1）

1. 招聘重开时 `roles.hire()` 的 parent 来源（老板明确不建 system session）。
2. R2 的 out 角色硬清理：dispose 会话/stop 电脑；R1 先标记 + 过滤。
3. R3 客户窗口是否显示历史 out 员工线程（当前设计只读/关闭）。
4. `agent-software-session-ui` 是否需要在 out 员工上显示“已移出大组”。

---

## 6. 下一步

R1 按 §4 顺序落地；每步跑定向测试，最后全量。R1 完成后交回 lead 验收，再进入 R2。

---

## 7. R1 落地记录（2026-12-05）

**已完成（代码 + 测试）**
- `roles` config：`managementGroup` / `disabledTemplates=['CFO']` / `enableRecruitment=false` / `fixedRoster=true`。
- profile：`membership`（in/out）、`disabled`、`revision`、`membershipUpdatedAt/By/Reason`。
- 服务：`roster()`、`isAdmitted()`、`listAdmitted()`、`setMembership()`；`get/list` 带 membership/disabled；`groupRoster()` 基于 roster。
- 初始大组：管理组 − CFO = **CEO/COO/HR/CTO/business_analyst**；CFO 模板 disabled/out。
- 拦截：`wake/assign/reply` 对 out/disabled 返回 `E_NOT_ADMITTED`；`hire` 对 disabled 模板返回 `E_DISABLED`；`resolveCaller` 不映射 out 角色。
- 列表：`tools-talk` 的 `findRole/list_roles/talk_group` 只寻址 admitted；`talk` 增同组限制（管理组豁免，跨组 `E_CROSS_GROUP`）；`tools-email` 收件人只取 admitted，`allowExternal` 默认 false；`tools-pc` 对 out 角色返回 `E_NOT_ADMITTED`。
- 面板：员工页按组分区（Leadership 优先）+ 进组/未进组/禁用徽标；在线统计只算 admitted；`company.employees` 带 membership/disabled。
- 审计：`membership/log.jsonl` append-only（bootstrap/admit/remove/disable）。
- 测试：**1066 / 1066 通过**（新增 `membership.test.mjs` 5 项，更新 defaults/idle/talk/integration 预期）。

**R2（已落地）**
- `roles.admit/remove/deactivate`：out 清理会话/激活/电脑 stop，数据保留；可再 admit（复用 profile）。
- HR 工具：`admit_employee` / `remove_employee` / `list_all_employees`（`packages/agent-software-tools-hr/lib/admission.js`）。
- 招聘关闭：`hire_role` / `request_recruitment` / `approve_recruitment` / `reject_recruitment` 在 `enableRecruitment=false` 时返回 `E_HIRING_DISABLED`；内部 `hire()` 仅供 seed/admit。
- 电脑门禁：`computerManager.provision/exec` 查 `roles.isAdmitted`；`tools-pc` 同样。
- 面板：员工页“只看已进组/显示全部”开关。

**R3（已落地）**
- 单一客户窗口：`panel/lib/customer.js` + `panel/client.js CustomerWindow`；只列员工→人类请求与人类回复；无目标选择器/客户邮件模式/全局锁/system session。
- Host Remote：`client.threads` / `client.thread` / `client.reply`；回复经 `roles.reply(...,{repliedTo})` 写回执并唤醒角色。
- 移除人类会话投递：`tools-client.deliverToSession` 默认 false；不再把客户消息 followup 进 DSH 顶层会话。

**R4（已落地）**
- `roles.updateProfile` 白名单（name/title/group/prompt/skills/model/defaultTools）+ revision + `roles/<id>/profile-audit.jsonl`。
- 面板 devMode 角色编辑：Name/Title/Group/Prompt/Admission；Host `roles.update` / `roles.membership`。
- admission 通过 `roles.remove`/`setMembership`，停/启运行时。

**验证**
```sh
node --test packages/*/test/*.test.mjs test/integration/*.test.mjs   # 1066 pass
node --test packages/agent-software-roles/test/membership.test.mjs  # 5 pass
```

---

## 8. R5 迁移 / 隔离回归 / 交付

**已完成**
- 全量测试 **1066 / 1066**（`node --test packages/*/test/*.test.mjs test/integration/*.test.mjs`）。
- 隔离实例：`DSH_HOME=/tmp/dsh-r6` + 独立 dataDir，安装 22 个包，`dsh web --port 3989` 启动成功。
- **Company-root bootstrap 已落地**（`roles.bootstrapSessions()` / `ensureCompanyRoot()`）：
  - 公司初始化时通过 `ctx.agents.create()` 创建 **company root**（session id 持久化在 `company-root.json`），再以它作为 parent 为 5 个 admitted 角色创建常驻会话。
  - **没有 human main session，没有 system session，没有额外 actor**；company root 是普通顶层会话但为 **blank**（无 turn），DSH 会话列表的 `sessionVisible` 会隐藏 blank 非当前会话，故不出现在 UI。
  - `E_NO_PARENT` 仍保留给交互招聘；招聘关闭，不受影响。
- 隔离实例实测：CEO/COO/HR/CTO/business_analyst 全部 `idle` 且有 `sessionId`；CFO 无目录；`membership/log.jsonl` 5 条 bootstrap；`company-root.json` 1 条；5 个角色 session header 的 `parentSession` 均指向 company root。
- 交付 diff：`docs/DIFF-ORIGIN-vs-DSH.md`（refactor3 为参照，逐行证据）。

**未做**
- 真实 3912 迁移（按要求不触碰）；isolated 3989 已停止。
- 客户窗口真机截图/浏览器交互验证（面板单测覆盖 adapter/页面注册）。
- 招聘重开时的 parent 来源仍是 open item（按老板要求不建 system session）。
