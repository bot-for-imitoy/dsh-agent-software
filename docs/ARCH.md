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

## 文档

- `docs/SPEC-P1.md`：P1 的接口契约（服务方法、数据布局、事件名、工具名），两个并行会话都以它为准
- `docs/CLOCK-DAY-CYCLE.md`：虚拟日期、自动跳天、事件顺序、持久化与边界（不是时间加速）
