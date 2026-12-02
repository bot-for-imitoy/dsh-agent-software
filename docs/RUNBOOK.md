# RUNBOOK — 把 AgentSoftware 公司跑起来（2026-12-01 首次真实试运行后整理）

本文件是"怎么启动公司、怎么雇人、怎么派活、怎么验收、坏了怎么修"的唯一入口。全部步骤都在 2026-12-01 的第一次真实试运行（网页版贪吃蛇，期限 1 个虚拟工作日）里实际走过一遍，带实测数字的结论见 §8。

## 0. 一句话

公司 = **一个 DSH profile**（`asrun`：shipped `headless` 模板 + 全部 agent-software 插件）+ **一个数据根**（`~/.dsh-as-home/agent-software`）。
跑一次项目 = 一次 `dsh --profile asrun headless "<任务>"`：这个进程里的"人类主会话"负责设时钟、雇人、派活、等交付、验收、下班；被雇的角色是**该进程内的持久子会话**。

## 1. 环境事实（本机）

| 项 | 值 |
| --- | --- |
| 公司 home | `/home/bot-for-imitoy/.dsh-as-home`（与主 home `~/.dsh` 完全隔离） |
| 公司 profile | `~/.dsh-as-home/profiles/asrun`（headless 驱动，`scripts/setup-company-profile.mjs` 可重建）／`profiles/web`（看面板/人工操作） |
| 数据根 `dataDir` | `~/.dsh-as-home/agent-software` |
| 客户区（工作目录） | `~/.dsh-as-home/agent-software/client` |
| 模型 | `new-api` / `mimo-v2.6-pro`（profile patch 里配，`reasoningEffort: high`） |
| 模型凭据 | `~/.dsh-as-home/.env-asrun`（`export NEW_API_API_KEY=...`，0600） |
| 试运行日志 | `~/.dsh-as-home/logs/company-runs/<stamp>/{prompt.md,run.log,summary.json}` |

### 1.1 一次性建好 profile（已在本机做过；换机器/重建时用）

```sh
node scripts/setup-company-profile.mjs --home ~/.dsh-as-home --profile asrun \
  --data-dir ~/.dsh-as-home/agent-software [--force]
```

它做四件事：从 shipped `headless` 模板生成 profile → `dsh plugin add` 全部 agent-software 包 → **把 bundle 顺序改成 core → clock → roles → …**（`dsh plugin add` 会按字母序排，否则 core 会排在 clock 后面）→ 写 `cordis.patch.yml`（dataDir / 班次 / 模型路由）。已用临时 home 实测：生成后 `--dump-config` 的顺序正确。

## 2. 启动（两种模式，别同时跑）

### A. 脚本 / CLI 模式（推荐；本次试运行用的就是它）

```sh
cd /home/bot-for-imitoy/.dsh-as-home/agent-software/client
set -a; . /home/bot-for-imitoy/.dsh-as-home/.env-asrun; set +a
DSH_HOME=/home/bot-for-imitoy/.dsh-as-home \
  dsh --profile asrun headless --permission-mode workspace-write "<任务>"
```

- 一个进程 = 一个"工作日的一轮"；**角色会话活在这个进程里**，进程退出角色工作即中断。所以"等角色交付"必须在这一轮内用 bash 轮询完成，不能靠多次调用。
- 想续同一轮的上下文：`--session-id <id>`。会话 id 在
  `~/.dsh-as-home/sessions/--home-bot-for-imitoy-.dsh-as-home-agent-software-client--/session-*/` 里找（`run-company.mjs` 会自动打印"最新会话 id"）。
- `--permission-mode workspace-write` 把角色的写操作限制在客户区里；`danger-full-access` 也能跑，但没必要。

### B. Web GUI 模式（看面板、人工点按）

```sh
DSH_HOME=/home/bot-for-imitoy/.dsh-as-home dsh web --port 3912 --no-open --host 127.0.0.1
```

- 用 `profiles/web`，`dataDir` 与 A 模式相同，所以面板里看到的就是同一家公司（同一批角色、同一个时钟文件）。
- **不要与 A 模式同时跑**：两个进程各有一个 `companyClock` 实例，都会写 `clock.json`，时间会打架。

### C. 一键编排（把 A 的整条流程串起来）

```sh
node scripts/run-company.mjs --reset --timeout 45
```

它做：预检（dsh / profile / 凭据 / 数据目录 / 验收脚本）→ 归档旧数据 → 一轮 headless（设时钟 → 雇 3 人 → 派活 → 轮询交付 → 跑验收 → 日终）→ 再独立跑一次 `verify-snake.mjs` → 打印公司快照与结论，摘要写 `summary.json`。
常用参数：`--dry-run`（只打印 prompt）、`--resume <session-id> --prompt-file <file>`（续跑）、`--date`、`--timeout`。

## 2.5 任务的三种状态（重要）

```
assign_task ──► in_progress ──complete_task──► done         （交付，计入"已交付"）
                    │
                    └─ 超过 staleAfterHours（默认 2 虚拟小时）──► stale   （超时，不计入已交付）
```

- **只有 `complete_task` 会写 `done`**。不要再从进程事件、回合结束、文件变化去"猜"完成 —— 上一版猜过，实测不触发，还差点让看板说谎。
- 角色要收口就调 `complete_task`；人类主会话可以替它收口（reviewer 身份）。
- `stale` 与 `done` 在面板里 class 与文案都不同（`asp-status-stale` / `asp-status-done`），`stale` 行还有 `asp-row-stale`。

## 3. 公司模型：角色 / 时钟 / 数据

- **角色**：一个角色 = 一个目录 + 一个持久子会话。
  `roles/<roleId>/{profile.json,state.json,tasks.json,inbox.jsonl,wakes.jsonl}`；状态机 `idle`（在岗空闲）/`working`/`resting`/`offline`；子会话跑完一轮会回到 `idle`（`subagent/end`）。
- **唤醒**：`wake()` 只把消息投递进收件箱就返回，**不等对方做完**。所以"派活"和"交付完成"是两件事，验收必须自己看文件/看回信。
- **时钟**：模拟时间 **1:1 真实流逝**，班次 08:00–18:00（`Asia/Shanghai`），tick 1s。
  下班（`shift-end`）后：roles 先做日终总结写 `journals/<date>/<roleId>.md`，然后 clock 等所有未退休角色离开 `working`/`resting` 自动把时间推到下一天 08:00（`autoAdvanceDay`，等待上限 `maxWaitMs`，超过就记警告强制推进）。
  因为时钟 1:1，**"1 个虚拟日"必须靠 `set_clock` 显式摆位和收班**，不能真的等 24 小时。
- **数据根布局**：`company.json`、`clock.json`、`roles/`、`journals/`、`events/`、`mail/`、`client/`、`skills/`。

## 4. 谁用什么工具（最容易踩的坑）

| 动作 | 工具 | 谁能调用 |
| --- | --- | --- |
| 看岗位模板 | `list_job_templates`（HR）／`list_templates`（roles 兜底） | 人类主会话 |
| 招聘 | `hire_role` | 人类主会话（角色调用被拒 `E_ROLE_CALLER`） |
| 看花名册 | `list_roster` | 人类主会话 + 角色 |
| **派活** | **`assign_task`**（本次新增，包装 `roles.assign()`） | 人类主会话 + 角色给**同伴**（不能派给自己：`E_SELF_ASSIGN`） |
| **改时钟** | **`set_clock`**（本次新增） | **仅人类主会话**（角色调用 `E_ROLE_CALLER`） |
| 角色之间谈话 | `talk` / `talk_group` | 仅角色 |
| 角色自己的待办/笔记/邮件/休息 | `todo_*`/`note_*`/`mail_*`/`take_rest` | 仅角色（人类主会话调用返回 `E_NO_ROLE`） |

**核心坑**：`talk` / `todo_add` / `note_write` / `set_reminder` / `take_rest` 都要求"角色身份"（先 `resolveCaller`）。人类主会话没有角色身份，所以第一次试运行时会发现"雇完人却派不了活"——这正是 `assign_task` 存在的原因。派活链路固定为：

```
human(main session) --assign_task--> role(tasks.json + inbox + wake)
role --talk--> peer role
role --write/bash--> client/
human --bash(node scripts/verify-snake.mjs)--> 验收
```

## 5. 一次完整试运行怎么跑（本次实际用的命令）

```sh
# 1) 拉起公司（归档旧数据，重新开始）
node scripts/run-company.mjs --reset --timeout 45

# 2) 跑完后看现场
ls  ~/.dsh-as-home/agent-software/client/snake
cat ~/.dsh-as-home/agent-software/clock.json
cat ~/.dsh-as-home/logs/company-runs/<stamp>/summary.json
```

编排脚本里"人类主会话"收到的 prompt（`prompt.md` 有完整原文）要点：

1. `set_clock action=set at=<第1天>T08:00:00+08:00`（开工）；
2. `hire_role` 招 3 人：`business_analyst`（产品经理）、`frontend_dev_1`（前端开发）、`qa_engineer`（测试）；
3. `assign_task` 给产品经理写需求；轮询等 `REQUIREMENTS.md`；
4. `assign_task` 给前端开发（body 里原样带上**交付契约**），轮询等 `index.html`；
5. 亲自跑 `verify-snake.mjs`；FAIL 就派"修复验收失败项"，最多修 2 轮；
6. `assign_task` 给测试做独立验收，产出 `QA-REPORT.md`；
7. 再验一次 → 写 `DELIVERY.md` → `set_clock action=skipToShiftEnd` 收班（第 1 天结束，触发日终总结与自动跳天）。

## 6. 验收交付物

```sh
node scripts/verify-snake.mjs <目录或 index.html>     # 19 项检查；--json 供脚本消费
```

它不需要浏览器、不联网、不读截图：

- **DOM 契约**：`<canvas>`、`#score`、重新开始按钮、`keydown` 监听、暂停/结束文案、无外链脚本；
- **语法**：所有内联 `<script>` 用 `vm.Script` 编译；
- **真跑**：在自制 DOM 桩（含记录型 2d context）里执行页面脚本，然后用页面必须暴露的
  `window.__snakeTest = { state(), step(), placeFood(x,y) }` 驱动游戏，逐项断言：
  吃食加分且变长 / 方向键改变朝向 / 反向键被忽略（不自杀）/ 暂停冻结再继续 / 重开归零 / 撞墙结束且写回页面。

**所以派活时必须把这段"可测试挂点"写进需求**，否则验收只能靠人眼看。契约全文见 `scripts/run-company.mjs` 里的 `sprintPrompt()`。

## 7. 排错表

| 现象 | 根因 | 处理 |
| --- | --- | --- |
| `MISSING_CREDENTIAL: llm-pi-ai ... NEW_API_API_KEY is not set` | headless 启动路径不读 web 写入的 credentials 存储（refs 里有 key） | 启动前 `export NEW_API_API_KEY`；`run-company.mjs` 会从 `.env-asrun` 自动注入 |
| 工具返回 `E_NO_ROLE` | 人类主会话调了要求角色身份的工具（talk/todo/note/email/rest） | 派活改用 `assign_task`；招聘用 `hire_role` |
| 角色 `idle` 但没有任何产出 | `wake()` 只投递；且角色会话随进程存活 | 在同一轮里轮询交付；进程退出后要 `--resume` 或用新任务再次唤醒 |
| `E_ROLE_RESTING` / `E_ROLE_OFFLINE` | 角色在休息/下班 | `resume` 资料里的状态，或等 `shift-start` |
| 时钟不走 / 面板时间和预期不符 | 时钟跟进程走；进程退出即冻结 | 用 `set_clock` 显式设点/跳班；别在两个进程里同时开公司 |
| 日终没跳天 / 跳天很慢 | 有角色仍是 `working`/`resting`；等待上限 `maxWaitMs` | 看 `events/<date>.jsonl` 的 `day-advance` 记录（`reason`、`timedOut`） |
| 面板是空公司 | `dataDir` 配错（core 默认 `~/.dsh/agent-software`） | 核对 profile patch 的 `agent-software-core.config.dataDir` |
| 角色之间来回"确认收到"，inbox 一直涨，公司进程不退出 | `talk` 只对完全相同的正文去重；不同措辞的回执照样互相唤醒 | 已加 `agent-software-tools-talk.maxPerPairPerHour`（默认 12）挡循环；角色提示里让它"结论落盘、别互确认"；编排脚本始终带 `--timeout` 兜底 |
| 派活后角色过很久才动 | 角色会话卡在 `wait_agent`，旧版 `wake()` 用 `followup` 只进 next-turn | 已改为对 `status==='running'` 的会话用 `steer()`；`wakes.jsonl` 里的 `via` 字段可直接看出走的是 `followup`/`steer`/`resume` |
| 任务一直挂着不收口 | 收口只能由角色显式调用 `complete_task`；超时由扫描降级为 `stale`（不是 done） | 派活时在 body 里**明确要求调用 `complete_task(taskId, result, artifacts)`**；`tasks.json` 里 `in_progress` 就是"还没收口"，`stale` 是"超时、未交付" |
| 任务看板里的 `stale` | 超过 `agent-software-roles.staleAfterHours`（默认 2 个**虚拟**小时）仍无收口 | 这是设计：`stale` 不计入已交付；面板与 `company_tasks` 会把两者分开显示 |
| 角色写文件被拒 | `workspace-write` 只允许客户区 | 让角色写 `<dataDir>/client/**`，或换 `danger-full-access` |

## 8. 本次实测记录（2026-12-01）

见 `docs/TRIAL-2026-12-01.md`：启动命令、雇了谁、产物、验收输出、发现的插件 bug 与修复、重启一致性、时钟与期限结论。

## 8.5 客户通道怎么用（A2 修复后）

角色 → 客户：
- `talk_to_client({ message })` 写 `client/inbox.jsonl`，**默认 `askReply: true`**（进"待人类回复"）；纯知会显式 `askReply: false`。
- 默认**不阻塞**等回复；要等就 `waitReply: true`（或给 `timeoutMs`）。

人类 → 角色（闭环）：
1. 先看有哪些在等：`company_overview` 的返回里有一行
   `客户通道：待人类回复 N 条 / 未读 M 条（用 reply_to_role(repliedTo=…) 回复）`；面板的客户卡同样显示。
2. 回复：`reply_to_role({ roleId, text, repliedTo: "<client/inbox.jsonl 里的 id>", wake?: false })`
   - 角色收件箱里出现 `kind=reply`（默认不唤醒）；
   - **同时**写 `client/replies.jsonl`（`repliedTo` 指回原请求）并把该请求标为已读，待回复计数 -1。
3. 不传 `repliedTo` 只投递、不闭环；适合非请求类的答复。

时间字段：`at` 是墙钟，`atVirtual` 是虚拟时间；**展示一律用 `atVirtual`**。

状态单源（2026-12-02 收敛）：`client/inbox.jsonl` 每条记录的 `status`（`unread / awaiting-reply / replied / read`）是唯一真相，`read`/`replied` 都由它派生；旧的 `client/state.json: readIds` 已废弃（读到就一次性迁移进记录并删文件，日志会打印）。同一请求**只回灌主会话一次**（记录上的 `deliveredAt`），已回复/已读的不会再灌。

历史数据：早期 `talk` 会多写一条 `kind=task` 副本，读取端已按 `(title, body 前缀, 2 秒内)` 去重（`roles/lib/inbox.js`）。

## 9. 环境自检与恢复

**自检（30 秒，不启动公司）**

```sh
node scripts/run-company.mjs --dry-run     # 预检：dsh / profile / bundles / 模型凭据 / 数据目录 / 验收脚本
DSH_HOME=~/.dsh-as-home dsh --profile asrun --dump-config | grep -c agent-software   # 应为 17+
ss -ltn | grep -E ':(3912|3080)'          # 确认没有别的 web 实例在跑同一家公司
pgrep -fa 'dsh --profile asrun'           # 有残留 headless 进程就先确认再处理
```

**恢复清单**

| 坏掉的东西 | 表现 | 恢复动作 |
| --- | --- | --- |
| 模型凭据 | `MISSING_CREDENTIAL: NEW_API_API_KEY` | 重新生成 `~/.dsh-as-home/.env-asrun`（0600），或在启动环境里 export |
| profile / 插件 | `--dump-config` 里缺 agent-software、或 bundle 顺序 core 在 clock 之后 | `node scripts/setup-company-profile.mjs --profile asrun --force`（会重建，数据根不动） |
| `clock.json` 损坏 | 启动日志提示按首次启动处理、时间回到 08:00 | 正常：把坏的 `clock.json` 归档，时钟按 `startHour` 重新开局；虚拟天数会从第 1 天重算 |
| 数据根搞混 | 面板是空公司、文件不在预期目录 | 核对 profile patch 的 `dataDir`；旧数据用 `agent-software-archive-*` 命名保留，不要删 |
| 进程残留 | 公司"没在跑"但时钟还在走 | `pgrep -fa 'dsh'` 找到实例 → 先看 `logs/company-runs/<stamp>/summary.json` 再决定是否终止 |
| 日志 | 需要复盘一轮 | `~/.dsh-as-home/logs/company-runs/<stamp>/{prompt.md,run.log,summary.json}` |

原则：**归档不删除**（数据根、profile、clock.json 都一样）。旧数据留着，新数据换目录，比"就地修"安全。

## 10. 任务生命周期（`in_progress` → `done` / `stale`）

```
assign_task ──► in_progress ──complete_task(taskId, result, artifacts)──► done   （计入"已交付"）
                     │
                     └─ 超过 staleAfterHours（默认 2 虚拟小时）──► stale          （不计入交付）
```

- **只有 `complete_task` 写 `done`**，只有扫描写 `stale`；没有任何"从进程事件猜完成"的路径。
- `assign_task` 会自动在唤醒消息末尾追加 `[收口要求]`（`agent-software-roles.autoCompletionHint`，默认开）。所以"人忘了在任务里写收口要求"不再会让任务必然 stale。
- 角色只能收口**自己**的任务；人类主会话可收口任何任务（reviewer 身份）。重复收口幂等，保留第一次的 `result/artifacts`。
- 超时按**虚拟小时**算（`startedVirtual` → `clock.now()`）；`staleAfterHours: 0` 关闭扫描。
- `tasks.json` 的字段约定：`*Virtual`（`startedVirtual`/`completedVirtual`/`staleAt`）是**虚拟公司时间**，参与"是否超时/是否交付"的判断；`createdAt`/`startedAt`/`completedAt`/`staleAtWall` 是**墙钟**，只用于排查。
- 历史任务（2026-12-01 之前写的、没有 `startedVirtual`）在扫描时按**真实时间**计龄，因此会显示 `stale` —— 这是预期，不做数据迁移。
- 看板：`company_tasks` 与面板「任务」卡都分列 `in_progress / done / stale / failed`，`stale` 单独计数、`delivered` 只数 `done`。

## 11. 面板布局：需要人工目检一次

自动化能覆盖的是"数据 → 结构 → class 差异化"（`packages/panel/test/render.test.mjs`：公司名、虚拟日、角色列表、任务列表、`done` 与 `stale` 的 class/文案不同）；**布局与 CSS 由浏览器决定，必须人工目检一次**：
`DSH_HOME=~/.dsh-as-home dsh web --port 3912 --no-open --host 127.0.0.1` → 打开侧栏「虚拟公司」→ 看总览卡的"任务"表、`stale` 行是否醒目、窄屏是否溢出。目检结论写回本文件（附日期）。
