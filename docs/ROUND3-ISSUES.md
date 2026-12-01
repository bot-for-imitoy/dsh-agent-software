# 第三轮干净跑问题清单（图书管理系统·复现）

**目的**：干净对照。归档第二轮现场后，从**空数据**重走一遍同样的流程，验证三件事：R2-1 不回归、工期估算是否被"已知模型偏差"校准、A1/A2 是否在真实流程生效。

- 归档：`client/library/` → `client/library-archive-20261202/`（第二轮 7 个文件完整保留）；新建空 `client/library/`
- 起跑：`set_clock skipToNextShift` → **2026-12-06 08:00，dayIndex=6**，`client/library` 为空
- 纪律：能跑不修，只记录；本轮未改任何代码（插件与项目均未改）
- 真实时间：2026-12-02 06:00–06:16（约 16 分钟，单回合）
- 虚拟时间：dayIndex=6 08:00 → 08:14；**单班次完成，本轮没有触发 `shift-end`/`day-advance`**

## 一、三项重点验证

| 验证项 | 结果 | 证据 |
| --- | --- | --- |
| R2-1 不回归 | ✅ | 新建书后 `search --author Bryant --title 系统` → **命中 1 条**（exit 0）；公司自测含 T09 五变体（正序/换序/互斥/组合 `--q`+字段/`--exact`）全过 |
| 估算被校准 | ✅（方向对，仍偏高） | PM 读了 `PROJECT-BOOKKEEPING.md` 的"已知模型偏差 R2-2"，估算 **4.5 → 2 个虚拟日（−56%）**，并写明"上一轮估 4.5 / 实 3 / 约 20 虚拟分钟"作为依据；实际 **1 个项目日**（约 15 虚拟分钟）。仍高估 1 天 |
| A1 `reply_to_role` 生效 | ✅ | `woken=false`；`roles/qa_engineer/state.json` 当时 `idle`、`wakeCount` 保持 10 未变；`wakes.jsonl` 只有验收任务那 1 条新唤醒；inbox 里出现 `kind=reply, from=human` 记录 |
| A2 收口回 idle | ✅（含 business_analyst） | 三个角色最终全 `idle` 且都有 `idleSince`：`business_analyst 22:14:16Z`、`frontend_dev_1 22:09:22Z`、`qa_engineer 22:13:01Z`；5 个任务全部由角色自己 `complete_task`（`completedBy` = 角色自身） |

## 1.5 补做：跨班次（shift-end / day-advance）短验证

第三轮单班次跑完，`shift-end`/`day-advance` 没被覆盖。补了一次**短跑**（真实 2026-12-02 06:33–06:38，只做一件事）：

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| 事件链 `shift-end` | ✅ | `events/2026-12-06.jsonl`：`{"event":"shift-end","date":"2026-12-06","time":"18:00","from":"08:15","to":"18:00"}` |
| 事件链 `day-advance` | ✅ | `events/2026-12-07.jsonl`：`{"event":"day-advance","date":"2026-12-07","time":"08:00","reason":"auto","from":"2026-12-06","to":"2026-12-07","waitedMs":200,"timedOut":false}` |
| `dayIndex` 递增 | ✅ | `clock.json`：day 6 → day 7 |
| 时间回到 08:00 且班内 | ✅ | `clock.json`：`2026-12-07 08:00 phase=working` |
| 新一天 `shift-start` | ✅ | `events/2026-12-07.jsonl` 有 `shift-start {from:"18:00", to:"08:00"}` |
| 跨班次任务仍可交付 | ✅ | `client/shortcross/OK.txt`；任务 `task-mx59z5pp-1e4osv` status=done、completedBy=frontend_dev_1 |

**同一次短跑还当场暴露了两个新缺陷**（属"修复阶段引入、由验证发现"，已立刻修，见 §五）：

| # | 现象 | 根因 | 状态 |
| --- | --- | --- | --- |
| R3-5 | `company_tasks` 报 0 条，而 `tasks.json` 有 1 条 done | `readTasks()` 用白名单重建任务对象时漏了 `episode`，被"只显示当前 episode"的过滤全滤掉 | ✅ 已修（白名单补 `episode`）+ 生产数据复核：`total=1, delivered=1` |
| R3-6 | 看板里 `in_progress` 状态被算成 `unknown` | `normalizeTaskStatus()` 只处理 queued/working→in_progress，漏了 `in_progress` 本身 | ✅ 已修 + 测试断言 `byStatus.in_progress===1` |

## 二、本轮问题清单（4 项，均不影响主流程）

| # | 现象 | 现场 | 影响面 | 影响主流程 |
| --- | --- | --- | --- | --- |
| R3-1 | **项目起点带着上一轮的遗留**：`business_analyst` 在第二轮留下的 `stale` 任务与旧状态仍在 `tasks.json` 里，新项目开始时看板会混着上一单的任务 | 角色 tasks.json 中 `startedVirtual < 2026-12-06` 的旧任务仍存在；本轮新增 5 条干净任务 | 看板/统计会把两个项目的任务混在一起（本轮人类主会话靠"第三轮"标题后缀区分） | 否 |
| R3-2 | **时间口径仍是两套**（R2-6 复发）：PM 文档、QA 报告、主会话汇报分别使用 `dayIndex`、项目日、墙钟 | `TEST-REPORT` 写"项目第 1 天（dayIndex=6）"；`DELIVERY` 写"第 1 天"；任务记录是 `startedVirtual` | 阅读者需要自己换算；本轮因单日完成没造成歧义 | 否 |
| R3-3 | **估算仍偏高 1 天**：估 2 天 / 实 1 天 | PM 的推导按"虚拟班次是最小排期单位、测试与交付可分两天"，但实际同一个班次内 08:00–08:14 全部完成 | 排期仍偏保守；但已从 4.5→2（−56%），偏差方向稳定为"高估" | 否 |
| R3-4 | **QA 报告自述两处证据完整性限制**（不是缺陷）：① 管道 `| tail` 会让 `$?` 变成 tail 的退出码，已改成直取；② `kill -9` 写中断破坏性用例没有真正注入（改用"残留 .tmp + 损坏 JSON"覆盖） | `TEST-REPORT` §验收环境与纪律 中如实写明 | 证据强度：原子写"进程被杀"场景未被真实注入 | 否 |

> 与第二轮对比：**没有出现同一批主流程问题复发**。第二轮的 R2-1（组合搜索）已被公司自己修好并在本轮回归通过；R2-3/R2-4（退出码/命名）已通过改文档消解；R2-5/R2-7 的插件修复在本轮实测生效。

## 三、对比表（第二轮 vs 第三轮）

| 指标 | 第二轮 | 第三轮 | 变化 |
| --- | --- | --- | --- |
| 派活→文件落地（开发） | 268s | **247s** | −21s |
| 派活→done（开发） | 432s | **293s** | −139s（本轮不需要再回修） |
| 测试角色 | 419s→报告 / 427s→done | **201s→报告 / 204s→done** | 约 −52%（25 条用例，比上轮少 1 条） |
| 需求 / 设计 | 104s / 100s | **70s / 92s** | 略快（估算被校准后范围更聚焦） |
| 交付说明 | 92s | **64s** | 略快 |
| 自主收口 | 5/5 | **5/5** | 持平 |
| 虚拟工期 | 估 4.5 / 实 3 | **估 2 / 实 1** | 估算误差从 +1.5 天降到 +1 天 |
| 缺陷 | 1 个 P2（已修） | **0 个**（25 条独立用例全过，自测 24/24） | 本轮无缺陷 |
| 新增问题 | 8 | **4（均非主流程）** | 无同类复发 |
| 代码改动 | 插件 A1/A2 + 公司修 R2-1 | **无** | — |

## 3.5 修复阶段（本轮新增两项，2026-12-02 06:20–07:03）

| # | 处置 | 证据 |
| --- | --- | --- |
| R3-1 新项目带着上一轮 stale 任务 | ✅ **已修（episode 边界）** | 任务带 `episode`；新增 `start_episode`（仅人类）把当前任务**归档**到 `archive/tasks-<ts>.json` 并清空当前列表；`tasks()`/`company_tasks`/panel 只显示当前 episode。实测：跨班次短跑开新 episode 后归档 **26 条**（3 个角色），看板只剩 1 条新任务；归档文件里 episode/任务齐全 |
| R3-2 时间口径两套 | ✅ **已修（派生 projectDay）** | `clock.dayIndex` 是唯一权威时间轴；`projectDay = dayIndex − episode.startedDayIndex + 1` **派生不落盘**（`episode.json` 只存 id/startedAt/startedDayIndex/startedVirtual）；展示统一 `项目第 N 天（dayIndex=M）`（panel 任务卡直接渲染该 label）。单测覆盖：跨天递增、dayIndex 与 projectDay 不同时仍可区分、`projectDay` 不出现在落盘文件 |
| R3-5/R3-6（修复中引入） | ✅ **已修** | 见 §1.5；生产数据复核通过 |

配套：`scripts/run-company.mjs` 增加 `--new-episode`（派活前先 `start_episode`，并打印 episode 前后变化）。

## 四、结论

- **三项重点验证全部通过**：R2-1 不回归、估算被"已知模型偏差"实际消费（4.5→2）、A1/A2 在真实流程生效（`reply_to_role` 不误唤醒；三角色交付后全 `idle` + `idleSince`，含上轮卡住的 `business_analyst`）。
- 本轮**没有新增主流程问题**，唯一缺陷层面的结论是"缺陷 0"，且第二轮修复通过回归。
- 但有一项**覆盖损失**要如实记录：本轮单班次完成，**没有触发自动跳天**；第二轮跨天链路（`shift-end → day-advance`）本轮未被覆盖（第二轮已实证可用）。下一轮若仍要验证多日路径，需要显式要求"跨至少 2 个班次"。
- 判定：按用户标准（无新增主流程问题 + R2-1 不回归 + 估算更准）→ **可宣告第一轮/第二轮试运行阶段通过**；多日跳天路径建议在下一轮显式覆盖。
