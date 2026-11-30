# P1 状态（2026-11-27）

## 已完成

| 包 | 工具 | 单测 |
| --- | --- | --- |
| `agent-software-core` | — | 27 |
| `agent-software-clock` | — | 49 |
| `agent-software-roles` | `hire_role`、`list_templates` | 33 |
| `agent-software-computers` | — | 36 |
| `agent-software-tools-talk` | `talk`、`talk_group`、`list_roles` | 24 |
| `agent-software-tools-client` | `talk_to_client` | 24 |
| `agent-software-tools-todo` | `todo_add/list/update/delete` | 33 |
| `agent-software-tools-note` | `note_write/read/list/search` | 49 |
| `agent-software-tools-time` | `get_time`、`take_rest`、`set_reminder` | 61 |
| `agent-software-app` | — | 8 |

跨包集成测试 `test/integration/activation.test.mjs`：8 项，覆盖十个插件在同一 Cordis 上下文激活、服务与工具注册、招聘起步、招聘后角色跑通 todo/note/time/talk 全链路、无 core 时降级。

## 怎么验

```sh
node --test packages/*/test/*.test.mjs test/integration/*.test.mjs   # 665 项（2026-11-30）
```

装进一个临时 profile 试装（不动正在用的 DSH）：

```sh
export DSH_HOME=/tmp/dsh-as-home
dsh plugin --profile web add /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-*
dsh web --port 3912 --no-open --host 127.0.0.1
```

## 已知缺口（写代码前先读）

1. 没有交互式网页面板，只有 DSH 自动生成的设置页 + 各服务的 `panel()` 快照。
2. 虚拟时刻与日期持久化在 `clock.json`，DSH 重启后继续；停机期间模拟时间冻结（不按真实时间补算）。
3. 重启后 `todos.json` / `reminders.json` 里未到点的提醒不会自动重排。
4. 日终总结是 roles 按当天 inbox/wakes 自动整理的，不是角色自己写的。
5. `list_roles` 需要角色身份：人类主会话调用返回 `E_NO_ROLE`，公司级只读视图留给 P2 的 `taskview`。
6. P1 只实现了 `local` 电脑后端；容器/虚拟机后端、远程连接在 P2/P3。

## 下一步

P2：`tools-pc`、`computer-docker`、`computer-podman`、`computer-qemu`、`computer-lxc`、`tools-hr`、`tools-email`、`tools-skill`、`tools-taskview`、`tools-memory`。
