# agent-software-computers

角色电脑：`computerManager` 后端注册表 + 内置 `local` 兜底后端。P1 只带 local；docker/podman/qemu/lxc 是后续插件，通过 `computerManager.register()` 挂进来。

## 服务契约（SPEC-P1 §2.4）

```js
ctx.computerManager
  .backends()                        // { id, available, detail }[]，优先级顺序，local 最后
  .provision(roleId, { backend? })   // Promise<{ backend, detail, fallback?, warning? }>
  .exec(roleId, command, { timeoutMs?, maxBytes? })
                                     // Promise<{ code, stdout, stderr, timedOut?, truncated?, fallback?, backend? }>
  .status(roleId)                    // Promise<{ backend, ready, detail }>
  .destroy(roleId)                   // Promise<void>
  .copyIn(roleId, hostPath, remotePath)
  .copyOut(roleId, remotePath, hostPath)
  .register({ id, ... })             // () => void（disposer），SPEC 之外新增
  .start(roleId)                     // 启动/创建，P2 追加的可选方法
  .stop(roleId)                      // 停止但保留实例，P2 追加
  .logs(roleId, { tail? })           // 后端日志，P2 追加
  .panel()                           // 面板快照，SPEC 之外新增
```

`register` 的后端形状：

```js
computerManager.register({
  id: 'docker',                       // [a-z0-9-]{1,32}；local 已注册，不可覆盖
  available: () => true,              // boolean | () => boolean | { available, detail }，必须同步
  detail: 'docker 26.1',
  async provision({ roleId, dir }) { return { detail: 'container abc' } },
  async exec({ roleId, dir }, command, { timeoutMs, maxBytes }) { ... },   // 必须实现
  async status({ roleId, dir }) { return { ready: true, detail: '' } },
  async destroy({ roleId, dir }) {},
  async copyIn({ roleId, dir }, hostPath, remotePath) {},
  async copyOut({ roleId, dir }, remotePath, hostPath) {},
  async start({ roleId, dir }) {},                  // 可选：manager.start()
  async stop({ roleId, dir }) {},                   // 可选：manager.stop()
  async logs({ roleId, dir }, { tail }) {},         // 可选：manager.logs()
  panel({ roleId, dir }) {},                        // 可选：后端自己的快照
})
```

没实现的方法有默认行为：`provision` 返回 detail、`status` 视为就绪、`destroy` 空操作、`copyIn/copyOut` 抛 `E_UNSUPPORTED`；`start` 缺省时用 `provision`，`stop`/`logs` 缺省时抛 `E_UNSUPPORTED`。`available` 返回 Promise 时按「可用」处理并记一次告警（`backends()` 必须保持同步数组）。

`start/stop/logs` 是 P2 追加的**可选**方法，老后端（包括 `local`）不实现也能继续被 P1 调用方使用。`exec` 的第三个参数是 P2 追加的可选每次调用上限；不传时沿用 `localTimeoutMs` / `maxOutputBytes`。

## 数据

| 路径 | 内容 |
| --- | --- |
| `computers.json` | `{ instances: { [roleId]: { backend, detail, provisionedAt } } }` |
| `roles/<roleId>/computer/` | local 后端的工作目录（沙箱内挂载为 `/work` 并作为 `cwd`） |
| `sandbox/<runid>/home/` | 单次执行的沙箱 `$HOME`（0700，跑完删除） |

`computers.json` 只存「这台电脑是哪个后端、detail 是什么」；真正的状态由后端自己掌握（容器、VM 或目录）。

## 后端选择与降级

1. 显式 `provision(roleId, { backend })`：已注册且可用就用它；不可用且 `allowFallback=true` → 降级 local 并返回 `fallback:true, warning`；`allowFallback=false` → 抛 `E_BACKEND_UNAVAILABLE`。
2. 不指定后端：用 `defaultBackend`（默认 `docker`）。它可用就用；不可用且 `allowFallback=true` → 降级 local 并返回 `fallback:true, warning`；`allowFallback=false` → 抛 `E_BACKEND_UNAVAILABLE`。`defaultBackend` **未注册**时退回第 3 条（未装 docker 的 profile 仍能跑，只是会打一条告警）。
3. `defaultBackend` 留空：按 `backendPriority` 依次找第一个可用后端，最后才是 local。
4. 选中后端 `provision()` 抛错：降级 local，返回 `fallback:true, warning`（除非关了降级）。
5. `exec()` 时后端抛错（不是命令返回非 0）：降级 local 执行，结果带 `fallback:true`，并把 `computers.json` 的实例改成 local。

`local` 是**救急用法**，主线是容器/VM：默认 `defaultBackend: docker`，`backendPriority` 里的 `local` 只是历史默认值，仅在 `defaultBackend` 留空时参与排序。

所有降级都写日志（`[computers] ...`），不静默。

## local 后端

- `/bin/sh -c <command>` 经 bubblewrap 沙箱执行：角色目录绑定到 `/work` 作为 `cwd`，`$HOME` 指向每次新建的 `sandbox/<runid>/home`（0700，跑完删除）；`--clearenv` 后只注入 `PATH`/`HOME`/`TMPDIR`/`LANG`/`TERM=dumb` 加 `local.envPassthrough`。`/usr`、`/bin`、`/lib`、`/etc` 只读，`/tmp` 为空 tmpfs，`/run` 空 tmpfs 且只读，`/var` 与宿主 `$HOME` 不挂载。
- `local.isolation`（默认 `bwrap`）：`probeBwrap()` 失败时**不拒绝执行**，降级为裸跑（`unsandboxedReason:"bwrap-missing"`）并在每次执行时告警，带 bwrap stderr 原文、原因、处置建议与「该 uid 属 docker/lxd 组、等价 root」的风险提示；`none` 亦每次告警（`unsandboxedReason:"isolation-none"`）并在状态/结果里标 `unsandboxed:true`。降级从不静默。`local.etc`（默认 `tmpfs`，可回退 `bind`）、`local.network`、`local.envPassthrough` 均可切换。
- 超时 `localTimeoutMs`（默认 30s）：`SIGKILL`，返回 `code:124, timedOut:true`，stderr 为空时补 `[timeout after Nms; signal=SIGKILL]`。
- stdout/stderr 各自最多 `maxOutputBytes`（默认 64 KiB），超出截断并标 `truncated:true`；进程继续把管道读空，避免子进程被阻塞。
- 命令长度上限 `maxCommandChars`（默认 4000），空命令直接 `E_BAD_ARGS`。
- `copyIn` 的 `hostPath` 必须是绝对路径；`remotePath` 必须在角色目录内（越界 → `E_PATH`），目录自动创建。
- `destroy` 只删除实例记录，**不删除角色目录里的文件**。

## 错误码

| 码 | 场景 |
| --- | --- |
| `E_NO_STORE` | `agentSoftwareStore` 缺失：无法定位角色目录 |
| `E_BAD_ROLE_ID` | roleId 非法（会当目录名，拒绝 `..`、`/`） |
| `E_BAD_ARGS` | 空命令/命令过长/路径不是绝对路径/后端 id 非法/缺 exec |
| `E_NO_BACKEND` | 指定了没注册的后端（`details.available` 列出已有 id） |
| `E_BACKEND_EXISTS` | 重复注册（含 local） |
| `E_BACKEND_UNAVAILABLE` | 后端不可用且关了降级 / 启动失败且关了降级 |
| `E_SPAWN` | `/bin/sh` 起不来 |
| `E_PATH` | 容器内路径越界 |
| `E_UNSUPPORTED` | 后端没实现 copy/stop/logs |
| `E_NOT_PROVISIONED` | `logs()` 时角色还没有电脑实例 |
| `E_STORE` | `computers.json` 读写失败（含坏 JSON） |

服务方法**抛** `ComputerError`（带 `.code` / `.details`），不返回 `{ ok:false }`；`tools-pc`（P2）负责把它翻译成工具结果。

## 面板

设置页由 `Config` 自动生成；后端列表与实例列表的数据入口是 `computerManager.backends()` / `panel()`：

```js
manager.panel() // { ok, backends, priority, instances: [{ roleId, backend, detail, provisionedAt }] }
```

store 缺失时 local 在 `backends()` 里标为 `available:false`（detail 说明没有数据根目录），`panel()` 返回 `{ ok:false, code:'E_NO_STORE', backends, instances: [] }`，不抛错；`provision/exec/status/destroy/copy*` 统一抛 `E_NO_STORE`。P1 不做 Web 交互面板（见 `docs/ARCH.md` 的 P3）。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `defaultBackend` | `docker` | 未指定后端时使用的后端；留空则按 `backendPriority` 选 |
| `backendPriority` | `['local']` | 后端优先级（仅 `defaultBackend` 留空时生效） |
| `localTimeoutMs` | `30000` | local 命令超时 |
| `maxOutputBytes` | `65536` | 每条流的上限 |
| `maxCommandChars` | `4000` | 单条命令上限 |
| `allowFallback` | `true` | 是否允许降级到 local；关闭后 local 只在显式指定时使用 |

## 测试

```sh
node --test packages/agent-software-computers/test/*.test.mjs
```

51 项：后端注册/顺序/可用性、provision 与两种降级、exec（cwd/HOME/退出码/超时/截断/回退/每次调用上限）、status/destroy、copyIn/copyOut 与越界、start/stop/logs 生命周期、panel、坏 `computers.json`、缺 store；`local-sandbox.test.mjs` 覆盖真 bwrap 沙箱（非 root uid、pid 视图、`/work`/`/tmp` 可写、系统路径与 docker.sock 不可写、环境白名单、`none` 告警、bwrap 探测失败降级、`/etc` tmpfs 收窄）。用 `mkdtemp` 临时数据根 + 真 `/bin/sh` 与真 bwrap，不启动 DSH、不联网、不跑容器。
