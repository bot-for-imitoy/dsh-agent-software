# dsh-agent-software — 总览

把上游 Java 项目 [AgentSoftware](https://github.com/imitoy/AgentSoftware) 复刻成一组 DSH 插件：一家"虚拟公司"，里面有若干 AI 角色（岗位），各自有班次、待办、笔记、记忆、邮箱、电脑（容器/虚拟机），彼此能谈话、能被招聘、能在期刊上留记录。

## 为什么是多个插件

上游是一个单体 Spring 程序。这里按"用户可只装一部分"的粒度拆开，每个插件只做一件事，插件之间通过 Cordis 服务名互相查找，不共享代码仓库以外的全局状态：

- 必需的服务用 `export const inject = ['xxx']`（缺了插件不激活，DSH 直接报缺依赖）
- 可选的服务用 `ctx.get('xxx')`（缺了返回 `undefined`，插件降级工作）

这条规则是整套方案的核心：比如"电脑"后端可以只装 Docker，不装 QEMU；"邮件"插件可以不装，公司邮箱就退化成写本地文件。

## 插件清单（22 个）

| 分类 | 插件 | 作用 |
| --- | --- | --- |
| 基础 | `agent-software-core` | 数据目录、原子写、角色模板库、期刊 |
| 基础 | `agent-software-clock` | 模拟时钟（虚拟日期/班次/整点/日切换；下班后全员空闲自动跳到下一天 08:00，可手动跳班） |
| 基础 | `agent-software-roles` | 角色实例、状态机、常驻子代理会话 |
| 工具 | `agent-software-tools-talk` | 角色之间谈话、群组 |
| 工具 | `agent-software-tools-client` | 向"客户"（真人）汇报/提问 |
| 工具 | `agent-software-tools-todo` | 待办 |
| 工具 | `agent-software-tools-note` | Markdown 笔记 |
| 工具 | `agent-software-tools-memory` | 长期记忆（关键词检索） |
| 工具 | `agent-software-tools-taskview` | 任务看板（只读聚合） |
| 工具 | `agent-software-tools-time` | 读时间、休息、提醒 |
| 工具 | `agent-software-tools-skill` | 技能（SKILL.md） |
| 工具 | `agent-software-tools-hr` | 招聘、录用 |
| 工具 | `agent-software-tools-email` | 公司邮箱 |
| 工具 | `agent-software-tools-mcp` | 给角色挂 MCP 工具 |
| 工具 | `agent-software-tools-pc` | 角色电脑的命令执行入口 |
| 电脑 | `agent-software-computers` | 后端注册表 + `local` 兜底后端 |
| 电脑 | `agent-software-computer-docker` / `-podman` | 每角色一个容器 |
| 电脑 | `agent-software-computer-qemu` / `-lxc` | 每角色一台 VM / 容器，支持远程 |
| 总装 | `agent-software-app` | 元包，只声明"核心组合"依赖 |

## 分期

- **P1**（当前）：core、clock、roles、tools-talk、tools-client、tools-todo、tools-note、tools-time、computers(local)、app
- P2：tools-pc + docker/podman/qemu/lxc、tools-hr、tools-email、tools-skill、tools-taskview、tools-memory
- P3：tools-mcp、远程连接完善、多实例、面板打磨

## 每个插件的界面

UI 跟着插件走，不再做统一控制台：每个插件在自己的设置/面板里管自己的东西（待办插件显示待办，电脑插件显示容器列表）。

## local 后端的沙箱隔离

`local` 后端不再用 `/bin/sh -c` 裸跑命令：每条命令都经 `packages/agent-software-computers/lib/sandbox.js` 包进 bubblewrap（bwrap 0.13+，非特权 user namespace），角色目录挂载到 `/work` 作为 cwd，`$HOME` 是每次运行新建的 `<state>/sandbox/<runid>/home`（0700，跑完删除）。

挡住的东西：

- uid：仍在 user namespace 内以非 root uid 运行，从不传 `--uid 0`
- 文件：`/usr`、`/bin`、`/lib`、`/etc` 只读；`/tmp` 是空 tmpfs；真实 `$HOME`、`/opt`、`/root` 不可见
- socket / IPC：`/run` 是空 tmpfs 且 remount 为只读，`/var/run` 与 `/var` 根本不挂载，所以 `docker.sock`、`lxd.sock`、D-Bus 全部不可见
- 进程视图：新的 pid namespace，`/proc` 里只有沙箱内进程
- 环境：`--clearenv` 后只注入 `PATH/HOME/TMPDIR/LANG/TERM`；`SSH_AUTH_SOCK`、云凭据变量默认拒绝，只有列进 `local.envPassthrough` 才放行

配置与失败语义（`agent-software-computers` 的 `Config.local`）：

- `local.isolation`：`"bwrap"`（默认）/ `"none"`。默认路径先跑 `probeBwrap()`（`bwrap --version` + 一次真实 `--unshare-all` 启动，各 2s 超时）；探测失败**不拒绝执行**：降级为与 `"none"` 相同的裸跑计划（`/bin/sh -c`、`cwd=workdir`、`unsandboxed:true`、`unsandboxedReason:"bwrap-missing"`、不建沙箱 HOME），并在**每次执行**时打醒目告警，原样带 bwrap stderr、探测原因、处置建议与风险提示。`"none"` 同样每次告警，`unsandboxedReason:"isolation-none"`，并把 `unsandboxed:true` 写进实例记录 / `status()` / `exec()` 结果供界面红标。降级从不静默。
- `local.etc`：`"bind"`（默认，只读整棵 `/etc`）/ `"tmpfs"`（空 tmpfs 后逐个 `--ro-bind-try` 必要文件，更严但可能缺文件）。
- `local.network`：默认 `true`（`--share-net`）。
- `local.envPassthrough`：默认 `[]`。

### 残留风险（本次按用户要求不改组成员身份）

bwrap 挡的是写入、socket、PID 视图和环境变量，**挡不住同 uid 读取可读文件**：沙箱内仍是宿主的同一 uid，`/etc` 以只读方式挂载后，凡是该 uid（含其所在组）有读权限的文件照样能读——例如组可读的 `/etc/shadow`，以及 `/usr`、`/lib` 里任何可读文件。另外宿主机账号属于 `root`、`docker`、`lxd`、`libvirt`、`wheel` 组，入 `docker` 组等价 root，这个事实没有被沙箱改变，只是沙箱内碰不到 docker.sock。

彻底解决需要改账号的组成员身份（去掉 `docker` 等组、并降低对可读配置文件的权限），本次明确不做。若 `local.isolation="none"`，上述写入 / socket / PID 防护全部失效，只剩告警与红标。

提交边界说明：`1c6a421`（实现）与 `1e629ed`（测试）单独 checkout 时测试不完整通过——面板快照与文档在 `cd93854` 中，`HEAD` 全绿。

## 文档

- `docs/SPEC-P1.md`：P1 的接口契约（服务方法、数据布局、事件名、工具名），两个并行会话都以它为准
- `docs/CLOCK-DAY-CYCLE.md`：虚拟日期、自动跳天、事件顺序、持久化与边界（不是时间加速）
- `packages/agent-software-computers/test/local-sandbox.test.mjs`：bwrap 沙箱契约（非 root uid、pid 视图、`/work` 与 `/tmp` 可写、系统路径与 Docker socket 不可写、环境白名单、`none` 告警、bwrap 探测失败降级、`/etc` tmpfs 收窄）
