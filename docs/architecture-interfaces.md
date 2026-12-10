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

## 图上连线 ↔ 本清单的对应（防错核对 · 2026-12-09 完整关系版）

本版按老板要求改为**完整关系集**：每对有关系的插件都有线，一个关系类型一条
线；无关系的对不画线。全部 87 条主线逐条列明（另有循环插图内部 4 条）：

| 关系类型（图上颜色） | 连线（源→目标：标注） | 条数 |
| --- | --- | --- |
| A 数据读写（蓝） | clock→core「落事件时间线」；roles→core「员工档案读写·每日日志」；computers→core「电脑台账·员工身份数据」；12 个工具→core「读写公司数据」（hr/talk/todo/time/note/memory/skill/email/client/taskview/mcp/pc） | 15 |
| B 工具注册↔唤醒下发（灰虚双向） | 12 个工具↔roles「注册工具 ↔ 唤醒下发工具集」（registerToolProvider 与 roles/toolset.js 双向） | 12 |
| C 投递收件箱·唤醒（橙） | talk/todo/time/email/client→roles（写 roles/&lt;员工&gt;/inbox.jsonl 并唤醒） | 5 |
| D 时钟触发（橙粗） | clock→roles「触发上班/下班/提醒（唤醒员工）」 | 1 |
| K 时间/提醒接口（黄褐点线） | roles→clock「按作息排唤醒」；core→clock「取虚拟时间·盖时间戳」；hr/talk/email/client/taskview→clock「取公司时间（时间戳）」；todo→clock「到点提醒」；time→clock「查时间·跳班·提醒」 | 9 |
| I 自注册（浅灰细线） | app/clock/core/roles/computers/hr/talk/todo/time/note/memory/skill/email/client/taskview/mcp→panel「自注册配置页」（代码 grep 逐一核对；pc 与四个电脑后端**无**此关系，未画） | 16 |
| F 装配声明·自检（浅灰细虚） | app→clock/core/roles/talk/client/todo/note/time/computers（companions.js 的 9 个成员，逐名核对） | 9 |
| G 注册电脑后端（灰虚） | docker/podman/lxc→computers「注册电脑后端」；qemu→computers「注册（本配置已关闭）」（红） | 4 |
| H 员工电脑命令（粗蓝） | pc→computers「执行命令·开关机（员工电脑）」 | 1 |
| M 身份/电脑托管（青绿） | roles→computers「取员工系统身份·托管电脑」；computers→roles「查员工↔电脑映射」；mcp→computers「在员工电脑上拉起 MCP 服务」 | 3 |
| L 专项联动（青绿） | roles→client「写客户回执·管理客户线程」；roles→mcp「为员工挂接 MCP 工具」；client→email「可选代发邮件」；taskview→client「看客户通道状态」；client↔human「talk_to_client 汇报/留言 ↺ 客户回复（进收件箱）」 | 5 |
| J 面板读取（紫） | panel→core「读公司快照·写配置备份」；→roles「看花名册·员工动态」；→clock「看时钟·手动跳班」；→computers「看员工电脑状态」；→note「看员工笔记」；→todo「看待办」；→client「看客户信箱」 | 7 |
| 循环插图内部（灰） | ①→②→③→④→⑤ | 4 |

**总计 91 条可见连线（87 主线 + 循环 4），22 个盒子，0 处无中生有。**

交叉核对结果（graphviz `dot -Tplain` 几何扫描，可见边线段真交叉计数）：
- 修订 1（19 条主线，合并版）：0 处交叉
- 修订 2（完整关系版，91 条）：**503 处交叉**（spline 布线 4210 → polyline 684 → **ortho 488**，含浮动标注后 503）
- 修订 3（疏排版，91 条不变）：**519 处交叉**；画布 99.5×16.5 英寸 → **127.1×42.6 英寸**，
  nodesep 1.2→5.0、ranksep 2.0→8.0、盒内边距 0.28/0.16→0.45/0.30、标注字号 8/9→10/11pt。
  疏排让正交走线的通道变宽，实测交叉小幅 +16（503→519），换取文字与线不再糊成一片。
- 修订 4（平行线留距版，91 条不变）：**509 处交叉**；画布 127.1×42.4 英寸。五个枢纽盒
  （时钟/人事/档案库/面板/电脑管理器）改为带"锚点条"的宽表格：每条线一个独立锚点格、
  按源端 x 序单调排布（时钟 14、档案库 14+5、人事 22+6、面板 24、电脑管理器 8+5，
  共 98 个锚位），锚条加高到 12pt 使箭头停在文字之外；枢纽盒因此变宽（如人事盒
  22 锚位 ≈ 9×1.3 英寸）。盒端不再有共点汇线，走廊平行线按锚位分道。

如实说明（局限）：
1. **交叉在数学上不可避免**：每个工具同时连 核心/人事/时钟/面板 四类目标，
   构成 K₁₂,₄ 型子图，其理论交叉下界已达数十处；加上面板 23 条、总装 9 条
   星形连线，完整关系集的下界在数百量级。已用正交布线＋自动端口拟合压到
   实测 503，是 dot 路由下的低位区间，但不是 0。
2. ortho 布线不支持贴边标注，已改用浮动标注（xlabel），渲染正常。
3. 工具网格行内左右顺序仍由 dot 决定（同层边不参与节点排序的固有行为）。
4. 同一对插件的多条关系线（如工具↔人事的注册线与投递线）在两端汇合处会
   并行贴近，属正常成束表现。

## 「一个员工被唤醒干活」循环（图中插图，编号路径）

1. **唤醒**：时钟到点（shift-start/timer）或新消息进 `roles/<员工>/inbox.jsonl` → `agentSoftwareRoles` 拉起该员工的常驻 AI 会话（附任务摘要）
2. **调工具**：员工按任务调用 talk/todo/note/memory/skill/email/pc 等工具（工具在唤醒前已由 `registerToolProvider` 下发）
3. **落数据**：工具经 `agentSoftwareStore` 把产出写进公司档案（笔记/记忆/待办/邮件/电脑文件/日志）
4. **留痕**：操作进各自审计（hr/membership/pc/mcp/client audit）与每日日志 `journals/<日期>/<员工>.md`
5. **收工**：任务完成或 `shift-end` → 会话待命，等待下次唤醒（回到 1）
