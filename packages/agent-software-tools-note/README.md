# agent-software-tools-note

给模拟公司里的角色记 Markdown 笔记：`note_write`、`note_read`、`note_list`、`note_search`。

每条笔记是 `roles/<roleId>/notes/<slug>.md`，带 frontmatter（`title`、`created`、`updated`、`tags`），正文原样保存。身份只来自 `agentSoftwareRoles.resolveCaller()`；拿不到角色身份就拒绝调用，会话 id 不会被用来猜角色。所有路径都限制在调用角色自己的 `notes/` 目录里。

## 工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `note_write` | `{ title, content, tags? }` | 新建一条笔记；标题转成文件名（同名追加 `-2`、`-3`…），返回 `{ ok, name, title, path, created, updated }`。 |
| `note_read` | `{ name?, title? }` | 按文件名（可省略 `.md`）或唯一标题读取；返回 `{ ok, name, title, tags, created, updated, content, bytes }`。`name` 优先。 |
| `note_list` | `{ limit? }` | 列出 `notes/` 下的 `*.md`：`{ name, title, tags, updated, bytes }`，按 `updated` 倒序；返回 `{ ok, notes, count }`。 |
| `note_search` | `{ query, limit? }` | 大小写不敏感地匹配标题与正文；返回 `{ ok, matches: [{ name, title, snippet, where }], count }`，`where` 为 `title` / `body` / `both`。 |

返回值统一 `{ ok, ... }`；失败时是 `{ ok:false, code, error, ... }`。

## 文件格式

```markdown
---
title: 标题
created: 2026-01-01T00:00:00.000Z
updated: 2026-01-01T00:00:00.000Z
tags: a, b
---

正文（原样，不改写）
```

- `title` 会压成单行（连续空白折叠为一个空格）并去掉首尾空白，上限 200 字符；返回的 `title` 是规范化后的值。
- `content` 按 UTF-8 原样写入、原样读回，默认上限 64 KiB；`bytes` 是正文的 UTF-8 字节数。
- `tags` 是可选字符串数组：逐项 trim、去空、去重，用 `, ` 连接进 frontmatter。
- slug 规则：标题转小写 → 空白转 `-` → 去掉 `[^a-z0-9\u4e00-\u9fa5-]` → 折叠连续 `-` → 去掉首尾 `-` → 截断到 60 字符；结果为空时用 `note-<sha256(title) 前 8 位>`。已存在同名文件时追加 `-2`、`-3`…（最多尝试 100 次，之后加随机后缀）。
- frontmatter 损坏或缺少 `title` 的文件：`note_read` 返回 `E_STORE`；`note_list` 仍列出（标题回退为文件名）；`note_search` 把整个文件当纯文本按正文匹配。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `maxNoteBytes` | `65536` | 单条正文的 UTF-8 字节上限；超出返回 `E_TOO_LARGE`。 |
| `maxNotes` | `200` | 每个角色最多保存的笔记条数；写满后返回 `E_NOTE_LIMIT`。 |
| `searchSnippetRadius` | `60` | `note_search` 摘要里命中位置前后保留的字符数，允许 20–200。 |

`limit` 参数：`note_list` 为 1–200（默认 50），`note_search` 为 1–50（默认 20）；越界或非整数返回 `E_BAD_ARGS`。

## 存储与 `node:fs` 例外

`agentSoftwareStore` 的契约（`docs/SPEC-P1.md` §2.1）只有 `writeJson` / `appendJsonl` 这类 JSON 写接口，没有写纯文本的方法：

- `writeJson` 会把文档 JSON 编码，Markdown 不能这样落盘；
- `appendJsonl` 会追加一行 JSON。

因此本插件只向 store 要数据根（`store.path('roles', roleId, 'notes')`），Markdown 字节用 `node:fs` 写。这是 SPEC 允许的例外。安全边界仍由 store 负责：角色 id 先按单段安全名字校验，`noteFilePath()` 再用 `path.relative` 确认最终文件没有越出 `roles/<roleId>/notes/`；`name` 里的 `/`、`\`、`..`、绝对路径和 NUL 字节在访问文件前就被拒绝（`E_PATH` / `E_BAD_ARGS`）。写入用同目录临时文件 + `rename`，避免半截文件。

## 降级路径

| 情况 | 行为 |
| --- | --- |
| `agentSoftwareStore` 缺失 | 返回 `E_NO_STORE`；参数校验仍然先发生。 |
| `agentSoftwareRoles` 缺失 | 返回 `E_NO_ROLE`。 |
| `resolveCaller()` 返回空或非法 roleId | 返回 `E_NO_ROLE`，绝不用会话 id 猜角色。 |
| 笔记不存在 | `E_NO_NOTE`，附 `available`（最多 10 个文件名）。 |
| 标题匹配到多条 | `E_AMBIGUOUS`，附 `candidates`（全部匹配文件名）。 |
| 正文超过 `maxNoteBytes` | `E_TOO_LARGE`，附 `bytes` / `max`。 |
| 笔记数达到 `maxNotes` | `E_NOTE_LIMIT`，附 `count` / `max`。 |
| 坏 frontmatter / 读写失败 | `E_STORE`，不会把异常抛给 Host。 |
| 列出/搜索时文件被并发删除 | 跳过该文件，不影响其他笔记。 |
| `name` 试图越界 | `E_PATH` 或 `E_BAD_ARGS`，不会读取根目录之外的文件。 |

错误码：`E_NO_ROLE`、`E_NO_STORE`、`E_BAD_ARGS`、`E_TOO_LARGE`、`E_NOTE_LIMIT`、`E_NO_NOTE`、`E_AMBIGUOUS`、`E_STORE`、`E_PATH`。

## 面板

本插件在 DSH 设置页暴露上面的配置项（由 `Config` 自动生成表单）。笔记浏览通过模型工具 `note_list` / `note_read` 完成；P1 不做 Web 面板（笔记属于各角色数据目录，面板留到 `docs/ARCH.md` 的 P3「面板打磨」）。

## 可选服务 `agentSoftwareNote`

`ctx.provide('agentSoftwareNote', { plugin, tools, panel(roleId) })`：roles 插件解析角色工具集时探测它；`panel(roleId)` 返回 `{ ok, count, notes }`（store 缺失时 `{ ok:false, code:'E_NO_STORE' }`）。

## 测试

```sh
node --test packages/agent-software-tools-note/test/*.test.mjs
```

测试用 `node:fs.mkdtempSync(os.tmpdir())` 建真实临时目录，store 桩只实现 `path` / `readJson` / `writeJson` / `list` / `readJsonl`；结束自动清理。不启动 DSH、不联网、不装依赖。
