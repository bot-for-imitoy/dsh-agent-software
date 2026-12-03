# 虚拟日期与自动跳天（Clock Day Cycle）

本文说明 `agent-software-clock` 的**虚拟日历**语义，以及下班后「全员空闲 → 下一天 08:00」的自动跳天。它**不是时间加速**：班次内模拟时间始终按真实时间 1:1 流逝，只有跨日的瞬间是一次显式跳转。

## 1. 两个概念

| 概念 | 含义 |
| --- | --- |
| 时间流逝 | 模拟时刻按真实时间 1:1 前进（`tickMs` 只是采样间隔，不改变速度）。 |
| 虚拟日历 | `date` / `dayIndex` 从插件首次加载的日期起算；下班后等待全员空闲，再把日历推进到下一天上班时刻。 |

自动跳天只改「日历位置」，不会让班内时间变快，也不会跳过班次内的整点事件。

## 2. 对外快照

```js
ctx.companyClock.now()
// {
//   date: '2026-01-05',          // 虚拟日期 YYYY-MM-DD（按 timezone）
//   time: '18:00',              // 虚拟时刻 HH:mm
//   iso: '2026-01-05T18:00:00.000Z',
//   dayIndex: 1,                // 第几天（anchor 日期 = 第 1 天）
//   phase: 'working' | 'off' | 'paused',
//   nextShiftStart: '2026-01-06T08:00:00.000Z',
//   nextShiftEnd: '2026-01-05T18:00:00.000Z',
// }
```

`panel()` 额外返回：

```js
{
  now, date, time, dayIndex, running, paused, pauseReason, waitingForTasks, tickMs,
  startHour, endHour, timezone,
  initializeAtShiftStart,
  nextShiftStart, nextShiftEnd,
  autoAdvance: {
    enabled: true,
    waiting: false,              // 是否正在等全员空闲
    forDate: null,               // 等待的是哪一天的下班
    since: null,                 // 开始等待的真实时刻（ISO）
    idlePollMs: 5000,
    maxWaitMs: 1800000,
    lastProbe: { busy, working, resting, total, source, at },
    last: { from, to, dayIndex, at, reason, waitedMs, timedOut } | null,
  },
  nextAdvance: { at, date, dayIndex, reason } | null,
  taskQueue: { pending, known, total, source, at } | null,   // 任务队列探针现读
  autoSkip: { enabled, last: { from, to, reason: 'idle-skip', queue, occupancy, ... } | null },
  autoPause: { enabled },
}
```

`pauseReason`：`null` | `'manual'` | `'waiting-for-tasks'`；`waitingForTasks` 是面板
显示「等待任务」的直接依据。

## 3. 自动跳天状态机

```
            18:00 shift-end
                  │
                  ▼
        roles 日终 wrap（写期刊/压缩 context）
                  │  notifyShiftEndProcessed()
                  ▼
        等待：所有未退休角色都不在 working / resting
          ├─ 有 working/resting → 每 idlePollMs 再查
          └─ 全部 idle/offline/retired → 跳下一天 startHour（默认 08:00）
                  │
                  ▼
        day-advance → day-change → hour → shift-start
                  │
                  ▼
        roles 把 offline 角色恢复 idle，进入新一天
```

规则：

- **触发点**：只有 `shift-end`（默认 18:00）才会启动等待。正常 tick、`skipToShiftEnd()` 都算。
- **等待条件**：所有**未退休**角色都不在 `working` 或 `resting`。`idle`、`offline` 视为空闲；`retired` 不参与。
- **轮询**：等待期间每 `idlePollMs`（默认 5000ms）检查一次；roles 的 wrap 完成通知会让下一次 tick **立即**检查，不必等满一个轮询周期。
- **跳转目标**：**下一天**的 `startHour`（默认 08:00），不是 18:00，也不是「当前 +24h」到同一时刻。落点在**开始等待时**就算好：即使等待跨过午夜（例如角色处理到 01:00），仍然落在「下班日之后的那个 08:00」，不会因为当前日期已经是次日而再跳一天；若该落点已经过去（等待超过约 14 小时），则落到下一个未来的 `startHour`，绝不回拨。
- **`nextAdvance`**：等待中显示实际落点；未等待时显示「下一次下班后的次日 `startHour`」。
- **超时（推荐行为）**：等待超过 `maxWaitMs`（默认 30 分钟）时记 warning，并**按当前状态强制推进**。理由：日终 wrap 已经完成，卡在等待通常意味着某个角色状态异常；继续冻结日历会让整家公司停摆，而强制推进仍可通过 `day-advance` 的 `timedOut: true` 和 `reason: 'timeout'` 追溯。若部署需要「宁可停摆也不跳」，应改为保持并人工处理，当前实现不提供该开关。
- **幂等**：同一天的自动跳天最多发生一次。重复的 `shift-end`（例如回放后再次跨过 18:00）不会产生第二条 `day-advance`。手动 `advanceToNextDay()` 每次调用都会前进一天。
- **暂停/停止**：`pause()` / `stop()` 会取消等待；暂停期间 `tick()` 不推进，也不会补算暂停期间的真实时间。`resume()` 不会重新武装已取消的等待，下一次 `shift-end` 才会。
- **手动覆盖**：`advanceToNextDay()` 立即跳到下一天 `startHour`（暂停中也生效）；`skipToNextShift()` 跳到下一个上班边界并取消等待。

## 3A. 不再空转：空闲跳天与「等待任务」（2026-12-03）

上游 Java 版的两条时钟行为，在这里由 clock 的**自动化**（探针由 roles 单向安装）复刻：

```
班内 tick：
  全员空闲（占用探针：无 working/resting，且角色池非空）
  && 任务队列为空（队列探针：pending=0；无探针=未知，绝不跳）
    → 生成当日日终总结（emit shift-end → roles wrap，按 角色×日期 防重复）
    → 跳过当天剩余时间 → 下一天 startHour（同 §3 的事件顺序，同一天只跳一次）

每天上班（shift-start，任意来源：自然 tick / 自动跳天 / 手动跳班）：
  任务队列没有待办任务 → 自动暂停：pauseReason='waiting-for-tasks'，
  面板显示「等待任务（Waiting for tasks）」；时钟真的停走（tick 不推进）
  新任务（assign/wake）或客户消息（reply_to_role）→ notifyWorkArrived 自动恢复
  （手动 pause('manual') 不会被自动恢复）
```

要点：

- **无宽限期（既定设计）**：不等待、不观察一段时间——先查任务队列，真空才跳。
- **日终总结防重复**：空闲跳天先生成总结再跳；`advanceToNextDay()`、正常 18:00
  `shift-end` 等任何路径对**同一日期**再次触发 wrap，都不会生成第二份总结
  （roles 的 `dailyWrap` 按 角色×日期 记账，`alreadyWrapped: true` 直接返回）。
- **公司创建不自动暂停**：创建走的是「clock 从当天 startHour 起跑」，不发
  `shift-start` 事件；且 roles 在创建时给 CEO 幂等写入「客户沟通」开局任务，
  队列非空 → 公司直接开始运行。
- **任务队列** = 所有未退休角色 `tasks.json` 里的 open（`in_progress`/`queued`）
  任务；`stale`/`done`/`failed` 不算。探针每次现读，不缓存。

## 4. 配置



| 配置 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `autoAdvanceDay` | `true` | boolean | 是否启用下班后自动跳天。 |
| `autoSkipIdleDay` | `true` | boolean | 全员空闲且任务队列为空时，先生成当日日终总结再跳过当天剩余时间（无宽限期）。 |
| `autoPauseWithoutWork` | `true` | boolean | 每天上班时任务队列没有待办任务就自动暂停（“等待任务”）；新任务/客户消息到达自动恢复。 |
| `idlePollMs` | `5000` | 100–300000 | 等待全员空闲时的轮询间隔（毫秒）。 |
| `maxWaitMs` | `1800000` | 1000–86400000 | 等待上限（毫秒）；超时警告后强制推进。 |
| `startHour` | `8` | 0–23 | 上班时刻，也是跳天后的落点。 |
| `initializeAtShiftStart` | `true` | boolean | 首次启动（无 `clock.json`）时从当天 `startHour` 开始；false 表示从宿主当前时刻开始。 |
| `endHour` | `18` | 1–24 | 下班时刻，必须大于 `startHour`（不支持跨夜班次）。 |
| `timezone` | 宿主时区 | IANA | 虚拟日期与班次使用的时区。 |
| `tickMs` | `1000` | 100–60000 | 采样间隔；不改变 1:1 流速。 |

## 5. 事件

`CLOCK_EVENTS`：`shift-start` / `shift-end` / `hour` / `day-change` / `day-advance` / `timer`。

自动跳天的事件顺序：

```
shift-end → day-advance → day-change → hour → shift-start
```

- 自动路径的 `shift-end` 在 18:00 已经发出，跳天时不再重复。
- 手动 `advanceToNextDay()` 若从班内发起，会先补发 `shift-end`（让 roles 完成日终 wrap），再按同样顺序发出其余事件。
- `day-advance` 载荷：`{ from, to, at, dayIndex, fromDayIndex, reason, waitedMs, timedOut, fromTime, toTime }`。
  - `reason`：`auto` | `timeout` | `manual`。
  - `dayIndex` 是跳转后的第几天；`fromDayIndex` 是跳转前。
- 所有事件都写入 `events/<YYYY-MM-DD>.jsonl`，`timeline()` 可按日期/时间回放；`day-advance` 也写在新日期的文件里（记录的是跳转后的虚拟时刻）。
- 跳转跨过的定时器会在 `fireDueTimers()` 中按顺序触发。

## 6. 与 roles 的协作（无循环依赖）

clock **不依赖** roles 服务，roles 依赖 clock 的事件：

1. roles 绑定 clock 时调用 `companyClock.setOccupancyProbe(() => ({ busy, working, resting, total }))`。
2. roles 的 `shift-end` 处理器完成日终 wrap 后调用 `companyClock.notifyShiftEndProcessed({ date })`。
3. clock 只通过探针判断是否继续等待；探针抛错时按「忙碌」处理，最终由 `maxWaitMs` 超时推进。
4. clock 发出 `shift-start` 后，roles 的处理器把 `offline` 且仍有会话的角色恢复为 `idle`。

> 当前 roles 的日终 wrap 会把 `idle`/`working` 角色同步置为 `offline`，所以正常路径下探针会立刻变空闲，跳天几乎与 18:00 同日发生。等待路径主要覆盖：仍是 `working` 的自定义/异常状态、`resting` 的手动休息角色、探针报错等。

## 7. 重启与持久化

- 虚拟时刻与 `anchorDate` 写入数据根目录的 `clock.json`（`{ version, simMs, anchorDate, date, time, dayIndex, savedAt }`）。
- 保存时机：跳天、手动跳班、暂停/停止/卸载，以及运行中**最多每 30 秒**一次。
- 重启后从上次保存的虚拟时刻继续，**停机期间模拟时间冻结**（与 `pause()` 类似）。因此 `dayIndex`、日期不会因为 DSH 重启而重置。
- **首次启动（无 `clock.json`）**：虚拟时间固定为**当天 `startHour`（默认 08:00）**，`anchorDate`=当天、`dayIndex=1`。即使宿主真实时间已经过了 `endHour`（例如 20:30），也从当天 08:00 开始，模拟时钟**不追现实**；首次 tick 会落在工作时段。`initializeAtShiftStart: false` 可恢复旧行为（从宿主当前真实时刻开始）。
- 若 `clock.json` 缺失或损坏：按首次启动处理（默认即当天 08:00），损坏内容记 warning，不影响服务启动。
- 已有 `clock.json` 时始终恢复持久化时刻，`initializeAtShiftStart` 不再生效。

## 8. 边界与已知限制

- **不是时间加速**：没有「快进 N 小时」按钮，也没有把 1 秒当 N 秒。`idlePollMs`/`maxWaitMs` 只影响等待检查频率与超时。
- **不支持跨夜班次**：`endHour <= startHour` 在 `apply()` 直接报 `E_CONFIG`。
- **`resting` 会阻塞日历**：手动休息的角色不会被自动跳天绕过；要么 `resume`，要么等 `maxWaitMs` 超时（记录 warning 后推进）。
- **时区变更**：`clock.json` 只保存 `simMs` 与 `anchorDate`（日期键）。修改 `timezone` 后 `dayIndex` 仍按保存的 anchor 计算，可能产生 ±1 的日界差异；需要严格一致时请清空 `clock.json` 重新锚定。
- **停机期间冻结**：若希望「停机期间也按真实时间流逝」，当前实现不提供；这是为了保证虚拟日历与事件时间线可重放。
- **回放/回拨**：`setTime()` 回拨不会清除「该日期已自动跳天」的记录；同一天若要再次跳天，使用 `advanceToNextDay()` 手动推进。
- **等待窗口内重启**：等待状态不持久化；重启后不会补跳，下一次 `shift-end` 才会重新等待。若重启时角色已经是 `offline`，下一个 `shift-start` 会照常把它们恢复 `idle`。
- **roles 的 wrap 是同步写本地文件**：`notifyShiftEndProcessed()` 在 wrap 完成后才调用；若未来 wrap 变成异步，clock 的轮询会自然兜底。

## 9. 示例

```js
const clock = ctx.get('companyClock')
clock.start()
// 17:59 班内
clock.setTime('2026-01-05T17:59:00.000Z')
clock.setTime('2026-01-05T18:00:01.000Z') // 下班，进入等待
clock.tick()                                 // 所有角色已 offline → 跳到 2026-01-06 08:00
clock.now().date      // '2026-01-06'
clock.now().dayIndex  // 2
clock.timeline().map(e => e.event)
// [..., 'shift-end', 'day-advance', 'day-change', 'hour', 'shift-start']
```

## 10. 相关测试

```sh
node --test packages/agent-software-clock/test/day-cycle.test.mjs
node --test packages/agent-software-clock/test/idle-automation.test.mjs
node --test packages/agent-software-roles/test/roles.test.mjs
node --test packages/agent-software-roles/test/idle-automation.test.mjs
node --test packages/panel/test/clock-status.test.mjs
node --test test/integration/activation.test.mjs
```

单测覆盖：`now()` 字段、全 idle 跳天、working 等待、超时、暂停不推进、手动覆盖、重复触发幂等、事件顺序、重启持久化、探针抛错；集成测试覆盖真实 clock + roles 的跳天与 `shift-start` 恢复。`idle-automation` 覆盖四个场景（空闲→跳天总结、上班无任务→等待任务、新工作→自动恢复、创建→运行）与日终总结防重复；面板渲染测试覆盖 等待任务/已暂停/运行中/已停止 四态。
