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

