# agent-software-tools-taskview

模拟公司的「公司级只读视图」：花名册、待办看板、任务看板。

P1 的角色工具都要求 `resolveCaller()` 能映射到角色，人类主会话调用会拿到 `E_NO_ROLE`。本包就是 P2 的补口：**不要求角色身份**，人类主会话和角色会话都能看；**只读**，不写任何数据。

## 工具

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `company_overview` | `{}` | 公司名/天数、角色总数与状态分布、待办/任务计数、最近唤醒、数据来源（roles 服务或磁盘）。 |
| `company_roster` | `{ group?, state?, includeRetired?, limit? }` | 角色身份/状态/会话/模型/技能/当前任务 + 每人待办/任务计数。 |
| `company_todos` | `{ roleId?, status?, overdueOnly?, limit? }` | 跨角色待办：角色、标题、截止、逾期、标签、摘要；逾期优先。 |
| `company_tasks` | `{ roleId?, status?, limit? }` | 跨角色任务：状态、时间、失败原因、是否当前任务；最近更新优先。 |

失败统一 `{ ok:false, code, error }`。

## 数据来源与降级

- 角色：优先 `agentSoftwareRoles.list()`；服务缺失（或返回空）时扫描 `roles/*/profile.json` + `state.json` 重建。`roles.retired`、`state`、`sessionId`、`wakeCount`、`lastWakeAt`、`currentTask` 都从 state 读。
- 待办：`roles/<roleId>/todos.json` 的 `items`；缺文件/坏结构按空处理，不让一个人坏掉整块看板。
- 任务：`roles/<roleId>/tasks.json` 数组；同样容错。
- 逾期判断用 `companyClock.now().iso`，没有时钟退到真实时间。
- 没有 roles 服务也能工作；没有 store 返回 `E_NO_STORE`。

## 只读保证

`lib/view.js` 只调用 `readJson` / `readJsonl` / `list` / `companyState`。单测里的 store 把 `writeJson` / `appendJsonl` / `remove` / `journal` / `patchCompanyState` 全换成“调用即失败”的间谍，跑完四个视图后断言 `store.writes` 为空。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `maxRows` | `500` | 每个视图最多返回多少行（1–2000）；工具的 `limit` 不能超过它。 |
| `includeRetired` | `false` | 花名册/总览默认是否包含离职角色；工具参数可覆盖花名册。 |
| `todoPreviewChars` | `200` | `company_todos` 的正文预览长度（0–2000）；0 表示不返回预览。 |

## 可选服务 `agentSoftwareTaskview`

```js
ctx.agentSoftwareTaskview.overview()   // 同 company_overview
ctx.agentSoftwareTaskview.roster(args)
ctx.agentSoftwareTaskview.todos(args)
ctx.agentSoftwareTaskview.tasks(args)
ctx.agentSoftwareTaskview.panel()      // { tools, maxRows, includeRetired, todoPreviewChars, readOnly:true }
```

面板/脚本可以直接调用，同样不写数据。

## 错误码

`E_NO_STORE`、`E_BAD_ARGS`（非法 state/status/limit/roleId）、`E_ROLE_NOT_FOUND`（指定了不存在的 roleId）、`E_STORE`（读取角色/目录失败）。

## 测试

```sh
node --test packages/agent-software-tools-taskview/test/*.test.mjs
```

用真实临时目录 store、可选的 roles 桩和固定时钟，覆盖总览聚合、roles 服务与磁盘两种来源、花名册/待办/任务过滤与排序、逾期判断、预览长度、人类与角色都可调用、只读间谍、缺失 store、坏文件容错和插件注册。
