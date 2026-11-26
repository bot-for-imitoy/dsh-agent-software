# agent-software-roles

AgentSoftware 插件族的**角色实例层**，提供 Cordis 服务 `agentSoftwareRoles`。依赖 `agentSoftwareStore`，可选使用 `companyClock`、`agents`、`subagents`。

## 它做什么

- `hire(templateId, {name, model})`：按模板建一个角色目录，并创建**一个常驻子代理会话**；
- `wake(roleId, message)`：把任务摘要投递给那个会话，**只等到收件箱接收，不等回合结束**，不阻塞调用方；
- `assign(roleId, {title, body})`：登记任务到 `roles/<id>/tasks.json`，然后唤醒；
- 状态机：`idle`（在岗空闲）/ `working`（有任务）/ `resting`（手动休息）/ `offline`（下班/停用），落在 `roles/<id>/state.json`；
- `suspend` / `resume` / `retire`；
- `resolveCaller(agentContext)`：会话/子代理 → roleId（自己维护 sessionId→roleId 表，重启后从 `state.json` 重建）；
- 事件：`role:created` / `role:woke` / `role:slept` / `role:retired`；
- **每天下班**（`companyClock` 的 `shift-end`）：给每个在岗角色写一条日终总结进期刊，并把当天消息压缩成一段写进 `profile.context`；
- **角色工具集运行时解析**：每次唤醒前重新查 `ctx.get('tools')` 与可选的 `agentSoftware*` 服务，未安装的插件对应的工具不会进入子代理的 allow 列表，且不缓存；
- 面板数据：角色列表、状态、最近唤醒、每日预算（只记录不限制）。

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

补充语义：

- `hire` 在 `subagents` 不可用、或拿不到招聘方 Agent 时**不抛错**：角色照常登记为 `offline`，返回值带 `warning`，之后 `wake` 会报 `E_ROLE_OFFLINE`/`E_NO_SESSION`。这样"公司数据"不会因为一次会话启动失败而丢失。
- `wake` 对 `resting` 抛 `E_ROLE_RESTING`、对 `offline` 抛 `E_ROLE_OFFLINE`、对已退休抛 `E_ROLE_RETIRED`、消息为空抛 `E_WAKE`；投递失败会把状态回滚为 `idle` 并抛出。
- 投递路径依次是：在线会话 `agent.followup()` → 招聘方仍在线时 `subagents.sendMessage()`（树内冷启动）→ `agents.resume()`（插件自己持有句柄，retire/卸载时释放）。只等接收，不等结果。
- `retire` 会释放工具限制、移除 session→role 映射、异步 dispose 激活与冷启动句柄。

## 数据目录

```
roles/<roleId>/profile.json  岗位、模板、模型、skills、defaultTools、context、hiringSessionId
roles/<roleId>/state.json    状态机、sessionId、wakeCount、lastWakeAt、currentTask
roles/<roleId>/tasks.json    assign 登记的任务
roles/<roleId>/inbox.jsonl   投递给角色的任务/消息（日终摘要的来源）
roles/<roleId>/wakes.jsonl   唤醒记录（面板"最近唤醒"、每日次数）
journals/<date>/<roleId>.md  日终总结
```

## 招聘提示词

`hire` 会把岗位、职责、性格、技能、**当前实际可用工具**、缺失工具、公司时钟状态写进常驻会话的首条提示，并明确"收到任务摘要再开始工作、不要主动轮询"。每次唤醒的消息会再次列出当前可用工具。

## 面板与设置

- 设置（`Config`）：子代理 provider、默认模型路由、每日预算（只记录）、日终摘要长度、招聘超时、是否自动日终总结。
- 面板（`panel()`）：角色列表/状态/最近唤醒/预算/当前时钟。P1 不注册模型工具；Web 客户端渲染留给后续集成。

## 集成注意

- **加载顺序**：core → clock → roles。`roles` 只硬依赖 core；clock 缺失时仍可工作（只是没有班次事件与模拟时间），clock 晚到时通过 `ctx.inject(['companyClock'], ...)` 补订阅。
- 工具插件（talk/todo/note/time/client）**不需要**提供 `agentSoftware*` 服务：roles 以"工具是否已在 `ctx.tools` 注册"为准；如果提供了同名服务，也会被视为已安装。推荐工具插件保持全局注册即可。
- 角色子代理会保留 DSH 常规工具（read/write/bash 等），但公司工具被收窄到模板的 `defaultTools` ∩ 当前可用工具；`ui_operate` 之类不受影响。
- 主会话调用角色工具时必须由工具插件先 `resolveCaller`，映射不到就返回 `E_NO_ROLE`；roles 不会把招聘方会话映射成角色。
- 同一个 profile 只能有一个 `agentSoftwareRoles`。

## 测试

```sh
node --test packages/agent-software-roles/test/*.test.mjs
```

测试用真实 core store（临时目录）+ 假 agents/subagents/clock，不启动 DSH、不联网；至少覆盖"subagents 缺失时降级"和"投递失败回滚"两条错误路径。
