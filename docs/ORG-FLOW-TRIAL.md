# 组织链路试运行（CEO→COO→HR→开发→测试→回报）

目标：验证"客户需求 → CEO → COO → HR 按组招聘 → 开发 → 测试 → 逐级上报"这条常规公司流程，单子选小而完整的「把 `client/readme-job/README.md` 转成单文件 HTML」。

## 一、链路时间线（虚拟时间 2026-12-07）

| 虚拟时间 | 角色 | 事件 | 证据 |
| --- | --- | --- | --- |
| 10:27 | 人类 → CEO | 派单「内部工具：README 转 HTML」+ 组织规则 | `roles/CEO/inbox.jsonl`（kind=task） |
| 10:29 | CEO → COO | 拆解派发「把 client/readme-job/README.md 转成单文件 HTML」 | `roles/COO/tasks.json` |
| 10:31 | COO → HR | 用人申请「招聘 1 名开发（前端/全栈）」 | `roles/HR/tasks.json` |
| 10:31–10:42 | HR | **hire_role 连续被拒 E_ROLE_CALLER** → 上报阻塞，任务 done（未招到人） | HR 回报原文 + `roles/HR/inbox.jsonl` |
| 10:39–10:47 | QA | 先做测试设计（T3 设计） | `roles/qa_engineer/tasks.json` |
| 10:42 | COO → dev | 复用现有 `frontend_dev_1`（HR 招聘受阻后的降级路径），派 T2 实现 | `roles/frontend_dev_1/tasks.json` |
| 10:42–10:59 | dev | 产出 `client/tools/build-readme.mjs` + `client/tools/readme.html`，自测后收口 | 文件 mtime 17:57 / 17:58（真实时间） |
| 10:59–11:0x | QA | T3 执行验收（进行中，30 分钟轮询到点时未收口） | `roles/qa_engineer/tasks.json` status=in_progress |
| 11:05 | QA→COO / COO→CEO / COO→dev | 逐级上报与升级 | talk 记录（`roles/*/inbox.jsonl`） |

交付物验证（人类侧独立检查）：`client/tools/readme.html` = **3431 B**，含 `<html`、1×h1、5×h2、3×ul、4×pre；源 README 的 **6/6 个标题**全部出现在 HTML 里。

## 二、卡点与缺陷

| # | 现象 | 根因 | 状态 |
| --- | --- | --- | --- |
| O1 | HR 调 `hire_role` 永远被拒 `E_ROLE_CALLER`，即使 profile 配了 `recruiterTemplates: ['HR']` | `registerRoleTools()` 没把 `ctx` 传给 `createRoleTools`，`env.ctx?.get('agentSoftwareHr')` 恒为 undefined，HR 的 `canRecruit` 从没被调用 | ✅ 已修（+2 测试）；实测已能通过授权并创建 `fullstack_dev_2` |
| O2 | 授权通过后招募仍失败：`E_SESSION_START: agent has no active runtime owner`；每次尝试还留下一个 `offline` 僵尸角色（`fullstack_dev_2`、`fullstack_dev_2-2`） | 角色子会话是由 `agents.resume` 冷启动的，没有活跃 runtime owner；DSH 不允许在它下面 `subagents.startActivation`。人类主会话（有 runtime）可以，角色不行 | ❌ **未解决**（已尝试"改用 currentInitiator 重试"，实测同样报错，已回退） |
| O3 | HR 招聘失败后没有自动降级规则，靠 COO 自行判断复用现有开发 | 组织规则里没定义降级顺序（先复用/再外招） | 📝 记录（流程设计问题，非代码缺陷） |
| O4 | 30 分钟轮询到点时 QA 的"T3 执行验收"仍在进行，逐级上报未回到客户 | 角色回合 + 测试设计/执行串行，超过人类侧观察窗口 | 📝 记录（本轮采样窗口不足，不是失败） |

## 三、结论

- 组织链路**前半段真实跑通**：客户→CEO→COO→HR→（HR 受阻上报）→COO 降级复用开发→开发交付→QA 设计/执行→逐级上报（QA→COO、COO→CEO 可见）。
- **HR 按组招聘**：授权已修好（能走完 `list_templates(group=...)` → `hire_role` 授权），但**会话创建受 DSH runtime owner 限制**，目前只能靠人类主会话代为补会话，或改由人类主会话执行招聘。
- 选项（待决策）：① 招聘统一由人类主会话执行（HR 只发起申请，不直接 hire）；② 让 DSH 支持在 resumed agent 下 spawn 子代理；③ 角色招聘时由 roles 插件把 parent 提升到根会话（需 DSH 暴露根 agent 句柄）。


## 四、O2 处理（用户裁定方向 ①：HR 申请、人类执行招聘）

实现后链路改为：

```
HR: request_recruitment({templateId, group, justification})
    → roles/HR/recruitment-requests.jsonl（status=pending）
    → company_overview: 「招聘通道：待人类批准 N 条」
人类: approve_recruitment({requestId})  → 真正 hire（strictSession）
      失败 → 降级链 reuse-same-group → reuse-any-group → escalate
             → hr/staffing-log.jsonl（含 hireError）+ 给承接角色派任务并唤醒
      reject_recruitment({requestId, reason}) → 只记录，不建角色
```

- **失败回滚**：会话建不起来的角色目录归档到 `roles/_failed/<id>-<ts>/`（含 `failure.json`），并从 roster 消失——不再出现「看板里有个叫 fullstack_dev_2 的员工但唤不醒」。
- **实测（2026-12-02 19:22–19:24）**：HR 提申请（`recr-4a644782…`，fullstack_dev_2）→ 人类批准 → hire 失败（`cannot allocate a role id based on 2`，已修）→ 降级 `reuse-any-group` → 承接人 `business_analyst`；`roles/HR/recruitment-requests.jsonl` 有 request/approve/fallback 三个事件，`hr/staffing-log.jsonl` 有决策与 hireError。
- **发现并修掉的三个副作用**：① `staffing-log.jsonl` 曾误写进 `roles/` 根目录，被当成角色目录枚举，导致 overview/roster 报 `E_STORE` → 迁到 `hr/`；② 降级只记账、没通知承接人 → 现在会给承接角色派任务并唤醒；③ 中文标题 slug 成纯数字导致角色 id 分配失败 → `uniqueRoleId` 回退到模板 id slug。
- **遗留**：跨组借用只按「空闲」挑，不按岗位相近度（本次把工程活借给了产品经理）——需在下一轮把「岗位族匹配」加进降级权重。

## 五、"为什么这么快"：时间证据

用任务记录里的虚拟时间（`startedVirtual → completedVirtual`）逐环节拆：

| 环节 | 虚拟耗时 | 性质 |
| --- | --- | --- |
| 客户派单 → CEO 接单并拆给 COO | 10:27 → 10:29（**2 分钟**） | 决策/传递，**无实质产出**：CEO 只写目标与规则，不做实现 |
| COO 拆解 → 向 HR 提用人申请 | 10:29 → 10:31（2 分钟） | 同上 |
| HR 处理申请（含被拒/上报） | 10:31 → 10:42（11 分钟） | 真实工作：读模板库、校验 recruiter、写申请、上报阻塞 |
| COO 降级复用开发并派 T2 | 10:42（即时） | 决策 |
| 开发实现 + 自测 | 10:42 → 10:59（**17 分钟**） | **真实工作**：写 13 KB 脚本、生成 HTML、自测 |
| 测试设计 | 10:39 → 10:47（8 分钟） | 真实工作 |
| 测试执行 | 10:59 → 未收口（>30 分钟真实观察窗口） | 真实工作（逐条验收） |
| 逐级上报 | 11:05（即时一波 talk） | 汇报/传递 |

**结论：38 分钟里，真正产生交付物的只有「开发 17 分钟 + 测试 ≥8 分钟」；其余是决策与传递。**
对照真实公司同环节：需求评审 2–4 小时、排期半天、开发 2–3 天、测试 1–2 天；agent 把"决策/传递"压到分钟级、"实现"压到十几分钟，所以总时长看起来"太快"。
**这不能证明跳步**：每个环节的 `assign_task`/`talk`/`tasks.json` 时间戳都在（见 §1），链路是串行走完的；快的原因是**单角色没有会议、没有等待人类回复的日历时间、工具调用即产出**。若需要"更真实"的节奏，应该给流程加**人为门禁与等待**（例如强制 CEO 等待客户确认、测试挂起等待构建），而不是让 agent 变慢。
