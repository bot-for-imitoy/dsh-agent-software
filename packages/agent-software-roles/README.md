# agent-software-roles

AgentSoftware 插件族的**角色实例层**，提供 Cordis 服务 `agentSoftwareRoles`。依赖 `agentSoftwareStore`，可选使用 `companyClock`、`agents`、`subagents`。

## 它做什么

- `hire(templateId, {name, model})`：按模板建一个角色目录，并创建**一个常驻子代理会话**；
- `wake(roleId, message)`：把任务摘要投递给那个会话，**只等到收件箱接收，不等回合结束**，不阻塞调用方；会话在线且正卡在 `wait_agent` 里（`status: 'running'`）时改用 `steer()`（下一步边界注入，能立刻解开等待），否则用 `followup()`；
- `assign(roleId, {title, body})`：登记任务到 `roles/<id>/tasks.json`，然后唤醒；
- 状态机：`idle`（在岗空闲）/ `working`（有任务）/ `resting`（手动休息）/ `offline`（下班/停用），落在 `roles/<id>/state.json`；
- `suspend` / `resume` / `retire`；
- `resolveCaller(agentContext)`：会话/子代理 → roleId（自己维护 sessionId→roleId 表，重启后从 `state.json` 重建）；
- 事件：`role:created` / `role:woke` / `role:slept` / `role:retired`；
- **每天下班**（`companyClock` 的 `shift-end`）：给每个在岗角色写一条日终总结进期刊，并把当天消息压缩成一段写进 `profile.context`；随后通知 clock 日终 wrap 完成，供自动跳天使用；
- **自动跳天协作**：绑定时向 clock 注册 occupancy 探针（`working`/`resting` 视为忙碌，`retired` 不参与），clock 不反向依赖 roles；`shift-start` 把 `offline` 且仍有会话的角色恢复为 `idle`；
- **角色工具集运行时解析**：每次唤醒前重新查 `ctx.get('tools')` 与可选的 `agentSoftware*` 服务，未安装的插件对应的工具不会进入子代理的 allow 列表，且不缓存；
- 面板数据：角色列表、状态、最近唤醒、每日预算（只记录不限制）、虚拟日期与自动跳天占用；
- **P1 起步工具**：`hire_role` / `list_templates`，让人类主会话在没有 HR 插件的 P1 也能创建第一个角色。

## 服务契约（SPEC-P1 §2.3）

```js
ctx.agentSoftwareRoles
  .list() / .get(roleId)
  .hire(templateId, { name, model, modelProvider, parent })   // Promise<Role>
  .wake(roleId, message)                                       // Promise<void>
  .assign(roleId, { title, body })                             // Promise<Task>
  .suspend(roleId) / .resume(roleId) / .retire(roleId)
  .on(event, handler)                                          // () => unsubscribe
  .resolveCaller(agentContext)                                 // roleId | undefined
  // 末尾追加
  .panel() / .dailyWrap(roleId, { date, offline }) / .dispose()
```

与 clock 的协作是**单向**的：roles 绑定 `companyClock` 时调用 `clock.setOccupancyProbe(() => ({ busy, working, resting, total }))`，并在 `shift-end` 的日终 wrap 完成后调用 `clock.notifyShiftEndProcessed({ date })`。clock 只通过探针判断是否继续等待；它从不查找 `agentSoftwareRoles`，因此不会产生循环依赖。

补充语义：

- `hire` 在 `subagents` 不可用、或拿不到招聘方 Agent 时**不抛错**：角色照常登记为 `offline`，返回值带 `warning`，之后 `wake` 会报 `E_ROLE_OFFLINE`/`E_NO_SESSION`。这样"公司数据"不会因为一次会话启动失败而丢失。
- `wake` 对 `resting` 抛 `E_ROLE_RESTING`、对 `offline` 抛 `E_ROLE_OFFLINE`、对已退休抛 `E_ROLE_RETIRED`、消息为空抛 `E_WAKE`；投递失败会把状态回滚为 `idle` 并抛出。
- 投递路径依次是：在线会话 `agent.followup()` → 招聘方仍在线时 `subagents.sendMessage()`（树内冷启动）→ `agents.resume()`（插件自己持有句柄，retire/卸载时释放）。只等接收，不等结果。
- `retire` 会释放工具限制、移除 session→role 映射、异步 dispose 激活与冷启动句柄。
- `hire(..., { strictSession: true })` 供 `hire_role` 使用：会话建立失败时角色仍登记为 `offline`，但会抛出带错误码的异常（`E_HIRE_TIMEOUT` / `E_NO_SUBAGENTS` / `E_NO_PARENT` / `E_SESSION_START`），而不是只返回 `warning`。

## P1 起步工具（模型可调用）

P1 没有 HR 插件（P2 才有），而 `hire()` 需要一个"招聘方 Agent"；如果没有任何模型可调用的入口，装好 P1 后模型无法创建第一个角色，`resolveCaller` 永远为空，talk/todo/note/time 全部 `E_NO_ROLE`。所以本包注册两个工具：

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `hire_role` | `{ templateId, name?, modelProvider?, model? }` | `{ ok:true, roleId, name, template:{id,title,titleZh}, state, session:{id}\|null }` |
| `reply_to_role` | `{ roleId, text, wake? }` | `{ ok:true, roleId, name, kind:'reply', woken, via }`；**人类→角色**的回复通道：默认只写 `roles/<id>/inbox.jsonl`（`kind:'reply'`）**不唤醒**，等角色下一轮自己看到；`wake:true` 才立即唤醒（对卡在 `wait_agent` 的会话走 `steer`）。角色会话调用被拒绝（`E_ROLE_CALLER`），角色之间请用 `talk` |
| `assign_task` | `{ roleId, title, body? }` | `{ ok:true, roleId, name, state, assignedBy, task:{id,title,status,createdAt} }`；包装 `assign()`：登记任务 + 唤醒。人类主会话可派给任何人；角色可派给同伴但不能派给自己（`E_SELF_ASSIGN`），角色名重复时要求用 roleId（`E_AMBIGUOUS_ROLE`）|
| `list_templates` | `{}` | `{ ok:true, count, templates:[{ id, title, titleZh, group }] }`（不返回模板正文） |

`hire_role` 的语义：

- 人类主会话（`resolveCaller` 映射不到）可以调用；`hire_role` 会显式把该会话作为 `parent` 传给 `hire()`，保证常驻会话能建立；
- **角色会话调用会被拒绝**：`resolveCaller` 能映射到角色时返回 `E_ROLE_CALLER`，避免角色自己扩编；
- 错误码：`E_UNKNOWN_TEMPLATE`（模板不存在/为空）、`E_CONFIG`（model 与 modelProvider 未成对）、`E_HIRE_TIMEOUT`（子代理会话发布超时）、`E_NO_SUBAGENTS`、`E_NO_PARENT`、`E_SESSION_START`、`E_HIRE`（兜底）；失败时带 `roleId` 说明角色已登记为 `offline`；
- `list_templates` 只返回选择所需的四个字段，55 条一次给全。

`complete_task` 成功后若该角色**没有其它未收口任务**，会把角色状态置回 `idle`（并在 `state.json` 记 `idleSince`）——否则常驻角色会在交付后一直显示 `working`。

`reply_to_role` 的存在理由（2026-12-02 第二轮发现）：产品经理在需求评审里问"能否变更"，人类主会话只有 `assign_task`（会把"回答"变成"干活"）或写文件（角色未必会读）。回复是第三种东西：进收件箱、不改变状态、等下一轮自然读到。

`assign_task` 的存在理由（2026-12-01 第一次真实试运行发现）：`talk`/`todo_add`/`note_write` 等工具都要求"角色身份"（先 `resolveCaller`），人类主会话调用一律 `E_NO_ROLE`；如果只有 `hire_role`，人类雇完人就无法把第一件事派下去，公司永远停在"招了人没活干"。`assign_task` 补上这半条链路，并且派活失败时如实返回错误（任务记录保留并标 `failed`，不会假装成功）。

`tools` 服务缺失（纯服务端场景）时：不注册这两个工具，`agentSoftwareRoles` 服务照常提供，并打一条 warn。工具重名/注册失败也只 warn，不影响服务。

**P2 交接**：`agent-software-tools-hr` 接管面向模型的招聘流程时，复用同一个 `hire()`（以及同一套错误码），本包这两个工具届时可删除或禁用；工具名需要保持全局唯一。

## 数据目录

```
roles/<roleId>/profile.json  岗位、模板、模型、skills、defaultTools、context、hiringSessionId
roles/<roleId>/state.json    状态机、sessionId、wakeCount、lastWakeAt、currentTask
roles/<roleId>/tasks.json    assign 登记的任务
roles/<roleId>/inbox.jsonl   投递给角色的任务/消息（日终摘要的来源）
roles/<roleId>/wakes.jsonl   唤醒记录（面板"最近唤醒"、每日次数）
journals/<date>/<roleId>.md  日终总结
clock.json                    虚拟时刻与 dayIndex（由 clock 写；roles 只读角色状态）
```

## 招聘提示词

`hire` 会把岗位、职责、性格、技能、**当前实际可用工具**、缺失工具、**虚拟公司日期（第几天 + YYYY-MM-DD HH:mm）**、班次与下次上下班写进常驻会话的首条提示，并明确"收到任务摘要再开始工作、不要主动轮询"。每次唤醒的消息也会带一行虚拟公司日期，并再次列出当前可用工具。

## 面板与设置

- 设置（`Config`）：子代理 provider、默认模型路由、每日预算（只记录）、日终摘要长度、招聘超时、是否自动日终总结。
- 面板（`panel()`）：角色列表/状态/最近唤醒/预算/当前时钟。除 `hire_role`/`list_templates` 外不注册模型工具；Web 客户端渲染留给后续集成。

## 集成注意

- **加载顺序**：core → clock → roles。`roles` 只硬依赖 core；clock 缺失时仍可工作（只是没有班次事件与模拟时间），clock 晚到时通过 `ctx.inject(['companyClock'], ...)` 补订阅。
- 工具插件（talk/todo/note/time/client）**不需要**提供 `agentSoftware*` 服务：roles 以"工具是否已在 `ctx.tools` 注册"为准；如果提供了同名服务，也会被视为已安装。推荐工具插件保持全局注册即可。
- 角色子代理会保留 DSH 常规工具（read/write/bash 等），但公司工具被收窄到模板的 `defaultTools` ∩ 当前可用工具；`ui_operate` 之类不受影响。
- 主会话调用角色工具时必须由工具插件先 `resolveCaller`，映射不到就返回 `E_NO_ROLE`；roles 不会把招聘方会话映射成角色。例外是 `hire_role`/`list_templates`：它们就是给主会话起步用的。
- `tools` 服务在 profile 里必须可用，模型才能看到 `hire_role`；缺少 tools 时 roles 仍能作为纯服务被脚本调用。
- 同一个 profile 只能有一个 `agentSoftwareRoles`。

## 测试

```sh
node --test packages/agent-software-roles/test/*.test.mjs
```

测试用真实 core store（临时目录）+ 假 agents/subagents/clock，不启动 DSH、不联网；覆盖招聘/唤醒/降级/回滚，以及 `hire_role` 成功、未知模板、角色自我招聘拒绝、`E_HIRE_TIMEOUT`、tools 缺失降级、`list_templates` 字段裁剪。
