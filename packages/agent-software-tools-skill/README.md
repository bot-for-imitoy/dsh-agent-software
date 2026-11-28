# agent-software-tools-skill

模拟公司的「技能库」：每个技能是一份 `SKILL.md`，可以写、读、列、搜，并挂到角色上。

## 工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `skill_write` | `{ name, description, content, id?, tags?, overwrite? }` | 新建/覆盖 `skills/<id>/SKILL.md`；`id` 省略时由 name 生成；已存在默认 `E_SKILL_EXISTS`，`overwrite:true` 才覆盖（保留 `created`）。 |
| `skill_read` | `{ id }` | 返回 `{ ok, id, name, description, tags, created, updated, content, bytes, path }`。 |
| `skill_list` | `{ tag?, prefix?, attachedOnly?, limit? }` | 列出技能及 `attached`（是否挂在当前角色上）。 |
| `skill_search` | `{ query, limit? }` | 不区分大小写匹配名称/说明/标签/正文，返回 `where` 和摘要。 |
| `skill_attach` | `{ skillId, roleId? }` | 把技能 id 合并进目标角色 `profile.json` 的 `skills`；省略 `roleId` 默认当前角色。 |
| `skill_detach` | `{ skillId, roleId? }` | 从 `profile.skills` 摘掉（按 id 或技能名匹配）。 |

## SKILL.md

```markdown
---
name: 发布检查
description: 上线前必须跑的检查清单
tags: release, checklist
created: 2026-11-27T00:00:00.000Z
updated: 2026-11-27T00:00:00.000Z
---

正文（Markdown，原样保存）
```

- id：`^[a-z0-9][a-z0-9._-]{0,63}$`，一个 id 一个目录；由 name 生成时只保留 ASCII，纯中文名回退为 `skill-<sha256 前 8 位>`。
- `name` 压成单行、最多 200 字符；`description` 单行、最多 500 字符（必填，方便别的角色判断何时用）。
- `tags` 去空白/去重，最多 20 个；`content` 默认上限 64 KiB（UTF-8）。
- 写入：同目录临时文件 + `fsync` + `rename`，并 fsync 目录，避免半截文件。

## 权限

| 操作 | 人类主会话 | 角色会话 |
| --- | --- | --- |
| 写/读/列/搜 | ✅ | ✅ |
| 给自己挂/摘 | ✅ | 仅 `allowSelfAttach: true`，否则 `E_FORBIDDEN` |
| 给其他角色挂/摘 | ✅ | 仅岗位模板在 `managerTemplates` 里（如 `["HR"]`） |
| `attachedOnly` | ❌ `E_NO_ROLE`（没有“自己”） | ✅ |

给角色挂技能改的是 `roles/<roleId>/profile.json` 的 `skills` 字段（`Role` 契约已有字段），并保留 profile 其余字段；写入走 store 的原子 `writeJson`。角色实际读取技能正文仍用 `skill_read`。

## 安全边界

- 所有路径来自 `store.path('skills')`；id 先按单段规则校验，解析出的目录和文件再用 `path.relative` + `realpath` 检查必须留在 `skills/` 内。
- 目录/文件是符号链接且指向库外时返回 `E_PATH`；`../`、绝对路径、NUL 在进入文件系统前就被拒绝。
- 列表/搜索跳过坏 frontmatter 的文件而不是整体失败；`skill_read` 对坏文件返回 `E_CORRUPT_SKILL`。
- 导出/写入不越出数据目录；角色 id 同样按单段校验。

## 数据

| 路径 | 内容 |
| --- | --- |
| `skills/<id>/SKILL.md` | 技能 frontmatter + 正文。 |
| `roles/<roleId>/profile.json` | `skills` 数组（attach/detach 只合并这个字段）。 |

不需要额外的索引文件：`skill_list`/`skill_search` 直接遍历 `skills/*/SKILL.md`，技能库规模由 `maxSkills` 限制。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `maxSkillBytes` | `65536` | 单条正文 UTF-8 字节上限。 |
| `maxSkills` | `500` | 技能库条数上限。 |
| `searchSnippetRadius` | `60` | 搜索摘要前后字符数（20–200）。 |
| `maxIdChars` | `64` | 由 name 生成 id 的最大长度（8–64）。 |
| `managerTemplates` | `[]` | 可修改其他角色技能的岗位模板；默认只有人类主会话。 |
| `allowSelfAttach` | `false` | 角色能否给自己挂/摘技能。 |

## 可选服务 `agentSoftwareSkill`

`ctx.provide('agentSoftwareSkill', { plugin, tools, list({tag,limit}), forRole(roleId), panel() })`：roles 插件解析角色工具集时探测它；面板可以读技能库和某个角色的挂载情况。store 缺失时返回 `{ ok:false, code:'E_NO_STORE' }`。

## 降级

| 情况 | 行为 |
| --- | --- |
| store 缺失 | `E_NO_STORE`。 |
| roles 缺失 | `skill_write/read/list/search` 仍可用；attach/detach 从 profile 读角色，找不到返回 `E_ROLE_NOT_FOUND`。 |
| 技能不存在 | `E_NO_SKILL`。 |
| 已存在且没 overwrite | `E_SKILL_EXISTS`（带 id，提示加 overwrite）。 |
| 正文超限 / 库满 | `E_TOO_LARGE` / `E_SKILL_LIMIT`。 |
| 路径/符号链接越界 | `E_PATH`。 |
| 角色已离职 | `E_ROLE_RETIRED`。 |

## 测试

```sh
node --test packages/agent-software-tools-skill/test/*.test.mjs
```

用真实临时目录 store 和角色 profile，覆盖写入/读回、id 生成、重复/覆盖、参数与大小上限、库满、缺失/损坏技能、标签/前缀/挂载过滤、全文搜索、人类与角色挂载权限、manager 白名单、符号链接越界、缺失 store 降级和插件注册。
