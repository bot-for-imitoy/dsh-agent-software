# agent-software-app

AgentSoftware P1 的**元包 / 总装**。它不注册模型工具、不写数据、不跑时钟，只做两件事：

1. 在 `package.json` 里声明"核心组合"依赖；
2. 安装/激活时自检缺哪些包、每缺一个会失去什么能力。

## 核心组合

| 包 | 必需 | 提供的服务/工具 | 缺失影响 |
| --- | --- | --- | --- |
| `agent-software-core` | 是 | `agentSoftwareStore` | 没有数据目录、期刊、模板；其余全部停摆 |
| `agent-software-clock` | 是 | `companyClock` | 没有模拟时间/班次事件；日终总结、上下班切换、`get_time` 失效 |
| `agent-software-roles` | 是 | `agentSoftwareRoles` | 不能招聘/唤醒角色，工具插件全部返回 `E_NO_ROLE` |
| `agent-software-tools-talk` | 否 | `talk` / `talk_group` / `list_roles` | 角色不能互相谈话 |
| `agent-software-tools-client` | 否 | `talk_to_client` | 不能向客户汇报/提问 |
| `agent-software-tools-todo` | 否 | `todo_*` | 没有待办 |
| `agent-software-tools-note` | 否 | `note_*` | 没有笔记 |
| `agent-software-tools-time` | 否 | `get_time` / `take_rest` / `set_reminder` | 不能读时间/休息/提醒 |
| `agent-software-computers` | 否 | `computerManager` | 角色没有电脑后端 |

工具类包的"已安装"判定：提供了对应可选服务，**或者**它的全部工具已注册在 `ctx.tools` 里——两种都算，这样工具插件不必为了元包而新增服务。

## 依赖声明方式

`package.json` 用 **optional `peerDependencies`**（`"*"` + `peerDependenciesMeta.optional`）声明组合，而不是 `dependencies`：

- 这些包还没有发布到 npm，写成 `dependencies` 会让 `pnpm install` 去registry 找包而失败；
- `peerDependencies` 表达"组合关系"且不会被自动安装；
- 同样的清单也放在 `dsh.agentSoftware.companions`，供插件市场和集成脚本读取。

## 自检

激活时：

- 全部齐全 → `logger.info` 一行；
- 有缺失 → `logger.warn` 逐条列出包名、必需/可选、原因、影响；
- `strict: true` 且缺**必需**包 → 直接抛 `E_COMPANIONS` 拒绝激活。

同时提供可选服务 `agentSoftwareApp`（不影响其他插件）：

```js
ctx.agentSoftwareApp.check()    // { ok, installed, missing, summary, language }
ctx.agentSoftwareApp.summary()  // 文本
ctx.agentSoftwareApp.companions // 组合元数据
```

## 集成注意

- 元包**不强制**安装顺序：缺什么会在日志和 `check()` 里说清楚。但正常运行需要 core 先于 clock/roles。
- 它不是"控制台"：每个插件在自己的设置/面板里管自己的东西（见 ARCH.md）。
- 不要把六个工具包放进 `dependencies`；用 profile 的 bundle 组合或本包的 peers 表达即可。

## 测试

```sh
node --test packages/agent-software-app/test/*.test.mjs
```

覆盖：齐全、缺必需包、缺可选包、工具存在即视为已安装、strict 抛错、重复服务、`package.json` 与 `COMPANIONS` 清单一致。
