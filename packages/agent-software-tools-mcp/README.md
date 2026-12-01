# agent-software-tools-mcp

把**管理员 allowlist** 中声明的 MCP server 挂到公司角色上：`mcp_attach`、
`mcp_list`、`mcp_call`。

> **这个包等于「按配置执行命令」+「按配置出网」。** 它不提供沙箱，也不试图
> 判断某个 MCP server 是否安全——server 是个不透明进程，它的工具由它自己
> 描述，恶意的那个会把自己描述成人畜无害。真正的防线只有三条：**allowlist**、
> **电脑后端的隔离**、**审计日志**。

## 工具

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `mcp_attach` | `{ servers: string[] }` | 把 allowlist 中的 server 挂到当前角色 |
| `mcp_list` | `{}` | 列出已挂载 / 可挂载的 server |
| `mcp_call` | `{ server, tool, args?, write?, confirm? }` | 调用一个工具 |

没有"新增 server"的工具：server 只来自运维配置，角色不能自己拓宽边界。

## 配置

```yaml
- insert:
    - id: agent-software-tools-mcp
      name: agent-software-tools-mcp
      config:
        servers:
          github:
            transport: stdio
            argv: [node, /opt/mcp/github-server.js]
            envAllowlist: [PATH, HOME]
          web:
            transport: http
            url: https://mcp.example.com/mcp
        roleAllowlist: [ada]
        callTimeoutMs: 30000
        maxOutputBytes: 65536
        autoApproveWrite: false
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `servers` | `{}` | 管理员 allowlist。角色只能 attach 这里已声明的 server |
| `roleAllowlist` | `[]` | 允许使用 MCP 工具的角色 id。**默认空 = 谁都不能用** |
| `callTimeoutMs` | `30000` | 单次调用超时 |
| `maxOutputBytes` | `65536` | 单次结果字节上限，超出截断并标 `truncated:true` |
| `autoApproveWrite` | `false` | 写类工具是否可在提供正确 `confirm` 时执行 |
| `allowInsecureHttp` | `false` | 是否允许明文 http 到公网地址 |
| `maxServers` | `20` | `servers` 条目上限 |

### `servers` 每一项

- `transport`：`stdio` 或 `http`
- `argv`（stdio）：**命令与参数的数组**，逐项传给 `spawn`，**不经 shell**。
  要用 shell 必须显式写 `["sh","-c","…"]`——意图可见。
- `url`（http）：必须 `http(s)`，且**不能内嵌凭据**（会被拒绝）。明文 http 分三档：

  | 目标 | 结果 |
  | --- | --- |
  | `https://` | 放行 |
  | `http://` 到 loopback（`127.0.0.1`/`::1`/`localhost`）或 RFC1918 私网（`10.`/`172.16-31.`/`192.168.`） | 放行 + 告警 |
  | `http://` 到公网地址 | **默认拒绝**，需 `allowInsecureHttp: true` 才放行（放行时打醒目告警） |

  分级而非一刀切：内网自建 MCP 很常见，全部拒绝会把实际场景堵死；而明文到公网
  意味着参数里的路径、标识、业务内容全裸传输，风险不同。

  判定基于 `new URL(...).hostname`，**不是字符串前缀**——`http://127.0.0.1.evil.com`
  是公网名字，会被拒绝。`127.0.0.1.evil.com`、`10.0.0.1.evil.com`、
  `192.168.1.1.nip.io` 这类变体都有测试。
- `envAllowlist`：转发给子进程的宿主环境变量名。**默认不转发任何变量**；
  `DSH_*`、`*_KEY`、`*_TOKEN`、`*_SECRET`、`AWS_*`、`SSH_*` 等即使列在这里
  也永不转发，并产生一条告警。
- `cwd`：stdio 子进程工作目录。

## 安全约束（每条都有测试）

1. **argv 数组，不做 shell 拼接**——`argv: 'node server.js'` 会被拒绝，不会
   被切分。
2. **env 白名单**——子进程环境里不可能出现 `DSH_*` 或凭据类变量。
3. **超时 + 输出上限**——卡住的 server 不能挂住角色，话痨的不能灌爆上下文；
   截断显式标记 `truncated:true`。
4. **写类工具默认不批准**——需要运维开 `autoApproveWrite` 且调用时提供
   `confirm`（值由运维配置，不写死在工具描述里）。
5. **卸载杀进程**——`detachAll()` 用 `kill(-pid)` 杀整个进程组，孙进程也
   不放过。
6. **审计**——每次调用写 `roles/<id>/mcp-audit.jsonl`：谁、哪个 server、
   哪个工具、参数摘要（凭据类键已脱敏）、结果码、耗时。
7. **经 `mcpManager.register()` 注册**，`toolset.js` 按角色过滤
   `mcp__<server>__*`。
8. **未在 allowlist 的 server 一律不注册**。

## 数据

- `roles/<id>/mcp.json`：该角色 attach 了哪些 server
- `roles/<id>/mcp-audit.jsonl`：调用审计

## 已知限制

- **不是沙箱**：stdio server 以 Host 账户权限运行。需要隔离请把 Host 本身
  放进容器，或用电脑后端。
- 本包实现的是**策略层**；MCP 线路协议由 DSH 的 `mcp-client` 负责，测试用
  fake `callTool` 驱动策略，不启真实 server。
- `http` 明文到公网地址默认拒绝（见上表）；到 loopback/私网放行但告警。

## 测试

```sh
node --test packages/agent-software-tools-mcp/test/*.test.mjs
```
