# agent-software 插件接口清单（架构图依据）

> 生成方式：从 `packages/*/index.js` + `lib/*.js` 机械抽取（证据快照见
> `architecture-interfaces-raw.txt`），人工整理为两条清单。架构图
> `agent-software-architecture.svg` 中**每个盒子、每条带标注连线**都对应本
> 文件的一条记录；图上未出现的接口一律是"非主要流向"，按需求略去。
>
> 记号：「服务」=向全家桶暴露的 Cordis 服务；「工具」=员工可调用的工具名；
> 「事件」=发出或监听的事件；「数据」=落盘数据通道；「依赖」=它要别的插件
> 提供什么（代码里的 inject / ctx.get）。
>
> 配置状态（2026-12-08 预览配置，`profiles/web/cordis.patch.yml`）：
> - `agent-software-computer-qemu`：**enabled=false（已注册但关闭）**
> - `agent-software-clock`：autoStart=false（时钟不自启）
> - `agent-software-roles`：autoSeedDefaults=false（不自动播种员工）

## 一、核心运转

### agent-software-core（公司档案库）
- 暴露：服务 `agentSoftwareStore`（全家桶唯一数据入口：原子 JSON/JSONL 读写、日志、公司状态、55 个岗位模板、tar 导出）
- 数据：`company.json`、`journals/<日期>/<员工>.md`、`roles/<员工>/`（档案/任务/收件箱）、`events/` 等数据根全部文件
- 依赖：（无；最底层）

### agent-software-clock（公司时钟）
- 暴露：服务 `companyClock`；事件 `shift-start`（上班）、`shift-end`（下班）、`hour`（整点）、`day-change`（换日）、`day-advance`（跳日/快进）、`timer`（定时器）
- 数据：`clock.json`（时钟状态）、`events/<日期>.jsonl`（事件时间线存档）
- 依赖：`agentSoftwareStore`（落盘）

### agent-software-roles（人事与员工生命周期）
- 暴露：服务 `agentSoftwareRoles`（招聘/辞退/花名册/唤醒、会话↔员工身份映射、工具注册口 `registerToolProvider`、每日日志与上下文压缩）
- 事件：监听 `shift-start`/`shift-end`（按作息唤醒与收工）
- 数据：`roles/<员工>/{profile,state,tasks,inbox,wakes}`、`episode.json`、`hr/staffing-log.jsonl`、`membership/log.jsonl`
- 依赖：`agentSoftwareStore`；运行时按需用 `companyClock`、`computerManager`、`agents/subagents`（起常驻员工会话）、各工具服务

### agent-software-app（公司总装）
- 暴露：服务 `agentSoftwareApp`（声明核心部件组合、启动自检缺失部件与失效能力）
- 依赖：装配 core/clock/roles/talk/client/todo/note/time/computers 全家桶；`tools`（工具注册）

## 二、员工工具（工具都经 `agentSoftwareRoles.registerToolProvider` 注册、随员工唤醒下发）

### agent-software-tools-hr（HR 招聘）
- 工具：`hire_role`（招聘）、`fire_role`（辞退）、`list_roster`（花名册）、`list_job_templates`（岗位模板）
- 数据：`hr/roster.jsonl`（招聘台账）、`hr/retired/`（离职归档）、`membership/log.jsonl`（审计）
- 依赖：`agentSoftwareRoles`（实际执行招聘/辞退）、`agentSoftwareStore`

### agent-software-tools-talk（员工间对话）
- 工具：`talk`（私聊）、`talk_group`（群聊）、`list_roles`（查同事）
- 数据：`groups.json`（群组）、`roles/<员工>/inbox.jsonl`（收件箱投递）
- 依赖：`agentSoftwareRoles`、`agentSoftwareStore`、`companyClock`（唤醒）

### agent-software-tools-todo（待办清单）
- 工具：`todo_add`、`todo_list`、`todo_update`、`todo_delete`
- 数据：`roles/<员工>/todos.json`；提醒经 `roles/<员工>/inbox.jsonl` 投递
- 依赖：`agentSoftwareRoles`、`agentSoftwareStore`、`companyClock`（到点提醒）

### agent-software-tools-time（时间与作息）
- 工具：`get_time`（查公司时间）、`take_rest`（休息）、`set_reminder`（设提醒）
- 数据：`reminders.json`、`roles/<员工>/rest.json`；提醒进收件箱
- 依赖：`agentSoftwareRoles`、`agentSoftwareStore`、`companyClock`

### agent-software-tools-note（笔记本）
- 工具：`note_write`、`note_read`、`note_list`、`note_search`、`note_edit`、`note_delete`
- 数据：`roles/<员工>/notes/*.md`（Markdown + 全文搜索）
- 依赖：`agentSoftwareRoles`、`agentSoftwareStore`

### agent-software-tools-memory（长期记忆）
- 工具：`remember`、`recall`、`memory_list`、`forget`、`memory_export`
- 数据：`roles/<员工>/memory.jsonl`（关键词倒排索引、可导出）
- 依赖：`agentSoftwareRoles`、`agentSoftwareStore`

### agent-software-tools-skill（技能库）
- 工具：`skill_write`、`skill_read`、`skill_list`、`skill_search`、`skill_attach`、`skill_detach`
- 数据：`skills/<技能>/SKILL.md`；技能挂载到 `roles/<员工>/profile.json`
- 依赖：`agentSoftwareRoles`、`agentSoftwareStore`

### agent-software-tools-email（公司邮箱）
- 工具：`send_email`、`list_email`、`read_email`、`fetch_email`
- 数据：`mail/outbox.jsonl`（发件箱）、`mail/inbound.jsonl`（收件箱）；SMTP/IMAP 仅在管理员显式配置后启用
- 依赖：`agentSoftwareRoles`、`agentSoftwareStore`

### agent-software-tools-client（客户窗口）
- 暴露：服务 `agentSoftwareClientInbox` / `agentSoftwareClient`（未读/回复/面板展示）
- 工具：`talk_to_client`（给人类客户留言/等回复）
- 数据：`client/inbox.jsonl`、`client/replies.jsonl`、`client/audit.jsonl`；可选投递进 DSH 会话或发邮件
- 依赖：`agentSoftwareRoles`、`agentSoftwareStore`、`companyClock`、`agents/sessions`（投递进客户会话）

### agent-software-tools-taskview（全局视图，只读）
- 工具：`company_overview`（公司总览）、`company_roster`（花名册）、`company_tasks`（任务板）、`company_todos`（待办汇总）
- 数据：只读读取 `company.json`、`roles/<员工>/{profile,state,tasks,todos}`、`episode.json`
- 依赖：`agentSoftwareRoles`、`agentSoftwareStore`；**从不写数据**

### agent-software-tools-mcp（外部工具接入）
- 工具：`mcp_list`（看已批准服务器）、`mcp_attach`（接入）、`mcp_call`（调用）
- 数据：`roles/<员工>/mcp.json`（接入配置）、`roles/<员工>/mcp-audit.jsonl`（调用审计）
- 依赖：`agentSoftwareRoles`、`agentSoftwareStore`、`computerManager`；管理员预批准清单 + 写操作审批

### agent-software-tools-pc（员工电脑命令）
- 工具：`pc_exec`、`pc_status`、`pc_start`、`pc_stop`、`pc_logs`、`pc_destroy`
- 数据：`roles/<员工>/pc-audit.jsonl`（操作审计）
- 依赖：`agentSoftwareRoles`（员工身份）、`computerManager`（实际执行）、`agentSoftwareStore`

## 三、电脑与容器（给每名员工一台隔离"电脑"）

### agent-software-computers（电脑管理器）
- 暴露：服务 `computerManager`（后端注册口 backends/provision/exec/status/destroy/copyIn/copyOut）、服务 `agentSoftwareIdentity`（员工系统身份 uid/home）
- 数据：`computers.json`（实例台账）、`company-identity.json`、`identity-log.jsonl`
- 依赖：`agentSoftwareStore`；内置 local 后端（在 `roles/<员工>/computer/` 下直接跑命令）

### agent-software-computer-docker（Docker 后端）
- 暴露：向 `computerManager` 注册 Docker 后端（每员工一容器：镜像/磁盘/内存/CPU、启停/执行/日志/销毁/拷文件）
- 数据：`docker.json`（后端配置）
- 依赖：`computerManager`

### agent-software-computer-podman（Podman 后端）
- 暴露：向 `computerManager` 注册 Podman 后端（能力同 Docker 后端）
- 数据：`podman.json`（后端配置）
- 依赖：`computerManager`

### agent-software-computer-lxc（LXC 后端）
- 暴露：向 `computerManager` 注册 LXC/LXD 后端（经典 lxc-* 或 LXD CLI，本机或远程）
- 数据：`lxc.json`（后端配置）
- 依赖：`computerManager`

### agent-software-computer-qemu（QEMU 后端）※本配置已关闭（enabled=false）
- 暴露：向 `computerManager` 注册 QEMU/libvirt 后端（每员工一台虚机、客户机代理执行）——**预览配置里仅注册、未启用**
- 数据：`qemu.json`（后端配置）
- 依赖：`computerManager`

## 四、管理面板

### agent-software-panel（虚拟公司管理面板）
- 暴露：侧边栏一个入口、七个页面（总览/时钟/角色/电脑/工具/设置/开发者）；统一配置读写（含配置备份 `agent-software-config-<时间戳>.json`、审计 `panel/audit.jsonl`）
- 数据：读全家桶数据（`company.json`、`clock.json`、`roles/`、`client/inbox.jsonl`、`groups.json` 等）；写各插件配置
- 依赖：`agentSoftwareStore`、`agentSoftwareRoles`、`companyClock`、`computerManager`、`agentSoftwareClient(Inbox)`、`agentSoftwareNote`、`agentSoftwareTodo`（读快照）

## 图上连线 ↔ 本清单的对应（防错核对 · 2026-12-08 修订版）

修订版为压低交叉做了两处合并，均仍逐条对应清单记录：

| 图上标注 | 依据（清单记录） |
| --- | --- |
| 员工工具读写公司数据（agentSoftwareStore） | 各工具 `ctx.get('agentSoftwareStore')`（合并为一条层间主流程） |
| 注册工具 · 查询员工身份 | `TOOL_PROVIDER` → `agentSoftwareRoles.registerToolProvider`（合并为一条层间主流程） |
| 投递收件箱 · 唤醒员工（对话/提醒/邮件/客户回复） | talk/todo/time/email/client → `roles/<员工>/inbox.jsonl` + 唤醒（合并原 5 条投递线） |
| 触发上班/下班/提醒（唤醒员工） | clock 事件 `shift-start/shift-end/timer`；roles 监听前两者 |
| 落事件时间线（events/ · clock.json） | `events/<日期>.jsonl`、`clock.json` |
| 员工档案读写 · 每日日志 | `roles/<员工>/{profile,state,tasks}`、`episode.json`、`journals/` |
| 启动自检 · 装配全家桶 | `agentSoftwareApp` 自检语义 |
| 执行命令 · 开关机（员工电脑） | tools-pc → `computerManager` provision/exec/status/destroy |
| 注册电脑后端（灰虚线 ×3）＋ 注册（本配置已关闭，红虚线） | docker/podman/lxc/qemu `inject: computerManager`；qemu 配置 enabled=false |
| 读写各插件配置（含备份/审计）· 看公司快照（七页） | panel 对 core/roles/clock 的读写（合并原面板 4 条线为 2 条） |
| 看员工电脑状态与配置 | panel → `computerManager`/`computers.json` |
| talk_to_client 汇报/留言 ↺ 客户回复（进收件箱） | `talk_to_client`、`client/{inbox,replies}.jsonl`（合并原 2 条双向线） |

交叉核对结果（graphviz `dot -Tplain` 几何扫描，统计可见边线段的真交叉）：
修订前 22 条可见边 / 6 处交叉；修订后 19 条可见边 / **0 处交叉**。

布局说明（如实）：工具网格 3 行 × 4 列的**行内左右顺序由 dot 自行决定**
（graphviz 对同层（flat）边不参与节点排序，属工具固有行为），但行、列
结构与"左列靠核心/电脑、右列靠人类客户"的连线拓扑已按目标固定；全部
连线无交叉，盒子内描述自足，不依赖行序阅读。

## 「一个员工被唤醒干活」循环（图中插图，编号路径）

1. **唤醒**：时钟到点（shift-start/timer）或新消息进 `roles/<员工>/inbox.jsonl` → `agentSoftwareRoles` 拉起该员工的常驻 AI 会话（附任务摘要）
2. **调工具**：员工按任务调用 talk/todo/note/memory/skill/email/pc 等工具（工具在唤醒前已由 `registerToolProvider` 下发）
3. **落数据**：工具经 `agentSoftwareStore` 把产出写进公司档案（笔记/记忆/待办/邮件/电脑文件/日志）
4. **留痕**：操作进各自审计（hr/membership/pc/mcp/client audit）与每日日志 `journals/<日期>/<员工>.md`
5. **收工**：任务完成或 `shift-end` → 会话待命，等待下次唤醒（回到 1）
