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
