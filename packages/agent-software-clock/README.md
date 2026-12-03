# agent-software-clock

AgentSoftware 插件族的**模拟公司时钟**，提供 Cordis 服务 `companyClock`，依赖 `agentSoftwareStore` 保存事件时间线与虚拟日历状态。

## 它做什么

- 模拟时间按真实时间 **1:1** 流逝（不加速）；`tickMs` 可配，默认 1000ms；
- **虚拟日期系统**：`now()` 暴露 `date`（YYYY-MM-DD）、`time`、`dayIndex`（第几天，anchor 日期为第 1 天）、`phase`、`nextShiftStart`、`nextShiftEnd`；
- **首次启动从上班时刻开始**：没有 `clock.json` 时，虚拟时间固定为**当天 `startHour`（默认 08:00）**，`anchorDate`=当天、`dayIndex=1`；即使宿主已经过了 18:00 也一样，首次 tick 会落在工作时段。之后按真实时间 1:1 走。`initializeAtShiftStart: false` 可恢复旧行为（从宿主当前时刻开始）；已有 `clock.json` 时始终恢复持久化时刻。
- 班次窗口 `startHour`–`endHour`（默认 08:00–18:00），时区 `timezone` 可配（默认宿主时区）；
- `phase`：`working`（在班）、`off`（下班/停摆）、`paused`（手动暂停）；
- **下班后自动跳天**：`shift-end` 后等待所有未退休角色离开 `working`/`resting`，再把虚拟时间推进到**下一天 `startHour`（默认 08:00）**；这不是时间加速，也没有「快进 N 小时」；
- **空闲跳天（不再空转）**：全员空闲且**任务队列为空**时，先生成当日日终总结，再跳过当天剩余时间直接进入下一天。**无宽限期**：先查队列，真空才跳；同一天最多跳一次（`autoSkipIdleDay`，默认开）；
- **无任务自动等待**：每天上班（`shift-start`）时任务队列没有待办任务，公司自动暂停——时钟停走、面板明确显示「等待任务（Waiting for tasks）」，看起来不像坏了；新任务或客户消息到达（`notifyWorkArrived`）自动恢复。手动暂停不会被自动恢复（`autoPauseWithoutWork`，默认开）；
- **公司创建即运行**：创建时 CEO 持有「客户沟通」开局任务（roles 侧 `registerDefaultRoles` 幂等写入），队列非空 → 不会自动暂停；
- 事件：`shift-start` / `shift-end` / `hour` / `day-change` / `day-advance` / `timer`，**只做定向投递**（通过服务的 `.on()`），不做任何 token 过滤层；
- 每个事件写一行到 `events/<YYYY-MM-DD>.jsonl`，`timeline()` 读它做回放；
- **手动跳班**：`skipToShiftEnd()` / `skipToNextShift()` 直接修改模拟时间，并触发与正常 tick 相同的边界事件；`advanceToNextDay()` 强制到次日的 `startHour`；
- 虚拟时刻持久化到 `clock.json`，DSH 重启后 `date`/`dayIndex` 不重置（停机期间冻结）；
- 面板数据：当前模拟日期/第几天、班次、自动跳天状态、暂停/继续、跳班、时间线、定时器。

## 服务契约（SPEC-P1 §2.2）

```js
ctx.companyClock
  .now()                       // { date, time, iso, dayIndex, phase, nextShiftStart, nextShiftEnd }
  .start() / .pause() / .resume() / .stop()
  .setTime(iso)
  .skipToShiftEnd()            // → now()
  .skipToNextShift()           // → now()
  .advanceToNextDay()          // → now()，强制跳到次日 startHour
  .scheduleTimer(atIso, cb)    // id；已过期则 microtask 立即回调
  .cancelTimer(id)             // boolean（可选返回值）
  .timeline({ from, to, limit })
  .on(event, handler)          // () => unsubscribe
  // 末尾追加（roles 协作）
  .setOccupancyProbe(fn)       // () => boolean | { busy, working, resting, total }；返回 disposer
  .setTaskQueueProbe(fn)       // () => { pending, total } | number | boolean；"队列里还有活吗"；返回 disposer
  .notifyWorkArrived({ source })  // 新任务/客户消息到达：自动恢复"等待任务"暂停
  .notifyShiftEndProcessed({ date })  // roles 的日终 wrap 完成后调用
  .tick()                      // 按真实流逝推进一次（测试/宿主驱动）
  .panel()
  .dispose()
```

实现补充：

- `pause()` 冻结模拟时间，`now().phase === 'paused'`，并取消待执行的自动跳天；`resume()` 从冻结处继续，不会补算暂停期间的真实时间（模拟时间不"欠账"）。
- `skipToShiftEnd()` 取**严格晚于当前**的 `endHour:00`（已下班则跳明天）；`skipToNextShift()` 同理取 `startHour:00`，跨天时触发 `day-change`。
- `advanceToNextDay()` 的落点是**下一天**的 `startHour`（不是 18:00）。班内调用会先补发 `shift-end`，让 roles 完成日终 wrap。
- 一次跳过跨越多个整点时只发一条 `hour` 事件（带 `crossedHours`），避免时间线被刷屏。
- 定时器按**模拟时间**判定到期；暂停期间不会触发。事件先落地再回调，回调抛错只记日志，不影响时钟。
- `dayIndex` 从首次加载（或上次持久化）的 anchor 日期算第 1 天；`setTime()` 往回改会得到 ≤0 的值（忠实反映回放）。

## 自动循环（详细语义见 `docs/CLOCK-DAY-CYCLE.md`）

```
班内：全员空闲 && 任务队列为空（无宽限期）
  → 生成当日日终总结（shift-end → roles wrap，按 角色×日期 防重复）
  → 跳过当天剩余时间 → 下一天 startHour (08:00)
  → day-advance → day-change → hour → shift-start
  → 队列仍为空？ → 自动暂停"等待任务"（面板可见；新任务/客户消息到达自动恢复）
否则（18:00 正常下班）
  → roles 日终 wrap → notifyShiftEndProcessed()
  → 等待所有未退休角色都不在 working/resting（每 idlePollMs 轮询）
  → 跳到下一天 startHour (08:00) → 同上的"等待任务"检查
```

- 等待上限 `maxWaitMs`（默认 30 分钟）：超时记 warning 并**按当前状态强制推进**（`day-advance.reason === 'timeout'`），避免整家公司卡死。
- 同一天的自动跳天最多一次；重复的 `shift-end` 不会产生第二条 `day-advance`。
- 落点在开始等待时算好：等待跨过午夜仍落在「下班日之后的 08:00」，不会因为当前已是次日而再跳一天；若落点已过去则取下一个未来 `startHour`，不回拨。
- 等待状态不持久化：若在等待窗口内重启，不会补跳；下一次 `shift-end` 重新等待。
- 暂停/停止会取消等待；`resting` 角色也会阻塞日历，直到 `resume` 或超时。
- clock **不依赖 roles**：roles 在绑定时安装 occupancy 探针并调用通知方法，依赖方向是 roles → clock。

## 数据

写 `events/<YYYY-MM-DD>.jsonl`（通过 `agentSoftwareStore`），每条形如：

```json
{"event":"shift-start","ts":"2026-01-05T00:00:00.000Z","at":"2026-01-05T00:00:01.000Z","date":"2026-01-05","time":"08:00","phase":"working","dayIndex":1,"from":"07:59","to":"08:00"}
```

自动跳天事件：

```json
{"event":"day-advance","ts":"2026-01-06T00:00:00.000Z","at":"2026-01-05T10:00:02.000Z","date":"2026-01-06","time":"08:00","phase":"working","dayIndex":2,"from":"2026-01-05","to":"2026-01-06","fromDayIndex":1,"reason":"auto","waitedMs":2000,"timedOut":false,"fromTime":"18:00","toTime":"08:00"}
```

另写 `clock.json` 保存虚拟时刻与 anchor：

```json
{"version":1,"simMs":1767657600000,"anchorDate":"2026-01-05","date":"2026-01-06","time":"08:00","dayIndex":2,"savedAt":"2026-01-05T10:00:02.000Z"}
```

保存时机：跳天、手动跳班、暂停/停止/卸载，以及运行中最多每 30 秒一次。重启后从保存的虚拟时刻继续，**停机期间冻结**；损坏的 `clock.json` 记 warning 后按首次启动处理。

## 设置

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `tickMs` | 1000 | 采样间隔（100–60000），不改变 1:1 流速。 |
| `startHour` | 8 | 上班时刻，也是自动跳天落点。 |
| `endHour` | 18 | 下班时刻，必须大于 `startHour`。 |
| `timezone` | 宿主时区 | 虚拟日期与班次使用的 IANA 时区。 |
| `autoStart` | true | 插件加载后立即开始计时。 |
| `initializeAtShiftStart` | true | 首次启动（无 `clock.json`）时从当天 `startHour` 开始；false 表示从宿主当前时刻开始。 |
| `autoAdvanceDay` | true | 下班后是否自动跳天。 |
| `idlePollMs` | 5000 | 等待全员空闲的轮询间隔（100–300000）。 |
| `maxWaitMs` | 1800000 | 等待上限（1000–86400000），超时警告后强制推进。 |

非法配置在 `apply()` 直接抛 `E_CONFIG`（例如 `endHour <= startHour`、未知 IANA 时区、`tickMs`/`idlePollMs`/`maxWaitMs` 越界），不会跑到一半才失败。

## 集成注意

- **必须在 agent-software-core 之后加载**（`inject = ['agentSoftwareStore']`，DSH 会保证依赖就绪）。
- roles 通过 `companyClock.on('shift-end', ...)` 订阅日终，并通过 `setOccupancyProbe()` / `notifyShiftEndProcessed()` 与自动跳天协作；如果 roles 先加载，用 `ctx.inject(['companyClock'], ...)` 延迟订阅。
- 同一个 profile 只能有一个 `companyClock`；重复注册抛 `E_SERVICE_EXISTS`。
- 首次启动（无 `clock.json`）默认把虚拟时间设为**当天 `startHour`**（默认 08:00），`dayIndex=1`；`initializeAtShiftStart: false` 时退回「从宿主当前时刻开始」的旧行为。已有 `clock.json` 时恢复持久化时刻，初始化配置不再生效。

## 测试

```sh
node --test packages/agent-software-clock/test/*.test.mjs
```

测试用可控 `now()` 和假 interval，不启动 DSH、不联网、不依赖真实时钟；`day-cycle.test.mjs` 覆盖全 idle 跳天、working 等待、超时、暂停、手动覆盖、幂等、事件顺序与重启持久化；`initialization.test.mjs` 覆盖首次启动落在当天 08:00、18:00 后仍从 08:00 开始、时区、`initializeAtShiftStart: false` 旧行为与 `clock.json` 恢复优先。
