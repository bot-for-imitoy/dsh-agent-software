# agent-software-tools-hr

模拟公司的「人事」：招聘、解雇、花名册、岗位模板。

本包不自己创建子代理会话，也不自己维护角色状态：招聘复用 `agentSoftwareRoles.hire()`，解雇复用 `retire()`（负责释放常驻会话、工具限制和 session→role 映射），HR 只加策略、审计和员工档案。

## 工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `hire_role` | `{ templateId, name?, modelProvider?, model?, }` | 按模板招聘，`strictSession: true`；返回 `{ ok, roleId, template, state, session, hiredBy, via }`。 |
| `fire_role` | `{ roleId, reason?, purge? }` | 调 `retire()`；写离职期刊、归档档案（默认）、可选删除 `roles/<roleId>/`；返回 `{ ok, roleId, session, archive, purged, warning? }`。 |
| `list_roster` | `{ group?, state?, includeRetired?, limit? }` | 只读花名册：身份、状态、会话、模型、技能、最近唤醒、当前任务。 |
| `list_job_templates` | `{ group?, keyword?, detail?, limit? }` | 55 个岗位模板；默认只返回 id/中英文名/分组/技能，`detail` 附带职责、性格、默认工具。 |

失败统一 `{ ok:false, code, error }`。

`hire_role` 与 P1 `agent-software-roles` 自带的起步工具同名：本包在注册前检查 `ctx.tools.get('hire_role')`，已存在就跳过并记日志（复用同一个 `hire()`），所以一个 profile 里不会出现两个同名工具。P1 roles 包存在时，实际生效的是 roles 的 `hire_role`；它会在拒绝角色调用前询问本包提供的 `agentSoftwareHr.canRecruit(roleId)`，所以 `recruiterTemplates` 在完整 profile 里同样生效（没装 HR 时仍是 P1 行为：角色一律不能招聘）。HR 仍提供 `fire_role` / `list_roster` / `list_job_templates`。

## 权限

| 调用方 | 招聘 | 解雇 |
| --- | --- | --- |
| 人类主会话（`resolveCaller` 返回空） | ✅ | ✅ |
| 普通角色会话 | ❌ `E_ROLE_CALLER` | ❌ `E_FORBIDDEN` |
| 岗位模板在 `recruiterTemplates` 里的角色（如 `["HR"]`） | ✅ `via: "recruiter"` | ✅ |
| 角色解雇自己 | — | ❌ `E_SELF` |
| `protectedTemplates`（默认 `["CEO"]`）里的角色 | — | ❌ `E_PROTECTED` |

默认只有人类主会话能扩编/裁员，角色不能自我扩编。要让 HR 角色真正干活，把 `recruiterTemplates` 设为 `["HR"]`。

## 解雇做了什么

1. `agentSoftwareRoles.retire(roleId)`：清空 session→role 映射、释放工具限制、dispose 激活、标记 `retired: true` / `state: "offline"`。
2. 写一条 `journals/<date>/<roleId>.md`「离职」记录（在删除目录之前，留存审计）。
3. 归档到 `hr/retired/<roleId>-<epoch>.json`：角色、profile、state、最近 200 条任务、笔记文件名、原因、执行人。`archiveRetired: false` 可关闭。
4. 追加一行 `hr/roster.jsonl` 审计（招聘/解雇、成功/会话失败、by、via、reason）。
5. `purge: true` 或 `purgeOnFire: true` 时删除 `roles/<roleId>/`；档案和期刊仍在。默认不删，保留收件箱/笔记/任务历史。

## 数据

| 路径 | 内容 |
| --- | --- |
| `hr/roster.jsonl` | 审计日志（追加写）：`{ at, date, time, action, result, roleId, name, templateId, by, via, sessionId?, code?, reason?, archive?, purged? }`。 |
| `hr/retired/<roleId>-<epoch>.json` | 解雇档案快照。 |
| `journals/<YYYY-MM-DD>/<roleId>.md` | 离职期刊（store.journal）。 |

`list_roster` / `list_job_templates` 只读，不碰别的插件的文件。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `recruiterTemplates` | `[]` | 允许招聘/解雇的岗位模板 id；默认只有人类主会话。 |
| `protectedTemplates` | `["CEO"]` | 不可解雇的模板。 |
| `archiveRetired` | `true` | 解雇时是否归档员工档案。 |
| `purgeOnFire` | `false` | 解雇后是否默认删除角色目录；工具参数 `purge` 可覆盖。 |
| `includeRetired` | `false` | `list_roster` 默认是否包含离职角色；工具参数可覆盖。 |
| `maxReasonChars` | `1000` | 解雇原因上限（1–10000）。 |

## 可选服务 `agentSoftwareHr`

`ctx.provide('agentSoftwareHr', { plugin, tools, roster(args) /* Promise */, templates(args) /* Promise */, history({limit}), canRecruit(roleId), panel() })`：roles 插件解析角色工具集时探测它，P1 的 `hire_role` 也用 `canRecruit()` 判断角色招聘权限；面板/脚本可以 `await agentSoftwareHr.roster(args)` / `await agentSoftwareHr.templates(args)` 读花名册和岗位模板，而不经过模型工具；`history()` / `canRecruit()` / `panel()` 是同步的。store/roles 缺失时对应方法返回 `{ ok:false, code }`，不抛错。

## 降级

| 情况 | 行为 |
| --- | --- |
| `agentSoftwareStore` 缺失 | 招聘/解雇/花名册/模板返回 `E_NO_STORE`。 |
| `agentSoftwareRoles` 缺失 | 返回 `E_NO_ROLE`。 |
| 常驻会话建不起来 | `hire()` 报 `E_HIRE_TIMEOUT` / `E_NO_SUBAGENTS` / `E_NO_PARENT` / `E_SESSION_START`，角色已登记为 offline；审计记 `result: "session-failed"`。 |
| 归档写失败 | 角色已退休，返回 `ok:true` + `warning`，`archive:null`。 |
| 期刊写失败 | 只记 warn，继续清理。 |
| `roles.list()` 抛错 | `E_STORE`，不把异常抛给 Host。 |

## 测试

```sh
node --test packages/agent-software-tools-hr/test/*.test.mjs
```

用真实临时目录 store + roles 桩，覆盖招聘成功/未知模板/半配置模型、主会话与角色权限、recruiter 白名单、会话失败映射、解雇归档/期刊/审计/清理、自解雇、受保护模板、离职重复解雇、花名册过滤、模板过滤、缺失服务降级和工具注册（含同名 `hire_role` 跳过）。
