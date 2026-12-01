# agent-software-tools-time

给模拟公司里的角色看时间、休息和设提醒：`get_time`、`take_rest`、`set_reminder`；另有一个只给人类主会话用的 `set_clock`（设定/跳班/暂停虚拟时间）。

时间只来自 `companyClock`；提醒存在 `roles/<roleId>/reminders.json`，到点通过 `clock.scheduleTimer()` 触发，写入角色收件箱并唤醒对方。所有工具返回 `{ ok, ... }`，失败时是 `{ ok:false, code, error }`。

## 工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `get_time` | `{}` | 返回模拟时间 `now`、中文 `human`、班次 `shift` 和待触发提醒 `reminders`。**不要求角色身份**：`companyClock` 可用就成功；有角色时附带该角色的提醒，没有角色时 `roleId:null`、`reminders:[]`。 |
| `take_rest` | `{ minutes }` | 把角色状态置为 `resting`，将模拟时钟直接推进到 `now + minutes`，结束后恢复休息前的状态。 |
| `set_reminder` | `{ at, text }` | 在 `at`（ISO 时间）安排一条提醒；触发时标记 `firedAt`、写入收件箱、唤醒角色。 |
| `set_clock` | `{ action, at? }` | **只允许人类主会话**（角色调用返回 `E_ROLE_CALLER`）。`action=set` 用 `at`（ISO/epoch）设定模拟时刻；`skipToShiftEnd` 跳到当天下班；`skipToNextShift` 跳到下一个上班（会跨天）；`pause` / `resume` 暂停或恢复计时。返回 `{ ok:true, action, target, before, after }`。 |

`get_time` 的返回形状：

```json
{
  "ok": true,
  "now": { "date": "2026-11-27", "time": "14:05", "iso": "...", "dayIndex": 1, "phase": "working" },
  "human": "2026-11-27 14:05（班内）",
  "shift": { "startHour": 8, "endHour": 18, "nextShiftStart": "...", "nextShiftEnd": "..." },
  "reminders": [{ "id": "rem-...", "at": "...", "text": "..." }],
  "roleId": "role-a"
}
```

`phase` 的中文映射：`working=班内`、`off=班外`、`paused=暂停`。`shift` 来自 `clock.panel?.()`：没有 `panel()`（或它抛错）时是 `null`，四个字段各自缺失时为 `null`。

`reminders` 只列 `firedAt == null` 且 `at >= now.iso` 的项，按 `at` 升序，最多 20 条。`reminders.json` 坏掉时 `get_time` 明确降级：`reminders:[]` 并附 `remindersError: { code:'E_STORE', error }`，不会失败。

`set_reminder` 的返回形状：`{ ok:true, id, at, text, immediate }`。`at` 已过去时 `immediate:true`——clock 会在微任务里立刻回调，插件照样先落盘再注册 timer。

## 模拟时间与 `take_rest` 语义

`companyClock` 的模拟时间是 **1:1 真实流逝** 的，所以休息不是真的等 N 分钟，而是**把模拟时钟直接跳到休息结束**（`clock.setTime(restEnd)`）。这带来两个直接后果：

1. 休息期间到期的提醒/定时器会在跳时间的那一刻**立刻触发**（clock 的 `setTime()` 会先跑到期 timer，并可能发出 hour/shift/day-change 事件）。
2. `take_rest` 立即返回，`restedFrom`/`restedTo` 记录的是跳转前后的模拟时刻；跳转失败时仍返回 `ok:true`，并附 `warning: { code, error }`。

流程：读 `clock.now()` → 计算 `restEnd` → 通过 roles 把状态置 `resting`：优先 `roles.setState?.(roleId,'resting')`，否则 `roles.markResting?.(roleId)`，再否则用 P1 roles 真实提供的 `roles.suspend(roleId)`（其语义就是置 `resting`）→ 写 `rest.json` → `clock.setTime(restEnd)` → 用同样的探测恢复休息前的 state（`idle` 走 `roles.resume(roleId)`）。状态设置失败不影响休息记录与时间推进，结果里 `stateApplied:false`、`stateCode` 说明原因。

返回：

```json
{
  "ok": true,
  "from": "14:05",
  "to": "14:35",
  "restedFrom": "2026-11-27T14:05:00.000Z",
  "restedTo": "2026-11-27T14:35:00.000Z",
  "minutes": 30,
  "state": "resting",
  "stateRestored": true,
  "restCount": 1,
  "stateApplied": true
}
```

## 数据

| 路径 | 内容 |
| --- | --- |
| `roles/<roleId>/reminders.json` | `{ roleId, updatedAt, items: [{ id, at, text, createdAt, timerId, firedAt }] }`；`firedAt` 初值 `null`。 |
| `roles/<roleId>/rest.json` | `{ roleId, rests: [{ from, to, minutes, at, stateApplied, stateCode? }] }`，只保留最近 50 条。 |
| `roles/<roleId>/inbox.jsonl` | 提醒触发时追加一行：`{ id, ts, kind:'reminder', from:'system', fromName:'提醒', to, message, reminderId }`。 |

`set_reminder` 的清理规则：新增后若总数超过 `maxReminders`，先删**最旧的已触发项**；未触发项永不删除，若未触发数已达上限则返回 `E_REMINDER_LIMIT`。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `maxReminders` | `100` | 每个角色未触发提醒的上限；已触发旧记录会先被清理。 |
| `maxTextChars` | `500` | 单条提醒正文上限（字符），超长返回 `E_BAD_ARGS`。 |
| `maxRestMinutes` | `480` | `take_rest` 允许的最长分钟数，超出返回 `E_BAD_ARGS`。 |

## 降级路径

| 情况 | 行为 |
| --- | --- |
| `companyClock` 缺失，或没有 `now()` | 三个工具都返回 `E_NO_CLOCK`。 |
| `companyClock` 没有 `panel()` / `panel()` 抛错 | `get_time` 仍成功，`shift:null`。 |
| `companyClock` 没有 `setTime()` | `take_rest` 返回 `E_NO_CLOCK`。 |
| `agentSoftwareStore` 缺失 | `take_rest` / `set_reminder` 返回 `E_NO_STORE`；`get_time` 仍成功，`reminders:[]`。 |
| `agentSoftwareRoles` 缺失，或 `resolveCaller()` 映射不到 | `take_rest` / `set_reminder` 返回 `E_NO_ROLE`；`get_time` 仍成功，`roleId:null`、`reminders:[]`。 |
| roles 服务没有任何状态设置方法（既无 `setState`/`markResting`，也无 `suspend`/`resume`） | 休息记录与时间推进照常，`stateApplied:false`、`stateCode:'E_NO_STATE_SETTER'`，`stateRestored:false`。 |
| `roles.setState()` 抛错或 reject | 同上但 `stateCode:'E_STATE_FAILED'`。 |
| `reminders.json` 坏 JSON | `get_time` 降级为空列表 + `remindersError`；`set_reminder` 返回 `E_STORE`（不覆盖坏文件，core 的 `readJson` 已按约定备份）。 |
| `clock.scheduleTimer()` 抛错 | `set_reminder` 回滚刚写的记录并返回 `E_NO_CLOCK`。 |
| `roles.wake()` 缺失、抛错或 reject | 提醒触发仍成功（`firedAt` 已写、收件箱已写），只记日志。 |

## 面板

当前时间与待触发提醒**不需要新面板**：`companyClock.panel()` 已经给出 `now`、`running`、`paused`、`timers`、`nextShiftStart`、`nextShiftEnd`，本插件把每个角色的提醒写在 `roles/<roleId>/reminders.json`，读它即可列出提醒。

本插件在 DSH 设置页暴露上面的三个配置项（由 `Config` 自动生成表单）。P1 不做 Web 面板（见 `docs/ARCH.md` 的 P3「面板打磨」）。

## 可选服务 `agentSoftwareTime`

`ctx.provide('agentSoftwareTime', { plugin, tools, panel(roleId) })`：roles 插件解析角色工具集时探测它；`panel(roleId)` 返回 `{ ok, now, shift, reminders, remindersError? }`，clock 缺失时 `ok:false, code:'E_NO_CLOCK'` 但对象仍然可读，不抛错。

## 测试

```sh
node --test packages/agent-software-tools-time/test/*.test.mjs
```

测试只用内存版 store / roles / clock 桩，不启动 DSH、不联网、不碰真实文件系统。clock 桩按 `packages/agent-software-clock/lib/clock.js` 的语义实现：`scheduleTimer` 对已过期时间走 `queueMicrotask`，`setTime` 先触发到期 timer，`cancelTimer` 返回 boolean，`panel()`/`now()` 可取。
