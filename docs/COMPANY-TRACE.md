# 公司执行轨迹全量报告（AgentSoftware 三轮试运行）

- 面板：**http://127.0.0.1:3912**（PID 550848，HTTP 200；`clock.json` 与数据根 `~/.dsh-as-home/agent-software` 为同一份，运行时 `2026-12-07 08:02 day 7 working`）
- 数据根：`~/.dsh-as-home/agent-software`；角色会话：`~/.dsh-as-home/sessions/--home-bot-for-imitoy-.dsh-as-home-agent-software-client--/`
- 机读版：`docs/company-trace.json`（14 个会话、57 条收件、26 条归档任务、14 条 talk 边、全部事件与证据行号）
- 覆盖：贪吃蛇（第一轮）→ 图书管理系统（第二轮）→ 图书系统干净复现（第三轮）→ 跨班次短验证；共 **14 个会话**（3 个角色常驻会话 + 11 个 headless 回合），真实跨度 **2026-12-01 20:39 → 12-02 10:02**，虚拟跨度 **12-01 → 12-07**

## 0. 先看这里：最要紧的四条

1. **角色向客户求评审 4 次，客户一次也没通过那条通道回过话**：`client/inbox.jsonl` 有 4 条来自产品经理的评审请求（贪吃蛇 3 条 + 图书 1 条），`client/replies.jsonl` **不存在**。所有"客户决定"实际是 headless 主会话用 `assign_task` 塞进去的。
2. **一条 `talk` 会在收件箱写两条记录**：57 条收件里有 **14 条是 talk 的重复唤醒记录**（`kind=talk` 原文 + 同时间的 `kind=task` 副本），且副本没有 `from` 字段——统计上会被误算成"人类派的任务"。
3. **归档的 26 条任务里 12 条最终是 `stale`（46%）**：跨项目时没人收口，看板长期混着旧任务；本轮已用 episode 边界修掉，但历史数据显示收口纪律很弱。
4. **修复轮主会话把虚拟日期说成 `2026-02-05`**（实际 `2026-12-05`），会话里出现 2 次，并据此向用户汇报。

---

## 1. 时间轴总表

| # | 真实时间（Asia/Shanghai） | 虚拟时间 | 回合 | 事件 |
| --- | --- | --- | --- | --- |
| 1 | 12-01 20:39 | 12-01 08:00（day1） | round1 | 开工：set_clock → 招 3 人 → 派贪吃蛇需求 |
| 2 | 12-01 20:43 | 08:03 | round1 | PM 交付 REQUIREMENTS.md（38 行），自主收口；同时给设计/开发/测试发"未批准不得开工"门禁 |
| 3 | 12-01 20:44–20:47 | 08:03→08:14 | round1 | 开发收到任务（与门禁同时到达），卡在 `wait_agent` 约 7 分钟；客户 08:14 书面放行 |
| 4 | 12-01 20:54 | 08:14 | round1 | `snake/index.html` 首次落地（16.3 KB）；QA 逐项验收并改了 8 处小 bug |
| 5 | 12-01 20:59–21:00 | 08:19–08:21 | round1 | QA-REPORT（PASS）、DELIVERY.md |
| 6 | 12-01 21:00 | 12-01 18:00 | round1 | `skipToShiftEnd` → `shift-end`；38ms 后自动跳天（`waitedMs=38`）→ 12-02 08:00 |
| 7 | 12-01 21:16–21:31 | 12-02 08:14–08:15 | restart | 新进程续跑：3 角色同 session、时钟续接；A 经 `resume` 9s、B 经 `steer` 8s 落地 |
| 8 | 12-01 21:33–21:50 | 12-02 08:20–08:23 | gate2 | 自主收口验证（body 不写收口要求，角色自己 `complete_task`） |
| 9 | 12-01 22:44–23:xx | 12-02 08:23–11:30 | readme-job | README + 自校验脚本；派活→落地 256s、→done 327s |
| 10 | 12-01 23:50 | 12-02 11:30 | hint-test | 收口提示实测：inbox 出现 `[收口要求]`，taskId 一致 |
| 11 | 12-02 00:03 / 00:26 | 12-02 11:31 / 11:50 | gate2b | 无提示派活自主收口（QA）、二次验证 |
| 12 | 12-02 05:07–05:31 | 12-03 08:00 → 12-05 08:02 | round2 | 图书系统：需求→设计→开发→测试→交付；跨 12-03/04/05 三天，两次自动跳天 |
| 13 | 12-02 05:47–05:56 | 12-05 08:02–08:06 | fix-round2 | 公司自己修 DEFECT-1：组合搜索；自测 21→22 |
| 14 | 12-02 06:01–06:16 | 12-06 08:00–08:14 | round3 | 干净复现：0 缺陷、估算校准 4.5→2（实 1 天） |
| 15 | 12-02 06:33–06:38 | 12-06 08:14 → 12-07 08:00 | cross-shift | 跨班次：`shift-end`(18:00) → `day-advance`(waitedMs=200) → `shift-start`(08:00) |
| 16 | 12-02 09:42 | 12-07 08:02（运行中） | panel | 面板重启：HTTP 200，同一 `clock.json` |

事件证据（`events/*.jsonl`）：`shift-end` 出现在 12-01/12-03/12-04/12-06；`day-advance` 出现在 12-02/12-04/12-05/12-07，全部 `reason=auto`、`timedOut=false`。

---

## 2. 每个角色

### 2.1 `business_analyst`（产品经理）

**体量**：会话 686 KB，17 回合 / 83 步 / 80 次工具调用；收件 24 条（人类派活 10、talk 入 7，另 7 条是 talk 的重复唤醒记录）；`talk` 发出 7 次；`complete_task` 6 次；写文件 9 次（含 edit）；bash 46 次（失败 2 次，均为 `ls`/`wc` 探测路径不存在）。

**收到的消息**（`roles/business_analyst/inbox.jsonl`，行号为文件行）
| 行 | 时间 | kind | 来源 | 摘要 |
| --- | --- | --- | --- | --- |
| L1 | 12-01 08:00 | task | human | 贪吃蛇需求与验收标准（写 REQUIREMENTS.md，≤40 行） |
| L2/L3 | 08:06 | talk/task | qa→PM | 测试确认门禁，产出测试设计准备稿 |
| L4/L5 | 08:08 | talk/task | qa→PM | 统计数字更正（P0 17/P1 18/P2 7） |
| L6/L7 | 08:09 | talk/task | qa→PM | 闭环确认，进入待命 |
| L8 | 08:14 | task | human | **客户书面批准 v0.1 + 7 项口径** |
| L9/L10 | 08:17 | talk/task | dev→PM | 开发要求回执：契约优先、门禁已解除 |
| L11/L12 | 12-02 08:00 | talk/task | dev→PM | 交付清单与复验 |
| L13/L14 | 12-02 08:01 | task | human | "最终答复/终版拍板"（客户三次重复批准，见 §4-A8） |
| L15/L16 | 08:02 | talk/task | dev→PM | 变更请求（移除最高分等） |
| L17/L18 | 08:07 | talk/task | qa→PM | 测试口径 4 项待拍板 |
| L19–L24 | 12-03 / 12-05 / 12-06 | task | human | 图书系统需求、设计、交付说明（第二轮 + 第三轮，共 6 条，带"第三轮"后缀区分） |

**发出的交互**：`talk` 7 次——QA 4 次（门禁提醒、回执、闭环确认、放行）、开发 3 次（门禁、放行、变更口径）；`talk_to_client` **4 次**（3 次贪吃蛇评审请求 + 1 次图书评审知会），全部只落到 `client/inbox.jsonl`，无回复。

**做过的动作**：写 `snake/REQUIREMENTS.md`（1.1 KB→后改到 3.7 KB）、`library/REQUIREMENTS.md`（2.4 KB→3.2 KB）、`library/DESIGN.md`（8.5 KB→9.7 KB）、`library/DELIVERY.md`（3.9 KB→2.7 KB）；用 `remember` 2 次、`list_email` 2 次；bash 46 次（读文件、grep 工期、列目录）。

**当时的理解（transcript 提炼）**：先确认任务来源与公司状态 → 按岗位模板写"背景/角色/功能/非功能/验收/风险"六段 → 自评"38 行 ≤ 40 行" → 主动执行"提交客户评审 + 通知设计/实现/测试门禁" → 客户放行后解除门禁并把 7 项口径分发给三方。

**产出与自述**：需求/设计/交付三份文档；自述"已收口"、"客户批准后放行"、"工期由工作量推导（第二轮 4.5 天，第三轮按台账实测校准为 2 天）"。

### 2.2 `frontend_dev_1`（前端开发，实际承担 Node 实现）

**体量**：会话 809 KB，13 回合 / 113 步 / 124 次工具；收件 16 条（人类派活 11、talk 入 2、reply 1）；`talk` 发出 3 次；`complete_task` 6 次；写文件 46 次（write 12 + edit 34）；bash 45 次（失败 4 次：`ls` 探测路径、负向测试脚本、`set -e` 主动失败）。

**关键收件**：L1/L2 产品经理门禁提醒（08:03）→ 与 L3 派活几乎同时；L4 客户放行（08:14）；L12 图书系统实现；L13 `reply`（客户回复，未唤醒）；L14 修复缺陷；L15–L16 第三轮实现 / 跨班次验证。

**做过的事**：
- 第一轮：写 `snake/index.html`（16.3 KB → 13.7 KB 两版）并 4 次 edit；自写 `selftest/snake-extra-test.mjs`（5.6 KB）补自撞/WASD 用例；一次 `/tmp` 脚本因"文件后端与 shell 不互通"改放会话工作区。
- 第二轮：写 `library/library.mjs` 32.5 KB→33.6 KB（10 次写/改）、`verify-library.mjs` 19→23.8 KB、`README.md`；修复轮再改 `DESIGN.md` 6 次、`DELIVERY.md` 2 次。
- 第三轮：同一套实现重做（`library.mjs` 37.7 KB）。
- `wait_agent` 1 次（第一轮 600s，导致 7 分钟空转）。

**产出与自述**：贪吃蛇单文件；图书系统 CLI（37.7 KB）+ 24 项自测；自述"一次通过"、"契约测试稳定通过"、"生命周期与原子写自测覆盖"。

### 2.3 `qa_engineer`（测试）

**体量**：会话 738 KB，12 回合 / 83 步 / 107 次工具；收件 17 条（人类派活 6、talk 入 5、reply 1）；`talk` 4 次；`complete_task` 3 次；写文件 17 次（write 5 + edit 12）；bash 38 次（失败 2 次）。

**关键收件**：门禁提醒 3 次（08:03/08:07/08:09）、贪吃蛇验收（08:14）、故意不收口任务（12-02 08:28）、收口提示实测（11:30）、图书验收两轮（12-04/12-06）。

**做过的事**：
- 第一轮：写 `snake/TEST_CASES_DRAFT.md`（42 条用例）并按 PM 指正两次修正统计口径；**8 次编辑 `snake/index.html`**（修 P0 键盘开局等小 bug，任务允许）；写 `QA-REPORT.md`。
- 第二轮：只用 `read/grep/bash` 做独立验收，**未改实现代码**；产出 `TEST-REPORT.md`（24 条用例、1 个 P2 缺陷 DEFECT-1，白盒定位到 `parseArgs`）。
- 第三轮：25 条用例全过、0 缺陷；用 `/tmp/qa-r3-*.json` 隔离数据。

**产出与自述**：`TEST-REPORT.md`（两版）；自述"pipeline 吞退出码伪影已改直取"、"kill -9 写中断未真实注入"（如实标注）。

---

## 3. 相互交互图

```
human(主会话) ──assign_task 27 次（全部回合合计）──┬─► 前端开发 11 次（贪吃蛇、重启续跑×3、闸门2、README、图书实现/修复/第三轮、跨班次）
                                                 ├─► 产品经理 10 次（需求/设计/交付 ×3 轮 + 批准与拍板 ×3）
                                                 └─► 测试      6 次（验收 ×3、故意不收口、闸门2×2）
human ──reply_to_role 2 次（不唤醒）──► 前端开发 / 测试
human ──(经 talk_to_client 反方向)◄── 产品经理 4 次  ✗ 无回复（client/replies.jsonl 不存在）

产品经理 ──talk 4 次──► 测试     （门禁×2、回执、闭环、放行、基线化）
产品经理 ──talk 3 次──► 前端开发 （门禁、放行、变更口径）
测试     ──talk 4 次──► 产品经理 （门禁确认、统计更正、闭环、基线化）
前端开发 ──talk 3 次──► 产品经理 （门禁回执、交付回执、口径确认）
```

- 14 条 role↔role talk 全部"有回"（`replied=true`），但第一轮形成 PM↔QA↔dev 的"确认收到"回环：7 对消息把收件箱从 10 条推到 24 条（其中 14 条是 talk 副本），并让 headless 进程迟迟不退出（后由 `talk.maxPerPairPerHour` 限流修复）。
- **未闭环**：human→PM 的 4 条客户消息（无 `replies.jsonl`）；`reply_to_role` 的 2 条回复没有显式回执（角色下一轮继续干活，没有"收到"动作，属预期但不留痕）。

---

## 4. 异常审计（逐条带证据）

### A1. `talk` 双写收件箱（插件缺陷，**已修**）
- 证据：`roles/business_analyst/inbox.jsonl` L2（`kind=talk, from=qa_engineer`）与 L3（同时间 `kind=task`，标题"来自 测试 的消息"，**无 from 字段**）；QA L1/L2、L3/L4、L5/L6，dev L1/L2、L5/L6 同型。57 条收件中 **14 条** 是这类副本，与 14 条 talk 边一一对应。
- 影响：收件统计虚高（PM 显示 24 条，实际 17 条内容），且副本看起来像"人类派的任务"。
- **修复（2026-12-02）**：`talk` 只写一条 `kind=talk`（带 `from/fromName/at/atVirtual`），唤醒时传 `skipInbox: true` 不再写 task 副本；读取端按 `(title, body 前缀, 2 秒)` 去重历史数据（`roles/lib/inbox.js`）。测试：一次 talk → inbox 净增 1；日终统计不再虚高。

### A2. 客户通道空转（流程设计问题，**已修**）
- 证据：`client/inbox.jsonl` 4 条（PM 的评审请求/知会）；`ls client/replies.jsonl` → 不存在；PM 的 `talk_to_client` 调用 4 次（`b876b824…` 会话）。
- 影响：PM 按岗位职责"提交客户评审"，但人类主会话读不到该通道，实际决策全走 `assign_task`；评审闭环靠人写文件（`client/PROJECT-BOOKKEEPING.md`）。
- **修复（2026-12-02）**：① `talk_to_client` 默认 `askReply: true`（可显式关），且不再阻塞（阻塞要 `waitReply`）；② `company_overview` 与面板显示"待人类回复 N 条"；③ `reply_to_role({repliedTo})` 同时写 `client/replies.jsonl`（`repliedTo` 指回请求）并把该请求置 `status=replied`。
- **已验证（真实链路，2026-12-02 11:20）**——不再只是单测：
  - 第 5 条 inbox 记录（PM 调 `talk_to_client`，**未传 `askReply`**）：
    `{"id":"client-23b20d46-9b25-421d-97a4-56fc81b64637","askReply":true,"status":"awaiting-reply","at":"2026-12-02T03:23:20.671Z","atVirtual":"2026-12-07T09:39:00"}`
  - `company_overview` 当时原文：`客户通道：待人类回复 1 条 / 未读 5 条（用 reply_to_role(repliedTo=…) 回复）`
  - `reply_to_role({roleId:'business_analyst', repliedTo:'client-23b2…'})` → `唤醒：否`；`client/replies.jsonl`：
    `{"repliedTo":"client-23b2…","atVirtual":"2026-12-07T09:40:00","message":"批准，按草案执行"}`
  - 闭环后：`company_overview` → `待人类回复 0 条`；PM `wakes` 末条仍是任务唤醒、`wakeCount` 未增、`state=idle`（**未被误唤醒**）。
- **双源收敛（2026-12-02 12:22 对真实数据执行）**：`client/state.json` 的 `readIds` 迁到记录 `status` 后删除该文件；已有回执但 `status!=replied` 的记录被修正。迁移日志：`已把 1 条历史已读状态从 client/state.json 迁到记录 status；state.json 已移除（双源收敛）` + `1 条记录已有回执但 status 不是 replied，已修正`；迁移后 `panel={total:5, unread:4, awaitingReply:0, replied:1}`。

### A3. 46% 的归档任务是 `stale`（流程/收口纪律问题）
- 证据：`archive/tasks-20261201223507031.json` → `counts={tasks:26, roles:3}`，状态分布 `{stale:12, done:14}`。
- 影响：跨项目前旧任务长期无人收口；第三轮起跑看板混着旧单（R3-1），本轮已用 episode + start_episode 修掉。

### A4. 角色越界改他人交付物（行为问题，部分经任务授权）
- 证据：`DESIGN.md` 被写 8 次，其中 `frontend_dev_1` 6 次（修复轮的"改文档"）；`DELIVERY.md` 被写 4 次（PM 2 + dev 2）；`snake/index.html` 被写/改 **14 次**（dev 6 + QA 8）。
- 影响：文档所有权不清；QA 改实现属任务明确允许（"允许直接改小 bug"），但 dev 改 PM 的设计/交付文档没有显式授权，只靠修复任务的一句话。

### A5. 虚拟日期幻觉（模型行为问题）
- 证据：`session-a83d42e6…`（修复轮）出现 **2 次** `2026-02-05 08:02`（实际虚拟时间 `2026-12-05 08:02`），并写进给用户的汇报。
- 影响：日期类结论不可全信，需以 `clock.json` 为准。

### A6. 跨 episode 污染（已修）
- 证据：第三轮起跑时 `roles/*/tasks.json` 里仍有 26 条上两轮任务（现在在 archive）；第三轮的 PM 在需求里主动引用台账"已拍板三项"（旧项目决策进入新项目范围）。
- 影响：看板与统计失真；本轮已由 episode 边界 + `start_episode` 解决。

### A7. 门禁依赖角色自觉（流程设计问题，未造成实质违规）
- 证据：dev 收件 L1 门禁（08:03）与 L3 派活（08:03）几乎同时；客户放行 L4 在 08:14；`snake/index.html` 首次 write 的时间戳也是 08:14（dev 卡在 `wait_agent` 直到放行前后）。
- 影响：本次没违规，但"批准前不得开工"完全靠角色读消息优先级；没有系统级 gate。

### A8. 同一决定被重复投递（流程冗余）
- 证据：PM 收件 L8（08:14 批准）、L13（08:01 最终答复）、L14（08:01 终版拍板）三次批准；第二轮又出现"客户批准 + 最终答复 + 终版拍板"。
- 影响：重复唤醒/重复回合，PM 由此产生 3 次"归档确认"型回复。

### A9. `complete_task` 的 artifacts 全部真实存在（通过项，无异常）
- 证据：对 3 个角色 15 次 `complete_task` 的全部 artifacts 做存在性检查（含 `library-archive-20261202/` 归档目录）→ 缺失 **0**。
- 说明：这一条是"没发现问题"，列出以便区分"检查过"与"没检查"。

### A10. 重复改稿率偏高（工程习惯问题）
- 证据：`library.mjs` 10 次写/改、`verify-library.mjs` 7 次、`DESIGN.md` 8 次、`snake/index.html` 14 次；`/tmp/snake-extra-test.mjs` 3 次 + `selftest/snake-extra-test.mjs` 6 次（同一脚本搬家）。
- 影响：没有版本控制，靠覆盖写；回归只能靠最终态。

### A11. bash 失败 8 次（均为无害探测）
- 证据：`business_analyst` 2 次（`ls` 不存在目录 exit 2、`wc` 读文件 exit 1）；`qa_engineer` 2 次（`ls roles/` exit 2、负向用例 `set -u` 退出 1）；`frontend_dev_1` 4 次（`ls` 探测、`/tmp` 脚本 exit 1、负向脚本 exit 1）。
- 影响：均为探测或负向测试，无静默失败。

### A12. 自动跳天与"未跳天"自述的时间差（陈述精度）
- 证据：第一轮 DELIVERY 写"第 1 天已用 skipToShiftEnd 于 18:00 正常结束（dayIndex 仍为 1，未发生自动跳天）"，而 `events/2026-12-02.jsonl` 显示 `day-advance waitedMs=38` —— 陈述时是对的，38ms 后即跳天，容易误读。
- 影响：日报类结论容易"说对但过期"。

---

## 5. 结论：哪些是插件缺陷、哪些是角色行为、哪些是流程设计

**插件缺陷（已修 / 可修）**
- `talk` 双写收件箱（A1）——已记录，建议改成"talk 只写一条 kind=talk，唤醒不重复落库"。
- 角色回合结束无可靠信号 → 任务长期 `queued`（历史 R2-7）——已由 `complete_task` + `idleSince` + `stale` 修掉。
- `reply_to_role` 之前不存在（A2 的一半）——已补，但**人类不会主动读 client inbox**，所以闭环仍未真正打通。
- episode 缺失导致跨项目污染（A6）——已由 `start_episode` + archive 修掉。

**角色行为问题**
- 客户通道只用 `talk_to_client` 发、不看回复（A2）；门禁靠自觉（A7）；重复批准（A8）；改稿率高（A10）；日期幻觉（A5）。
- 正面：收口纪律在插件补上要求后 100%（第二轮 5/5、第三轮 5/5 自收口）；QA 在第二轮严格"只报告不改代码"。

**流程设计问题**
- "人类=客户"与"headless 主会话=客户"是两个人格，客户 inbox 没有人读（A2）。
- 派活正文承担了规格/门禁/收口要求三种职责，导致重复投递与口径漂移（A8、A12）。
- 没有版本控制，所有改稿靠覆盖写（A10）。

> 本报告的每一条异常都可在 `docs/company-trace.json` 里按 `roles.<id>.inbox[].line`、`events[]`、`interactions[]` 定位到原文。
