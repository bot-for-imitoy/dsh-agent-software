# agent-software-tools-memory

模拟公司的「长期记忆」：每个角色有自己的记忆文件，可写、按关键词检索、列出、导出、删除。

## 工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `remember` | `{ text, tags?, keys?, importance?, source? }` | 追加一条记忆到 `roles/<roleId>/memory.jsonl`；自动提取关键词；窗口内相同正文去重；返回 `{ ok, id, at, tags, keys, importance, count }`。 |
| `recall` | `{ query, tags?, mode?, limit? }` | 倒排索引检索；`mode` 为 `or`（默认）/`and`；返回摘要、标签、重要度、评分、命中词。 |
| `memory_list` | `{ tag?, since?, limit? }` | 按时间倒序列出记忆。 |
| `memory_export` | `{ format?, destPath?, limit? }` | 导出 `json` / `jsonl` / `markdown` 到数据目录内，默认 `exports/memory/<roleId>-<时间>.json`；返回路径/条数/字节数/内容。 |
| `forget` | `{ id }` | 原子重写 memory.jsonl，删掉一条。 |

全部按角色隔离：人类主会话调用返回 `E_NO_ROLE`，角色只能读写自己的记忆。

## 检索：倒排索引

`recall` 每次从 `memory.jsonl` 重建内存倒排索引（没有会过期的持久索引）：

- 分词：ASCII 单词（≥2 字符）+ 中文连续串的**二字词**（如 `部署流程` → `部署`、`署流`、`流程`）；`remember` 的自动关键词也走同一函数。
- 显式 `keys` 与正文 token 一起进索引；命中显式关键词有加权。
- 评分：`1 + log(1+词频)` + 关键词加成 + 标签加成 + `importance*0.5` + 近 30 天衰减。
- `mode=and` 要求所有查询词都命中；`or` 命中任意一个。
- 摘要取第一个命中位置前后 80 字符。

## 存储与原子性

```
roles/<roleId>/memory.jsonl   一行一条：{ id, roleId, at, date, time, text, tags, keys, importance, source }
```

- 追加走 `agentSoftwareStore.appendJsonl`（一行 + fsync），不会重写历史。
- `forget` 与 `memory_export` 用同目录临时文件 + `fsync` + `rename` + 目录 fsync，进程被杀也不会留下半截 JSONL。
- 导出路径必须是数据目录内的相对路径；绝对路径返回 `E_BAD_ARGS`，`../` 或符号链接越界返回 `E_PATH`。
- 坏 JSONL 行由 store 抛错，工具统一转成 `E_STORE`，不把异常抛给 Host。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `maxEntries` | `2000` | 每角色记忆条数上限；达到后 `E_MEMORY_LIMIT`。 |
| `maxTextChars` | `4000` | 单条正文上限；超出 `E_TOO_LARGE`。 |
| `maxTags` | `20` | 单条标签上限。 |
| `maxKeys` | `32` | 显式关键词上限；自动提取也受此限制。 |
| `defaultRecallLimit` | `10` | `recall` 默认返回条数。 |
| `maxRecallLimit` | `50` | `recall` 允许的最大条数。 |
| `maxExportEntries` | `5000` | 一次导出最多条数。 |
| `exportDir` | `exports/memory` | 默认导出目录（相对数据根）。 |
| `dedupeWindowMs` | `60000` | 相同正文去重窗口；0 关闭。 |

## 可选服务 `agentSoftwareMemory`

供面板/脚本按 roleId 直接使用，不需要模型工具调用：

```js
await ctx.agentSoftwareMemory.remember('ada', { text, tags, importance })
await ctx.agentSoftwareMemory.recall('ada', '部署', { mode: 'and', limit: 5 })
     ctx.agentSoftwareMemory.list('ada', { tag, since, limit })
await ctx.agentSoftwareMemory.export('ada', { format: 'markdown' })
await ctx.agentSoftwareMemory.forget('ada', id)
     ctx.agentSoftwareMemory.forRole('ada', 20)       // 只读
     ctx.agentSoftwareMemory.exportForRole('ada', { format: 'jsonl' })  // 不落盘
     ctx.agentSoftwareMemory.panel()                    // 总量 + 每角色条数 + 配置
```

服务内部用显式 roleId 解析身份，仍校验角色存在/未离职；工具调用不会带 roleId，所以模型不能借服务参数越权。

## 降级

| 情况 | 行为 |
| --- | --- |
| store 缺失 | `E_NO_STORE`。 |
| roles 缺失 / 主会话 | `E_NO_ROLE`。 |
| 角色已离职 | `E_ROLE_RETIRED`。 |
| 记忆条数到上限 | `E_MEMORY_LIMIT`。 |
| 查询只有 1 个 ASCII 字符或全是标点 | `E_BAD_ARGS`。 |
| 删除不存在的 id | `E_NO_MEMORY`。 |
| memory.jsonl 有坏行 | `E_STORE`，不抛异常。 |
| 导出路径越界 | `E_BAD_ARGS` / `E_PATH`。 |

## 测试

```sh
node --test packages/agent-software-tools-memory/test/*.test.mjs
```

用真实临时目录 store、roles 桩和可注入的 `now`，覆盖写入/读回、去重窗口、参数与上限、中文/英文检索、and/or、标签过滤、排序、原子删除、三种导出格式、绝对/越界路径、角色隔离、离职/主会话权限、坏 JSONL、服务按 roleId 调用和插件注册。
