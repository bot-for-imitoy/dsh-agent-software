# agent-software-core

AgentSoftware 插件族的**数据主脊**。提供一个 Cordis 服务 `agentSoftwareStore`，**不注册任何面向模型的工具**。

对应上游 Java 项目 [imitoy/AgentSoftware](https://github.com/imitoy/AgentSoftware) 的"数据目录 + 角色模板库 + 期刊"部分。

## 它做什么

- 决定数据根目录（默认 `~/.dsh/agent-software`，可在插件设置里改）；
- 原子写 JSON（同目录 `.tmp` + `fsync` + `rename` + 目录 `fsync`）；
- 读坏 JSON 时先备份成 `<file>.corrupt-<timestamp>` 再抛 `E_CORRUPT_JSON`；
- JSONL 追加/读取（支持只取最后 N 条）；
- 期刊：`journal(roleId, {title, body, tags})` 写 `journals/<日期>/<roleId>.md`；
- 公司状态：`companyState()` / `patchCompanyState(patch)` 读写 `company.json`；
- 角色模板库：55 个模板，启动时逐条校验，坏模板报出文件名、id 和具体字段；
- 导出：把整个数据目录打成 `tar.gz`/`tar`，写到用户选定路径（纯 Node 内置模块，`lib/tar.js` 自己写 ustar）。

## 服务契约（SPEC-P1 §2.1）

```js
ctx.agentSoftwareStore
  .root
  .path(...segments)
  .ensureLayout()
  .readJson(rel, fallback)
  .writeJson(rel, value)
  .appendJsonl(rel, record)
  .readJsonl(rel, { limit })
  .remove(rel)
  .list(relDir, { suffix })
  .journal(roleId, { title, body, tags })
  .companyState()
  .patchCompanyState(patch)
  .templates()
  .template(id)
  // 末尾追加的可选方法（P1 集成用）
  .backup({ destPath, format, overwrite })
  .panel()
```

实现补充：

- `path()` / `readJson()` 等所有相对路径都拒绝 `..`、绝对路径和 NUL 字节（`E_PATH`）；角色 id 必须是单段安全名字（`E_BAD_ROLE_ID`）。
- `list()` 不带 `suffix` 时返回目录项名（含子目录），用于 `roles/` 这类目录列表；带 `suffix` 时只返回同名后缀的文件。
- `journal()` 的时间取自 `companyClock.now()`（如果已加载且正在运行），否则用本机时间；所以模拟到 09:15 写的期刊就是 09:15。
- `backup()` 默认不覆盖已存在文件，传 `overwrite: true` 才覆盖；归档先写临时文件再 rename。

## 数据布局

见 `docs/SPEC-P1.md` 第 3 节：

```
company.json
roles/<roleId>/...
journals/<YYYY-MM-DD>/<roleId>.md
events/<YYYY-MM-DD>.jsonl
```

`ensureLayout()` 幂等创建 `roles/`、`journals/`、`events/`，并在 `company.json` 缺失时写入默认公司状态（已存在则永不再写）。

## 角色模板

`data/templates/` 下 55 个 JSON 文件，来自上游
[`src/main/resources/role_templates.json`](https://github.com/imitoy/AgentSoftware/blob/master/src/main/resources/role_templates.json)（2026-11-27 抓取）。
字段改名与新增字段见 [`data/TEMPLATES.md`](data/TEMPLATES.md)：

- `role_id` → `id`、`name` → `personaName`、`interest_keywords` → `interestKeywords`、`system_prompt_extra` → `systemPromptExtra`；
- 新增 `titleZh`（中文岗位名）与 `defaultTools`（P1 工具倾向，取自 SPEC §4 的工具名）。

重新生成：`node scripts/import-templates.mjs <role_templates.json>`（开发用，不在 `files` 里）。

启动校验的必填字段：`id`、`title`、`responsibilities`；`skills`/`interestKeywords`/`defaultTools` 若存在必须是非空字符串数组。错误示例：

```
模板 broken.json（id="broken"）字段非法：缺少非空字符串字段 responsibilities；skills[1] 必须是非空字符串
```

## 设置页

DSH 从 `Config` 渲染：数据目录、语言（zh-CN/en）、模板目录、默认导出目录、导出格式。导出动作本身通过服务的 `backup()` 暴露给宿主/面板调用（P1 不注册模型工具；Web 客户端面板留给后续集成）。

## 集成注意

- **必须先于 clock/roles 加载**：它们 `inject = ['agentSoftwareStore']`。
- 同一个 profile 只能有一个提供者；重复注册会在 `apply()` 抛出 `E_SERVICE_EXISTS`。
- 不要直接读写数据目录；路径、原子性、备份策略都收敛在这个服务里。

## 测试

```sh
node --test packages/agent-software-core/test/*.test.mjs
```

测试只用临时目录和假 ctx，不启动 DSH、不联网。
