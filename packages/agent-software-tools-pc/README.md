# agent-software-tools-pc

角色电脑的命令入口：`pc_exec`、`pc_status`、`pc_start`、`pc_stop`、`pc_logs`、`pc_destroy`。

```sh
DSH_HOME=/tmp/dsh-as-home dsh plugin --profile web add /path/to/packages/agent-software-tools-pc
```

## 六个工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `pc_exec` | `{ command, timeoutMs?, confirm? }` | 在调用角色的电脑里执行 shell 命令 |
| `pc_status` | `{}` | 后端、是否就绪、详情、后端列表、策略 |
| `pc_start` | `{}` | 启动（必要时创建）角色电脑 |
| `pc_stop` | `{}` | 停止但保留实例和文件 |
| `pc_logs` | `{ tail? }` | 读后端最近日志 |
| `pc_destroy` | `{ confirm }` | 删除实例；确认词必须等于配置 |

所有工具都要求**角色身份**，没有 `roleId` 参数。身份只来自
`ctx.get('agentSoftwareRoles')?.resolveCaller(exec.agent)`；人类主会话 / 未映射会话得到 `E_NO_ROLE`。这沿用 SPEC-P1 §4 的约定。

没有 `computerManager` 时，六个工具都返回 `E_NO_COMPUTER`，错误信息会说明先安装/启用 `agent-software-computers` 与至少一个后端（`local` 随 computers 提供）。有 manager 但没有可用后端时返回 `E_NO_BACKEND`，并列出每个后端的不可用原因。

## 隔离与工作目录

- 每个角色有自己的电脑：`local` 是 `roles/<roleId>/computer`，容器/VM 后端是每角色一个实例；`tools-pc` 不提供跨角色参数。
- `local` 后端的 `cwd`/`HOME` 是角色目录；Docker/Podman 默认把角色目录 bind mount 到 `/work`；QEMU/LXC 每角色一台 VM/容器，并 `cd <workdir>`。
- 命令没有 Host shell：`local` 是 `/bin/sh -c`（cwd 在角色目录），容器后端是容器内 `/bin/sh -c`，QEMU 是 guest 内 `/bin/sh -c`。

## 命令策略（与 DSH 权限分离）

策略在工具内部、调用 `computerManager.exec()` **之前**执行，独立于 DSH 的 permission/approval 模式。分层顺序：

1. **硬禁止（不可被 `dangerPolicy` 覆盖）**：提权与内核/主机控制命令，例如 `sudo`、`su`、`mount`、`umount`、`chroot`、`nsenter`、`unshare`、`insmod`/`rmmod`/`modprobe`、`mkfs*`、`fdisk`/`parted`/`wipefs`、`iptables`/`nft`、`shutdown`/`reboot`/`poweroff`、`systemctl`/`service`、容器运行时控制（`docker`/`podman`/`lxc`/`virsh`）等。命中返回 `E_PC_DENIED`。
2. **`denylist`（配置）**：额外硬拒绝项，按命令名或“命令 前缀”匹配；命中 `E_PC_DENIED`。
3. **`allowlist`（配置）**：非空时，命令行的**每一段**（按未加引号的 `;`、`&&`、`||`、`|`、换行等切分）都必须匹配一项，否则 `E_PC_NOT_ALLOWED`。项可以是命令名（`git`）或前缀（`git status`）。
4. **危险命令**：例如 `rm -rf /`、`rm -rf ..`、`chmod -R 777 /`、`find / -delete`、`dd`、`kill`、`curl|sh`、写块设备、嵌套 `sh -c`、动态替换里包含硬禁止命令等。
   - `dangerPolicy=deny`（默认）：`E_PC_DANGEROUS`
   - `dangerPolicy=confirm`：第一次 `E_PC_APPROVAL_REQUIRED`，核对后带 `confirm:true` 重试才执行
   - `dangerPolicy=allow`：放行（硬禁止仍然拒绝）

切分器会去掉引号、识别 `env FOO=1 git status`、`timeout 5 rm …`、`find . -exec …`、`xargs …` 等常见包装，并把 `$(...)`/反引号里的命令也当作独立段检查（所以 allowlist 也要覆盖替换里的命令）；但**它不是完整的 shell 解析器**，不可能证明任意命令安全。真正的安全边界是电脑后端（容器/VM）本身。

`pc_destroy` 另有两道门：`allowDestroy=true`（默认）且 `confirm` 必须等于 `destroyConfirmation`，否则 `E_PC_DENIED` / `E_PC_DESTROY_CONFIRM`。

确认词的语义是**运维提供的口令**，不是人工审批：

- 它由运维在插件配置里设定（`destroyConfirmation`），**不出现在工具描述、参数说明或错误信息里**——写进描述就等于把答案一起交给模型，`confirm` 会退化成走过场；
- 因此调用方必须**在带外**拿到它（运维告知、或从运维维护的会话上下文里读取），`pc_destroy` 的描述只说“由运维在配置中提供”；
- 同理，`pc_exec` 的 `confirm:true` 只是调用方自己的声明，没有任何审批环节参与。需要真正的人工把关，请把 `dangerPolicy` 设为 `deny`，只通过 `allowlist` 逐条放行。

## 输出与超时

- `pc_exec` 把 `timeoutMs` 夹在 100ms..`maxTimeoutMs`，默认 `defaultTimeoutMs`；传给 `computerManager.exec(roleId, command, { timeoutMs, maxBytes })`。
- stdout/stderr 各自按 `maxOutputBytes` 截断；`truncated` 透传。退出码非 0 时结果仍是 `ok:true` + `code`，模型应自行检查。
- 超时由后端处理；`local`/容器通常返回 `code:124, timedOut:true`。
- `pc_logs` 的 `tail` 夹在 1..10000（后端可能再夹）；日志按 `maxOutputBytes` 截断。

## 审计

`audit=true`（默认）时，每次 `pc_exec`（包括被策略拒绝的）与 start/stop/destroy 决策写入：

```
roles/<roleId>/pc-audit.jsonl
```

记录字段：`ts`、`roleId`、`kind`、`command`（按 `maxAuditChars` 截断）、`decision`、`backend`、`code`、`timedOut`、`truncated`、`durationMs`、`reason`/`error`。审计写失败只记 warn，不影响命令。审计不是机密性保证，命令正文可能包含敏感信息。

## 配置（全部 volatile）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `dangerPolicy` | `deny` | `deny` / `confirm` / `allow` |
| `allowlist` | `[]` | 非空时每段命令都必须匹配 |
| `denylist` | `[]` | 额外硬拒绝 |
| `defaultTimeoutMs` | `30000` | 默认执行超时 |
| `maxTimeoutMs` | `600000` | 超时上限 |
| `maxCommandChars` | `4000` | 命令长度上限 |
| `maxOutputBytes` | `65536` | 每条流上限 |
| `allowDestroy` | `true` | 是否允许 `pc_destroy` |
| `destroyConfirmation` | `DELETE` | 删除确认词 |
| `audit` | `true` | 是否写 `pc-audit.jsonl` |
| `maxAuditChars` | `1000` | 审计里命令的最大字符数 |

## 错误码

| 码 | 场景 |
| --- | --- |
| `E_NO_ROLE` | 没有角色身份 / 没装 roles / 人类主会话 |
| `E_NO_COMPUTER` | `computerManager` 缺失 |
| `E_NO_BACKEND` | 已注册后端都不可用，或没有后端 |
| `E_NO_STORE` | 数据存储不可用（manager 抛出） |
| `E_BAD_ARGS` | 空命令 / 超长 / NUL |
| `E_PC_DENIED` | 硬禁止、`denylist`、`allowDestroy=false` |
| `E_PC_NOT_ALLOWED` | 不匹配 `allowlist` |
| `E_PC_DANGEROUS` | 危险命令 + `dangerPolicy=deny` |
| `E_PC_APPROVAL_REQUIRED` | 危险命令 + `confirm` 策略，未带 `confirm:true` |
| `E_PC_DESTROY_CONFIRM` | 删除确认词不匹配 |
| `E_UNSUPPORTED` | 后端不支持 stop/logs（例如 `local` 的 stop） |
| `E_NOT_PROVISIONED` | logs 时还没有实例 |
| `E_PC` | 其它 manager/后端失败 |

## 测试

```sh
node --test packages/agent-software-tools-pc/test/*.test.mjs   # 42 项
```

覆盖：切分/包装、硬禁止、fork bomb、denylist、allowlist（含 pipeline 绕过）、危险分类、confirm/allow 策略、动态替换、quoted text、空/NUL/超长；handler 的身份、缺 manager、无可用后端、执行成功/非 0/超时/截断、超时夹取、manager 错误映射、local 降级、status/start/stop/logs/destroy、审计开关/写失败、六个工具 schema、注册与 provider 服务。

## 已知限制

- 策略是**启发式 guardrail**，不是沙箱；不要把它当作对抗恶意模型的边界。真正的隔离在电脑后端。
- `confirm:true` 是工具内确认，不是人工审批流；需要人工审批时把 `dangerPolicy` 设为 `deny` 并只通过 `allowlist` 放行。`pc_destroy` 的确认词同样由调用方提供，工具描述与错误信息都不含它。
- 不解析完整 shell 语法（heredoc、复杂引用、`eval` 内的动态代码）；发现可疑但未覆盖的写法应补 denylist/allowlist。
- 不提供 `pc_copy_in/out` 工具（后端 copy 能力已实现，但 Host 文件读写暴露面大，暂不开放给模型）。
- 一次调用只执行一条命令；没有后台任务、交互式 shell、端口转发。
