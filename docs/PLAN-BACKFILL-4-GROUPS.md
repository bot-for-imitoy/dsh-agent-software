# 回补 4 组 refactor3 能力的实施计划（仅计划，不改代码）

> 对象：`dsh-agent-software`（HEAD `8a4401a`，1089 tests green）。
> 参考：`docs/REFACTOR3-DEEPDIVE.md`（原版怎么设计/哪些是桩）、`docs/DIFF-ORIGIN-vs-DSH.md`（50+ 行差异）、`docs/DSH-VS-REFACTOR3-SUMMARY.md`（老板版摘要）。
> 本文件是 **plan only**；没有修改任何插件代码。老板确认后再排实现。

---

## 0. 一屏结论（给老板）

**建议顺序：D → B1 →（C 与 A 并行）→ B2 → B3 → B4 + 全量回归。**
- **D（笔记 edit/delete）**：1 轮，独立、最快见效。
- **C（每角色 my_tasks + 未来任务 CRUD）**：3 轮，依赖 clock timer + roles 任务模型；和 A 可并行。
- **A（客户主动 talk/邮件/目标选择/End chat）**：3 轮，依赖客户窗口和 membership；与 C 可并行。
- **B（稳定 uid + 云盘 + 容器内 MCP）**：7 轮，分 B1 身份 → B2 云盘 → B3 MCP → B4 迁移/面板；是最大、最危险的一块，建议最早启动 B1（长 lead time）。
- **总量**：**12–15 轮**，约 **30–38 人日**；两人并行约 **10 个日历轮**，一人串行约 **15 轮**。
- **员工模式（blank employees）**：D 完全独立；B1/B2 可先做；A 的目标选择、C 的唤醒、B3 的 MCP 使用都需要“员工已 provision”的 readiness gate，不能只按 admitted 判断。

**关键设计取舍：**
1. A 只锁 **live talk**，不锁 email/异步请求；保留单一客户窗口，不恢复“人类主会话”。
2. B 不照抄 refactor3 的 `startMcpServers`（原版是断的）；用 `computerManager` 能力接口 + 管理员 allowlist，不恢复“角色自助扩 MCP 边界”。
3. C 不搬 refactor3 的 EventBus；用 DSH `companyClock` 的 timer + roles 任务模型，任务属于当前 episode。
4. D 用软删除（`notes/.trash/`）+ 审计，而不是原版硬删除；笔记是记忆，删错代价高。

---

## 1. A — 客户主动 talk / 邮件 / 目标选择 / End chat

### 1.1 现状

- 当前客户页 `CustomerWindow` **只显示员工→人类的请求**；没有目标选择器、没有客户主动发消息、没有客户邮件模式、没有 End chat（`packages/panel/lib/customer.js` 头注释明确写 “No new store, no channel lock, no client-initiated target picker”）。
- 当前 `talk_to_client` 只写 `client/inbox.jsonl`，客户只能在 `open` 请求上回复（`packages/agent-software-tools-client/lib/client.js`）。
- 这与 v1 的“无目标选择器”一致；**本计划按老板新决定解除该限制**，但保留“单一客户窗口、无 human main session、无 system session”。

### 1.2 数据模型

沿用 `client/inbox.jsonl` + `client/replies.jsonl`，不新建第二套聊天库；新增字段/文件：

```text
client/inbox.jsonl           # 所有 thread 消息，append-only
  { id, roleId, roleName, direction: 'to_client'|'to_role',
    mode: 'talk'|'email'|'request', body, at, atVirtual,
    status: 'sent'|'delivered'|'read'|'replied'|'closed',
    requestId?, threadId, by: 'role'|'client', episode? }

client/replies.jsonl         # 既有：角色/客户回复回执（保留）
client/state.json            # 既有迁移后基本只读；新增不要依赖
client/lock.json             # 新增：live talk 锁
  { active, roleId, threadId, mode:'talk', startedAt, atVirtual,
    expiresAt, closedReason }
client/audit.jsonl           # 新增：客户主动发起/结束/锁拒绝/下班取消
```

- `threadId` = `roleId`（一个员工一个 thread）；不引入每人多条会话，保持单窗口可读。
- `mode=talk` 的消息需要锁；`mode=email` 不拿锁。
- 邮件同时写现有本地邮箱（`agentSoftwareEmail`）并记 thread；不新增客户邮箱存储。
- 锁持久化到 `lock.json`，重启可恢复；下班/停机清理。

### 1.3 服务/工具/面板 surface

**client 服务（`agent-software-tools-client`）新增：**

| 方法 | 行为 |
|---|---|
| `targets()` | admitted ∧ 非 disabled/retired ∧ 有会话（或 readiness 标记）的员工，按组排序；管理组优先 |
| `sendToRole({ roleId, mode, text })` | 校验 target；`talk` 先拿锁；写 thread；唤醒角色（talk）或发邮件（email）；写审计 |
| `state()` | `{ active, roleId, mode, canSend, canEnd, threads }` |
| `endChat({ reason })` | 释放锁；写审计；thread 保留 |
| `thread(roleId)` / `threads()` | 扩展为双向消息（现有 `direction` 字段） |
| `reply({ requestId, text })` | 保留；只用于回复角色的 `to_client` 请求 |

**角色侧：**
- `talk_to_client` 保持；若当前客户 live talk 锁就是自己，则把消息写进同一 thread 并标记 replied，不再新建 request；否则维持“新建 request + 等回复”。
- 客户 talk 到达时用 `roles.wake(roleId, ...)`（不是新系统会话）；role 的回复走 `talk_to_client`。

**面板：**
- `CustomerWindow` 顶部加 target picker（按组 optgroup）、模式 toggle（Talk/Email）、End chat、banner。
- 输入框启用条件：有 target（可主动发起）或 live lock 是自己（回复）；与 refactor3 的 `canInput` 类似，但只在一个窗口内。
- 线程列表显示最后一个消息、未读、是否 live。
- 新增 Remote：`client.targets`、`client.send`、`client.state`、`client.end`；保留 `client.threads/thread/reply`。

### 1.4 权限 / 与 single-window、membership、audit 的互动

- **目标**只 admitted/非 disabled/非 retired；out 的人不在 picker，也不接受新消息。
- **talk 锁**：全公司同一时间只有一个 live talk（adopt refactor3 F7 的“同一时间一个对话”）；切换 target 必须先 End chat。
- **邮件不拿锁**：异步、可发多个；不与 live talk 冲突。
- **员工→客户请求**不拿锁：多个员工可以各有 thread；客户可以回复任意 thread（这是上一版“无全局锁”的合理部分）。
- **下班**：`companyClock` shift-end 触发 `endChat('shift-end')`，取消等待、释放锁、写审计；不跨天持有。
- **admission out**：自动 End chat（若锁是此人），thread 保留；重新 admit 后可在 picker 里再次出现。
- **审计**：`client/audit.jsonl` 记录 `client_send`、`chat_end`、`lock_denied`、`shift_end_cancel`、`target_rejected`；不记录正文（只记长度/hash/thread）。
- **单一窗口**：不新增页面；target picker/邮件模式/End chat 都在现有 `customer` 页内。

### 1.5 adopt vs change（refactor3）

| refactor3 | 本计划 |
|---|---|
| `ClientChannel` 一个全局 currentRole + talk lock + Talk/Email/End chat | **adopt 语义**，但作为 `agentSoftwareClientInbox` 服务方法实现，不恢复独立 `ClientChannel` 类 |
| 客户可 talk/mail 任意 cohort 成员 | adopt；目标改为 admitted+非 disabled+readiness |
| F7 全局一对一（含邮件？原版锁住口头对话） | **change**：只锁 live talk；邮件/员工请求不锁，避免单一窗口被长邮件堵死 |
| 锁在内存，重启丢失 | **change**：`client/lock.json` 持久化 + 审计 |
| `Role.talkToClient(wait)` 忽略 `wait` | 新实现里 `wait` 仅在 role→client request 语义使用；客户 live talk 用锁 + 窗口，不复制该 bug |
| 客户主动发起可能跨班次 | **change**：shift-end 强制关闭；不跨天 |

### 1.6 实施轮次（3 轮，约 6–8 人日）

- **A1（2–3d）**：client service 扩展：targets/send/state/end、lock.json、audit、双向 thread、wake/邮件接线；feature flag `clientInitiated` 默认 off。
- **A2（2–3d）**：customer 页 target picker / Talk-Email toggle / End chat / 状态 banner；Remote 方法 + i18n。
- **A3（1–2d）**：shift-end 取消、admission out 释放、并发/重复/锁测试、feature baseline 更新。

### 1.7 风险

| 风险 | 说明/缓解 |
|---|---|
| **与“单一窗口”规则冲突** | 只加能力，不加页面；所有动作在 customer 页；测试断言 page 数不变、无 human/system session |
| **与“无目标选择器”旧决定冲突** | 这是老板明确反转；feature flag 默认 off，确认后开；文档更新 v1 §3 |
| 锁语义争议 | 只锁 live talk；邮件/员工请求不锁；banner 明确“当前 live 对谁” |
| 角色与客户同时发起 | `talk_to_client` 检测自己是否持锁；否则新建 request；测试双向竞态 |
| 下班/重启丢锁 | lock.json + shift-end 清理 + 重启校验过期 |
| 目标为 blank employee（员工模式） | readiness gate：没有 provision 的员工可显示但不可选，或提示“未就绪”；见 §6 |
| 邮件外部默认关闭 | email 模式优先本地邮箱；外发仍受 `allowExternal` 约束 |

### 1.8 验证

**正向**
- 客户选 admitted 员工 → Talk → 角色被唤醒 → 角色 `talk_to_client` → 同一 thread 回复 → 客户看到。
- 客户选 Email → 本地邮箱有信 + thread 有记录；角色收到邮件。
- End chat → 锁释放；可换 target。
- shift-end → 锁关闭，等待取消，审计有记录；次日可重新发起。

**负向**
- target out/disabled/retired/未知 → 拒绝，picker 不出现。
- 已有 live lock 时向另一人 talk → `E_CLIENT_BUSY`；End chat 后可。
- email 模式不拿锁；live talk 期间仍可发邮件。
- 空文本/超长/重复发送 → 拒绝/去重。
- 不产生第二个客户页、不产生 human/system session。
- 角色 `talk_to_client` 在持锁时写同 thread，不产生重复 request。

**回归 guards**
- feature flag off 时行为与当前完全一致（baseline）。
- 单窗口/无 system session 断言继续。
- membership out/disabled 过滤复用现有 `roles.isAdmitted`。
- 审计 append-only、不含正文。

---

## 2. B — 稳定容器 uid + 每角色云盘 + 容器内 MCP

### 2.1 现状

- 4 个后端（Docker/Podman/QEMU/LXC）都是“执行面”：`provision/exec/status/destroy/copy/start/stop/logs`；没有 identity/drive/MCP 语义（`packages/agent-software-computers/README.md`）。
- Docker/Podman 有可选 `user` 配置，但默认空；没有稳定 uid，没有共享云盘，没有 in-container MCP。
- MCP 当前是**管理员 allowlist + `mcp_attach/list/call`**（`tools-mcp`），角色不能扩边界；与 refactor3 的“角色自助安装”不同，这是我们更安全的设计，应保留。
- refactor3 的 in-container MCP 是**断的**：`Computer.startMcpServers()` 没有调用，`getMcpTools()` 空；不能照抄。

### 2.2 数据模型

```text
company/identity.json          # 每公司一份，稳定身份
  { version:1, roles: { [roleId]: {
      username, uid, gid, home, driveDir,
      backend, createdAt, updatedAt, revision
  } } }

company/identity-log.jsonl     # 身份创建/变更审计

data/drive/                    # 全公司共享云盘（host）
  Public/                      # 777 公共
  <username>/                  # 每人私有（仅本人可写）
  .meta.json                   # 归属/创建时间

computers.json                 # 扩展 instance：
  { backend, detail, provisionedAt,
    identity: { username, uid, gid },
    mounts: { drive: '/mnt/drive', home: '/home/<username>' },
    mcp: { servers: [...], transport: 'exec-stdio'|'guest-agent'|'ssh' } }

roles/<roleId>/computer/mcp.json  # 该角色已安装的 MCP server/tool（allowlist 交集）
```

- `uid` 稳定：从 `CompanyRoster` 的固定顺序/持久化映射派生（例如 1101+index），**不按入职顺序**；一旦分配不随 draftOut/in 改变。
- 只有 admitted 员工才有 identity/drive 目录；out 保留但 stopped/unmounted；重新 admit 复用同一 identity。
- 云盘是**全公司一份**（不是每人一份）；`Public` 公共，`<username>` 私有；DSH 现有 `computerManager` 的 per-role dir 继续作为 home。
- `username` 默认模板 `username` 或 roleId；冲突时加稳定后缀；路径安全（`[A-Za-z0-9._-]`）。

### 2.3 后端能力接口（关键设计）

不把 Docker/Podman 的特殊逻辑塞进 manager；给 backend 增加**可选能力**：

```js
backend.identity = {
  supported: true,
  async ensure({ roleId, dir, username, uid, gid }) {},
  async remove({ roleId, dir }) {},
}
backend.drive = {
  supported: true,
  async mount({ roleId, dir, hostDrive, guestPath }) {},
  async unmount({ roleId, dir }) {},
}
backend.mcp = {
  supported: true,
  async ensureServer({ roleId, dir, server, command, args }) {},
  async call({ roleId, dir, server, tool, args }) {},
}
```

`computerManager` 新增 `prepareIdentity(roleId)`、`ensureDrive(roleId)`、`ensureMcp(roleId, server)`、`mcpCall(...)`，都先过 `roles.isAdmitted` 门禁；能力缺失返回 `E_UNSUPPORTED_CAPABILITY`，**不静默降级成 local**（除非显式 `allowFallback`）。

支持矩阵：

| 后端 | uid | 云盘 | in-container MCP | 说明 |
|---|---|---|---|---|
| Docker | ✅ `--user uid:gid` + guest user | ✅ bind `drive` | ✅ `docker exec` stdio / sidecar | 主路径 |
| Podman | ✅ 同 Docker | ✅ bind | ✅ `podman exec` stdio | 主路径 |
| LXC | ✅ guest user | ✅ bind mount | ✅ `lxc exec` stdio | 主路径 |
| QEMU | ⚠️ guest user（需 image/guest agent） | ⚠️ virtiofs/9p；否则 copyIn/out 同步（非 live） | ⚠️ guest agent/SSH stdio | 明确 capability 降级 |
| local | ⚠️ emulated（不建 host 用户） | ✅ 路径映射到 host drive | ⚠️ host subprocess（可选） | 仅开发/无容器 |

**不采用** refactor3 的“容器内用户免密 sudo + root 级命令”作为默认：默认非 root 用户；需要 sudo 的能力单独开关 + 审计；避免把执行面变成 root。

### 2.4 权限 / audit / 员工模式

- 只有 admitted 员工能 `prepareIdentity/ensureDrive/ensureMcp`；out/disabled/retired 拒绝（复用 `computerManager.requireAdmitted`）。
- identity/drive/MCP 变更写 `identity-log.jsonl` / `computers.json` 审计；不写正文。
- MCP 保留管理员 allowlist：角色只能 attach/call allowlist 内的 server；**不恢复** refactor3 的 `mcp_add` 任意安装。
- 云盘权限：每个后端确保 `<username>` 只有本人可写；`Public` 777；不把 host 家目录挂进去。
- 员工模式：identity/drive 属于“员工基础设施”，在 admission 时分配，不依赖 tools/prompt；B1/B2 可以先做；B3（MCP 使用）需要员工已 provision，否则 attach 了也没有工具/prompt 去调用。

### 2.5 adopt vs change（refactor3）

| refactor3 | 本计划 |
|---|---|
| 每角色 Podman 容器 + `/home/<username>` + 共享 `/mnt/drive` + 稳定 uid | **adopt 语义** |
| 容器内建用户、sudo、云盘 Public/私有 | adopt 用户/目录；**change** 默认不 blanket sudo |
| in-container MCP（服务端在容器内） | **adopt 目标**，但**重新实现**；原版 `startMcpServers` 未接线，不能照抄 |
| 角色自助 `mcp_add` 任意工具 | **change**：保留管理员 allowlist；只允许 allowlist 内 attach/call |
| 硬编码 `./data/computers`、`./data/drive`、env 路径 | **change**：用 `dataDir`/store 路径，per-instance 隔离 |
| 只有 Podman/Local（SSH 桩） | **change**：4 后端能力矩阵 + 显式 unsupported，不静默 fallback |
| 容器名 `agentsoftware-<role>` | **change**：加实例前缀，避免多实例冲突 |

### 2.6 实施轮次（7 轮，约 16–23 人日）

- **B1（2 轮）**：identity service + `identity.json`/audit + uid 分配 + admission 挂钩 + panel 只读。
- **B2（2 轮）**：drive 目录/权限 + Docker/Podman/LXC mount + QEMU 方案（virtiofs/9p 或同步 fallback）+ capability 测试。
- **B3（2 轮）**：MCP in-container transport：exec stdio/lxc/qemu guest agent + allowlist + `mcp_call` 执行 + 超时/输出上限。
- **B4（1 轮）**：迁移旧实例、容器名/挂载 reconcile、panel 展示、文档、全量回归。

### 2.7 风险

| 风险 | 缓解 |
|---|---|
| 4 后端差异大（QEMU 无 bind mount） | capability 矩阵 + 显式 unsupported；QEMU 走 virtiofs/9p 或 copyIn/out 同步，不假装 live |
| 容器内建用户/uid 需要 root 或镜像支持 | 优先镜像内已有 user；无则 `--user` + init 脚本；失败记 warning/降级，不阻塞角色 talk |
| 云盘权限写错导致越权 | 路径校验 + 每用户目录 chown；测试 traversal/权限 |
| MCP 进程生命周期/重启 | server 进程由 backend 管理；重启 reconcile；工具调用超时/上限；不把凭据放环境 |
| 多实例容器名冲突 | 实例前缀 + `computers.json` 迁移 |
| 旧数据/旧容器 | 挂载/身份 reconcile；旧实例保留/迁移；不破坏现有企业 |
| 安全（sudo/root/MCP 网络） | 默认非 root；MCP allowlist；网络默认受控；审计 |
| 员工模式未定 | B1/B2 不依赖；B3 与 employee mode readiness 对齐 |

### 2.8 验证

**正向**
- admit 员工 → identity 稳定 uid/username；draftOut/in 后 uid 不变。
- Docker/Podman/LXC：home 挂载、`/mnt/drive` 共享、Public/私有权限、MCP allowlist 内 server 可调用。
- QEMU：capability 报告 + virtiofs 或同步 fallback（明确模式）。
- local：路径映射、emulated identity、MCP 可选。

**负向**
- out/disabled/retired → `E_NOT_ADMITTED`。
- 不支持能力的后端 → `E_UNSUPPORTED_CAPABILITY`（不静默 local）。
- MCP 非 allowlist → 拒绝；路径越界 → 拒绝；重复 uid/username → 冲突错误。
- 云盘越权写入 → 拒绝（容器内权限测试）。
- 多实例同 roleId → 容器名/identity 不冲突（前缀 + dataDir）。

**回归 guards**
- 现有 `computerManager` 契约不变；pc 门禁、fallback、错误码不变。
- 1089 基线 + 新 capability tests；旧 `computers.json` 迁移测试。

---

## 3. C — 每角色 my_tasks + 未来任务 CRUD

### 3.1 现状

- `roles` 已有 `assign_task` / `complete_task` 和 `roles/<id>/tasks.json`；任务状态 `in_progress → done/stale`，显式收口。
- `tools-taskview` 是公司级只读视图；没有 `my_tasks`、没有 `create_task/list/update/delete`，没有“未来排期 → 到点唤醒”。
- `tools-time` 有 `set_reminder`（clock timer）可复用；但提醒不是任务板，不能 update/cancel 任务语义。

### 3.2 数据模型

扩展 `roles/<id>/tasks.json`（不新建第二套任务库）：

```text
{
  id, roleId, title, body,
  kind: 'assignment'|'scheduled',
  status: 'scheduled'|'in_progress'|'done'|'stale'|'failed'|'cancelled',
  createdAt, updatedAt,
  dueAtWall, dueAtVirtual,     # scheduled 的到点
  startedVirtual, completedVirtual, staleAt,
  createdBy, targetRoleId,
  episode, group?,              # 可选 task group
  priority,
  timerId,                      # clock timer，重启可重建
  result, artifacts
}
```

- `scheduled` 在到点前不进 `in_progress`、不唤醒；到点后由 scheduler 转 `in_progress` + `roles.wake`（或 `assign`）。
- `assign_task` 立即执行的任务保持 `in_progress`；`create_task` 建 `scheduled`。
- 复用 `episode.json`：任务创建时写当前 `episode`；新 episode 归档/取消未到期 scheduled（与现有 `startEpisode` 归档逻辑一致）。
- 重启重建 timer：像 `tools-time` 的 `rebuildTimers` 一样，从 `tasks.json` 的 `dueAt` 重新 schedule；已过期未触发 → 立即触发或标 stale（按策略）。

### 3.3 Tools / panel surface

新增（由 `roles` 包提供，成为 role 工具）：
- `my_tasks({ scope? })`：队列 + 未来 scheduled + 最近历史。
- `create_task({ content, in_minutes?|day+tick?, target?, priority?, group? })`：默认给自己；未来到点唤醒。
- `list_tasks({ status?, group?, limit? })`：自己的任务板（含 scheduled）。
- `update_task({ task_id, content?, due?, target?, priority? })`：只改未到期 scheduled。
- `delete_task({ task_id })`：取消 scheduled；已执行不可删。
- 可选 `task_group_list/switch`：如果要做 refactor3 的组；本计划先不做，避免 scope 膨胀。

面板：
- 角色详情加“任务”小节（talking 的 role page），显示 scheduled/in_progress/done/stale；可取消未到期。
- 公司 `taskview` 增加 scheduled 列/过滤，但保持只读。

### 3.4 权限 / membership / clock coupling

- 自己：可建/改/删自己的 scheduled；管理组可给他人建/改/删（同现有 assign 规则）。
- 目标必须 admitted/非 disabled/retired；out/disabled 不能作为 target；移出时其 scheduled 任务：
  - 建议：**标记 `cancelled` 并写审计**（out 不再工作），不静默保留到 re-admit；或保留但 `status='paused'`，等 re-admit。计划推荐 cancel + 可查询，简单可验证。
- 同组/跨组：沿用 `assign_task` 的 talk 规则（同组可派，管理组跨组）。
- Clock：
  - 用 `companyClock.scheduleTimer`（已有 API）而不是新事件总线；timer 到期 → `roles.assign`/wake；暂停时 timer 不触发；shift-end/out 不触发。
  - 重启时重建 timer；去重（同一 taskId 只一个 timer）。
  - “未来任务”只在上班时段触发；下班/off 延迟到下一班或保持 scheduled（明确策略）。
- Audit：`tasks.json` 本身 + `roles/<id>/task-audit.jsonl`（create/update/cancel/trigger），不写正文。
- Stale sweep：现有 `staleAfterHours` 只针对 `in_progress`；`scheduled` 不受 stale 影响，到点后才开始计时。

### 3.5 adopt vs change（refactor3）

| refactor3 | 本计划 |
|---|---|
| 每角色 `my_tasks/create_task/list/update/delete/task_group_*` | **adopt 工具面**；task group 延后 |
| `Task extends Event`，EventBus 排期 | **change**：用 DSH clock timer + roles tasks；不引入 EventBus |
| 任务看板按组、完成回写 | adopt 轻量版：任务记录 + 状态；组可选 |
| 跨天/下班 | **change**：明确 shift/out 策略；scheduled 只上班触发 |
| episode | **change**：接入 DSH 现有 episode（原版没有） |
| `take_rest` 空转等时间 | adopt “用 create_task 排期”的原则 |

### 3.6 实施轮次（3 轮，约 6–8 人日）

- **C1（2–3d）**：task record 扩展 `kind/status/due/timerId/episode` + schedule/restart/trigger + 向后兼容旧 tasks.json。
- **C2（2–3d）**：`my_tasks/create_task/list/update/delete` 工具 + 权限/审计 + clock timer 接线。
- **C3（1–2d）**：panel 角色任务小节 + taskview scheduled + 负向/回归测试。

### 3.7 风险

| 风险 | 缓解 |
|---|---|
| 与 clock 自动跳天/暂停冲突 | 只在 working 触发；暂停不触发；明确 next shift 策略 |
| timer 重启重复/丢失 | `timerId` + rebuild + idempotency；测试重启 |
| 与 assign/complete/stale 耦合 | 统一 tasks.json；scheduled 不改 in_progress 语义；stale 只对 in_progress |
| episode 归档 | 新 episode 时 cancel/archive scheduled；测试 |
| out 角色被唤醒 | admission gate；移出 cancel scheduled |
| 员工模式 blank | 到点前检查 readiness；未 provision 不唤醒，保持 scheduled/提示 |
| 工具爆炸 | 只加 5 个，不做 group 工具；后续再加 |

### 3.8 验证

**正向**
- create future → list scheduled → 到点 wake → my_tasks 显示 in_progress → complete done。
- update due/target/priority → timer 重排；delete → 不再触发。
- clock paused → 不触发；restart → 重建；episode 新开 → 旧 scheduled 归档/取消。

**负向**
- 过去时间/空内容/未知 target → 拒绝。
- out/disabled target → 拒绝；移出后 scheduled 取消。
- 跨组非管理 → 拒绝；非 creator/target/管理 update/delete → 拒绝。
- 重复 timer/重复触发 → 只一次；删除后触发 → 失败。

**回归 guards**
- 现有 assign/complete/stale 不变；taskview 只读不变；episode 归档不变。
- 1089 baseline + new task tests.

---

## 4. D — 笔记 edit / delete

### 4.1 现状

- `tools-note` 只有 `note_write/read/list/search`；没有 edit/delete。
- Notes 是 `roles/<id>/notes/<slug>.md`，frontmatter `title/created/updated/tags`；write 同名会追加 `-2`，不覆盖。
- refactor3 有 `edit_note/delete_note`（`NoteStore.editNote/deleteNote`），但硬删除、无审计。

### 4.2 数据模型 / surface

- 不新增存储格式；`edit` 重写同一文件，保留 `created`，更新 `updated`，可改 title/tags/content；title 改名时重命名文件并检查冲突。
- `delete` 推荐**软删除**：移动到 `roles/<id>/notes/.trash/<timestamp>-<slug>.md`，写审计；工具返回 trash 路径；后续可选 `note_restore`（不在本计划）。
- 审计：`roles/<id>/notes/.audit.jsonl` `{action:'edit'|'delete', name, by, at, bytes}`；不写正文。
- 工具：
  - `note_edit({ name?|title?, content?, title?, tags? })`：至少一个变更；路径安全；大小限制；同名冲突。
  - `note_delete({ name?|title?, confirm? })`：建议 `confirm` 可选（笔记是记忆，避免误删）；软删除。
- 面板：NotesBrowser 增加编辑/删除按钮（dev? 普通角色自己的笔记页面）；删除二次确认。
- 权限：只能操作自己的笔记；管理组也不跨角色（避免泄漏）；工具用 `resolveCaller`。
- 限制：`maxNoteBytes`/`maxNotes` 继续；trash 不计 maxNotes（或另设上限）；路径 traversal 拒绝。
- 员工模式：笔记独立于 tools/prompt；blank employee 也可以有笔记；无依赖。

### 4.3 adopt vs change

| refactor3 | 本计划 |
|---|---|
| `edit_note` 覆盖/创建 + `delete_note` 硬删 | adopt 工具语义 |
| 硬删除 | **change**：软删除到 `.trash` + 审计（笔记是长期记忆） |
| 无审计 | **change**：`.audit.jsonl` |
| 无面板 | **change**：面板按钮 |

### 4.4 实施轮次（1 轮，约 1–2 人日）

- D1：note service `edit/delete` + trash/audit + 工具 schema + 面板按钮 + tests。

### 4.5 验证

**正向**
- edit title/content/tags → 同文件、created 保留、updated 更新；rename 文件改名。
- delete → 文件移入 trash、list 不再显示、audit 有记录。

**负向**
- 不存在/歧义 title/路径 traversal/超大小/空变更 → 拒绝。
- 非自己的笔记（工具没有 roleId 参数，天然只能自己）→ 无入口；面板不显示别人。
- 删除后 read → E_NO_NOTE；trash 不参与 list。

**回归 guards**
- 现有 write/read/list/search 行为不变；note limit/path 安全不变；1089 baseline。

---

## 5. 4 组交叉：依赖、并行、员工模式

### 5.1 依赖图

```
D (独立)
B1 identity ──► B2 drive ──► B3 in-container MCP ──► B4 migration
C1 model ──► C2 tools ──► C3 panel
A1 service ──► A2 panel ──► A3 tests
```

- D 无依赖，先做。
- B1 无依赖，越早越好（长 lead time）；B2 依赖 B1；B3 依赖 B2；B4 依赖 B1–B3。
- C1 依赖现有 clock timer/roles tasks；C2/C3 顺序。
- A1 依赖现有 membership/client service；A2/A3 顺序。
- C 与 A 可并行（不同包，C 在 roles/taskview，A 在 client/panel）。
- B 与 C/A 可并行，但 B 的 panel 改动与 A/D 面板改动要协调（同一 panel/client.js 文件，注意冲突）。

### 5.2 员工模式（blank employees）readiness gate

| 组 | 与 employee mode 的关系 | 建议 |
|---|---|---|
| A | 客户 target picker 若选到 blank 员工，角色无 tools/prompt，无法回应 | picker 只显示 `admitted ∧ provisioned`（`profile` 有 tools/prompt 或 readiness 标记）；A 可先做，但 readiness 检查必须留接口 |
| B | identity/drive 是基础设施，不依赖 tools/prompt | B1/B2 可先做；B3（MCP）需要员工已 provision，attach 才有意义 |
| C | future task 到点唤醒 blank 员工无意义 | 触发前检查 readiness；未 provision 保持 scheduled 并提示，不烧 token |
| D | 笔记独立 | 无依赖 |

**结论**：D/B1/B2/C1/C2 可在 employee mode 前做；A2 target picker、C2 触发、B3 MCP 使用应和 employee mode 的 `provisioned` 状态对齐。如果 employee mode 迟迟不定，A/C/B3 用 feature flag + readiness gate 先落地，不阻塞 D/B1/B2。

---

## 6. 推荐 build order 与总量

### 6.1 两条并行轨道

**Track 1（产品能力）**
1. D（1 轮）
2. C1→C2→C3（3 轮）
3. A1→A2→A3（3 轮）

**Track 2（基础设施）**
1. B1（2 轮）
2. B2（2 轮）
3. B3（2 轮）
4. B4（1 轮）

- 两人并行：Track 1 约 7 轮，Track 2 约 7 轮，**日历约 8–10 轮**（考虑 panel 冲突/联调）。
- 一人串行：D 1 + C 3 + A 3 + B 7 + 全量回归 1 = **15 轮**。
- 人日：**30–38 人日**（含测试/迁移/文档）。

### 6.2 推荐顺序（按风险/依赖）

1. **D**（1 轮，快速可见、零依赖）
2. **B1 + C1 并行**（B1 长 lead；C1 数据模型）
3. **B2 + C2 并行**（云盘/任务工具）
4. **A1 + C3 并行**（客户服务/任务面板）
5. **A2 + B3 并行**（客户 UI/MCP）
6. **A3 + B4 + 全量回归**（收尾/迁移/文档）

理由：B1 最早启动避免“最后发现身份/云盘不可行”；D 先做给老板一个确定的 quick win；C/A 是用户可见能力，B 是底层能力，两条线互不阻塞。

### 6.3 Feature flags / rollout

- A：`clientInitiated=false` 默认；老板确认后开。旧“无目标选择器”行为在 flag off 时完全保持。
- B：`identity/drive/mcp` 各自 flag；按后端 capability 渐进启用；不支持的后端明确报错。
- C：新任务工具可默认开（不影响旧 assign）；未来任务触发受 clock 状态控制。
- D：无 flag；edit/delete 是纯增量。

### 6.4 全局验证与回归

每个 round 保持：
- `node --test packages/*/test/*.test.mjs test/integration/*.test.mjs` 全绿（当前 1089，逐步增加）。
- 每组 positive+negative+restart+permission 测试。
- Architecture guards：跨包 import 白名单、file-size budgets（panel/client.js / roles.js 例外）、registry reconciliation、feature baseline 更新。
- 不新增 human/system session；不把客户消息投回 DSH 顶层会话。
- 所有 admission 相关路径复用 `roles.isAdmitted`；out/disabled 不能获得 A/B/C 能力。

---

## 7. 需要老板先确认的 5 个决策

1. **A 的锁范围**：只锁 live talk（本计划建议），还是连 email 一起锁（refactor3 更严格）？
2. **A 的 target 范围**：只 admitted，还是 admitted + provisioned readiness（本计划建议后者，兼容员工模式）？
3. **B 的 sudo**：默认非 root（本计划建议），还是恢复 refactor3 的免密 sudo？后者会显著放大风险。
4. **B 的 QEMU 云盘**：接受 virtiofs/9p 或同步 fallback（本计划建议），还是 QEMU 暂不支持云盘、只做 Docker/Podman/LXC？
5. **C 的移出策略**：移出时 scheduled 任务 cancel（本计划建议），还是保留 paused 等 re-admit？

> 以上 5 点确认后，可按 §6 排期；未确认前不动代码。

---

## 8. 实施状态（执行中，2026-12-07）

### 已完成

| 组 | 内容 | 提交 | 测试 |
|---|---|---|---|
| D | note_edit / note_delete（`.trash` 软删除 + `.audit.jsonl`），6 个 note tools | `6f1eacc` | 1094 |
| B1 | `agentSoftwareIdentity`：`company-identity.json` + `identity-log.jsonl`，roster 位置稳定 uid、唯一 username、admitted 门禁、admission/hire 挂钩、reconcile/panel | `49b9ba6` | 1097 |
| C | scheduled task 记录/状态、clock timer、create/update/cancel/rearm、`my_tasks/create_task/list_tasks/update_task/delete_task`、移出取消、taskQueue 计入 pending（防 idle day-skip 吞任务） | `6b038b6` | 1103 |
| A | 单客户窗口内 target picker / Talk-Email / End chat、`client.send/state/end/targets`、live-talk lock + audit、角色回复走 live thread；shift-end 和 admission-out 释放锁 | `41fe1aa` + `a3cab55` | 1108 |
| B2 | `data/drive` 共享云盘 + Public/私有目录；Docker/Podman bind mount `/mnt/drive`；LXD 加 disk device；QEMU 明确 unsupported（按批准计划）；classic LXC 记录限制 | `dc6a3b5` | 1108 |

### 尚未完成（需要下一轮）

- **B3 in-container MCP**：已完成基础通道。`computerManager.wrapCommand()` 给 Host 端 `mcpManager` 一个 Docker/Podman/LXD exec 前缀，allowlisted MCP server 实际在角色电脑内运行，stdio 仍由 Host 进程持有；QEMU/classic LXC 保持 unsupported。真实 MCP server 的端到端（真实容器内）仍需一次集成验证。
- **B4 migration/panel**：部分完成。identity 服务已在 `agentSoftwareRoles` 可用时 reconcile，`manager.panel()` 带 identities；D 的 note 按钮、C 的 scheduled 面板视图、旧 identity/drive 记录迁移、QEMU/classic LXC capability 展示仍待面板轮。
- **D 面板按钮**：工具已可用，NotesBrowser 的 edit/delete 按钮仍在面板轮。
- **C 面板 scheduled 视图**：工具/服务已可用，角色详情和 taskview 的 scheduled 展示仍待面板轮。
- **A 的 feature flag**：当前行为直接启用（老板已批准）；未加配置开关。readiness hook 字段已留（`ready:true`），员工模式未接。

### 说明

- 本轮没有触碰 3912/3913/3915；所有测试用临时 store。
- 当前全量：**1108 pass / 0 fail**。
- 下一步优先 B3 的 backend stdio 通道，还是先 B4 面板/迁移，请老板/lead 排。
