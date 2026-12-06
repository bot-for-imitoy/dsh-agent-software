# AgentSoftware refactor3 深读：思想、功能与设计细节

> 阅读对象：`/home/bot-for-imitoy/workspace/AgentSoftware-refactor3`，HEAD `78be907`（`feat(tools): remind the model it is off duty when mail/talk cannot reach anyone`）。
> 方法：逐文件读 `src/main/java`、`src/main/resources`、`data`、`src/test/java`、`docs`；本文每条尽量给 `file:line`。
> 重要前提：**没有 JDK/Maven**，本次无法重新编译或跑 JUnit。仓库自带 `docs/refactor3-review.md` 记录的是更早提交 `2a85ce8` 的 540 个主代码编译错误；当前 HEAD 已明显修复（`Role.java` 从 29 行变成 1329 行，`Toolkit`/`Toolkits` 已补回），但**当前 HEAD 是否 0 错、测试是否全绿，本文不能声称已验证**。下文的“实现/半成品/只有名字”按源码现状判断，不按 README 宣传判断。

---

## 0. 一句话总览

refactor3 的核心思想不是“多 agent 框架”，而是**一家虚拟公司的运行模型**：

- **公司员工名单 ≠ 当前任务大组**。名单是纯数据；只有被 COO 抽调进组的人才有 `Role`、电脑、LLM、上下文、工具和事件队列。
- **班次驱动**。时间不是“循环 sleep”，而是模拟日历时钟：1 tick = 1 模拟秒，08:00–18:00 上班，忙时按真实时间流动，全员空闲时快进到下一个事件/班次边界，18:00 收工，跨天从 08:00 重新开始。
- **事件是唯一工作入口**。`SHIFT_START`/`SHIFT_END`/`TALK`/`NEW_MAIL`/`TASK` 进入角色优先级队列，角色起一个虚拟线程跑 LLM 工具循环。
- **每个员工一台“电脑”**。默认 Podman 容器，共享云盘 `/mnt/drive`，每人一个容器内用户/uid；工具体系（pc/MCP/skill）围绕这台电脑展开。
- **甲方客户是真人，不是 agent**。客户通过 Web UI 指定大组内成员，用“口头 talk”或“邮件 mail”联系；角色用 `talk_to_client` 反向沟通；同一时间只允许一个客户↔角色对话（F7）。
- **角色供给是“模板 + 配置”的急切装配**：`Employee.template` → `Role` 字段 → `Role.setup()` 一次建好 LLM/Context/Computer/默认工具箱/系统提示词。**没有“空白员工后由 AgentSoftware 动态注入工具/提示词”的抽象**——这正是做 employee mode 时要补的层。

员工模式（Task 1）最该参考的是第 4 节：角色如何从模板、配置、条件规则、动态 `addTool` 获得能力，以及它**没有**做到的可变性。

---

## 1. 模块布局（源码实际）

| 包/目录 | 类数 | Java 行数 | 职责 |
|---|---:|---:|---|
| `com.agent.software` | 2 | 542 | `AgentSystem` 组合根、`Main` 入口 |
| `role` | 8 | 2,092 | `Role`、`RolePool`、`CompanyRoster`、`Employee`、`MembershipState`、`RoleState`、`Staffing`、`RoleFactory` |
| `event` | 6 | 891 | `Event`、`Task`、`EventType`、`Priority`、`TimeBus`、`EventBus` |
| `llm` | 11 | 1,626 | `LLM`、`OpenAICompatLLM`、`Response`、`Embedding`、`Context`、`Message` 三子类、`SemanticMemory` |
| `tools` | 67 | 4,138 | `Tool`、`Toolkit`、`OpenAITool`、`ToolResult`、`Toolkits` + 13 个工具包 + 47 个 Tool |
| `computers` | 5 | 984 | `Computer`、`PodmanComputer`、`LocalComputer`、`ComputerManager`、`MCPServer` |
| `store` | 8 | 1,377 | `JsonStore`、`RoleTemplateStore`、`ToolkitConfig`、`ConfigStore`、`NoteStore`、`TodoStore`、`TaskBoard`、`PathManager` |
| `services` | 4 | 247 | `MailService` 抽象、`VirtualMailService`、`MailMessage`、`MailConfig` |
| `client` | 2 | 299 | `Client`、`ClientChannel` |
| `web` | 2 | 527 | `ChatStore`、`ChatWebServer` |
| `io` | 3 | 75 | `Input`、`StdInput`、`WebInput` |
| `utils` | 6 | 376 | `UUIDObject`、`UUIDObjectManager`、`Data`、`DataRegistry`、`Json`、`Text` |
| `core` | 1 | 21 | `Types`（失败文本判定） |
| **合计** | **173** | **21,570** | |

资源：

- `data/role_templates.json` 与 `src/main/resources/role_templates.json`：54 个员工模板（无 CFO），12 个组；管理组 5 人（CEO/COO/HR/CTO/business_analyst）。
- `data/toolkits.default.json` / `resources/toolkits.default.json`：默认工具清单（两者 `skill_manager` vs `skill` 写法不同，`Toolkits` 两者都认）。
- `resources/mcp_group_rules.json`：MCP 工具组规则。
- `resources/web/`：`index.html`、`app.js`、`style.css`；`app.js` 756 行，是理解客户交互的关键。
- `docs/`：`refactor3-framework.md`（设计/API）、`refactor3-deep-dive.md`（运行时风险）、`refactor3-review.md`（旧提交评审）、`refactor3-requirements-2.md`（需求 A/B 与决策）、`agent-system-multi-instance.md`。
- `README.md` 629 行，**描述的是 master 架构，不是当前 refactor3**（见 §12）。

---

## 2. 三个概念层与数据模型

### 2.1 三层

| 层 | 类 | 有没有 `Role` | 持久化 | 说明 |
|---|---|---|---|---|
| 公司员工名单 | `CompanyRoster` + `Employee` | 否 | `Data.getData()` 可序列化，但**没有 orchestrator 真正保存** | 全部 54 人；`membership` 是名单状态 |
| 当前任务大组 | `RolePool` + `Role` | 是 | 运行时；无 StateStore | 只有被抽调的人；每人有 LLM/Context/Computer/队列 |
| 甲方客户 | `Client` + `ClientChannel` | 否 | 无 | 真人；只有身份/邮箱/一条当前会话 |

“假死”的精确定义（`CompanyRoster.java:14-18`、`framework.md:22-31`）：

> 名单里有 `Employee`，但**没有 `Role` 实例、不在 `RolePool`、没有电脑/LLM/Context/队列**；不能作为事件 target，不能收 talk，邮件地址存在但没有角色被唤醒；只在名单查询里出现。

### 2.2 `Employee`：纯数据

`Employee.java:12-39`：

- `roleId` / `name` / `group` / `membership` / `template`。
- `template` 是 `Map<String,String>`；标量存原串，数组/对象存 JSON 文本（`RoleTemplateStore.toEmployee` 的做法，`RoleTemplateStore.java:74-84`）。
- `templateString(key, def)`、`templateList(key)` 负责读取；`skills`/`interest_keywords` 都是 JSON 数组字符串。
- `getData/loadData` 只序列化这 5 个字段；`membership` 用 `IN_GROUP`/`OUT_OF_GROUP` 字符串。

### 2.3 `CompanyRoster`：全部员工

`CompanyRoster.java:12-136`：

- `MANAGEMENT_GROUP = "Leadership Group"`。
- `add/all/find/findByName/byGroup/byMembership/defaultCohort/size`。
- `defaultCohort()` = `byGroup("Leadership Group")`，不做 CFO 过滤；CFO 已从模板文件删除。
- `getData/loadData` 把 `employees` 序列化成 JSON 数组；加载时用 `new Employee()` + `loadData` 回填。**没有调用方定期保存它**。

### 2.4 `Role`：从 Employee 构建的运行时

`Role.java:130-165`：

- `Role(Employee)` / `Role(uuid, Employee)`；`applyEmployee` 复制 `roleId/name/group`，从 `template` 取 `username/title/responsibilities/personality/skills/email/uid`。
- `uid` 默认 `0`；`RolePool.addRole` 发现 `<1100` 时按员工在名单中的固定位置重算（`RolePool.java:44-70`）。这是“抽调/移出后 uid 不漂移”的关键。
- **`interest_keywords` 被生成但 `Role` 没有读取**（`Role` 字段没有 interestKeywords；`RoleFactory` 写入模板，`Role.applyEmployee` 不取）。这是“命名但未使用”的一个细节，见 §11。
- `RoleState`：`IDLE/BUSY/WAIT`，没有 `PAUSED/OFF_DUTY`（`RoleState.java`）。
- `setState` 只拒绝 null，**并不校验状态迁移**（`Role.java:171-176`）；framework 文档说“状态不符抛错”，代码没有做到（半成品/文档偏差）。

### 2.5 状态与生命周期

`RolePool`（`RolePool.java:14-123`）：

- 继承 `UUIDObjectManager<Role>`；`addRole` 只做“查重 + 稳定 uid + bind + add”，**不 setup/start**；装配由 `Staffing` 或调用方显式做。
- `find/findByName/byGroup/start/stop/isManagement`。
- `isManagement` 只看 `group == Leadership Group`（`RolePool.java:116-119`）。

`Staffing`（`Staffing.java:14-88`）：

- `draftIn(roleId)`：名单找 Employee → `new Role(employee)` → `employee.membership=IN_GROUP` → `pool.addRole` → `role.setup()` → `role.start()`；有 `drafting` 并发集合防重复抽调。
- `draftOut(roleId)`：`role.stop()` → `computer.powerOff()` → `computerManager.remove(roleId)`（**remove 内部会 `destroy()`，即 `podman rm -f`**）→ `pool.removeRole` → `membership=OUT_OF_GROUP`。
  - 注释说“电脑关机、数据保留”；宿主机目录保留，但容器被销毁。**“数据保留/容器停掉”在实现上是矛盾的**，见 §11。
- `draftIn` 先置 `IN_GROUP` 再 setup/start；若 setup 失败，名单已经是 IN_GROUP、池里也可能已有未装配的 Role（没有回滚）。半成品错误路径。

`RoleFactory`（`RoleFactory.java:32-301`）：

- HR 招聘生成器：`createEmployee(requirement)`。
- 有 API Key：用**独立 LLM + 独立 Context** 让模型按固定 JSON 生成（不污染 HR 自己的上下文）；解析失败/无 Key 走本地确定性生成。
- 生成字段：`role_id/title/group/responsibilities/personality/skills/interest_keywords/system_prompt_extra`，并补 `name/username/uid/hired_for`。
- 新员工 `membership=OUT_OF_GROUP`；`uid = 1100 + roster.size() + 1`；`role_id` 去重；名字从固定 `NAME_POOL` 取。
- `post_job_posting` 工具（`PostJobPosting.java:33-105`）调 `RoleFactory`，默认只进名单；`draft_in=true` 时**直接调 `Staffing.draftIn`**——这等于 **HR 也能把人拉进组**，与文档 D15“只有 COO 能抽调”冲突（见 §7/§11）。

### 2.6 关系演化图

```
role_templates.json
        │ RoleTemplateStore.employees()
        ▼
Employee(membership=OUT) ──┐
        │ CompanyRoster    │ RoleFactory.createEmployee() (HR)
        │                  ▼
        │            Employee(OUT) ── post_job_posting(draft_in=true)
        │                  │
        └── Staffing.draftIn(roleId)
                  │ new Role(employee); membership=IN
                  ▼
            RolePool.addRole (bind + stable uid)
                  │ Role.setup(); Role.start()
                  ▼
            Role：Context/LLM/Computer/Toolkits/Prompt/Queue
                  │ Staffing.draftOut
                  ▼
            Role.stop(); computer.powerOff(); manager.remove() (destroy)
            pool.remove; membership=OUT；名单条目仍在
```

---

## 3. 公司启动与班次

`AgentSystem`（`AgentSystem.java:75-145`）构造：

1. `dataDir`（默认 `data`）、`TimeBus`、`EventBus`、`RolePool`、`ComputerManager`、`ChatStore`、`MCPManager`、`SkillManager(dataDir/skills)`、`ConfigStore`、`MailService`、`ClientChannel`、`CompanyRoster`。
2. `loadRoster()`：把 classpath 的 `role_templates.json` 复制到 `dataDir`（如果不存在），用 `RoleTemplateStore` 读 `role_templates`，全部 `Employee` 以 OUT 状态放进 roster。
3. `loadToolkitConfig()`：复制/读取 `toolkits.default.json`。
4. 接线：`eventBus.bind(this,timeBus)`；`timeBus` tick → `eventBus.tick(now)` + `onTick`；`idleChecker` = `canFastForward`；`nextStopProvider` = `eventBus.nextDue`；`rolloverHook` 仅日志；时间倍率从 system property/env 读。
5. 邮件投递监听 → `onMailDelivered` 发定向 `NEW_MAIL`。
6. 客户 talk sink → 如果目标在池中，发一条 `TALK` 事件（`Priority.HIGH`，`from=CLIENT`）。
7. **默认大组**：对 `roster.defaultCohort()` 逐个 `staffing.draftIn`；单个失败只记录 error，不影响启动。

`AgentSystem.start()`（`:236-244`）：`rolePool.start()` → `onShiftBoundary()`（首日 08:00 的 `SHIFT_START`）→ `timeBus.start()`。

班次（`TimeBus.java:1-298`）：

- 1 tick = 1 模拟秒；一天 86,400 tick；班次 `[0, 36,000)` = 08:00–18:00；`currentTime() = 08:00 + tickOfDay`。
- `currentDate() = baseDate + now/86400`；`getDay()` 从 1 开始。
- 忙时：`loop()` 每 `1000/timeScale` ms `advance(1)`。
- 空闲：`isIdle()` 为真时 `nextStop()` = min(下一个排期事件, 班次边界)；直接 `advanceTo(target)`。没有事件就跳 18:00 或次日 08:00。
- `setTimeScale` 是唯一速率开关；`setSecondsPerTick` 是兼容别名（倒数）。
- `pause/resume` 冻结/恢复；`advanceTo` 不倒退。

`AgentSystem` 闸门（`:252-330`）：

- `allRolesIdle()`：池非空且所有 Role 状态 IDLE。
- `canFastForward()` = 全员 IDLE ∧ `hasFutureWork()`。
- `hasFutureWork()` = 有排期事件 ∨ 有下班暂存事件 ∨ 任一 Role 队列非空 ∨ **当前不在上班时段**。
  - 最后一条很关键：日终全员 IDLE、没有排期时，如果不把“下一个班次边界”算作未来工作，时钟会停在当天永远走不到次日（源码注释记录了这个真实 bug）。
  - 上班时段内空闲且无排期时不快进，由 `onTick` 立即 `pause()`（等待外部输入/客户回复）；这是“合法暂停”，避免把当天剩余时间快进掉。
- `onShiftBoundary()`：
  - 上班：直调每个 Role `onShiftStart()`，广播 `SHIFT_START`（`HIGH`），`releaseHeld()`。
  - 下班：直调每个 Role `onShiftEnd()`，广播 `SHIFT_END`（`EMERGENCY`）。`SHIFT_END` 最高优先级，是为了在模型正在跑工具循环时插进去提醒收工。
- `shiftEvent()` 的 content 带当前日期/时刻；`SHIFT_START` 的正文会变成每个角色的“开工”任务。
- `Main` 额外排一个 09:00 给 CEO 的 kickoff：`talk_to_client` 向客户要需求。

**Episode：refactor3 没有这个模型。** `grep -ri episode src/main/java src/test/java` 无结果；episode 是后来 DSH 版加入的概念。原版的一天由 `TimeBus` + `Context.day` 表达，没有“项目/任务批次”对象。

---

## 4. 角色与提示词供给（关键）

> 这一节是 employee mode 的参考核心。结论先说：**原版是“入职即全量装配”，没有一个“空白员工 + AgentSoftware 后续管理 tools/prompts”的层。** 它提供了可借鉴的装配顺序、模板字段、条件工具规则和动态加工具能力，但没有可变提示词/可变工具集的正式协议。

### 4.1 装配入口

`Staffing.draftIn`（`Staffing.java:29-55`）：

```
new Role(employee)
  → employee.membership=IN_GROUP
  → pool.addRole(role)      // bind system, stable uid
  → role.setup()            // 建 Context/LLM/Computer/Toolkits/Prompt
  → role.start()            // 虚拟线程 worker
```

`Role.setup()`（`Role.java:303-339`）是唯一的“能力装配”函数：

1. `context = new Context()`。
2. `context.setMemory(SemanticMemory.fromConfig(system.getConfigStore()))`：按 `embedding.*` 配置决定是否启用语义记忆；启用时每条消息入上下文算向量，超阈值淘汰。
3. `llm = new OpenAICompatLLM(null, null, system.getConfigStore())`：**所有角色共用同一套全局 LLM 配置**（env > config > 默认）；模板/角色没有 model 字段。
4. `llm.setContext(context)`；`llm.setSystemPrompt(buildSystemPrompt())`。
5. `computer = system.getComputerManager().create(computerKind(), this)`；`computer.powerOn()`。`computerKind()` 取模板 `computer_kind`，否则 env `AGENTSOFTWARE_COMPUTER_KIND`，否则 **`podman`**（`Role.java:1158-1168`）。
6. `toolkits.addAll(Toolkits.defaults(this, system.getToolkitConfig(), system.getMailService(), system.getMcpManager(), system.getSkillManager()))`。
7. `llm.setTools(getTools())`：把工具 schema 交给 LLM；不设置则请求不带 `tools`。
8. `setupDone = true`；重复 `setup()` 抛 `IllegalStateException`（`Role.java:304-309`）。

### 4.2 模板字段 → 人设

`Role.applyEmployee`（`:145-165`）只读取：

| 模板字段 | Role 字段 | 用途 |
|---|---|---|
| `name` | `name` | 提示词第一行 |
| `username` | `username` | 容器内用户、云盘目录、邮箱兜底 |
| `title` | `title` | 提示词岗位 |
| `responsibilities` | `responsibilities` | 提示词职责 |
| `personality` | `personality` | 提示词性格 |
| `skills` | `skills` | 提示词技能列表 |
| `email` | `email` | 邮箱 |
| `uid` | `uid` | 容器内 uid（缺失时 RolePool 重算） |
| **`system_prompt_extra`** | 不存字段，`buildSystemPrompt()` 直接读 `employee.templateString(...)` | **每个岗位的专属工作流** |
| `computer_kind` | `computerKind()` | 电脑类型 |
| `interest_keywords` | **未读取** | RoleFactory 生成，但提示词/挑选逻辑不用 |

数据事实：54 个模板，**52 个带 `system_prompt_extra`**；管理组的完整工作流（CEO 找谁、COO 怎么拆、HR 怎么招）都在这 52 段里。`SystemPromptTest` 专门回归这一点（`src/test/java/.../SystemPromptTest.java:52-83`）。

### 4.3 默认工具集：配置 + 硬编码条件

`Toolkits.defaults`（`Toolkits.java:42-80`）：

1. 如果 `ToolkitConfig.defaultsFor(roleId, group)` 有值就用它；否则用 `DEFAULT_NAMES`：
   `time, task, note, todo, memory, pc, mcp_manager, skill, email`。
2. `ToolkitConfig` 覆盖顺序（`ToolkitConfig.java:30-49`）：
   `default_toolkits` → `by_group[group]` → `by_role[roleId]`；后两者是**整体替换**，不是追加。
3. 按名字 switch 实例化工具包：
   - `time` → `Time`；`task`/`task_view` → `Task`；`note` → `Note`；`todo` → `Todo`；`talk` → `Talk`（**默认不在清单里**）；`memory` → `Memory`；`pc` → `Pc`；`mcp_manager` → `McpManager`；`skill`/`skill_manager` → `Skill`；`email` → `Email`；`client` → `Client`；`staffing` → `StaffingToolkit`；`hr` → `Hr`；未知名字忽略。
4. 条件追加（不看配置）：
   - `group == "Leadership Group"` 且没有 Client → 加 `Client`（`talk_to_client`）。
   - `roleId == "COO"` 且没有 Staffing → 加 `StaffingToolkit`（`draft_in/draft_out/list_employees/list_active`）。
   - `roleId == "HR"` 且没有 Hr → 加 `Hr`（`post_job_posting/list_candidates`）。

**注意**：`DEFAULT_NAMES` 不包含 `talk`；`Talk` 只有在配置里显式写 `"talk"` 时才存在（`Toolkits.java:52-54`；README 旧文说“talk 自动注册”，不准确）。`Client` 是给**整个管理组**，不只是 CEO。

### 4.4 系统提示词的具体拼装

`Role.buildSystemPrompt()`（`:1178-1269`）按顺序拼：

1. `You are <name>, your title is <title>, working as the <roleId> role.`
2. `Responsibilities: ...`（有句号规整）。
3. `Personality: ...`。
4. `Skills: a, b, c.`
5. **时钟行**：`Today is <date> (day N), company shift 08:00–18:00 (1 tick = 1 simulated second, tick 0 of the shift = 08:00). Current simulated time: ...`（`clockLine()`，`:1279-1291`）。
6. 空闲纪律：没任务就休息、不要乱发消息、干完向派活人汇报。
7. 约定时间沟通：不要早、不要晚。
8. 云盘：`/mnt/drive` 共享；`Public` 公共可写；`/mnt/drive/<username>` 私有；别人目录只读；文件操作直接用电脑命令；共享可写 Public 或 talk 附件路径。
9. Git 规范：每项目一个仓库；个人电脑上 git；完成 feature 先 pull/commit/push/MR；主分支可用；协作先讨论分工。
10. 公司邮件：每个员工有邮箱，`send_email`/`read_mail`。
11. 笔记 + 排期任务：笔记是跨天记忆（`write_note/read_note/edit_note/delete_note/list_notes`）；任务用 `create_task/list_tasks/update_task/delete_task/my_tasks`，`in_minutes` 或 `day+tick`；不要用 take_rest 空转等时间。
12. 如果语义记忆启用：`search_memory` 的说明。
13. 组规则：`You belong to <group>, email <address>`；`talk` 只能同组；跨组必须邮件。
14. `employee.templateString("system_prompt_extra")`（岗位专属工作流）。
15. 如果是 COO：`[Staffing]` 段（`cooStaffingRules()`，`:1271-1277`）：名单里的人是 OUT_OF_GROUP、假死、没有 Role/电脑/工具、不收邮件/talk，**只有 COO 有 draft_in**；把调度交给 CTO/HR 会导致没人进组。
16. 结尾：`Work only through the provided tools and report results concisely.`

**提示词只在 `setup()` 时生成一次**；没有 `setSystemPrompt` 的运行时更新入口（`LLM.setSystemPrompt` 存在，但 Role 没有公开重build方法）。`addToolkit/addTool` 会 `refreshLlmTools()` 更新工具声明，但**不会重写提示词**。这是 employee mode 要补的“可变供给”缺口。

### 4.5 工具如何交给模型

- `OpenAICompatLLM.setTools(List<Tool>)`（framework 报备项；`LLM` 有 `setTools`/`toolList`）。
- `request()`（`OpenAICompatLLM.java:91-151`）构造 `body.tools = toolSpecs()`；`toolSpecs()` 用 `tool.getToolName()/getDescription()/getInputSchema()`。
- `Tool.getInputSchema()`（`Tool.java:21-50`）：把扁平 `Map<String,描述>` 转成 OpenAI `{type:object, properties}`；值如果是 Map 就原样作为 property（支持 integer/boolean/enum）。
- `Role.invokeTool(name,args)`（`Role.java:525-542`）：遍历 toolkits 找同名，执行 `handler`，把异常/失败包成 `ToolResult(ok,text)`；失败文本回喂模型。
- 工具循环在 `Role.runTask`（`:901-997`），不在 LLM：
  - 最多 20 轮（`MAX_TOOL_ROUNDS`），连续 3 轮工具失败放弃（`MAX_FAILING_ROUNDS`）；
  - 每轮 `llm.request()`；有 tool_calls 时**先**把带 tool_calls 的 assistant 消息写回 Context（否则部分网关 400），再逐个执行/回填 tool result；
  - `take_rest` 会结束当前任务；
  - 每轮工具结果后面可附“队列里待处理事件”（`pendingEventNotice`），高优先级事件会被消费掉，不再单独排队；
  - 任务结束写 `Task` 状态/结果/token，记 journal/activity，回写派活人的 TaskBoard。

### 4.6 动态加工具（唯一的“运行中供给”）

- `Role.addToolkit(Toolkit)` / `addTool(Tool)`（`:489-514`）：加入后 `refreshLlmTools()`，下一次请求工具列表变化。
- `SkillManager.addSkill(role, name)`（`SkillManager.java:111-125`）：把技能包装成一个 `Tool`（工具名 `skill_<name>`），`role.addTool(...)`；**只增不减**，`removeSkill` 只从 `roleSkills` 集合移除，**不把已加的工具从 Role 上摘掉**（`SkillManager.java:127-136`）。
- MCP 也有 `MCPManager.addTool(role,tool)`，但实际 MCP 工具没有进入 Role 工具列表（见 §6/§11）。

### 4.7 HR 生成员工（不是“空白员工”）

`RoleFactory.createEmployee`（`:78-87`）：

- 有 Key：LLM 输出 `role_id/title/group/responsibilities/personality/skills/interest_keywords/system_prompt_extra`；独立 Context，不影响 HR 对话。
- 无 Key/失败：本地生成（技能从需求文本抽 token；岗位标题截断需求；组从现有组名推断）。
- `register()` 写模板字段、`uid=1100+size+1`、`membership=OUT`，进 `CompanyRoster`。
- `post_job_posting` 默认只进名单；`draft_in=true` 立刻 `draftIn`（HR 也能拉人，见 §7）。
- 生成的是“完整档案”，**不是空白员工**；没有“先建一个没有工具/提示词的人，再由 AgentSoftware 后续注入”的路径。

### 4.8 对 employee mode 的直接含义（设计输入，不是实现）

原版可复用的模式：

1. **数据与运行时分离**：`Employee`（纯数据）→ `Role`（运行时）。employee mode 可以保留“员工档案”与“运行时能力”分离。
2. **明确的装配顺序**：Context → Memory → LLM → System Prompt → Computer → Toolkits → `setTools`。新层应把“工具/提示词供给”插在 Toolkits/Prompt 之前，并允许为空。
3. **模板 + 配置 + 条件规则**三层来源：模板默认、`by_group/by_role` 覆盖、运行时条件追加（管理组/COO/HR）。employee mode 需要把“条件追加”从硬编码 switch 改成可注册的 provider。
4. **工具是普通对象**：`Tool`/`Toolkit` 与 LLM 解耦；可以按员工动态组装。这是好消息。
5. **提示词是拼装函数**：`buildSystemPrompt` 的段落化结构可以保留，但必须提供“由 AgentSoftware 生成/更新”的入口。
6. **动态 add 已有**：`addToolkit/addTool` 已能让运行时工具变化；缺的是 **remove/update**、**持久化**、**per-role 权限/审计**。

原版没有的：

- 没有空白员工；没有 `provision(employeeId, {tools,prompt})` 协议；
- 没有 per-role model（全局 LLM 配置）；
- 没有提示词版本/审计/热更新；
- 没有工具 ACL（只有 toolkit composition）；
- 没有工具/提示词的持久化（Role 的 `getData` 只有 6 个字段，见 §10）；
- 没有“工具提供方注册表”；`Toolkits.defaults` 是硬编码 switch，新增工具包要改这个文件。

---

## 5. 工具清单与权限模型

### 5.1 47 个工具（按工具包）

| 工具包 | 工具 | 条件 |
|---|---|---|
| `time` | `get_time`, `take_rest` | 默认 |
| `task` | `my_tasks`, `create_task`, `list_tasks`, `update_task`, `delete_task`, `task_group_list`, `task_group_switch` | 默认 |
| `note` | `write_note`, `read_note`, `edit_note`, `delete_note`, `list_notes` | 默认 |
| `todo` | `todo_add`, `todo_list`, `todo_update`, `todo_delete` | 默认 |
| `memory` | `search_memory` | 默认（无 embedding 时提示未启用） |
| `pc` | `run_command`, `computer_status`, `reboot`, `lan_devices` | 默认 |
| `mcp` | `mcp_search`, `mcp_list`, `mcp_add`, `mcp_remove`, `mcp_my_tools` | 默认 |
| `skill` | `skill_search`, `skill_list`, `skill_add`, `skill_remove`, `skill_my_skills` | 默认 |
| `email` | `send_email`, `read_mail`, `open_mail`, `mail_address_book` | 默认 |
| `client` | `talk_to_client` | 管理组自动加 |
| `talk` | `talk`, `list_roles` | **默认不加**；配置写 `"talk"` 才启用 |
| `staffing` | `draft_in`, `draft_out`, `list_employees`, `list_active` | COO 自动加 |
| `hr` | `post_job_posting`, `list_candidates` | HR 自动加 |

工具名来自各 `getToolName()`（47 个，已去重核对；`Toolkits` 只列出 13 个工具包）。

### 5.2 权限不是统一 ACL，是“给不给这个 Toolkit”

- 原版没有 tool-level policy/allowlist；**工具是否可见由 `Toolkits.defaults` 的装配决定**。
- `talk_to_client`：只有 `Client` 工具包；`Toolkits` 对 `Leadership Group` 自动加，因此整个管理组都能找客户（不是只有 CEO）。
- `draft_in/draft_out/list_employees/list_active`：只有 `StaffingToolkit`；`Toolkits` 只对 `COO` 自动加。但 `DraftIn.handler` **不校验调用者角色**；如果别处把 StaffingToolkit 加给别人，仍可执行。
- `post_job_posting`：只有 `Hr` 工具包；`Toolkits` 只对 `HR` 自动加。但 `draft_in=true` 让 HR 也能抽调，绕过“只有 COO”的规则（`PostJobPosting.java:77-86`；`HiringTest.draftInHiresIntoTheCohortImmediately` 明确测试了这一点）。
- `run_command`：无命令白名单/黑名单；在 Podman 容器内以角色用户执行，而该用户在 `PodmanComputer.setupUserAndDrive` 中被加入 `sudo` 组并写 `NOPASSWD:ALL`（`PodmanComputer.java:155-180`）。这是“隔离”设计里最危险的一处：角色有免密 sudo。
- `send_email`：可以发给大组、名单里的假死员工、任何带 `@` 的地址、`client`。发给假死员工会写进虚拟邮箱，但没有 Role 被唤醒。
- `create_task`：目标必须是池内角色；同组可派，跨组只有管理组（`TaskSupport.resolveTarget`，`:220-244`）。
- `update_task/delete_task`：创建者、被指派者、管理组可改/删（`TaskSupport.requireManageable`，`:180-200`）。
- `skill_add`：任何有 skill 工具的角色都可以给自己加工具；`role.addTool` 立即生效。
- `mcp_add`：任何有 mcp 工具的角色都可以给自己的电脑装 MCP 工具（bookkeeping；实际未启动，见 §6）。

---

## 6. 电脑、MCP、技能

### 6.1 电脑

`Computer` 抽象（`Computer.java`）：

- 命令：`runCommand/readFile/writeFile/listDir/deleteFile`。
- 生命周期：`powerOn/powerOff/reboot/destroy`。
- MCP：`installMcpTool/uninstallMcpTool/startMcpServers/stopMcpServers/getMcpTools/runMcpTool`。
- 路径：宿主机 `./data/computers/<role>` 挂到容器 `/home/<username>`；共享云盘 `./data/drive` 挂到 `/mnt/drive`。
- **注意**：`hostDir()/driveRoot()` 使用环境变量 `AGENTSOFTWARE_DATA_DIR`，不是 `AgentSystem.dataDir`（`Computer.java:180-205`）。所以 `new AgentSystem(customDataDir)` 并不会隔离电脑目录；与 `docs/agent-system-multi-instance.md` 的“dataDir 隔离”目标冲突。

`PodmanComputer`（`PodmanComputer.java`）：

- 容器名 `agentsoftware-<role_id>`；启动时 `podman run -d`，挂个人目录 + 共享云盘。
- 每次上电幂等建用户：`useradd -u <uid> -G sudo`、写 `/etc/sudoers.d/<user>`（`NOPASSWD:ALL`）、建主目录并 chown（`:155-180`）。
- 云盘：`/mnt/drive/Public` 777；`/mnt/drive/<username>` 755 归本人；CEO 额外 chown Public。
- `runCommand` 用 `podman exec --user <username> ... bash -lc`；不再以 root 跑。
- 老容器挂载不对时 `podman inspect` 判定并重建。
- `destroy()` = `podman rm -f`；`draftOut` 调用它（数据目录保留，容器没了）。

`LocalComputer`（`LocalComputer.java`）：

- 直接在宿主机目录执行 `bash -lc`；把 `/mnt/drive` 路径替换成宿主机 `data/drive`；命令超时/输出截断；`powerOn` 只建目录。
- 没有用户隔离；`run_command` 以启动进程的用户执行。

`ComputerManager`（`ComputerManager.java`）：

- `create(kind, role)`：`local` → Local；`ssh` → **Local（注释“SSH 实现后补”）**；其它 → Podman。
- `remove` 先 `destroy` 再出注册表；`listLanDevices`、`hasNetwork/createNetwork/hasBaseImage/buildBaseImage`（podman）。

### 6.2 MCP：严重的半成品

`MCPManager`（`mcp/MCPManager.java`）：

- `mcp_group_rules.json` 定义 groups/servers；`search/catalog/installGroupDefaults/addTool/removeTool/listRoleTools`。
- 每个 `AgentSystem` 一个实例；`roleTools` 是内存 `Map<roleId, Set<tool>>`。
- `addTool`：记录 + 如果角色有电脑，`computer.installMcpTool(group, tool)`；`installMcpTool` 只 `ensureServer`（new `MCPServer`），**不 `connect()`**。
- `Computer.startMcpServers()` 存在，但**全仓库没有调用点**（`grep startMcpServers` 只看到定义）。`Computer.getMcpTools()` 依赖 `mcpServer.listTools()`；server 未连接 → `mcp_list` 里看不到工具。
- MCP 工具也**没有加入 Role 的 toolkits**；因此模型无法直接调用 MCP 工具。
- 结论：MCP 管理面（search/list/add/remove/my_tools）是实现的，**MCP 工具的实际执行链是断的**。这是“设计写了、代码半成品”的典型。

### 6.3 技能

`SkillManager`（`skill/SkillManager.java`）：

- 技能目录 `<dataDir>/skills/<skill>/SKILL.md`（AgentSystem 构造时传 `dataDir/skills`）。
- `list/search/add/remove/my_skills`；`addSkill` 把技能包装成 `Tool`（`skill_<name>`），`role.addTool`。
- `removeSkill` 只移除 `roleSkills` 记录，**不把已加的工具从 Role 移除**（注释明确说“already-added tools are not removed at runtime”）。
- `roleSkills` 是内存 Map，不持久化；重启后“我有哪些技能”丢失，但 Role 工具也不再存在（因为 Role 重建）。

---

## 7. talk / mail / 组规则

### 7.1 talk

`Role.canTalkTo`（`Role.java:561-578`）：

- 目标不能 null/自己；
- 目标必须在 `RolePool`（大组）；
- 管理组（`Leadership Group`）豁免部门限制；
- 非管理组必须 `group` 相同。

`Role.talkTo`（`:580-613`）：

- 目标不在池 → 失败文本；不能 talk → 失败并提示“跨部门仅管理组”。
- 对方正在 `WAIT` 且等的就是自己 → **直接 `deliverReply` 交接**，不走队列；否则 `EventBus.post(TALK)`。
- 记录 ChatStore（kind=talk）；journal；返回 queue depth。
- `TalkTo` 工具（`TalkTo.java`）：`wait=true` 时再调 `waitForReply`（默认 300s）；下班发消息会附 off-duty 提醒。
- `ListRoles`（`ListRoles.java`）：只列池内成员，并标 `[talkable]`/`[not talkable: different department]`。

### 7.2 邮件

`MailService` 抽象（`MailService.java`）：

- `getAddress(roleId)`：`<roleId>@<domain>`（小写）；`getClientAddress()`；`send/inbox/unreadCount/read`；`setDeliveryListener`。
- `create()` 永远返回 `VirtualMailService`；SMTP 注释“后续接入”。

`VirtualMailService`（`VirtualMailService.java`）：

- **纯内存** `Map<address, List<MailMessage>>`；`dataDir` 字段存了但没用；重启全丢。
- `send` 对 to/cc 去重（同一地址只投一次）；每投一次 `notifyDelivered`。
- `read` 标记 `read=true`；`unreadCount`。
- `stats` 诊断。

投递通知（`AgentSystem.onMailDelivered`，`:356-420`）：

- 跳过发件人自己；
- 找收件地址对应的 Role（只在池内）；客户地址 → 记一条 ChatStore（UI 可见）；
- 同 `(messageId, recipient)` 只通知一次；
- 发定向 `NEW_MAIL`，`Priority.NORMAL`，payload 带 message_id/subject；content 提示“call open_mail，已读则无需动作”。
- `Role.dispatch` 处理 NEW_MAIL 前先查该邮件是否已读；已读直接跳过，不烧 LLM（`Role.java:841-898`）。

邮件工具：

- `SendEmail`：支持 role_id、显示名、姓名片段、完整邮箱、`client`；解析不到**返回错误**，不伪造地址；下班附 off-duty 提醒。
- `ReadMail`：支持 `unread_only`、limit；`OpenMail` 按 id 读并标记已读；`MailAddressBook` 只列池内同事 + 客户。
- 收件人解析 `addressOf`：先池内，再 roster（假死员工也能收，但不会被唤醒）。

组规则：

- `talk` 同组；跨组邮件；管理组豁免 talk 部门限制；任务指派同规则（`TaskSupport.resolveTarget`）。
- 客户寻址**豁免**部门限制，且只能找池内成员（`ChatWebServer.inCohort`）。

### 7.3 客户

`Client`（`Client.java`）：`clientId/name/email`，不是员工，无 Context/LLM。

`ClientChannel`（`ClientChannel.java`）：

- 全局一条会话（F7）：`currentRoleId` + `awaiting`。
- `talk(roleId,message,wait)`：客户发起。
  - 如果当前有别的角色且 `awaiting` → 拒绝（不能中途换人）；
  - 否则可切换目标（结束上一段）；
  - 如果目标正在等客户 → 直接 `reply`（交接），不再排事件；
  - 否则记录 ChatStore + `talkSink` → AgentSystem 发 `TALK`（HIGH）给目标；
  - `wait=true` 时 `awaitReply` 阻塞（默认 300s）。
- `receiveFrom(roleId,message)`：角色发起；通道被别的角色占用则拒绝；然后 `awaitReply`。
- `reply(text)`：客户回复，唤醒等待方；`release()` 清空；`cancelWait` 由下班/停机调用。
- `awaitReply`：5 分钟超时；下班 `cancelWait` 立即返回；`release` 结束会话。
- **`Role.talkToClient(message, wait)` 的 `wait` 参数没有被使用**：它总是 `channel.receiveFrom`（`:615-626`），而 `receiveFrom` 总是等待。`TalkToClient` 的 `wait=false` 实际不生效——半成品/接口偏差。

### 7.4 Web UI 客户流程（target picker / talk-mail / end chat）

`index.html` 控件（`:38-66`）：

- `talkBanner` + `talkBannerText`；
- `clientTarget` 下拉：谁被客户寻址；
- `clientMode`：Talk / Email；
- `clientEndBtn`：End chat；
- `replyInput` + `sendBtn`。

`app.js`：

- `state.members` 从 `/api/state` 的 groups 扁平化（只含池内成员）。
- `renderClientTargets`（`:128-157`）：默认选项 `(reply to whoever is talking to me)`；按组 optgroup 列出所有池内成员。
- `canInput`（`:121-125`）：**有 target 时永远可输入**（客户可以主动找任意成员）；没有 target 时只有 `clientTalk.active` 才可输入（回复当前对话）。
- `sendReply`（`:684-716`）：
  - target + mode=mail → `POST /api/client_mail {to,text}`；
  - target + mode=talk → `POST /api/talk?role=ID {text}`；
  - 无 target → `POST /api/reply {text}`（回复等待中的角色）。
- `endClientChat` → `POST /api/client_end`。
- `pollState`（`:583-651`）：更新 `clientTalk.active/waiting/holderName`；池子变化时重建 target picker；如果客户对话激活且当前不是 Leadership Group，自动切到 Leadership Group。
- `applyInputState`（`:539-580`）：根据 active/target 启停输入；banner 提示“谁在和你说话/等你回复/你有打开的会话”。
- 消息渲染：`talk`/`client` 气泡；`reason` 思维链；`note` narration；`tool` 卡片（args/result）；`answer` 最终输出；`All Activity` 全局流；每组频道。

`ChatWebServer` 路由（`:28-141`）：

| 路由 | 行为 |
|---|---|
| `GET /api/state` | 时钟/暂停/clientTalk/groups（只含池内成员） |
| `GET /api/messages?since=N` | `ChatStore` 增量 |
| `POST /api/reply` | 记客户回复 + `ClientChannel.reply` + `system.resume()` |
| `POST /api/talk?role=ID` | 校验池内 → `ClientChannel.talk(role,text,false)` + resume |
| `POST /api/client_mail` | 校验池内 → `mail.send(clientAddress,...)` + ChatStore + resume |
| `POST /api/client_end` | `ClientChannel.release()` |
| `POST /api/pause` `/api/resume` | 时钟暂停/恢复 |
| `GET /api/roles` | 额外只读池 |

UI 与 README 的偏差：README 说输入框只在“Leadership Group selected 且有人等回复”时启用；当前 `app.js` 允许客户选任意池内成员主动发起（这是需求 B/F7 的实现），不再限制 Leadership。

### 7.5 Input 通道：名字在、链路死

- `Input` 只 `read(target)`；`StdInput` 从 stdin 读一行；`WebInput` 按 target 的阻塞队列，有 `submit(target,text)`。
- `AgentSystem` 保存 `input` 并提供 `getInput()`，但**全仓库没有调用 `getInput()`/`WebInput.submit()`**；客户回复走 `ClientChannel` + HTTP，不走 `Input`。
- 所以 `WebInput` 是“已实现但未接线”的通道；README 的“客户回复由 Input 决定”对当前代码不成立。半成品。

---

## 8. 事件总线与“过滤”

### 8.1 事件类型与优先级

`EventType`：`SHIFT_START, SHIFT_END, TASK, TALK, NEW_MAIL, REST, TICK, CUSTOM`；`isControl()` 只对 `SHIFT_START/SHIFT_END` 为真（下班也放行）。

`Priority`：`LOW=1, NORMAL=3, HIGH=6, EMERGENCY=10`；`Role` 队列按 `-priority` + 入队序号 FIFO。

### 8.2 EventBus

`EventBus.java`：

- 排期 `TreeMap<Long, List<Event>>`；`schedule/cancel/scheduled/nextDue`；`tick(now)` 取出所有 `firstKey<=now` 的批次。
- `post(e)`：如果 `timeBus` 不在上班时段且 `!e.type.isControl()` → `hold(e)`；否则 `deliver(e)`。
- `deliver`：`resolveTargets`（broadcast → 全池；定向 → 池内该 id，否则空）→ 每个 Role `enqueue`。
- `held` 是内存 `ArrayList`；`releaseHeld()` 在 `SHIFT_START` 时投递；`heldEvents()` 用于判断 future work。
- `snapshot/restore` 只存/恢复排期事件（不含 held），且**没有调用方**；`DataRegistry` 恢复 `Task` 类型。
- **没有三层过滤**：没有状态掩码、关键词显著性、唤醒判定。事件只有“target 命中 + 下班 hold + 角色队列优先级”。这与 README 的“0-token 3-layer filter”相反（README 是 master 旧架构）。

### 8.3 Role 的事件处理

`Role.dispatch`（`:841-888`）：

- `SHIFT_START`：`onShiftStart()` + 把广播内容变成一条任务（“开工”），**真的跑一轮**（查邮件、继续昨天）。
- `SHIFT_END`：`onShiftEnd()` + 给每个角色一条“收工”任务（整理/排明天/写总结/take_rest），`closeDayAfterTask=true`；任务结束 `finishDay()` 才 `forgetAll/endDay`。
- `Task`：`runTask`。
- `TALK`：转成任务 `[talk] ...`。
- `NEW_MAIL`：先查已读，已读跳过；否则转任务 `[mail] ...`。

`Role` 队列：

- `ReentrantLock + Condition`；`PriorityQueue<Slot(seq,event)>`；`pollEvent(timeout)` 带超时，便于 stop 响应。
- `WAIT` 状态时 worker 每 200ms sleep，避免“队列有任务但等待中”的忙等；`waitForReply` 阻塞在 `waitLock` 上，`deliverReply` 直接交接。

`pendingEventNotice`（`:998-1100`）：

- 工具调用结果后附上队列里 `priority>=NORMAL` 的事件；每个事件只附一次；附上后从队列摘掉（消费），避免同一事件既进 prompt 又单独成任务。
- `SHIFT_END` 被消费时执行 `onShiftEnd` + `closeDayAfterTask`；`noticeGuidance` 给模型“先收尾/优先处理 EMERGENCY/顺手处理”的指令。

---

## 9. 时钟、任务生命周期、Episode

### 9.1 时钟（已详述 §3）

关键常量：`TICKS_PER_DAY=86400`、`SHIFT_END_TICK=36000`、`SHIFT_START_SECONDS=8*3600`；`timeScale`；`pause`。

### 9.2 任务生命周期

`Task extends Event`（`Task.java`）：

- 状态 `pending/running/done/failed`；`result`/`tokensConsumed`；`markRunning/markDone/markFailed/isFinished`。
- `type()` 返回 `"task"`；`DataRegistry` 用 `"task"` 恢复；`EventBus` 静态块触发注册。
- 不是所有事件都是 Task：`SHIFT_*`/`TALK`/`NEW_MAIL` 是通知，worker 分流。

`Role.runTask`（`:901-997`）：

- 状态 WAIT 时退回队列；否则 BUSY；`task.markRunning`；清 `announcedEventIds`。
- 追加 user message；最多 20 轮工具；记录 reasoning/note/tool/answer；失败最多 3 轮；`take_rest` 提前结束；最终 `markDone` 或 `markFailed`；`rememberTask`（最近 100 条）+ 回写 TaskBoard；`setState(IDLE)`；如果 `closeDayAfterTask` → `finishDay`。
- `TaskBoard` 按派活人存、按组存放；完成状态实时写回（`Role.recordOnTaskBoard`）。
- 没有 stale/超时降级、没有重试队列、没有任务迁移；失败就 failed。

任务工具（`task/*`）：

- `create_task`：`in_minutes` 或 `day+tick`；目标默认自己；同组/管理组跨组；排到 `EventBus`，同时在 `TaskBoard` 登记。
- `update_task`：只能改未到点任务；改 `targetTime` 时先 `cancel` 再 `schedule`（TreeMap key 必须换）；同步看板。
- `delete_task`：只能取消未到点；`EventBus.cancel` + 看板 remove。
- `list_tasks`：看板（我派出去的活）；`my_tasks`：队列 + 最近历史。
- `task_group_switch/list`：看板基线组；组不存在则创建。

### 9.3 Episode

**没有。** 没有 `Episode` 类、没有 episode 字段、没有“开新项目/归档任务”的工具；`Context.day` 只是天。任务 2 里“clock / episode / task lifecycle”中的 episode 是从 DSH 版带过来的概念，不是 refactor3 原版。

---

## 10. 持久化布局

### 10.1 配置

- `ConfigStore`：XDG/`AGENTSOFTWARE_CONFIG_DIR` → `<dataDir>/config.json` 兼容；JSON 对象，点路径读写；`Json.writeFile`（应为原子写）。
- `PathManager`：Windows/macOS/Linux XDG；`AGENTSOFTWARE_*_DIR` 覆盖。
- `JsonStore`：多文件优先级合并，后读覆盖；`get` 只认对象，`list` 认数组（修复过 `default_toolkits` 读不到的问题）；`section` 读 `role_templates`。

### 10.2 运行数据

| 数据 | 位置 | 持久化 |
|---|---|---|
| 角色模板 | `data/role_templates.json`（首次从 classpath 复制） | 是 |
| 默认工具配置 | `data/toolkits.default.json` | 是 |
| 员工名单 | `CompanyRoster` 内存；`getData/loadData` 可序列化 | **没有保存 orchestrator** |
| 角色状态/Context | `Role.getData` 只有 uuid/role_id/name/group/email/state | **严重不完整**；Context/队列/工具不存 |
| 笔记 | `Role.noteStore()` = `<dataDir>/notes` → `<base>/<role>/notes/<title>.md` | 是；注意实际是 `data/notes/<role>/notes/`（`NoteStore.java:45-52`），比提示词的 `data/notes/<role>` 多一层 `notes` |
| 待办 | `<dataDir>/todos/<role>.json` | 是；每次改动落盘；兼容旧分组格式拍平 |
| 任务看板 | `<dataDir>/task_groups/<role>.json` | 是；按组；完成状态回写 |
| 电脑 | `AGENTSOFTWARE_DATA_DIR`（默认 `data`）下 `computers/<role>`、`drive` | 宿主目录保留；容器生命周期由 Podman |
| 技能库 | `<dataDir>/skills` | 是（SKILL.md） |
| 邮件 | 内存 `VirtualMailService.boxes` | **否**；`dataDir` 未使用 |
| 聊天/活动 | 内存 `ChatStore.messages` | **否** |
| 客户会话 | 内存 `ClientChannel` | **否** |
| 下班暂存事件 | 内存 `EventBus.held` | **否** |
| 排期事件 | `EventBus.schedule` 内存；`snapshot/restore` 有 API | **没有调用方**；进程退出即丢 |
| 期刊 journal | `Role.journal` 内存 `List`（上限 2000） | **否**；README 说的 `data/journals` 不存在 |
| 统一状态 `state.json` | — | **不存在**（`StateStore` 没有类） |

### 10.3 `Data`/`DataRegistry`

- `Data`：`getData()/loadData(Map<String,String>)`；嵌套结构自己 JSON 字符串化。
- `DataRegistry`：`type -> Supplier`，用于多态恢复；`Event`、`Task`、`UserMessage/AssistantMessage/ToolMessage` 注册。
- `Context.loadData` 用 `DataRegistry` 恢复三种消息；`EventBus.restore` 用 `DataRegistry` 恢复 Event/Task。
- `Role.loadData` 只恢复 6 个字段；**不恢复 Context、队列、工具、电脑绑定**。`CompanyRoster.loadData` 恢复员工；但谁调用它？没有 orchestrator。
- 所以“持久化设计”是**接口层有了，系统层没接线**。

### 10.4 多实例隔离

`docs/agent-system-multi-instance.md` 的设计：

- `AgentSystem` 自包含 `computerManager/mailService/mcpManager/skillManager/chatStore/dataDir`；每个系统独立。
- `AgentSystemTest.twoSystemsAreIsolated` 覆盖角色/时钟/邮箱/锁/数据目录。
- 但：
  - `Computer.hostDir/driveRoot` 用环境变量 `AGENTSOFTWARE_DATA_DIR`，不是 `dataDir`；两个系统相同 env 时电脑目录仍共享。
  - Podman 容器名 `agentsoftware-<role_id>` 不含实例前缀；同机两个系统同 role_id 冲突。
  - `ConfigStore` 默认 XDG 全局；LLM 配置共享。
  - `RoleTemplateStore` 每次 `AgentSystem` 读同一模板文件（只读，问题较小）。
- 结论：**多实例是“部分实现”**，不是完全隔离。

---

## 11. 半成品、桩、只有名字的东西

### 11.1 已实现（源码有主体）

- 员工名单/大组/抽调：`CompanyRoster/Employee/RolePool/Staffing`。
- 角色运行时：`Role`（1329 行，队列/worker/状态/工具循环/talk/等待/日志）。
- 事件/时钟：`Event/EventBus/TimeBus/Task`。
- 提示词：`buildSystemPrompt` 完整；`SystemPromptTest` 覆盖。
- 工具：13 个工具包/47 个工具的主体。
- 电脑：Local/Podman；共享云盘/uid/用户/sudo。
- 客户通道：`ClientChannel` + Web target picker/talk/mail/end。
- 笔记/待办/任务看板：真实文件持久化。
- 虚拟邮件、技能库、MCP 管理面。
- 语义记忆/embedding（可关闭）。
- 32 个测试类/133 个 `@Test`（源码存在；未运行）。

### 11.2 设计在、代码半成品/断链

| 项 | 证据 | 现状 |
|---|---|---|
| SMTP 邮件 | `MailService.java:9-23`；`MailConfig` 有 smtp 字段 | 只有 `VirtualMailService`；`MailService.create` 永远返回虚拟；SMTP 类不存在 |
| SSH 电脑 | `ComputerManager.java:31` | `"ssh"` 静默退回 `LocalComputer`；`SSHComputer` 不存在 |
| StateStore/存档 | 无类；`Role.getData` 极简；`EventBus.snapshot` 无调用方 | 不能保存/恢复整家公司；README 的 `state.json` 不存在 |
| 邮件持久化 | `VirtualMailService` 内存；`dataDir` 未用 | 重启丢邮件 |
| Chat/Client 持久化 | `ChatStore`/`ClientChannel` 内存 | 重启丢对话 |
| MCP 执行链 | `startMcpServers()` 无调用；`getMcpTools` 空；MCP 工具未进 Role | 只能管理/安装记录，模型不能调用 MCP 工具 |
| 技能移除 | `SkillManager.removeSkill` 只删集合 | 已加工具仍在 Role |
| 技能/MCP 归属持久化 | `roleSkills`/`roleTools` 内存 | 重启丢“我有哪些技能/工具” |
| 客户 `wait=false` | `Role.talkToClient` 忽略 `wait` 参数 | 总是等待 |
| WebInput | `AgentSystem.getInput` 无调用；`WebInput.submit` 无调用 | 输入通道未接线，客户走 HTTP |
| 期刊文件 | `Role.journal` 内存 List | `data/journals` 不存在 |
| 多实例电脑隔离 | `Computer` 用 env 而非 dataDir；容器名无实例前缀 | 只部分隔离 |
| 抽调失败回滚 | `Staffing.draftIn` 先置 IN、先入池再 setup | setup 失败会留下 IN/未装配条目 |
| 抽调销毁语义 | `Staffing.draftOut` → `ComputerManager.remove` → `destroy()` | 注释说“数据保留/关机”，实际容器删除 |
| HR 抽调越权 | `PostJobPosting.java:77-86`；`HiringTest` 测了 | HR 可 `draft_in=true`，与 D15“只有 COO”冲突 |
| 状态迁移校验 | `Role.setState` 只拒 null | 与 framework“状态不符抛错”不符 |
| 兴趣关键词 | `Role.applyEmployee` 不读 | `interest_keywords` 生成但未用于提示词/挑选 |
| 日记/每日总结 | `Context.forgetAll` + 笔记 | README 的“每日总结注入次日”没有专门实现 |
| 3 层过滤 | `EventBus` 只 hold/priority | 与 README 相反；refactor3 明确“不过滤” |
| Episode | 无类/无字段 | 原版没有 |
| Hermes | 无包/无类 | README 旧功能，当前不存在 |
| ProviderManager/RetryArbiter | 无类；resources 有 providers JSON | 只有单一 OpenAI-compatible 客户端；重试内联；provider 目录没用 |
| ToolRegistry | 无类 | `Toolkit` 直接持有 List；README 旧架构 |
| 对话 Conversation/Compaction | 无包/无类 | 只有 Context + forgetAll + 语义记忆 |
| SMTPMailService/SSHComputer | 无类 | 见上 |
| Demo | 无包 | README 旧 demo 不存在 |

### 11.3 只有名字/文档、没有当前代码

- `RetryArbiter`、`ProviderManager`、`Provider`、`ModelInfo`、`ToolRegistry`、`EventDispatcher`、`Conversation/ConversationManager`、`StateStore`、`SMTPMailService`、`SSHComputer`、`Hermes`、`demo/*`、`NoteStore` 提醒（`remind_tick`）。
- `providers.default.json` / `providers.local.example.json` / `docs/llm-provider-manager.md`：资源与文档在，代码不读。
- `README.md` 的 3-layer filter、47 人默认团队、55 模板、208 测试/29 类、StateStore、RetryArbiter、ProviderManager、SMTP、SSH、Hermes 都是 master 旧描述。

### 11.4 历史 540 编译错误怎么理解

`docs/refactor3-review.md:10-23` 的 540 错是针对 `2a85ce8`：当时 `Role` 只有 29 行、`Toolkit` 被删、`EventBus/TimeBus` 空壳、`PodmanComputer` 全 TODO。当前 HEAD `78be907` 已经把这些补到 1329 行 Role、完整 Toolkits/EventBus/TimeBus、Podman 实现，且测试类从旧 31 个 master 测试换成了 32 个新测试。**但补到什么程度、是否 0 编译错，本次没有 JDK，无法证明。** 本文把“当前代码里有主体”与“只有文档”分开，不把旧评审结论直接套到 HEAD。

---

## 12. README / docs 与代码的漂移（老板读文档时必须知道）

| README 说法 | 当前代码 |
|---|---|
| 55 个模板，默认 47 人团队 | **54 个模板，默认 5 人管理组**（CFO 删除） |
| 3 层事件过滤、0-token | **没有过滤**；只有 target + 下班 hold + 优先级 |
| 每角色一个 `AgentRole` | 当前是 `Role`，没有 `AgentRole` |
| `StateStore` 存档/恢复 | **不存在**；`EventBus.snapshot` 无调用 |
| `RetryArbiter` 按重试次数排序 | **不存在**；`OpenAICompatLLM` 内联线性退避 |
| `ProviderManager` 18 家 provider | **不存在**；只有 OpenAI-compatible 单一客户端 |
| SMTP 真实邮件 | **不存在**；只有内存虚拟邮箱 |
| SSH 电脑 | **不存在**；`ssh` 退回 local |
| Hermes 工具 | **不存在** |
| 208 tests / 29 classes | 源码 **32 classes / 133 @Test**（未运行） |
| 每日总结注入次日 | 没有专门实现；靠 `forgetAll` + 笔记 |
| talk 自动注册 | **默认不加**；配置显式 `"talk"` 才启用 |
| Web 输入只在 Leadership 等待时启用 | 当前 UI **允许 target picker 找任意池内成员**（需求 B/F7） |
| `data/journals` | journal 只在内存 |
| `data/state.json` | 没有 |
| `data/mail` 持久化 | 虚拟邮箱在内存 |

这些漂移不是“小笔误”：它们说明 README 是 master 的说明书，而 refactor3 是另一套设计。做 employee mode 时**不要把 README 当 API 契约**，以源码/`docs/refactor3-framework.md` 为准，并注意 framework 也有“已实现”过度声明（例如 §8.1 说 WebInput 已实现，实际未接线）。

---

## 13. 测试方式与覆盖

- JUnit 5；32 个测试类、133 个 `@Test`；多为真实对象 + `@TempDir`，少量 fake（`FakeEmbedding`、HTTP stub）。
- 覆盖重点（类名）：
  - 系统/时钟：`AgentSystemTest`（10）、`TimeBusTest`（4）、`EventBusTest`（3）、`EventTaskTest`（5）。
  - 角色/队列/提示词：`RoleQueueTest`（5）、`RoleUrgentEventTest`（8）、`ShiftWakeTest`（3）、`ShiftEndWrapUpTest`（1）、`SystemPromptTest`（3）、`WaitNoSpinTest`（1）、`OffDuty*`（5）。
  - 名单/调度/招聘：`StaffingTest`（4）、`HiringTest`（3）、`TalkRulesTest`（3）。
  - 工具：`ToolkitsTest`（6）、`TaskToolsTest`（7）、`TaskBoardTest`（3）、`TodoStoreAndToolsTest`（4）、`NoteStoreAndToolsTest`（5）、`MailNotifyTest`（5）、`VirtualMailServiceTest`（2）、`SearchMemoryToolTest`（3）。
  - LLM/记忆：`ContextTest`（3）、`SemanticMemoryTest`（10）、`OpenAICompatLLMRetryTest`（3）、`OpenAICompatEmbeddingTest`（5）。
  - 电脑/布局：`ComputerLayoutTest`（5）。
  - Web/客户：`ChatStoreAndClientChannelTest`（9）、`ChatWebServerTest`（4）、`MainWebUrlTest`（1）。
- 测试缺口：MCP 执行链、SMTP、StateStore、SSH、真实 Podman（多数只测脚本/路径）、完整 Web 浏览器交互、RoleFactory LLM 分支（只测离线 fallback）。
- 再次强调：本次没有 JDK，**没有运行这些测试**；历史评审的 1111 测试编译错误是旧提交。

---

## 14. 给 employee mode 的结论（只记录供设计，不写插件代码）

原版最值得借鉴的，不是“把提示词写死”，而是**把员工数据、运行时装装配、工具来源分开**：

1. **员工档案**（`Employee`）可以先存在，**运行时**（`Role`）后建；这天然支持“先建空白员工，再按需激活”。
2. **装配是显式流水线**：Context → Memory → LLM → Prompt → Computer → Toolkits → `setTools`。employee mode 可以在 Prompt/Toolkits 之间插入“AgentSoftware 供给”的一步。
3. **工具是普通对象**，LLM 只认 schema；因此“空白员工后注入工具”技术上不需要改 LLM，只需要改装配。
4. **提示词是拼装函数**，但原版只在 setup 时拼一次，且模板 `system_prompt_extra` 是唯一岗位级入口；employee mode 需要把“拼装”变成可更新、可审计的供给。
5. **工具条件规则是硬编码 switch**（管理组/COO/HR）；employee mode 应改成可注册的 provider，否则每个新工具都要改 roles 的核心文件。
6. **原版没有 per-role model、工具 ACL、提示词版本、工具移除、持久化**；这些是 employee mode 必须新增的，不要误以为原版已经解决。
7. **原版 HR 的 `draft_in=true` 已经破坏“只有 COO 能抽调”**；employee mode 的权限设计不要照抄这个例外。

---

## 15. 证据索引（主要文件）

| 主题 | 文件 |
|---|---|
| 组合根/启动/班次/邮件/客户接线 | `AgentSystem.java:75-330, 356-420` |
| 角色运行时/队列/工具循环/talk/提示词 | `Role.java:130-339, 489-700, 808-997, 1178-1329` |
| 名单/员工/抽调/招聘 | `CompanyRoster.java`, `Employee.java`, `RolePool.java`, `Staffing.java`, `RoleFactory.java`, `PostJobPosting.java` |
| 事件/时钟/任务 | `EventBus.java`, `TimeBus.java`, `Event.java`, `Task.java`, `EventType.java`, `Priority.java` |
| 工具供给/配置 | `Toolkits.java:33-80`, `ToolkitConfig.java:30-49`, `Tool.java`, `Toolkit.java`, `data/toolkits.default.json` |
| 电脑/MCP/技能 | `Computer.java`, `PodmanComputer.java`, `LocalComputer.java`, `ComputerManager.java`, `MCPManager.java`, `McpManager.java`, `SkillManager.java` |
| 客户/Web | `ClientChannel.java`, `ChatStore.java`, `ChatWebServer.java`, `src/main/resources/web/app.js`, `index.html` |
| 持久化 | `JsonStore.java`, `ConfigStore.java`, `NoteStore.java`, `TodoStore.java`, `TaskBoard.java`, `PathManager.java` |
| 测试 | `src/test/java/**/*Test.java`（32 类/133 用例） |
| 设计文档 | `docs/refactor3-framework.md`, `refactor3-deep-dive.md`, `refactor3-requirements-2.md`, `refactor3-review.md` |

> 本文只做阅读与描述，没有修改 refactor3 或 dsh-agent-software 的任何源码/配置。
