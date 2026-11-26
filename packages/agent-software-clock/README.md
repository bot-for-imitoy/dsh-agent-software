# agent-software-clock

AgentSoftware 插件族的**模拟公司时钟**，提供 Cordis 服务 `companyClock`，依赖 `agentSoftwareStore` 保存事件时间线。

## 它做什么

- 模拟时间按真实时间 **1:1** 流逝（不加速）；`tickMs` 可配，默认 1000ms；
- 班次窗口 `startHour`–`endHour`（默认 08:00–18:00），时区 `timezone` 可配（默认宿主时区）；
- `phase`：`working`（在班）、`off`（下班/停摆）、`paused`（手动暂停）；
- 事件：`shift-start` / `shift-end` / `hour` / `day-change` / `timer`，**只做定向投递**（通过服务的 `.on()`），不做任何 token 过滤层；
- 每个事件写一行到 `events/<YYYY-MM-DD>.jsonl`，`timeline()` 读它做回放；
- **手动跳班**：`skipToShiftEnd()` / `skipToNextShift()` 直接修改模拟时间，并触发与正常 tick 相同的边界事件（P1 的"跳班"按钮后端）；
- 面板数据：当前模拟时间、班次、暂停/继续、跳班、时间线、定时器。

## 服务契约（SPEC-P1 §2.2）

```js
ctx.companyClock
  .now()                       // { date, time, iso, dayIndex, phase }
  .start() / .pause() / .resume() / .stop()
  .setTime(iso)
  .skipToShiftEnd()            // → now()
  .skipToNextShift()           // → now()
  .scheduleTimer(atIso, cb)    // id；已过期则 microtask 立即回调
  .cancelTimer(id)             // boolean（可选返回值）
  .timeline({ from, to, limit })
  .on(event, handler)          // () => unsubscribe
  // 末尾追加
  .tick()                      // 按真实流逝推进一次（测试/宿主驱动）
  .panel()
  .dispose()
```

实现补充：

- `pause()` 冻结模拟时间，`now().phase === 'paused'`；`resume()` 从冻结处继续，不会补算暂停期间的真实时间（模拟时间不"欠账"）。
- `skipToShiftEnd()` 取**严格晚于当前**的 `endHour:00`（已下班则跳明天）；`skipToNextShift()` 同理取 `startHour:00`，跨天时触发 `day-change`。
- 一次跳过跨越多个整点时只发一条 `hour` 事件（带 `crossedHours`），避免时间线被刷屏。
- 定时器按**模拟时间**判定到期；暂停期间不会触发。事件先落地再回调，回调抛错只记日志，不影响时钟。
- `dayIndex` 从插件加载当天算第 1 天；`setTime()` 往回改会得到 ≤0 的值（忠实反映回放）。

## 数据

只写 `events/<YYYY-MM-DD>.jsonl`（通过 `agentSoftwareStore`），每条形如：

```json
{"event":"shift-start","ts":"2026-01-05T00:00:00.000Z","at":"2026-01-05T00:00:01.000Z","date":"2026-01-05","time":"08:00","phase":"working","from":"07:59","to":"08:00"}
```

## 设置

`tickMs`、`startHour`、`endHour`、`timezone`、`autoStart`。非法配置在 `apply()` 直接抛 `E_CONFIG`（例如 `endHour <= startHour`、未知 IANA 时区、`tickMs` 越界），不会跑到一半才失败。

## 集成注意

- **必须在 agent-software-core 之后加载**（`inject = ['agentSoftwareStore']`，DSH 会保证依赖就绪）。
- roles 通过 `companyClock.on('shift-end', ...)` 订阅日终；如果 roles 先加载，用 `ctx.inject(['companyClock'], ...)` 延迟订阅。
- 同一个 profile 只能有一个 `companyClock`；重复注册抛 `E_SERVICE_EXISTS`。
- 模拟时间**不持久化**：DSH 重启后从真实时间重新开始。P1 不做跨重启回放（事件文件仍在，`timeline()` 可查历史）。

## 测试

```sh
node --test packages/agent-software-clock/test/*.test.mjs
```

测试用可控 `now()` 和假 interval，不启动 DSH、不联网、不依赖真实时钟。
