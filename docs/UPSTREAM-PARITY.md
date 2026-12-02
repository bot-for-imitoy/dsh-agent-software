# 上游 Java 版 ↔ 本移植：角色模板逐字段对比

- 上游：`workspace/as-upstream-ref/src/main/resources/role_templates.json`（55 个模板）
- 本移植：`packages/agent-software-core/data/templates/*.json`（{len(mine)} 个）
- 对比字段映射：`role_id→id`、`name→personaName`、`interest_keywords→interestKeywords`、`system_prompt_extra→systemPromptExtra`、`is_default→isDefault`；`skills/title/group/personality/responsibilities/username` 同名

## 汇总

- 上游有、本移植缺的模板：**0** （无）
- 本移植有、上游没有的模板：**0** （无）
- 完全一致的模板：**55/55**
- 字段缺失次数：无
- 字段值不同次数：无

## 四个默认角色（上游）

| id | group | title | username | is_default（上游） | isDefault（本移植，修复前） |
| --- | --- | --- | --- | --- | --- |
| CEO | Leadership Group | CEO / User Alignment Officer | linzong | True | True |
| COO | Leadership Group | COO / Task Dispatcher | chenzong | True | True |
| HR | Leadership Group | CHRO / Chief Human Resources Officer | wangrenshi | True | True |
| CFO | Leadership Group | CFO / Budget Controller | qiancai | True | True |

> 上游 `RoleLoader.DEFAULT_ROLES` = `{CEO, COO, HR, CFO}`，由 `AgentSystem.addDefaultRoles()` 在启动时逐个 `addRole`。本移植此前只有字段、没有默认注册行为，且 `isDefault` 全为 false。

## 逐角色差异

| id | 差异 |
| --- | --- |

## 逐角色差异明细（仅列有差异的字段原文）



## 行为对齐状态（2026-12-02）

模板数据本身已与上游 **55/55 完全一致**（`isDefault` 4 个也为 true），此前"看不到默认角色"是**行为**缺失：

| 上游行为 | 本移植 | 状态 |
| --- | --- | --- |
| `RoleLoader.DEFAULT_ROLES` + `AgentSystem.addDefaultRoles()` | `registerDefaultRoles()`（幂等，建 4 个 offline 默认角色）+ `seed_default_roles` 工具补会话 + `autoSeedDefaults` 配置 | ✅ 已实现，实测公司初始化后 CEO/COO/HR/CFO 存在且 `isDefault=true` |
| `/api/state` group roster（Leadership 第一） | `roles.groupRoster()` / `panel.groups` / `company_roster({grouped:true})` | ✅ 已实现（Leadership 排第一，单测覆盖） |
| `talk` 消息带 group（区分组内） | `talk` 记录新增 `fromGroup`/`toGroup`/`sameGroup` | ✅ 已实现 |
| 按组招聘（`list_templates --group`） | `list_templates({group})` + HR 的 `list_job_templates` | ✅ 已实现 |
| `mcp_group_rules.json` 按组分配 MCP 工具组 | 只读取并记录（`tools-mcp` 的 `panel.groupRules.wired=false`），**未接工具权限** | ⚠️ 按约定"读入 + 记录"，未接线 |
| HR 角色可招聘（`recruiterTemplates`） | 授权已修；但 DSH 不允许角色会话 spawn 子代理 → 改为 **HR 申请 + 人类批准执行**（`request_recruitment`/`approve_recruitment`/`reject_recruitment`），失败按降级链复用并留痕 | ✅ 按裁定实现（`docs/ORG-FLOW-TRIAL.md` §四） |
