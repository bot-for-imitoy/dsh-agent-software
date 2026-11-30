# PANEL-INFO.md — 公司信息展示（总览 / 花名册 / 电脑 / 笔记 / 动态）

本文说明这次补全面板信息展示的实现、字段来源、空态/错误态、性能边界，以及临时 profile 的验证结果。

## 1. 目标与范围

用户原话：

> 面板显示信息不全，例如员工都有哪些、电脑都有哪些、电脑模式、员工的笔记等。加入这些可以让人清楚地知道公司内部在发生什么。

实现只改 `packages/panel`，并为面板补了两个**只读**服务方法：

- `agent-software-tools-note`：`agentSoftwareNote.list(roleId, { limit, summaryChars })` 与 `agentSoftwareNote.read(roleId, name)`；
- `agent-software-core`：`agentSoftwareStore.journalEntries(roleId, { limit, maxDays, excerptChars })`。

没有改 `agent-software-clock` / `agent-software-roles` 的日期与跳天逻辑（这两个包由另一个会话并行修改；面板只读取它们的现有服务方法）。面板 Host 不直接 `node:fs` 读取公司文件：所有数据都经过 Cordis 服务；笔记正文只在用户展开时通过 Host 的 `note.read` 方法读取。

保留现有 **7 个页签**：总览、时钟、角色、电脑、工具、设置、开发者。新增信息落在：

| 页签 | 新增内容 |
| --- | --- |
| 总览 | 员工数/在岗数、电脑实例/可用后端、笔记总数、待办总数、未读、最近动态；公司动态卡（可筛选） |
| 角色 | 员工花名册；每个角色可展开模板、组、模型、入职时间、唤醒次数、关联电脑、技能、日终摘要、期刊摘要、最近笔记、最近待办 |
| 电脑 | 五个已知后端（local/docker/podman/qemu/lxc）的可用性、模式、探测详情、绑定角色、最近探测时间；角色电脑实例表 |
| 工具 | 公司笔记浏览器：按角色列出标题/更新时间/摘要；点开才读取正文 |
| 开发者 | 原有原始快照仍可见（快照里多了 `company` 块） |

## 2. 字段来源

Host 侧的聚合在 `lib/company.js`，由 `lib/snapshot.js` 的 `snapshot()` 调用一次后并入快照：

```js
snapshot.company = {
  generatedAt,
  employees: [...],
  computers: { loaded, error, priority, backends: [...], instances: [...] },
  notes: { loaded, total, byRole: [...] },
  activity: [...],
  counts: { ... },
  errors: [{ source, roleId?, message }],
}
```

同时把派生计数并入 `snapshot.counts`（`employees`、`onlineEmployees`、`backends`、`backendsAvailable`、`backendsMissing`、`notesTotal`、`todosTotalOpen`、`activity` 等），原有 `counts.roles` / `counts.notes` / `counts.todosOpen` 等字段保持原语义，避免破坏旧客户端与测试。

### 2.1 员工 / 花名册

| 字段 | 来源 |
| --- | --- |
| `id`、`name`（昵称）、`title`/`titleEn`、`group`、`templateId`、`skills`、`model`、`createdAt`、`context` | `agentSoftwareRoles.list()` 返回的完整 role profile；服务不可用时回退到 `agentSoftwareRoles.panel().roles` |
| `state`（idle/working/resting/offline/retired） | role 的 `state` + `retired`；`retired: true` 优先显示「已退休」 |
| `currentTask` | role 的 `currentTask`（`{ title, at }`） |
| `lastWakeAt`、`wakeCount` | role 状态 |
| `lastActivity` | `lastWakeAt` / `stateUpdatedAt` / `createdAt` / 最近笔记 `updated` / 最新期刊时间中的最新一个，并带 `kind` |
| `computer` | `computerManager.panel().instances` 中该角色实例：`backend`、`mode`、`status`、`detail`、`provisionedAt` |
| `notes` | `agentSoftwareNote.list(roleId, { limit: 6, summaryChars: 160 })`；旧版笔记插件没有 `list()` 时回退到 `panel(roleId)` 的文件名列表 |
| `todos` | `agentSoftwareTodo.panel(roleId)` 的 `counts` + 最近 3 条 `items` |
| `journal` | `agentSoftwareStore.journalEntries(roleId, { limit: 3, maxDays: 3, excerptChars: 220 })` |

展开区显示：

- 模板、组、模型（provider/model）、入职时间、最近活动、唤醒次数；
- 关联电脑（后端 / 模式 / 状态 / detail）；
- 当前任务、技能标签、日终摘要（profile.context 截断）；
- 期刊摘要：最新 3 条，含日期时间、标题、220 字以内摘要；
- 最近笔记：标题 + 更新时间（**不含正文**）；
- 最近待办：标题 + open/done。

### 2.2 电脑

| 字段 | 来源 |
| --- | --- |
| 后端列表 | `computerManager.panel().backends`（注册表） |
| 已知但未安装的后端 | 面板常量 `KNOWN_BACKENDS = ['local','docker','podman','qemu','lxc']`；未出现在注册表的后端生成 `{ present:false, installed:false, available:false, detail:'' }`，UI 显示「未安装」 |
| 模式 | 后端 id 的固定分类：`local → host`、`docker/podman/lxc → container`、`qemu → vm`；未知 id → `custom` |
| 可用性 / 探测详情 | `backend.available` / `backend.detail`（各后端 `available()` 的同步、短超时、带缓存探测结果） |
| 绑定角色 | `computerManager.panel().instances` 中 `instance.backend === backend.id` 的 `roleId` |
| 最近探测 | 面板进程内 `probes` 缓存：记录首次观测、最近观测、可用性/detail 变化时间；`lastProbe.at` 为本次快照时间 |
| 实例状态 | 有实例且后端 `available` → `provisioned`（已创建）；有实例但后端不可用 → `degraded`（后端不可用）；无实例 → `notCreated`（未创建） |

为什么状态是派生的：`computerManager.status(roleId)` 是异步的，且部分后端会启动外部命令。面板每 4 秒轮询一次，不能在快照里逐个角色执行探测；因此快照只使用注册表已经缓存好的可用性和实例记录，不额外触发容器/VM 操作。

### 2.3 笔记

| 字段 | 来源 |
| --- | --- |
| 计数 | `agentSoftwareNote.list()` 的 `count`（全部笔记数） |
| 最近笔记 | 文件名 + frontmatter 的 `title`、`created`、`updated`、`tags`、`bytes`、`summary` |
| 摘要 | 笔记正文压成单行，去掉 Markdown 标题 `#`，最多 160 字；**正文不进快照** |
| 全文 | 用户点「展开全文」时，客户端调用 Host Remote `note.read(roleId, name)` → 面板 Host → `agentSoftwareNote.read()` → 笔记服务读取 Markdown 文件 |

排序：按文件 `mtime` 倒序，`noteIndex()` 只读取最新 `limit` 条正文/头信息；角色笔记很多时不会在每次轮询里解析全部正文。

### 2.4 公司动态

| 类型 | 来源 | 说明 |
| --- | --- | --- |
| `shift`（上下班） | `companyClock.timeline({ limit: 300 })` 的 `shift-start` / `shift-end` 事件 | 公司级事件，`roleId: null`，UI 显示「（全员）」 |
| `hire`（招聘） | role profile 的 `createdAt` | 历史可回放；角色创建时间 |
| `task`（任务） | `roles/<roleId>/wakes.jsonl` 最近 20 条 | 唤醒标题、日期、时间 |
| `message`（消息） | `roles/<roleId>/inbox.jsonl` 最近 40 条中 `kind: talk/group` | 只保留 140 字摘要；`kind: task` 不重复计入（由 wakes 表示） |
| `journal`（期刊） | `journalEntries()` 最新 3 天、每角色最多 3 条 | 标题 + 220 字摘要 |

合并后按时间倒序，最多 150 条。客户端「全部 / 上下班 / 招聘 / 任务 / 消息 / 期刊」按钮只做前端筛选，不额外请求 Host。

### 2.5 总览卡片

| 卡片 | 值 | 副标题 |
| --- | --- | --- |
| 员工 | `company.counts.employees` | 在岗数（`idle`/`working` 且未退休） |
| 工作中 | `workingEmployees` | 休息中 / 离岗 / 已退休 |
| 电脑 | `computerInstances` | 可用后端 `backendsAvailable/backends` |
| 后端 | `backendsAvailable/backends` | 未安装数 |
| 笔记 | `notesTotal`（服务未加载时显示「未加载」） | 「笔记总数」 |
| 待办 | `todosTotalOpen` | 总数 |
| 未读 | `counts.clientUnread` | 客户收件箱 |
| 最近动态 | 最新动态时间 | 动态条数 |

## 3. 空态 / 错误态 / 加载态

| 场景 | 显示 |
| --- | --- |
| 没有任何角色 | 花名册「还没有员工。先招聘一个角色。」；笔记浏览器「还没有员工。先招聘一个角色。」 |
| 笔记服务未安装 | 角色行笔记数显示「未加载」；笔记浏览器显示「笔记未加载 · not-installed」 |
| 笔记服务已加载但该角色没有笔记 | 角色行显示 `0`；笔记浏览器显示「没有笔记」 |
| 期刊服务不可用 | 角色详情「期刊未加载」；动态里不出现期刊行 |
| 动态来源全不可用 | 动态卡「动态来源未加载」 |
| 动态来源可用但无事件 | 动态卡「还没有公司动态。」 |
| 电脑后端包未安装 | 对应后端卡显示「未安装」，detail 为空，`lastProbe: null` |
| 电脑 manager 不可用 | 电脑页「未安装 / 未加载」，实例表「还没有角色电脑。」 |
| 角色电脑未创建 | 角色行「关联电脑：未创建」；实例表只列出已创建实例 |
| 快照某服务抛错 | 该服务行保留 `ok:false` + 错误码；公司块仍返回其余数据；总览顶部显示警告条（最多 3 条错误） |
| 首次加载 | 原有「正在读取公司状态…」 |
| Remote 不可用 | 原有错误横幅 + 重试；笔记正文读取失败显示「笔记读取失败: 错误码」 |

## 4. 性能与数据量

- 面板每 4 秒轮询一次快照（原有行为）；`document.visibilityState !== 'visible'` 时跳过。
- 快照中的笔记只含摘要：每角色最多 6 条、摘要最多 160 字；正文按需读取。
- 期刊每角色最多 3 条、最多回看最近 3 天；摘要最多 220 字。
- 动态最多 150 条；wakes 每角色最多 20 条、inbox 每角色最多 40 条、clock 事件最多 300 条。
- `noteIndex()` 先 `stat` 排序，只解析最新 `limit` 个文件；不会为排序读取所有正文。
- 后端的可用性探测由各后端自己的 `available()` 缓存（例如 Docker 默认 15 秒），面板只读取结果；`lastProbe` 是面板观测时间，不额外触发探测。
- 快照失败隔离：任意服务缺失/抛错只影响对应 section；`company.errors` 记录降级来源，客户端显示警告条。

## 5. 安全与隐私

- 面板 Host 不直接 `fs` 读取公司数据；笔记和期刊都通过服务只读方法。
- 快照不包含笔记正文；只有用户点开某条笔记时，才通过 `note.read` 读取该条正文。
- 动态里的消息只保留 140 字摘要，不返回完整收件箱。
- 所有路径仍由 `agentSoftwareStore.path()` / 笔记服务的路径约束负责；面板 Remote 只接受字符串 `roleId` / `name`，空值直接返回 `E_BAD_ARGS`。
- 未改动任何写入路径、权限或 DSH 设置；新增方法都是只读。

## 6. 验证

### 6.1 测试

```sh
node --test packages/panel/test/*.test.mjs
# 63 项通过（新增 company.test.mjs 6 项；原有 56 项 + 并行的 clock 日切测试 1 项）

node --test packages/agent-software-tools-note/test/*.test.mjs
# 49 项通过（新增 panel-adapter.test.mjs 5 项）

node --test packages/agent-software-core/test/*.test.mjs
# 27 项通过（新增 journalEntries 1 项）

node --test packages/*/test/*.test.mjs test/integration/*.test.mjs
# 662 项通过 / 0 失败（本任务新增 12 项单测；其余为并行会话新增）
```

> 并行会话正在改 `agent-software-clock` / `agent-software-roles` 的日期/跳天逻辑。本任务没有改这两个包的源码；只把 panel 的冻结 fixture 与自动生成的 `lib/labels.js` 更新到它们当前新增的 `initializeAtShiftStart` 字段，否则 panel 的 schema/labels 测试会因 fixture 过期而失败。该字段的说明由 clock 包提供。

### 6.2 临时 profile

没有使用 3912 / 3080，也没有改正在使用的 `~/.dsh` profile。

```sh
export DSH_HOME=/tmp/dsh-as-panel-info
dsh plugin --profile web add \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-core \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-clock \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-roles \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-computers \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-tools-talk \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-tools-client \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-tools-todo \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-tools-note \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-tools-time \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-app \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/panel \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-computer-docker \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-computer-podman \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-computer-qemu \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-computer-lxc \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-tools-pc

# 临时 profile 的 core dataDir 显式指向 /tmp，避免写到共享的 ~/.dsh/agent-software
dsh web --port 3999 --no-open --host 127.0.0.1
```

临时数据（4 个角色、5 条笔记、5 条待办、2 台电脑、2 个日期的期刊共 4 个文件、1 个事件文件、消息与客户收件箱）是为了覆盖截图中的各种状态而手工写入 `/tmp/dsh-as-panel-info/data` 的；面板本身只通过服务读取它们。

运行观察：

- 启动后 `dsh web` 未在 stdout/stderr 输出版本或激活错误；页面正常加载 7 个页签。
- 快照中 `company.computers.backends` 为 5 条：`local` 可用；`docker` 已安装但守护进程不可用；`podman` / `qemu` / `lxc` 未安装（二进制缺失）。`backendsAvailable=1`。
- 快照中 `company.activity` 为 14 条，覆盖上下班、招聘、任务、消息、期刊五类。

### 6.3 截图

均为 1600×1000，沿用现有 panel 截图的 DSH Web 布局（浅色 + 暗色各一张）：

| 截图 | 说明 |
| --- | --- |
| [panel-info-overview.png](./panel-info-overview.png) | 总览卡片 + 公司动态 + 服务状态 |
| [panel-info-roles.png](./panel-info-roles.png) | 员工花名册（折叠） |
| [panel-info-role-detail.png](./panel-info-role-detail.png) | 员工详情（模板/组/技能/期刊摘要/最近笔记/待办） |
| [panel-info-computers.png](./panel-info-computers.png) | 五个后端 + 模式/可用性/绑定角色/最近探测 + 实例表 |
| [panel-info-notes.png](./panel-info-notes.png) | 公司笔记列表（标题/更新时间/摘要） |
| [panel-info-note-full.png](./panel-info-note-full.png) | 展开全文（按需读取正文） |
| [panel-info-activity.png](./panel-info-activity.png) | 公司动态 + 「招聘」筛选 |
| [panel-info-overview-dark.png](./panel-info-overview-dark.png) | 暗色模式总览 + 动态 |

## 7. 未实现 / 待确认

1. **电脑运行状态**：快照不调用异步 `computerManager.status(roleId)`，因此 `provisioned` 只表示「有实例且后端可用」，不表示容器/VM 当前一定在运行。若需要精确运行态，需要给 `computerManager.panel()` 增加一个不启动外部命令的 `state` 字段，或在面板里做带缓存的异步探测。
2. **QEMU/LXC 连接模式**：当前只显示后端分类（host/container/vm）；`qemu` 的 `local/libvirt/ssh`、`lxc` 的 `classic/lxd` 只出现在 `backend.detail` 文本里。若要以结构化字段展示，需要后端 `backends()` 追加 `connection`/`driver`，这属于 computers/后端包改动。
3. **动态历史窗口**：只回放最近 3 天期刊、每角色最近 20 条 wakes / 40 条 inbox；更早历史仍在磁盘，但面板不默认拉取。需要时可加「加载更早」。
4. **「未安装」截图**：验证 profile 安装了全部五个后端包，所以截图里是「已安装但不可用」；「未安装」空态由 `company.test.mjs` 的 known-backends 用例覆盖（`present:false / installed:false`）。
5. **笔记全文的 Markdown 渲染**：目前以等宽 `<pre>` 原样显示，未做 Markdown 渲染或代码高亮；与现有面板风格一致。
6. **并行会话**：`agent-software-clock` / `agent-software-roles` 的日期/跳天逻辑仍在另一个会话修改中；本任务只更新了 panel 的 fixture/labels 以保持测试全绿，没有改这两个包的实现。
