# agent-software-tools-client

角色的「客户」通道：`talk_to_client` 向真人汇报或提问，消息先落盘，再尽量投递到 DSH 会话、按配置发邮件，需要时等回复。

## 工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `talk_to_client` | `{ message, askReply?, timeoutMs? }` | 写 `client/inbox.jsonl`；`askReply=true` 时轮询 `client/replies.jsonl` 等回复，超时返回 `{ ok:true, replied:false, timedOut:true }`（不是错误）。 |

返回 `{ ok, id, at, roleId, roleName, session, email }`，`askReply` 时再加 `replied` / `reply` / `waitedMs`。

## 数据

| 路径 | 内容 |
| --- | --- |
| `client/inbox.jsonl` | 客户收件箱，一行一条：`{ id, ts, roleId, roleName, message, askReply, status }`。追加写，不修改历史行。 |
| `client/replies.jsonl` | 客户回复：`{ requestId, ts, from:'client', message }`。同一请求取最后一条。 |
| `client/state.json` | 已读状态：`{ readIds: string[] }`（最多保留 1000 个 id）。 |

「未读」= 收件箱里 id 不在 `state.json.readIds` 里的记录；收件箱本身不改写，所以已读状态可以随时重建。

## `agentSoftwareClientInbox` 服务

插件 `provide('agentSoftwareClientInbox', ...)`，供面板/后续 UI/脚本使用：

```js
inbox.unread({ limit })                 // { ok, items, count }
inbox.list({ status, limit })           // status: 'all' | 'unread' | 'awaiting-reply'
inbox.markRead(ids)                     // { ok, marked, readIds }
inbox.reply({ requestId, message })     // 追加到 client/replies.jsonl，并标记该请求已读
inbox.panel()                           // { ok, total, unread, awaitingReply, recentUnread }
```

store 不可用时每个方法都返回 `{ ok:false, code:'E_NO_STORE' }`，不抛错。

同一个对象还以 `agentSoftwareClient` 名字注册（roles 插件解析角色工具集时探测这个名字），并带 `plugin` / `tools` 字段作标记；两个名字指向同一实例，不要分别修改。

## 通道与降级

| 通道 | 何时投递 | 缺失时 |
| --- | --- | --- |
| 收件箱（必需） | 总是，先写 | `agentSoftwareStore` 缺失 → `E_NO_STORE`，工具失败 |
| DSH 会话 | 配置 `deliverToSession !== false` 且 `agents` 服务可用 | `agents` 缺失/找不到会话/`followup` 抛错 → `session.delivered:false` + 错误码，**工具仍成功** |
| 邮件 | 配置了 `notifyEmail` 且探测到 `agentSoftwareEmail`（或 `agentSoftwareMail`）服务 | 未配置/没装插件 → `email.code:'E_NO_EMAIL'`；发送抛错 → `E_EMAIL`，**工具仍成功** |

会话投递从调用方 Agent 的 `session.header.parentSession` 一路向上找活着的 Agent（公司角色是子代理），找不到就退到任一顶层会话；消息以 `user` 角色 + `source.kind='agent-software-client'` 通过 `agent.followup()` 入队。DSH 的 `createUserMessage` 可加载时优先用它，否则用结构等价的普通对象。

## 等待回复

`askReply=true`：

1. 先立即查一次 `client/replies.jsonl`；
2. 没查到就每 `replyPollMs` 查一次，直到 `timeoutMs`（夹在 `minTimeoutMs`–`maxTimeoutMs` 之间，默认 `defaultTimeoutMs`）；
3. 超时返回 `{ ok:true, replied:false, timedOut:true }`；回复文件坏掉不抛错，返回 `replied:false` 并带 `warning`。

回复由人/面板/脚本写：`inbox.reply({ requestId, message })`，或直接往 `client/replies.jsonl` 追加一行。这是轮询而不是长连接，所以 Host 重启、面板关闭都不影响等待语义（超时即返回）。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `deliverToSession` | `true` | 是否同时投递进 DSH 会话。 |
| `notifyEmail` | `''` | 客户邮箱；空表示不发邮件。 |
| `defaultTimeoutMs` | `120000` | 默认等待上限。 |
| `minTimeoutMs` / `maxTimeoutMs` | `1000` / `600000` | 允许的等待区间。 |
| `replyPollMs` | `1000` | 回复轮询间隔。 |
| `maxMessageChars` | `8000` | 单条消息上限，超出截断。 |

## 面板

设置页由 `Config` 自动生成；「客户收件箱」的数据入口是 `agentSoftwareClientInbox` 服务：`unread()` / `panel()` 给出未读数和最近未读，`reply()` 写回复。P1 不做 Web 交互面板（需要 client bundle，见 `docs/ARCH.md` 的 P3）。

## 测试

```sh
node --test packages/agent-software-tools-client/test/*.test.mjs
```

24 项，全部用内存 store / roles / clock / agents 桩，不启动 DSH、不联网、不发真实邮件。
