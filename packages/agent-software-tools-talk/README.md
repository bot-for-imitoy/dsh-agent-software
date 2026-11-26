# agent-software-tools-talk

让模拟公司里的角色互相说话：`talk`、`talk_group`、`list_roles`。

消息写进接收方的收件箱 `roles/<roleId>/inbox.jsonl`，随后通过 `agentSoftwareRoles.wake(roleId, { title, body })` 唤醒对方（roles 自己也会记一条 `kind:'task'` 的收件箱记录）；唤醒失败不影响投递（消息已经落盘）。同一发送者短时间内重复发送同样内容会被去重，去重既看进程内缓存，也回看收件箱尾部，所以 Host 重启后仍然有效。

## 工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `talk` | `{ to, message }` | 给一个角色投递消息并唤醒；`to` 可以是 roleId，也可以是唯一的角色名。立即返回，不等对方处理。 |
| `talk_group` | `{ group, message }` | 按 `groups.json` 群发，跳过自己、不存在的成员和窗口内重复内容。 |
| `list_roles` | `{}` | 列出角色 id / 名字 / 岗位 / 状态，并标出自己。 |

返回值统一 `{ ok, ... }`；失败时是 `{ ok:false, code, error }`。

投递与唤醒是两件事：消息先落盘，再 `await roles.wake()`（它只等到收件箱受理，不等角色跑完）。唤醒失败不会让投递失败，返回 `woken:false` + `wakeError:{ code, error }`（`talk_group` 是 `wakeErrors:[...]`），常见码 `E_ROLE_RESTING` / `E_ROLE_OFFLINE` / `E_NO_SESSION` / `E_NO_WAKE`。

## 数据

| 路径 | 内容 |
| --- | --- |
| `roles/<roleId>/inbox.jsonl` | 收件箱，一行一条：`{ id, ts, at, date, time, kind, from, fromName, to, title, body, message, group? }`，`kind` 为 `talk` 或 `group`。`title`/`body` 与 roles 插件的收件箱记录字段对齐，`at/date/time` 取自 `companyClock`。 |
| `groups.json` | 群组定义：`{ groups: { [name]: { members: string[], description?: string } } }`。也接受省略 `groups` 外层的写法。 |

`groups.json` 不存在时，插件用配置里的 `defaultGroups` 初始化一次；文件已存在时永不覆盖，手写成员表即生效。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `dedupeWindowMs` | `60000` | 同发送者、同收件人、同内容的去重窗口；`0` 表示不去重。 |
| `wakeMaxChars` | `2000` | 唤醒消息正文的上限；超出时只发截断版摘要，完整正文始终在收件箱。 |
| `defaultGroups` | `{}` | 首次写入 `groups.json` 的群组默认值。 |

## 降级路径

| 情况 | 行为 |
| --- | --- |
| `agentSoftwareStore` 缺失 | `talk` / `talk_group` 返回 `E_NO_STORE`；`list_roles` 不受影响。 |
| `agentSoftwareRoles` 缺失 | 返回 `E_NO_ROLE`（无法确定调用角色，也不列角色）。 |
| `resolveCaller()` 返回空 | 返回 `E_NO_ROLE`；绝不用会话 id 猜角色。 |
| 收件人不存在 | `E_NO_TARGET`，并附 `available` 角色 id 列表。 |
| 群组不存在 | `E_NO_GROUP`，并附 `available` 群组名。 |
| `roles.wake()` 缺失或抛错 | 投递仍然成功，返回值带 `woken:false`，只记日志。 |
| `groups.json` 坏 JSON | `store.readJson` 会按 core 约定备份并抛错；这里捕获后退回 `defaultGroups`。 |

## 面板

本插件在 DSH 设置页暴露上面的配置项（由 `Config` 自动生成表单）。群组本身是共享数据（`groups.json`），在 P1 由用户直接编辑该文件或由 future UI 编辑；逐个角色的收件箱属于数据目录，P1 不做 Web 面板（见 `docs/ARCH.md` 的 P3「面板打磨」）。

## 可选服务 `agentSoftwareTalk`

`ctx.provide('agentSoftwareTalk', ...)`：`{ plugin, tools, panel() }`。`agentSoftwareRoles` 在解析角色工具集时会探测这个名字（与「工具已注册」二者任一即可），`panel()` 返回 `{ ok, groups: [{ name, members, description }], dedupeWindowMs, wakeMaxChars }` 供设置页/未来 UI 使用。

## 测试

```sh
node --test packages/agent-software-tools-talk/test/*.test.mjs
```

测试只用内存版 store / roles 桩，不启动 DSH、不联网。
