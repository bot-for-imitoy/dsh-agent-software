# AgentSoftware 虚拟公司 · 用户指南（人话版）

> 给老板的说明书。目标：**不看代码**，照着这份文档就能把一家虚拟公司从零跑起来、管起来。
> 文档里每个命令都真机跑过，每个输出样例都来自真实运行（2026-12-01 至 2026-12-04 实测，路径已按本机实际情况写）。
> 文档本身有"防漂移"测试（`scripts/check_user_doc.py`）：文档里写到的配置键、工具名、命令、错误码，只要在代码里找不到，测试就红。

**先记住三句话：**

1. **一家公司 = 一个 DSH profile（一套插件配置）+ 一个数据根目录（所有公司数据都在里面）。**
2. **角色就是 AI 员工**：每个角色一个目录 + 一个常驻的 AI 会话；人类（你）是"客户"，通过工具给员工派活、验收、发工资（目前不涉及）。
3. **公司有一本虚拟日历**：上班 08:00、下班 18:00，班内时间按真实时间 1:1 走；"过了一天"要么等到下班，要么用 `set_clock` 显式收班/跳天。

---

## 0. 一页快速上手（10 分钟跑起来）

**想做什么**：在一台新机器上把公司跑起来，看到第一天交付物。

**前置条件**（详见 §1.1）：Node.js ≥ 22、`dsh` 命令可用、模型 API 凭据（环境变量 `NEW_API_API_KEY`）、本仓库代码。

**怎么做**（4 步，全部实测）：

```sh
# 1) 生成公司 profile（一套插件配置），数据根放在 ~/.dsh-as-home/agent-software
node scripts/setup-company-profile.mjs --home ~/.dsh-as-home --profile asrun \
  --data-dir ~/.dsh-as-home/agent-software

# 2) 放模型凭据（0600 权限；内容是 export NEW_API_API_KEY=<你的 key>）
#    headless 模式只认环境变量/这个文件，不认网页版存过的凭据
chmod 600 ~/.dsh-as-home/.env-asrun

# 3) 自检（30 秒，不起公司）：6 项预检 + 打印任务提示词
node scripts/run-company.mjs --dry-run

# 4) 一键跑完第一天：预检 → 归档旧数据 → 雇人派活 → 验收 → 日终
node scripts/run-company.mjs --reset --timeout 45
```

**会看到什么**：

预检 6 项全绿（2026-12-04 实测输出）：

```text
AgentSoftware 试运行编排
  ✓ dsh 可执行（dsh --version）  — 0.2.2-rc.5
  ✓ profile 存在（/home/bot-for-imitoy/.dsh-as-home/profiles/asrun）
  ✓ profile 含 headless + agent-software 全套  — @deepseek-ai/dsh-base, @deepseek-ai/dsh-headless, agent-software-core, …
  ✓ 模型凭据可用（NEW_API_API_KEY）  — 来自 /home/bot-for-imitoy/.dsh-as-home/.env-asrun 或当前环境
  ✓ 公司数据目录可写（/home/bot-for-imitoy/.dsh-as-home/agent-software）
  ✓ 验收脚本存在（/home/bot-for-imitoy/workspace/dsh-agent-software/scripts/verify-snake.mjs）
```

跑完后验收脚本的最终结论（示例项目"网页版贪吃蛇"，2026-12-04 实测）：

```text
贪吃蛇无头验收：…/client/snake/index.html
  ✓ 交付物是单个 index.html
  ✓ 有 <canvas> 画布
  …（19 项逐条检查）…
  ✓ 结束状态写回分数元素  — #score="0"
PASS 19/19
```

**出错怎么办**：预检哪项红了就看 §1.5"启动/停止"和 §3.6 FAQ；`run-company.mjs` 的全程日志在 `~/.dsh-as-home/logs/company-runs/<时间戳>/`。

**想看面板（网页）而不是命令行**：

```sh
DSH_HOME=~/.dsh-as-home dsh web --port 3912 --no-open --host 127.0.0.1
```

启动后终端会打印一个**带 token 的访问地址**（形如 `http://127.0.0.1:3912/?token=…`），浏览器打开它 → 侧栏「虚拟公司」。面板状态含义见 §3.1。

---

## 1. 如何配置

### 1.1 环境要求

| 项 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | ≥ 22（实测 v26.13.1） | 仓库 `package.json` 的 `engines` 声明 |
| `dsh` 命令 | 实测 0.2.2-rc.5 | `dsh --version` 能出版本号即可 |
| 模型 API | 一个 OpenAI 兼容的接口 + key | setup 脚本写死的路由是 `new-api` / `mimo-v2.6-pro`（本机 `http://127.0.0.1:8009/v1`）；换模型见 §1.3.4 |
| 模型凭据 | 环境变量 `NEW_API_API_KEY` | 放 `~/.dsh-as-home/.env-asrun`（权限 0600）由脚本注入，或启动前 `export` |
| `python3` | 有就行（实测 3.14） | 只有文档一致性检查 `scripts/check_user_doc.py` 用 |
| bubblewrap（可选） | bwrap 0.13+ | 角色"电脑"的沙箱；没有也能跑，但会降级并每次告警（见附录 B） |
| 端口 | 3912（或你指定的） | 只有 Web 面板模式需要 |

### 1.2 安装（一次性的 profile 生成）

**想做什么**：把"公司需要的一套插件"装配成一个 DSH profile。

**怎么做**：

```sh
node scripts/setup-company-profile.mjs --home ~/.dsh-as-home --profile asrun \
  --data-dir ~/.dsh-as-home/agent-software [--force]
```

**会看到什么**（2026-12-04 实测，中间大段配置清单略）：

```text
1/4 从 shipped headless 模板生成 profile：/home/bot-for-imitoy/.dsh-as-home/profiles/asrun
2/4 dsh plugin add：agent-software-core, agent-software-clock, agent-software-roles, agent-software-computers, agent-software-app, agent-software-tools-talk, agent-software-tools-client, agent-software-tools-todo, agent-software-tools-note, agent-software-tools-time, agent-software-tools-hr, agent-software-tools-skill, agent-software-tools-taskview, agent-software-tools-memory, agent-software-tools-email
3/4 修正 bundle 顺序（dsh plugin add 会按字母序排，core 会排到 clock 后面）
4/4 写 cordis.patch.yml（dataDir / 班次 / 模型路由）

组合顺序：llm-pi-ai → agent-software-core → agent-software-clock → agent-software-roles → agent-software-computers → agent-software-app → agent-software-tools-talk → …

完成。跑公司：DSH_HOME=/home/bot-for-imitoy/.dsh-as-home dsh --profile asrun headless "<任务>"
模型凭据：export NEW_API_API_KEY=...（或写 /home/bot-for-imitoy/.dsh-as-home/.env-asrun）
```

它做四件事：① 从 DSH 自带的 `headless` 模板生成 profile；② 安装 15 个 agent-software 插件包（面板 `panel` 不装在这里——看面板用 `web` profile，§1.5）；③ 把插件加载顺序改成 **core → clock → roles → 其余**（顺序错了公司起不来）；④ 写 `cordis.patch.yml`（数据根、班次 08:00–18:00 Asia/Shanghai、模型路由）。

**出错怎么办**：

- `✗ <profile目录> 已存在；加 --force 才会重建`：脚本不会覆盖已有 profile。`--force` 会删掉重建 **profile 配置**，但**不动数据根**（公司数据无损）。
- 想确认装载顺序：`DSH_HOME=~/.dsh-as-home dsh --profile asrun --dump-config | grep -c agent-software`，应 ≥ 17（实测 47）。

### 1.3 配置文件逐项说明

配置写在 **profile 的 `cordis.patch.yml`**（就是 setup 脚本生成的那个文件），按插件分段。改法：编辑文件里的键值 → 重启进程生效。下面按"键名｜默认值｜含义｜什么情况改"列出。**加粗**的是日常最可能改的。

#### 1.3.1 `agent-software-core`（数据放哪）

| 键名 | 默认值 | 含义 | 什么情况改 |
| --- | --- | --- | --- |
| **`dataDir`** | 空 → `~/.dsh/agent-software` | 公司数据根：所有角色、任务、日志都存这里 | **必改**：给公司一个专属目录（setup 脚本会写你给的 `--data-dir`）。两个公司必须用两个数据根 |
| `language` | `zh-CN` | 界面/期刊文案语言（`zh-CN` 或 `en`） | 想要英文界面时 |
| `templateDir` | 空 → 插件自带 `data/templates`（55 个岗位模板） | 角色模板库位置 | 想用自己的岗位模板时 |
| `backupDir` | 空 | 导出备份的默认目录 | 需要定期备份时 |
| `backupFormat` | `tar.gz` | 备份压缩格式（`tar.gz` / `tar`） | 一般不用改 |

#### 1.3.2 `agent-software-clock`（虚拟日历）

先懂一件事：**模拟时间按真实时间 1:1 流走，不是加速**。"一天"是靠 `set_clock` 摆位/收班推进的，不是等 24 小时。

| 键名 | 默认值 | 含义 | 什么情况改 |
| --- | --- | --- | --- |
| **`startHour`** | `8` | 上班时刻（0–23 点），也是自动跳天后的落点 | 想 9 点上班就改 9 |
| **`endHour`** | `18` | 下班时刻（1–24 点，必须大于 `startHour`） | 不支持跨夜班次（想夜班：当前版本做不到，见附录 B） |
| **`timezone`** | 空 → 宿主时区 | 虚拟日期/班次用的时区（IANA 名，如 `Asia/Shanghai`） | 服务器时区不是公司时区时 |
| `tickMs` | `1000` | 时钟采样间隔（毫秒），**不改变流速** | 一般不用改 |
| `autoStart` | `true` | 插件加载即开始计时 | 少见 |
| `initializeAtShiftStart` | `true` | 首次启动（没有 `clock.json`）从当天 `startHour` 开局 | 想从"宿主当前真实时刻"开局时改 false |
| `autoAdvanceDay` | `true` | 下班后等全员空闲，自动跳到下一天 `startHour` | 想人工控制过天时关掉 |
| `autoSkipIdleDay` | `true` | 全员空闲且没活干时：先写当日日终总结，再跳过当天剩余时间 | 不想"日子飞快过去"就关掉 |
| `autoPauseWithoutWork` | `true` | 每天上班时没活干 → 自动暂停（面板显示"等待任务"），来活自动恢复 | 不想自动暂停就关掉 |
| `idlePollMs` | `5000` | 下班后等全员空闲的轮询间隔（毫秒） | 几乎不用改 |
| `maxWaitMs` | `1800000`（30 分钟） | 等全员空闲的上限；超时记警告并**强制跳天** | 角色经常干到很晚就调大。注意：setup 脚本生成的 patch 里写的是 `600000`（10 分钟），以 patch 里实际值为准 |

#### 1.3.3 `agent-software-roles`（角色与任务）

| 键名 | 默认值 | 含义 | 什么情况改 |
| --- | --- | --- | --- |
| **`staleAfterHours`** | `2` | 任务超过 N 个**虚拟小时**没用 `complete_task` 收口就降级为 `stale`（超时，不算交付）；`0` 关闭 | 任务普遍耗时长就调大 |
| **`autoCompletionHint`** | `true` | 派活时自动在唤醒消息尾部追加"[收口要求] 完成后必须调用 complete_task(…)" | 想测试角色自觉性时关掉 |
| `autoSeedDefaults` | `true` | 公司初始化时自动登记 4 个默认高管（CEO/COO/HR/CFO，先没会话） | 不想自带高管层时关掉 |
| `autoDailyWrap` | `true` | 收到下班信号自动给在岗角色写日终总结 | 关掉就没有日终总结 |
| `modelProvider` + `model` | 都为空 | 角色子代理的模型路由；**必须成对设置**，留空=继承招聘方模型 | 想让员工用别的模型时 |
| `subagentProvider` | `spawn` | 角色常驻会话的启动方式 | 不用改 |
| `dailyBudgetUsd` | `0` | 每日预算（美元）。**当前版本只记录、不限制**，唤醒不会因它被拒 | 想在面板上看预算数时 |
| `contextSummaryChars` | `800` | 日终上下文摘要最大字符数（200–8000） | 摘要太长/太短时 |
| `hireTimeoutMs` | `60000` | 招聘时等会话启动的超时（毫秒） | 慢机器上调大 |
| `staffingFallback` | `["reuse-same-group", "reuse-any-group", "escalate"]` | 招聘失败的降级链：同组复用 → 跨组借用 → 上报人类 | 想改变降级顺序时 |

#### 1.3.4 模型路由（在 patch 里，setup 脚本写死）

`setup-company-profile.mjs` 生成的 patch 里固定写入 `llm-pi-ai`（`new-api` 提供方、`mimo-v2.6-pro` 模型、`apiKeyEnv: NEW_API_API_KEY`）和 `agent-default-model`（`reasoningEffort: high`）。**换模型/换提供方就直接改 patch 里这两段**，不需要改脚本。凭据只走环境变量 `NEW_API_API_KEY`（或 `~/.dsh-as-home/.env-asrun`），**key 不写进任何配置文件**。

#### 1.3.5 其余插件（简表，出了问题再查）

| 插件 | 常用键（默认值） | 干什么的 |
| --- | --- | --- |
| `agent-software-tools-talk`（角色间聊天） | `maxPerPairPerHour`（`12`，0 关闭）、`dedupeWindowMs`（`60000`）、`wakeMaxChars`（`2000`） | 同一对角色 1 小时互发上限——**防"确认收到"死循环的闸门**（人话：两个 AI 互相客气起来没完，这个数把对话掐断） |
| `agent-software-tools-client`（客户通道） | `defaultTimeoutMs`（`120000`）、`maxMessageChars`（`8000`）、`deliverToSession`（`true`） | 角色向"客户"（人）提问/汇报的通道 |
| `agent-software-computers`（角色电脑） | `defaultBackend`（`docker`）、`allowFallback`（`true`）、`localTimeoutMs`（`30000`）、`local.isolation`（`bwrap`）、`local.network`（`true`） | 角色执行命令的环境；没有 Docker 会降级到 `local`（本机沙箱），详见附录 B |
| `agent-software-session-ui`（员工动态页） | `pageSize`（`50`）、`titleSync`（`true`）、`titleSyncIntervalMs`（`60000`） | 会话界面"员工动态"气泡与会话标题对齐 |
| `panel`（面板） | `hiddenPanels`（`[]`）、`devMode`（`false`） | 隐藏某些面板页；开发者模式（危险操作开关，别开） |

### 1.4 配置改坏了会怎样

- 改错类型/超范围（比如 `endHour` 小于 `startHour`）：启动时报 `E_CONFIG`，报错信息里直接写明合法范围——照着改回来即可。
- `dataDir` 指错：公司"看起来是空的"（面板空公司、文件不在预期目录）。**归档不删除**：旧数据目录改名保留（`agent-software-archive-*`），别删。
- `clock.json` 损坏：启动日志提示"按首次启动处理"，时间回到当天 `startHour`；把坏文件归档即可。

### 1.5 启动 / 停止

**模式 A：脚本一键跑（推荐先用这个）**

```sh
node scripts/run-company.mjs --reset --timeout 45
```

常用参数（实测可用）：

| 参数 | 作用 |
| --- | --- |
| `--reset` | 跑之前把旧数据根**归档**（改名保留），从干净公司开始 |
| `--timeout <分钟>` | 整轮的兜底超时（默认 40 分钟），防止公司"聊"个不停 |
| `--dry-run` | 只跑预检 + 打印任务提示词，不启动公司 |
| `--new-episode` | 保留公司但开新项目（旧任务归档，看板清空，见 §2.6） |
| `--resume <会话id>` + `--prompt-file <文件>` | 接着上一轮的会话继续干 |
| `--date`、`--home`、`--profile`、`--data`、`--client`、`--verify-target`、`--permission-mode` | 微调日期/路径/权限，一般不用 |

**模式 B：Web 面板（看状态、人工点按）**

```sh
DSH_HOME=~/.dsh-as-home dsh web --port 3912 --no-open --host 127.0.0.1
```

终端会打印带 token 的地址，浏览器打开 → 侧栏「虚拟公司」。面板读的是同一个数据根，所以和模式 A 看到的是同一家公司。

**模式 C：裸 headless（自己写任务提示词）**

```sh
cd ~/.dsh-as-home/agent-software/client
set -a; . ~/.dsh-as-home/.env-asrun; set +a
DSH_HOME=~/.dsh-as-home dsh --profile asrun headless --permission-mode workspace-write "<任务提示词>"
```

**停止**：直接结束进程即可。虚拟时间**冻结**在停止瞬间（写在 `clock.json` 里），下次启动接着走，虚拟天数不重置。见 §2.7 真实样本。

**两条铁律**：

1. **A/B/C 不要同时跑同一家公司**——两个进程各有一个时钟，都会写 `clock.json`，时间会打架。
2. **进程退出 = 员工下班回家**：角色会话活在这个进程里，进程没了角色就不干活。所以"等交付"必须在同一轮里用 bash 轮询，不能退出进程干等。

---

## 2. 如何新建公司

**想做什么**：从零建一家公司，雇到第一个人，跑完第一个虚拟工作日。

### 2.0 新公司到底"新"在哪

新建公司 = **换一个新的数据根**（必要时再配一个新 profile）。数据根里会自动长出这些骨架（2026-12-04 实测新开公司的目录）：

```text
agent-software/
├── company.json     公司档案（名字、语言、创建时间）
├── clock.json       虚拟日历（第几天、几点、跑没跑）
├── episode.json     当前"项目"的边界（见 §2.6）
├── roles/           全体角色，一人一个目录
├── journals/        日终总结（按天归档）
├── events/          时钟事件流水（按天一个文件）
└── client/          客户区：给客户看的交付物都放这里
```

公司第一次启动时**自动发生**三件事（代码里写死的初始化）：

1. **4 个默认高管登记入册**：CEO、COO、HR、CFO（模板里 `isDefault: true` 的 4 个，当前是"没开会话"的 `offline` 记录）；
2. **CEO 领到开局任务「客户沟通」**——所以公司一开始就是"运行中"，不会因为没活干而自动暂停；
3. 默认高管的**会话**由你（人类主会话）用 `seed_default_roles` 工具补上，之后就能派活了。

### 2.1 从零到第一天：完整流程

以下每步的输出样例，除注明外都来自 **2026-12-04 的一次真实试跑**（全新数据根 `~/.dsh-as-home-guide/agent-software`）。

**第 0 步｜建 profile + 数据根**（§1.2 的四件事，略）。

**第 1 步｜起一轮"公司日"**。模式 A 或 C 都行，本质是同一个命令：

```sh
cd <数据根>/client
set -a; . ~/.dsh-as-home/.env-asrun; set +a
DSH_HOME=~/.dsh-as-home dsh --profile asrun headless --permission-mode workspace-write "<任务提示词>"
```

这一轮里的"你"是**人类主会话**（也叫人类客户主会话）：它不是员工，是替你发号施令的调度员。它手里的工具：`set_clock`（调时钟）、`seed_default_roles`（补高管会话）、`list_roster`（看花名册）、`hire_role`（招人）、`assign_task`（派活）、`company_overview` / `company_tasks`（看板）、`bash` 等通用工具。

**第 2 步｜对时**。公司第一天从 08:00 开始。`set_clock`（action=set，at=2026-12-04T08:00:00+08:00）的真实返回：

```text
✓ 时钟已更新（set）
  2026-12-04 08:00（第 1 天，working）
→ 2026-12-04 08:00（第 1 天，working）
  目标：2026-12-04T00:00:00.000Z
```

**第 3 步｜给默认高管补会话，看花名册**。`seed_default_roles` 的真实返回：

```text
✓ 默认角色会话：新建 4 个，跳过 0 个
  新建：CEO, CFO, COO, HR
```

`list_roster` 的真实返回（此为补会话后、招人前的 4 人版；人名为模板自带的虚构人设）：

```text
花名册 4 人（公司共 4 条记录）
    CEO  Lin Zong  首席执行官  [idle]  Leadership Group
    CFO  Qian Cai  首席财务官  [idle]  Leadership Group
    COO  Chen Zong  首席运营官  [idle]  Leadership Group
    HR  Wang Renshi  人力资源  [idle]  Leadership Group
```

（角色的状态机：`idle` 在岗空闲 / `working` 干活中 / `resting` 休息 / `offline` 下班或没会话；一轮活干完回到 `idle`。）

**第 4 步｜招人**。岗位模板有 55 个（`business_analyst`、`frontend_dev_1`、`qa_engineer`……模板文件在插件自带的 `data/templates`）。`hire_role`（templateId=business_analyst，name=产品经理）的真实返回：

```text
✓ 已招聘 产品经理（业务分析师）
  roleId: business-analyst
  状态: idle
  会话: 1a380e69-1057-4e14-8d13-74f44b3d99e4
用 list_roles / talk 开始协作。
```

**第 5 步｜派活**。用 `assign_task`，**活干完必须用 `complete_task` 收口**（这条会自动附在唤醒消息里，配置 `autoCompletionHint`）。真实返回：

```text
✓ 任务已派给 产品经理（business-analyst，working）
  taskId: task-mx8lwoq8-bnucp8
  标题: 第一天冒烟：写问候文件
  状态: in_progress
派活只是投递：wake() 只等到收件箱接收，不等对方做完。要验收就去看对方交付的文件 / talk 回信。
```

派活正文照这个"三段式"写，员工就不会跑偏：**做什么（含精确文件路径）＋ 交付契约（做成什么样算合格）＋ 收口要求（complete_task）**。

**第 6 步｜等交付**（`assign_task` 只投递、不等结果，所以必须自己轮询）：

```sh
for i in $(seq 1 60); do [ -s <数据根>/client/first-day/hello.md ] && break; sleep 5; done
cat <数据根>/client/first-day/hello.md
```

**第 7 步｜看板 + 收口 + 收班**。`company_overview` 的真实返回：

```text
🏢 AgentSoftware 第 1 天
角色 5 人：在岗 5，离职 0；idle 5 / working 0 / resting 0 / offline 0
待办 0 条：未完成 0，已完成 0，逾期 0
客户通道：待人类回复 0 条 / 未读 0 条（用 reply_to_role(repliedTo=…) 回复）
招聘通道：待人类批准 0 条（用 approve_recruitment(requestId) / reject_recruitment(requestId) 处理；降级链 reuse-same-group → reuse-any-group → escalate）
任务 3 条：in_progress 3，done 0（已交付 0），stale 0，failed 0
最近唤醒：
  2026-12-04T06:47:43.952Z  business-analyst  产品经理
（只读快照；来源 roles 服务）
```

`company_tasks` 的真实返回：

```text
任务 3 条（匹配 3；queued 0 / working 0 / done 0 / failed 0）
  [ ] business-analyst  第一天冒烟·补发：写问候文件  [in_progress]  2026-12-04T06:47:43.931Z
  [ ] business-analyst  第一天冒烟：写问候文件  [in_progress]  2026-12-04T06:32:33.580Z
  [ ] CEO  客户沟通  [in_progress]  2026-12-04T06:31:26.418Z
```

验收通过后代收口（人类是验收人，可以替员工收口），`complete_task` 的真实返回：

```text
✓ 任务已收口：task-mx8mg75q-ijahep → done
  角色：产品经理（business-analyst）
  完成于：2026-12-04T08:10:00
  产物：client/first-day/hello.md
```

最后 `set_clock`（action=skipToShiftEnd）收班。它的真实效果看**事件流水**（2026-12-01 一次真实收班的 `events/2026-12-01.jsonl` 原文）：

```json
{"event":"shift-end","date":"2026-12-01","time":"18:00","dayIndex":1,"from":"08:21","to":"18:00"}
```

**第 8 步｜下班后自动发生的事**（不用你动手）。真实 `events/2026-12-02.jsonl` 原文：

```json
{"event":"day-advance","date":"2026-12-02","time":"08:00","dayIndex":2,"from":"2026-12-01","to":"2026-12-02","fromDayIndex":1,"reason":"auto","waitedMs":38,"timedOut":false,"fromTime":"18:00","toTime":"08:00"}
```

即：① 每个角色写**日终总结**到 `journals/<日期>/<角色>.md`；② 全员离开干活/休息状态后，时钟**自动跳到下一天 08:00**（`day-advance`，本例只等了 38 毫秒）。

### 2.2 真实输出样例（多轮试跑拼成的完整图景）

以下样例全部为真机输出（敏感信息如 API key 一律不出现；路径为本机真实路径）。

**a）任务记录 `roles/CEO/tasks.json`（开局任务，虚拟时间戳正确）：**

```json
{
  "id": "task-mx8lv8wj-pswewt",
  "roleId": "CEO",
  "title": "客户沟通",
  "body": "公司开局任务：与客户沟通，收集并确认今天的项目需求（talk_to_client / 回复客户消息）。完成后调用 complete_task 收口。",
  "status": "in_progress",
  "createdAt": "2026-12-04T06:31:26.418Z",
  "atVirtual": "2026-12-04T08:00:00",
  "startedVirtual": "2026-12-04T08:00:00",
  "completedVirtual": null,
  "staleAt": null,
  "result": null,
  "artifacts": [],
  "kind": "customer-communication",
  "episode": "ep-20261204063126420"
}
```

**b）角色状态 `roles/CEO/state.json`：**

```json
{
  "state": "idle",
  "retired": false,
  "sessionId": "e0b857c6-…",
  "wakeCount": 0,
  "lastWakeAt": null,
  "currentTask": null
}
```

**c）`clock.json`（进程停着的样子——`running: false` 就是"已停止"）：**

```json
{
  "version": 1,
  "simMs": 1796342486258,
  "anchorDate": "2026-12-04",
  "date": "2026-12-04",
  "time": "08:01",
  "dayIndex": 1,
  "phase": "off",
  "paused": false,
  "pauseReason": null,
  "running": false,
  "lastTransition": {
    "at": "2026-12-04T06:31:26.351Z",
    "atVirtual": "2026-12-04T08:00:00",
    "from": "stopped",
    "to": "running",
    "reason": "started"
  },
  "savedAt": "2026-12-04T06:33:17.435Z"
}
```

**d）三种面板状态的 `clock.json` 关键字段**（2026-12-03 真机快照，见 §3.1）：

```json
{"date":"2026-12-03","time":"08:46","dayIndex":1,"phase":"working","paused":false,"pauseReason":null,"running":true}
{"date":"2026-12-07","time":"08:00","dayIndex":5,"phase":"off","paused":true,"pauseReason":"manual","running":true}
{"date":"2026-12-06","time":"08:00","dayIndex":4,"phase":"off","paused":true,"pauseReason":"waiting-for-tasks","running":true}
```

**e）唤醒记录 `roles/<角色>/wakes.jsonl`（一行一条，`via` 是投递方式）：**

```json
{"at":"2026-12-04T06:32:33.625Z","title":"第一天冒烟：写问候文件","via":"steer"}
```

`via` 三种取值：`resume`（冷启动会话，约 9 秒落地）、`steer`（对方正在干活时插话，约 8 秒落地）、`followup`（排队等当前回合结束）。**排查"派活后角色过很久才动"就看这个字段。**

**f）日终总结 `journals/<日期>/<角色>.md`（真实样例节选，路径脱敏）：**

```markdown
# business_analyst · 2026-12-01

## 18:00 日终总结

标签：daily, auto

【2026-12-01】收到 10 条任务/消息，唤醒 6 次。
- 08:00 贪吃蛇需求与验收标准：请把网页版贪吃蛇的需求与验收标准写到 …/client/snake/REQUIREMENTS.md。…
- 08:06 来自 测试 的消息：【测试】门禁确认：…

由 agent-software-roles 根据当天收件箱自动整理。
```

**g）日志归档**：每轮运行的完整记录在 `~/.dsh-as-home/logs/company-runs/<时间戳>/`——`prompt.md`（这轮的任务提示词原文）、`run.log`（全程输出）、`summary.json`（机读摘要：雇了谁、任务状态、验收结果）。

**h）员工交付物与"幂等派单"的真实样本**。员工写的问候文件 `client/first-day/hello.md`：

```markdown
# 🎉 AgentSoftware 第一天开张大吉，业务分析师祝各位开工顺利、需求清晰、交付圆满！
```

同一标题重复派活**不会**重复建单（第二次派发的真实返回，taskId 与第一次相同）：

```text
✓ 任务已派给 产品经理（business-analyst，idle）
  taskId: task-mx8lwoq8-bnucp8
  标题: 第一天冒烟：写问候文件
  状态: in_progress
派活只是投递：wake() 只等到收件箱接收，不等对方做完。要验收就去看对方交付的文件 / talk 回信。
```

**i）特别提醒：模型的汇报 ≠ 事实**。本次试跑里，主会话的最终汇报声称执行了 `skipToShiftEnd` 并给出了一段"输出"，但事后核对会话日志和 `clock.json`：该工具**从未被调用**，是模型编造的。判断"到底做没做"永远以数据文件为准（`clock.json`、`events/`、`tasks.json`），不要信汇报文字。

### 2.3 任务的三个状态（重要，看板就看它）

```text
assign_task ──► in_progress ──complete_task──► done          （交付，计入"已交付"）
                    │
                    └─ 超过 staleAfterHours（默认 2 虚拟小时）──► stale   （超时，不计入已交付）
```

- **只有 `complete_task` 会把任务写成 `done`**。没有"自动完成"这回事——员工必须显式收口（派活时自动附带的"[收口要求]"就是在提醒它）。
- `stale` 是"超时未收口"，**不算交付**，面板上和 `done` 长得不一样。
- 人类主会话可以替任何员工收口（验收人身份）；员工只能收自己的任务；重复收口幂等（保留第一次结论）。

### 2.4 员工怎么干活

- **派活 ≠ 开始干**：`assign_task` 只把任务写进 `roles/<角色>/tasks.json` 并"唤醒"对方（往收件箱 `inbox.jsonl` 投一条消息）。干没干完要自己看文件/看板。
- **员工之间用 `talk` 说话**（有每小时对聊上限防刷屏）；**员工对客户用 `talk_to_client`**（进"待人类回复"，见 §3.3）。
- **员工干活的产出**都写在客户区 `<数据根>/client/` 下；权限模式 `workspace-write` 只允许写这个范围。

### 2.5 第一天的完整叙事（一次真实试跑，2026-12-01）

供你建立直觉（全程真实时间约 20 分钟，虚拟时间 08:00→08:21）：

| 虚拟时间 | 发生了什么 |
| --- | --- |
| 08:00 | `set_clock` 开工 → 招 3 人（产品经理 / 前端开发 / 测试） |
| 08:03 | 产品经理交付 `REQUIREMENTS.md`（38 行需求+验收清单），还自发加了"未经客户批准不得开工"的门禁 |
| 08:14 | 客户（主会话）书面批准 → 前端开发交付 `index.html`（单文件网页游戏） |
| 08:19 | 测试独立验收写 `QA-REPORT.md`，顺手修了 1 个小 bug |
| 08:21 | 主会话写 `DELIVERY.md`，`set_clock` 收班 → 18:00 日终总结 → 自动跳到第 2 天 08:00 |

验收：`node scripts/verify-snake.mjs <交付目录>` → `PASS 19/19`（该脚本 19 项检查逐条输出，见 §0）。**经验：给员工的任务正文里要写死"谁在什么时候做什么、验收标准是什么"，角色会互相抄送、会自己发明审批环节。**

### 2.6 多个项目怎么隔开（episode）

同一个公司连做几个项目时，用 **episode（项目边界）**：`start_episode` 会把当前看板上的任务**归档**（进 `archive/`，不删除）并开新项目。`run-company.mjs --new-episode` 就是自动先调它。不开新 episode 的话，上个项目的旧任务会一直挂在看板上（实测曾有 46% 的旧任务无人收口变成 `stale`）。

### 2.7 重启会发生什么

| 你关心的 | 重启后 |
| --- | --- |
| 角色 | 全部保留（同 roleId、同会话 id） |
| 虚拟时间 | 从 `clock.json` 续接（**停机期间时间冻结**），天数不重置 |
| 交付文件 | 原样都在 |
| 任务 | 原样都在；新派活会唤醒角色接着干 |

**出错怎么办**：见 §3.6 FAQ。最常见的一条先说：**雇完人用 `talk`/`todo_add` 派活会报 `E_NO_ROLE`**——人类主会话没有员工身份，派活只能用 `assign_task`。

---

## 3. 如何管理公司

### 3.1 面板：状态与"时钟三态"

**想做什么**：一眼看懂公司现在什么状态。

**怎么做**：`DSH_HOME=~/.dsh-as-home dsh web --port 3912 --no-open --host 127.0.0.1`，打开终端打印的带 token 地址 → 侧栏「虚拟公司」。

**会看到什么**——时钟状态一共三态（外加一个"停止"态和一个徽标）：

| 面板显示 | 意思（人话） | `clock.json` 里的样子 |
| --- | --- | --- |
| **运行中** | 时钟在走，公司有活干 | `paused: false, pauseReason: null` |
| **等待任务** | 上班了但没活干，公司**自动暂停**省资源；来活自动恢复 | `paused: true, pauseReason: "waiting-for-tasks"` |
| **已暂停** | **你手动**暂停的，不会自动恢复（要手动恢复） | `paused: true, pauseReason: "manual"` |
| **已停止** | 公司进程没在跑（时钟冻结） | `running: false` |
| 徽标"正在快进（无任务）" | 连续空闲日：每天先写日终总结再跳下一天，"日子飞快过去" | `idleSkip.streak` 计数 |

面板还会显示一行**状态变化原因**（如 `2026-12-05 08:00 等待任务 → 运行中（新任务/客户消息到达）`），数据来自 `clock.json` 的 `lastTransition`。

截图文件（真机渲染，看哪个状态长什么样）：

| 文件 | 内容 |
| --- | --- |
| `docs/panel-3912-overview-2026-11-30.png` | 总览卡（公司名、虚拟日、任务表） |
| `docs/panel-3912-overview-running-2026-12-03.png` | 运行中的总览 |
| `docs/panel-3912-running-2026-12-03.png` | 运行中（时钟卡） |
| `docs/panel-3912-waiting-for-tasks-2026-12-03.png` | 等待任务 |
| `docs/panel-3912-clock-waiting-2026-12-03.png` | 等待任务（含时钟细节） |
| `docs/panel-3912-roles-2026-11-30.png` | 角色列表 |
| `docs/panel-3912-computers-2026-11-30.png` | 角色电脑列表 |

**已知现象**：手动 `resume`（恢复）后如果队列还是空的，几秒内又会变回"等待任务"——这是设计行为，不是坏了。

### 3.2 发任务、看任务

**想做什么**：给员工派活、盯进度、验收。

**怎么做**：

- 派活：`assign_task`（人类可以派给任何人；员工可以派给同伴但**不能派给自己**，报 `E_SELF_ASSIGN`；重名角色报 `E_AMBIGUOUS_ROLE`）。正文三段式：做什么（精确路径）＋交付契约＋收口要求（自动附加）。
- 看板：`company_tasks`（分列 `in_progress / done / stale / failed`，"已交付"只数 `done`）；`company_overview` 一行式总览（含"客户通道：待人类回复 N 条"）。
- 催办：**同标题重复 `assign_task` 是幂等的**（不会重复建单、也**不会重复唤醒**）；真要催，换一个新标题派一条小任务。
- 验收：自己用脚本/人工检查交付物，然后替员工收口（`complete_task`）或让员工自己收。

**出错怎么办**：

- 任务一直 `in_progress` 没动静 → §3.6 FAQ"派活后角色不动"。
- 满屏 `stale` → 要么活确实没人干（补人/重派），要么任务超了 `staleAfterHours`（调大或让它收口）。

### 3.3 暂停 / 恢复，以及客户通道

**暂停/恢复**（只有人类主会话能调，员工调用报 `E_ROLE_CALLER`）：

> `set_clock`（action=pause）→ 面板"已暂停"；`set_clock`（action=resume）→ 恢复计时。
> 另外两个动作：`skipToShiftEnd`（跳到当天下班）、`skipToNextShift`（跳到下一个上班时刻，会跨天）。

**客户通道**（角色 → 人类的消息闭环）：

1. 员工用 `talk_to_client` 发消息 → 落在 `client/inbox.jsonl`，默认标"待人类回复"；`company_overview` 和面板都会显示"待人类回复 N 条"。
2. **你必须回**：`reply_to_role`（带 `repliedTo` 指回原请求）→ 员工收件箱出现一条"来自 客户的回复"，同时 `client/replies.jsonl` 留底、待回复计数 -1。
3. 不带 `repliedTo` 就只是投递、不闭环。**实测教训：4 次评审请求没人回，员工的"客户决定"全靠主会话另派任务塞进去——通道不用等于没有。**

### 3.4 日终总结

**谁写、写到哪**：下班（18:00 收班或空闲跳天）后自动给每个在岗角色写 `journals/<日期>/<角色>.md`（配置 `autoDailyWrap`，默认开）。内容是当天收件箱的自动整理（收了多少任务/消息、各条摘要），**同一角色同一天只写一份**（重复触发不重复写）。

**怎么查**：直接看文件；`events/<日期>.jsonl` 里有对应的 `shift-end` / `day-advance` 事件流水。

### 3.5 查日志排障（按怀疑顺序查）

| 现象 | 查这里 |
| --- | --- |
| 这轮干了什么 | `~/.dsh-as-home/logs/company-runs/<时间戳>/run.log`、`prompt.md`、`summary.json` |
| 虚拟时间对不对 | `<数据根>/clock.json`（`date/time/dayIndex/phase/paused/running/lastTransition`） |
| 时间为什么变了 | `<数据根>/events/<日期>.jsonl`（`shift-end`/`day-advance`，`day-advance` 带 `reason`、`waitedMs`、`timedOut`） |
| 派活到没到人 | `<数据根>/roles/<角色>/inbox.jsonl`（每条消息一行）、`wakes.jsonl`（`via` 投递方式） |
| 任务卡在哪 | `<数据根>/roles/<角色>/tasks.json`（`in_progress`=没收口，`stale`=超时） |
| 客户消息闭环没 | `<数据根>/client/inbox.jsonl`（`status` 字段是唯一真相）、`client/replies.jsonl` |

### 3.6 常见故障 FAQ

| 现象（人话） | 真实原因 | 怎么办 |
| --- | --- | --- |
| 雇完人，派活报 `E_NO_ROLE` | 用了 `talk`/`todo_add` 等"员工专属"工具；人类主会话没有员工身份 | 派活只用 `assign_task`；招人用 `hire_role` |
| 招聘/调时钟报 `E_ROLE_CALLER` | 这些是人类专属工具，员工调用被拒（防员工自己扩编） | 正常现象；让员工发起申请、人类执行 |
| 派活后角色半天不动 | 唤醒只投递不阻塞；角色会话卡在等待/进程没在跑 | 看 `wakes.jsonl` 的 `via`；进程要活着；必要时换新标题再派一条 |
| 同标题再派一遍没反应 | 重复派单是**幂等**的：不重复建单、不重复唤醒 | 催办要换新标题派新任务 |
| 任务老变 `stale` | 超过 `staleAfterHours`（默认 2 **虚拟**小时）没人 `complete_task` | 派活正文写收口要求（自动附加）；调大 `staleAfterHours` |
| 角色互相"确认收到"没完，公司不收工 | 两个 AI 互相客气形成回环（第一次真实试运行的名场面） | `maxPerPairPerHour`（默认 12）会拦；提示词里写"结论落盘、别互确认"；编排脚本带 `--timeout` 兜底 |
| 面板是空公司 | `dataDir` 配错（默认指向 `~/.dsh/agent-software`） | 核对 patch 里的 `dataDir`；旧数据用 `agent-software-archive-*` 命名保留，别删 |
| 日子"飞快过去" | 全员空闲+没活干 → 空闲跳天（每天还生成日终总结） | 设计行为；不想跳就关 `autoSkipIdleDay` |
| 想恢复却马上又"等待任务" | 恢复后队列还是空的，自动暂停又接管了 | 设计行为；来活自动恢复 |
| 启动报 `MISSING_CREDENTIAL: … NEW_API_API_KEY is not set` | headless 不读网页版存过的凭据 | `export NEW_API_API_KEY` 或把 key 放 `~/.dsh-as-home/.env-asrun`（0600） |
| 启动报 `E_CONFIG` | 配置值超范围/矛盾（如 `endHour` ≤ `startHour`） | 照报错提示改回合法值 |
| 模型调用报 503 / `system cpu overloaded` | 模型网关过载（实测遇到过 3 次） | 等几十秒重试；长任务在提示词里写"工具失败就重试"；必要时 `--resume` 续跑 |
| 模型汇报说做了，现场却没做 | 模型会编造"工具输出"（实测：汇报了 `skipToShiftEnd` 但从未调用） | 以数据文件为准：`clock.json` / `events/` / `tasks.json`；汇报文字只作参考 |
| 时钟不走/两个窗口时间不一致 | 两个进程同时开了同一家公司，或进程已退出 | 只留一个进程；时间冻结是正常的（`running: false`） |
| 角色写文件被拒 | `workspace-write` 只允许写客户区 | 让角色写 `<数据根>/client/**`；或换 `danger-full-access` |
| 角色在休息/下班，活派不动 | `E_ROLE_RESTING` / `E_ROLE_OFFLINE` | 等上班（`shift-start`）或先恢复它 |
| HR 自己招不了人 | DSH 不允许角色会话再 spawn 会话（`E_SESSION_START`） | 现行流程：HR 用 `request_recruitment` 提申请 → 人类 `approve_recruitment` / `reject_recruitment`；失败自动降级"同组复用→跨组借用→上报" |

---

## 附录 A：术语表（内部词 ↔ 人话）

| 内部词 | 人话 |
| --- | --- |
| DSH / profile | 运行 AI 会话的底层程序；profile = 一套插件+配置的"装机方案" |
| 数据根（`dataDir`） | 公司的总目录，所有数据都在里面 |
| bundle / 插件 | 功能模块；公司由 20 来个插件拼成（core/clock/roles/工具们） |
| cordis.patch.yml | profile 的配置补丁文件——你要改的配置都写在这里 |
| 人类主会话 | 这一轮里"替老板发号施令"的调度员；不是员工，没有员工身份 |
| 角色（role） | 一个 AI 员工：一个目录 + 一个常驻 AI 会话 |
| 模板（`templateId`） | 岗位说明书（55 个），招人时选一个 |
| 花名册（roster） | 全体员工名单 |
| 唤醒（wake） | 给员工"发微信"叫它干活；只投递不等结果 |
| `via: resume / steer / followup` | 叫人方式：重新拉起 / 插话 / 排队 |
| 收件箱（`inbox.jsonl`） | 员工的消息列表（每条一行的流水文件） |
| 派活（`assign_task`） | 给员工发一条任务 |
| 收口（`complete_task`） | 员工汇报"我干完了"，任务才算 `done` |
| `stale` | 超时没人收口的任务，不算交付 |
| 任务队列 | 所有员工手头未完成（`in_progress`/`queued`）的任务总和 |
| 日终总结 / 日终 wrap | 下班时自动给每个员工写的当日小结 |
| 跳天（`day-advance`） | 虚拟日历翻到下一天 08:00 |
| 空闲跳天 | 大家都没活干时自动翻日历（先写日终总结） |
| 等待任务 | 没活干自动暂停的省电模式，来活自动醒 |
| 班次（shift） | 上班到下班的一段（默认 08:00–18:00） |
| 虚拟时间 vs 墙钟 | 公司日历时间 vs 真实世界时间；文件里 `*Virtual` 字段是前者，`createdAt` 之类是后者 |
| 客户通道（`client/`） | 员工 ↔ 真人（你）的消息通道和交付物目录 |
| episode | 一个"项目"的边界，开新项目旧任务归档 |
| `E_*` 错误码 | 机器可读的错误类型（如 `E_NO_ROLE` = 你用了员工专属工具） |
| headless | 无界面跑一轮任务的模式（命令行） |
| `DSH_HOME` | DSH 的"家目录"，profile/凭据/会话都在里面；**两家公司用两个 home** |
| P1 / P2 / P3 | 项目的分期（P1=核心闭环、P2=电脑/招聘/邮箱、P3=多实例/面板打磨）；不是产品等级 |

## 附录 B：已知限制（当前版本行为，如实记录，不作承诺）

1. **时间不是加速的**：没有"快进 N 小时"；`idlePollMs`/`maxWaitMs` 只影响检查频率与超时。虚拟日靠 `set_clock` 摆位。
2. **不支持跨夜班次**：`endHour` 必须大于 `startHour`，否则 `E_CONFIG`。
3. **手动休息（`resting`）会卡住自动跳天**：要么恢复它，要么等 `maxWaitMs` 超时强制推进（有警告可查）。
4. **时区变更**可能造成 ±1 天的日界差异；要严格一致就清掉 `clock.json` 重新锚定。
5. **停机期间虚拟时间冻结**；"等待全员空闲"期间重启不会补跳，下次下班才重新等。
6. **HR 不能自己招人开会话**（DSH 限制，`E_SESSION_START`）：现行流程是 HR 提申请、人类批准（`request_recruitment` → `approve_recruitment`）。失败降级链只按"空闲"挑人，**不按岗位相近度**（实测把工程活借给过产品经理）。
7. **重复派单**：同标题派活幂等（不重复唤醒）；但 CEO/COO 可能各派一条不同标题的相似任务（实测发生过），`stale` 清理由时钟负责。
8. **收口纪律靠提示词**：只有 `complete_task` 写 `done`；实测历史上 26 条归档任务里 12 条是 `stale`。2026-12-01 之前的老任务没有虚拟时间戳，按真实时间计龄会显示 `stale`——预期行为，不做数据迁移。
9. **历史消息双写**：早期 `talk` 会多写一条 `kind=task` 副本（读取端已按标题+时间去重），统计收件数时注意。
10. **模型汇报可能与事实不符**：日期会被说错（实测说过 `2026-02-05`），甚至会编造"工具已执行"的输出（实测：汇报了 `skipToShiftEnd` 但从未调用）。**一切以数据文件为准**（`clock.json`、`events/`、`tasks.json`），汇报文字只作参考。
11. **客户通道要人主动回**：`talk_to_client` 的请求默认等人类回复，不回就一直"待人类回复"；所有"客户决定"若走 `assign_task` 请写明。
12. **`dailyBudgetUsd` 只记录不限制**：达到预算也不会拒绝唤醒。
13. **`company.json` 不存天数**：虚拟天数以 `clock.json` 为准（老版本的 `dayIndex` 字段会被忽略）。
14. **面板布局需人工目检**：自动化只测"数据→结构→样式类"；布局/窄屏溢出要人看一次。
15. **角色电脑的沙箱**：`local` 后端默认 bwrap 沙箱；bwrap 缺失时**降级裸跑**（每次执行都告警、红标，不静默）；`local.isolation: none` 完全无隔离。同 uid 的可读文件仍可读（如组可读配置）。
16. **别双开**：两个进程同时开同一家公司会写坏 `clock.json`。
17. **空闲跳天"日子飞快"**：队列空时每到新一天 08:00 就"总结+跳过+再暂停"，实测 4 分钟从第 2 天跳到第 5 天——设计行为（无宽限期），面板有"正在快进（无任务）"提示。
18. **会话标题自动对齐**（`titleSync`）周期默认 60 秒，试跑中途新招的会话名可能短暂不一致。

---

*文档生成于 2026-12-04；命令与输出均在本机实测（数据根 `~/.dsh-as-home` 与一次性试跑根 `~/.dsh-as-home-guide`）。文档防漂移检查：`python3 scripts/check_user_doc.py`（已接入 `npm test`）。*
