# 第一轮回归测试（2026-12-03，孤立实例）

## 一、隔离方式（不改动第二轮/组织链路的数据）

- **隔离实例根**：`/home/bot-for-imitoy/.dsh-as-home-r1`（DSH home 独立：profiles 拷贝、credentials 拷贝、sessions 独立）
- **公司数据根**：`/home/bot-for-imitoy/.dsh-as-home-r1/agent-software`（`client/snake/` 是本次交付目录）
- 原实例 `~/.dsh-as-home/agent-software` **未被写入**（本轮只读）；数据根的 `dataDir` 在两个 profile 的 patch 里都改成了 r1 路径。
- 面板：`3913` 端口单独起（`DSH_HOME=~/.dsh-as-home-r1`），与既有 `3912` 互不影响。

## 二、运行时间线（虚拟时间，第 1 天）

| 虚拟时间 | 环节 | 证据 |
| --- | --- | --- |
| 08:00 | 公司初始化：CEO/COO/HR/CFO + 3 名员工（产品经理/前端开发/测试）就位 | `roles/*/profile.json`；`list_roster` 7 人 |
| 08:00–08:06 | 客户把需求经**客户通道**交给 CEO（`reply_to_role(roleId=CEO)`），CEO 持有开局任务「客户沟通」 | `roles/CEO/inbox.jsonl`（kind=reply）、`roles/CEO/tasks.json` |
| 08:06 | CEO 把需求派给**产品经理** | 产品经理任务「产出《网页版贪吃蛇》需求规格…」 |
| 08:06–08:15 | 产品经理写 `client/snake/REQUIREMENTS.md`（24.7 KB，含交付契约逐条固化） | 文件 mtime |
| 08:15–08:17 | CEO → **COO** 战略指令；COO 拆解派活 | COO 任务「【战略指令】贪吃蛇交付…」 |
| 08:17–08:42 | **前端开发**实现 `client/snake/index.html`（12.3 KB）并自测 PASS | 开发任务 08:42 done |
| 08:19–08:46 | **测试**按需求独立验收，写 `client/snake/QA-REPORT.md` | QA 任务 08:46 done |
| 08:46 | 人工复跑验收：`node scripts/verify-snake.mjs …` → **PASS 19/19** | 本文件 §四 |
| 08:46 之后 | 全员空闲 + 队列空 → **空闲跳天**：先生成当日日终总结，再跳下一天 | `journals/2026-12-03/*.md`（每角色 18:00「日终总结」） |
| 第 2 天 08:00 | 队列空 → **自动暂停**：`paused=true, pauseReason='waiting-for-tasks'` | `clock.json` 原文见 §三 |
| 第 2 天 | 人类派一条小任务 → **自动恢复**：`paused=false`，任务执行完成后又回到等待任务 | 见 §三「自动恢复」 |

## 三、三种面板状态的 clock.json 原文

**运行中（第 1 天 08:46）**
```json
{"date":"2026-12-03","time":"08:46","dayIndex":1,"phase":"working","paused":false,"pauseReason":null,"running":true}
```

**已暂停（手动 pause，第 5 天 08:00）**
```json
{"date":"2026-12-07","time":"08:00","dayIndex":5,"phase":"off","paused":true,"pauseReason":"manual","running":true,"savedAt":"2026-12-03T12:11:15.960Z"}
```

**等待任务（第 4 天 08:00，空闲跳天后自动暂停）**
```json
{"date":"2026-12-06","time":"08:00","dayIndex":4,"phase":"off","paused":true,"pauseReason":"waiting-for-tasks","running":true}
```

**自动恢复（派任务后）**
```json
{"date":"2026-12-04","time":"08:00","dayIndex":2,"phase":"working","paused":false,"pauseReason":null,"running":true}
```
（派任务 `验证自动恢复` 后 25 秒快照；任务完成后队列变空，公司再次进入「等待任务」，属于设计行为。）

## 四、交付验收

`node scripts/verify-snake.mjs /home/bot-for-imitoy/.dsh-as-home-r1/agent-software/client/snake` → **PASS 19/19**（含方向键/WASD、反向忽略、暂停冻结、重开归零、撞墙结束、`window.__snakeTest` 等）。

产物：`client/snake/{REQUIREMENTS.md 24.7KB, index.html 12.3KB, QA-REPORT.md}`。

## 五、观察到的异常（记录，未在运行中修）

1. **重复派单**：前端开发同时有两条「实现 index.html」任务（08:17、08:19），开发 08:42 把两条一起收口；原因是 CEO/COO 各派了一次。`stale` 清理由时钟负责。
2. **开局任务时间戳**：CEO「客户沟通」任务的 `startedVirtual` 为 `19:15`（墙钟），而非虚拟 08:00；与 `at/atVirtual` 分离相关。
3. **空闲跳天连续触发**：队列空时每到一个新的一天 08:00 就「总结+跳过+再暂停」，实测 20:07–20:11 连续从第 2 天跳到第 5 天（每次都生成日终总结）。行为符合设计（无宽限期），但真实观察时会看到"日子飞快过去"，需要在面板文案上说明。
4. **手动 resume 后立刻又等待任务**：手动 pause→resume 后队列空，几秒内又变回 `waiting-for-tasks`；`pauseReason` 确实先落 `manual`（12:11:15 快照），随后被自动暂停覆盖。
