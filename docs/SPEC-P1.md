# SPEC-P1 — P1 接口契约

**所有并行会话都以本文件为准。** 改契约要先改这里，再改代码，并在提交信息里写 `spec:` 前缀说明改了什么。

## 0. 分工

| 会话 | 负责的包 |
| --- | --- |
| 主脊 | `agent-software-core`、`agent-software-clock`、`agent-software-roles`、`agent-software-app` |
| 工具与电脑 | `agent-software-tools-talk`、`-tools-client`、`-tools-todo`、`-tools-note`、`-tools-time`、`agent-software-computers` |

- 只动自己负责的目录；根目录的 `package.json`、`pnpm-workspace.yaml`、`docs/` 由主脊改，工具会话需要时在邮件/提交信息里说明。
- 谁先落地谁就 `git add` 自己的包并提交，提交信息用 `feat(<包名>): ...`。不要 `git commit -a`、不要 `git push`（本仓库暂时只在本地）。

## 1. 包结构约定

每个包都是一个独立可发布的 DSH 插件，和 `dsh-ui-nl`、`dsh-ui-automation` 的写法一致：

```
packages/agent-software-<x>/
  package.json      # name/version/type=module/exports '.'→index.js，dsh.bundle.patch 指向 cordis.patch.yml
  cordis.patch.yml  # insert 一个 entry，id 与包名同名，config 默认值
  index.js          # export const name / inject / Config / apply(ctx, config)
  lib/*.js          # 纯 ESM + JSDoc，无构建步骤，不引入 TS 编译
  locale/en.json, locale/zh-CN.json
  README.md
  test/*.test.mjs   # node --test，纯单测（不启动 DSH）
```

规则：

- 纯 JavaScript（ESM），不写 TypeScript、不加构建脚本；类型用 JSDoc `@typedef` 表达，写在 `lib/contracts.js`（core 里）。
- `package.json` 里 `files` 必须包含 `index.js`、`lib`、`cordis.patch.yml`、`locale/*.json`、`README.md`。
- 单元测试用 `node --test`，不许依赖真实容器/虚拟机；外部命令用注入的 runner 桩替代。
- 不在包里写死绝对路径、不读 `$HOME` 以外的环境（数据目录由 core 决定）。

## 2. 服务契约

服务是跨插件唯一接口。名字固定，方法签名固定，新增方法只能加在末尾且必须可选（老插件不实现也能跑）。

### 2.1 `agentSoftwareStore`（core 提供，必需服务）

```js
/** @typedef {{ ok: true } | { ok: false, code: string, error: string }} OpResult */

ctx.agentSoftwareStore
  .root                          // string，数据根目录绝对路径
  .path(...segments)             // string，拼绝对路径（不创建目录）
  .ensureLayout()                // void，幂等建目录
  .readJson(rel, fallback)       // any，文件不存在返回 fallback
  .writeJson(rel, value)         // void，原子写（同目录 tmp + rename + fsync）
  .appendJsonl(rel, record)      // void，追加一行 JSON
  .readJsonl(rel, { limit })     // object[]，读全部或最后 limit 条
  .remove(rel)                   // void，幂等删除
  .list(relDir, { suffix })      // string[]，相对名排序
  .journal(roleId, { title, body, tags })  // void，写当天期刊
  .companyState()                // object，公司状态快照
  .patchCompanyState(patch)      // object，浅合并后返回新状态
  .templates()                   // object[]，角色模板（55 个，启动时校验）
  .template(id)                  // object | undefined
```

实现要求：原子写要能扛住进程被杀（先写 `.tmp` 再 `rename`，`fsync` 目录）；`readJson` 遇到坏 JSON 要备份成 `<file>.corrupt-<ts>` 再抛错，不能静默吞掉。

### 2.2 `companyClock`（clock 提供，必需服务）

```js
ctx.companyClock
  .now()                     // { date:'YYYY-MM-DD', time:'HH:mm', iso, dayIndex, phase:'working'|'off'|'paused', nextShiftStart, nextShiftEnd }
  .start() / .pause() / .resume() / .stop()
  .setTime(iso)              // 手动设时间（调试/回放）
  .skipToShiftEnd()          // 手动跳到下班
  .skipToNextShift()         // 手动跳到下一个上班时刻（跨天）
  .advanceToNextDay()        // 手动强制跳到次日 startHour（不是时间加速）
  .scheduleTimer(atIso, cb)  // id，到点回调；已过期立即回调
  .cancelTimer(id)
  .timeline({ from, to, limit })   // object[]，事件时间线（回放用）
  .on(event, handler)        // 事件：shift-start / shift-end / hour / day-change / day-advance / timer
  // 末尾追加（roles 协作，可选）
  .setOccupancyProbe(fn)     // 返回 disposer；fn → boolean | { busy, working, resting, total }
  .notifyShiftEndProcessed({ date })   // roles 日终 wrap 完成后调用
```

模拟时间是 1:1 真实流逝（不加速）。`tickMs` 默认 1000，允许配置；`phase` 由 `startHour`/`endHour` 推导，默认 08:00–18:00。

**虚拟日期与自动跳天**（详见 `docs/CLOCK-DAY-CYCLE.md`）：首次启动（无 `clock.json`）时虚拟时间固定为当天 `startHour`（默认 08:00，`dayIndex=1`），即使宿主已过 18:00 也不追现实；`initializeAtShiftStart: false` 恢复「从宿主当前时刻开始」的旧行为，已有 `clock.json` 时始终恢复持久化时刻。`date`/`dayIndex` 从该 anchor 起算；`shift-end` 后等待所有未退休角色离开 `working`/`resting`，然后跳到**下一天 `startHour`（默认 08:00）**，发出 `day-advance → day-change → hour → shift-start`，roles 再把 `offline` 角色恢复 `idle`。配置：`initializeAtShiftStart`（默认 true）、`autoAdvanceDay`（默认 true）、`idlePollMs`（5000）、`maxWaitMs`（1800000，超时警告后强制推进）、`startHour`/`endHour` 复用。同一天的自动跳天幂等；暂停/停止取消等待；`day-advance` 写入事件时间线。

### 2.3 `agentSoftwareRoles`（roles 提供，必需服务）

```js
ctx.agentSoftwareRoles
  .list()                          // Role[]（含状态）
  .get(roleId)                     // Role | undefined
  .hire(templateId, { name, model })   // Promise<Role>，建角色 + 常驻子代理会话
  .wake(roleId, message)           // Promise<void>，投递任务摘要（不阻塞调用方）
  .assign(roleId, { title, body }) // Promise<Task>，登记任务并唤醒
  .suspend(roleId) / .resume(roleId) / .retire(roleId)
  .on(event, handler)              // role:created / role:woke / role:slept / role:retired
  .resolveCaller(agentContext)     // roleId | undefined，把调用方（会话/子代理）映射到角色
```

工具插件拿身份的唯一方式就是 `ctx.get('agentSoftwareRoles')?.resolveCaller(...)`，映射不到就返回 `{ ok:false, code:'E_NO_ROLE' }`。

`Role.state` 取值：`idle`（在岗空闲）、`working`（有任务在跑）、`resting`（休息）、`offline`（下班/停用）。

`Role` 的字段（工具插件读取用）：`id`、`name`、`templateId`、`title`、`titleZh`、`group`、`state`、`retired`、`sessionId`、`hiringSessionId`、`model: { provider, model }`、`skills`、`defaultTools`、`wakeCount`、`lastWakeAt`、`currentTask`、`context`、`createdAt`。

角色的工具集在**运行时**解析：每次唤醒前查 `ctx.get(...)` 看哪些工具插件在，不在就不给，不缓存。实现同时接受两种可用信号：工具已注册在 `ctx.tools`，或工具插件提供了同名可选服务（如 `agentSoftwareTalk`）；两种任一成立即视为已安装。

`wake()` 的失败语义（工具插件应转成 `{ ok:false, code }`）：`E_ROLE_NOT_FOUND`、`E_ROLE_RETIRED`、`E_ROLE_RESTING`、`E_ROLE_OFFLINE`、`E_NO_SESSION`、`E_WAKE`。投递失败会把状态回滚为 `idle` 再抛出。

### 2.4 `computerManager`（computers 提供，必需服务）

```js
ctx.computerManager
  .backends()                      // { id, available, detail }[]
  .provision(roleId, { backend })  // Promise<{ backend, detail }>
  .exec(roleId, command)           // Promise<{ code, stdout, stderr }>
  .status(roleId)                  // Promise<{ backend, ready, detail }>
  .destroy(roleId)                 // Promise<void>
  .copyIn(roleId, hostPath, remotePath) / .copyOut(roleId, remotePath, hostPath)
```

`local` 后端永远可用，命令在角色目录里执行（`cwd = <root>/roles/<roleId>/computer`）。后端插件通过 `computerManager.register({ id, ... })` 注册自己。

### 2.5 主脊追加的可选方法与服务（P1 实现，向后兼容）

以下成员都加在各服务末尾；调用方不调用也不影响 P1 契约：

- `agentSoftwareStore.backup({ destPath, format, overwrite })` → `{ path, bytes, files, format }`。`format` 为 `tar.gz`（默认）或 `tar`；默认拒绝覆盖已存在文件（`overwrite: true` 才覆盖）。另有 `panel()` 返回数据目录、语言、模板数等。
- `companyClock.tick()`（按真实流逝推进一次，测试/宿主驱动用）、`panel()`（当前时间/班次/定时器/下个边界）、`dispose()`。
- `agentSoftwareRoles.panel()`（角色列表、最近唤醒、每日预算记录）、`dailyWrap(roleId, { date, offline })`（手动触发日终总结）、`dispose()`。
- 可选服务 `agentSoftwareApp`（`agent-software-app` 提供，元包自检）：`check()` / `summary()` / `companions`。

## 3. 数据布局（`<root>` 默认 `~/.dsh/agent-software`）

```
company.json                     公司状态
roles/<roleId>/profile.json      岗位、模板、模型
roles/<roleId>/state.json        状态机
roles/<roleId>/computer/         local 后端的工作目录
roles/<roleId>/notes/*.md        笔记
roles/<roleId>/todos.json        待办
roles/<roleId>/memory.jsonl      记忆
roles/<roleId>/inbox.jsonl       收到的消息（roles 唤醒的任务摘要也写这里）
roles/<roleId>/tasks.json        roles.assign() 登记的任务
roles/<roleId>/wakes.jsonl       roles 唤醒记录（面板“最近唤醒”）
journals/<YYYY-MM-DD>/<roleId>.md 期刊
events/<YYYY-MM-DD>.jsonl        时钟事件时间线
clock.json                       虚拟时刻与 anchor（clock 写；重启后恢复 date/dayIndex）
groups.json                      tools-talk 的群组定义
computers.json                   computers 的后端选择与实例记录
client/inbox.jsonl               向真人客户发出的消息
client/replies.jsonl             真人回复（面板或脚本 append）
roles/<roleId>/reminders.json    tools-time 的提醒
roles/<roleId>/rest.json         tools-time 的休息记录（最近 50 条）
```

写入方与读取方一一对应：`groups.json` 归 tools-talk，`computers.json` 归 computers，`client/*` 归 tools-client，`reminders.json`/`rest.json` 归 tools-time；其它插件只读不写。

## 4. P1 工具清单

工具名全局唯一，参数用 JSON Schema（DSH 的 `defineTool`）。返回值统一 `{ ok, ... }`。

| 插件 | 工具 | 参数 | 说明 |
| --- | --- | --- | --- |
| roles | `hire_role` | `{ templateId, name?, modelProvider?, model? }` | P1 起步招聘：主会话可调用，角色会话返回 `E_ROLE_CALLER`；P2 由 tools-hr 接管 |
| roles | `list_templates` | `{}` | 55 个模板的 `{ id, title, titleZh, group }`（不返回正文） |
| tools-talk | `talk` | `{ to, message }` | 给另一个角色投递消息，立即返回 |
| tools-talk | `talk_group` | `{ group, message }` | 群发 |
| tools-talk | `list_roles` | `{}` | 角色名 + 岗位 + 状态 |
| tools-client | `talk_to_client` | `{ message, askReply?, timeoutMs? }` | 向真人汇报/提问；`askReply` 时等待回复 |
| tools-todo | `todo_add` / `todo_list` / `todo_update` / `todo_delete` | 见 README | 按角色隔离 |
| tools-note | `note_write` / `note_read` / `note_list` / `note_search` | 见 README | Markdown |
| tools-time | `get_time` / `take_rest` / `set_reminder` | 见 README | 走 clock |

调用身份：除 roles 的 `hire_role` / `list_templates` 外，工具的 `ctx` 里带角色身份（roles 注入），工具必须拒绝“没有角色身份”的调用（返回 `{ ok:false, code:'E_NO_ROLE' }`），避免主会话误用。`hire_role` 是 P1 的起步入口，允许人类主会话调用；若 `resolveCaller` 能映射到角色则返回 `E_ROLE_CALLER`（角色不能自我扩编），失败时按 `E_UNKNOWN_TEMPLATE` / `E_CONFIG` / `E_HIRE_TIMEOUT` / `E_NO_SUBAGENTS` / `E_NO_PARENT` / `E_SESSION_START` / `E_HIRE` 返回。P2 的 `agent-software-tools-hr` 接管招聘流程时复用同一个 `hire()`。

其它工具（包括只读的 `list_roles`）一律要求角色身份，人类主会话调用会拿到 `E_NO_ROLE`——这是 P1 的已知限制，给主会话的"公司级只读视图"（花名册、任务看板）由 P2 的 `agent-software-tools-taskview` 提供。

## 5. 验收（每个包都要过）

1. `node --test packages/<包>/test/*.test.mjs` 全绿。
2. `node -e "import('./packages/<包>/index.js').then(m=>console.log(m.name, m.inject))"` 能加载，`name` 与包名一致。
3. `cordis.patch.yml` 用 `node -e` 解析 YAML 不报错（允许用 `pnpm dlx yaml` 之类临时工具，但不要进依赖）。
4. 至少一个测试覆盖"依赖缺失时的降级/报错路径"。

## 6. 不做的事

- 不装进当前 DSH profile（集成验证由总决策统一做，避免影响正在跑的会话）。
- 不发布到 npm / 插件市场。
- 不引入运行时第三方依赖（Node 内置模块够用）。
