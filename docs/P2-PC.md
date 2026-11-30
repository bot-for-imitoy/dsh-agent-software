# P2 电脑部分 — tools-pc 与四个后端

本文件记录 P2「电脑」部分（5 个包）的契约、实现与验证，便于和 P2 工具包（hr/email/skill/taskview/memory）以及面板并行开发时对齐。

## 包

| 包 | 作用 | 测试 |
| --- | --- | --- |
| `agent-software-computers` | 既有：后端注册表 + `local`；P2 追加可选 `start/stop/logs` 与 `exec` 每次调用上限 | 36（原 32 + 4） |
| `agent-software-computer-docker` | 每角色一个 Docker 容器 | 22 |
| `agent-software-computer-podman` | 每角色一个 Podman 容器 | 22 |
| `agent-software-computer-qemu` | 每角色一个 libvirt/QEMU domain，本地/libvirt URI/SSH；`enabled=false` 时面板显示未启用 | 25 |
| `agent-software-computer-lxc` | 每角色一个 LXC/LXD 容器，本地/SSH/LXD remote | 21 |
| `agent-software-tools-pc` | 角色电脑命令入口 `pc_*` + 独立命令策略 | 42 |

合计新增 136 项单测，另有 2 项跨包集成（`test/integration/p2-pc.test.mjs`）；原有 373 项（P1 317 + 面板 56）保持全绿。2026-11-29 LXC 修复后全量 663 / 663 通过；2026-11-30 增加 QEMU `enabled` 开关后为 664 / 664；修复 roles delivery 的 `user/message` 事件缺失 `id`/`role` 并补一条互发消息回归测试后为 **665 / 665** 通过。

## computerManager 的向后兼容扩展

P1 契约（SPEC-P1 §2.4）不变。P2 在末尾追加**可选**成员：

```js
manager.exec(roleId, command, { timeoutMs?, maxBytes? })
  // 返回额外带 backend；不传 options 时行为不变
manager.start(roleId)   // 角色没有实例时先 provision；后端有 start() 则调用，否则用 provision()
manager.stop(roleId)    // 后端没有 stop() 时 E_UNSUPPORTED；local 没有进程可停
manager.logs(roleId, { tail? })  // 未 provision → E_NOT_PROVISIONED；后端没有 logs() → E_UNSUPPORTED
```

后端注册对象追加可选 `start/stop/logs`，`normalizeBackend()` 会保留它们；老后端不实现也能继续被 P1 调用方使用。`start` 的实例 detail 会写回 `computers.json`。

## 后端统一形状

每个后端包都是独立 ESM 插件：

```
packages/agent-software-computer-<x>/
  index.js          # name/inject=['computerManager']/Config（全部 .volatile()）/apply
  lib/backend.js    # create<X>Backend({ getConfig, logger, run, runSync, ... })
  lib/config.js     # 解包 volatile + 校验
  lib/errors.js     # <X>Error + 稳定 code
  lib/process.js    # argv 执行、超时、输出上限（不经过 Host shell）
  lib/shipped.js    # 解析 DSH 内置包（schemastery）
  test/*.test.mjs   # fake runner，不启动真实容器/VM
  locale/en.json, locale/zh-CN.json
  README.md
```

共同约定：

- 每角色一个确定性名字：`<namePrefix><roleId>`，state 存在 `roles/<roleId>/computer/<backend>.json`。
- 能力探测在 `available()` 中同步完成（短超时 + 缓存），失败只标 `available:false`，**不阻塞插件激活**；`computerManager` 可继续用 `local`。
- 所有外部命令用 argv 数组 + 注入的 runner；单测用 fake runner，不依赖真实 Docker/Podman/QEMU/LXC。
- `exec/status/start/stop/logs/destroy/copyIn/copyOut` 全部有明确错误码；远程/缺环境时给出“缺什么”的 detail。

## 各后端要点

### Docker / Podman

- 镜像、`--memory`、`--cpus`、可选 `--storage-opt size`、网络、用户、workdir、pullPolicy 可配。
- 角色目录 bind mount 到 workdir；`exec` 是容器内 `/bin/sh -c`。
- `docker/podman cp` 做 copy；路径限制在 workdir。
- 容器名带 backend 前缀（`agent-software-docker-` / `agent-software-podman-`），两个后端可以并存。
- Docker/Podman 已由用户在本机用真实 daemon 验证 provision/exec/status/destroy；2026-11-28 的临时 profile 记录是当时 daemon 未运行的历史快照。

### QEMU

- 三种连接：`local` / `libvirt`（`virsh -c URI`）/ `ssh`（所有命令走远程）。
- 磁盘两种来源：`image`（qemu-img overlay，需要本地或 ssh 文件能力）或 `baseVolume`+`pool`（`virsh vol-clone`，适合纯 libvirt 远程）。
- 命令走 QEMU guest agent（guest 内需 `qemu-guest-agent`）；console 日志来自 domain XML 的 `<serial type='file'>`。
- 纯 libvirt 远程无 `sshHost` 时，需要文件的操作用 `E_QEMU_REMOTE_FILE` 明确拒绝，并提示 `sshHost` 或 `baseVolume+pool`。
- 本机已有 virsh/qemu-img/qemu-system，但 QEMU 还没有可用的镜像/卷/网络配置；当前在 3912 中通过 `enabled:false` 关闭，面板显示「QEMU 后端未启用」。
- QEMU 后端有 `enabled` 开关（包内默认 `true`）；false 时 `available:false`、detail 明确「QEMU 后端未启用」，auto 选择跳过，显式调用抛 `E_QEMU`，但注册项保留以便面板继续显示该后端。
- **部署侧需要自行关闭**：`enabled:false` 不是仓库里的默认值，它写在运行 profile 的 `cordis.patch.yml`（例如 `~/.dsh-as-home/profiles/web/cordis.patch.yml`）中，形如

  ```yaml
  - id: agent-software-computer-qemu
    config:
      enabled: false
  ```

  该文件在仓库外，因此不会被提交；换机器或新建 profile 时若无此项，QEMU 会按默认 `true` 启用（本机无 `/dev/kvm`，默认 `domainType=kvm` 会失败）。

### LXC

- `auto` 先探测 LXD（`lxc list`），再探测 classic（`lxc-create --version`）；也可显式 `lxd`/`classic`。
- classic：`lxc-create -t download`、`lxc-attach`、`lxc-cgroup memory.max/cpu.max`、`/var/log/lxc/<name>.log`。
- LXD：`lxc launch/exec/stop/delete/info --show-log/file push|pull`；memory 规范化为 `GiB`/`MiB`（LXD 拒绝 `1G`/`512M`），容器不传 `limits.disk`（LXD 容器不支持磁盘限额）。
- 远程 classic 走 SSH；远程 LXD 用 `remote` 前缀；远程 classic copy 明确 `E_UNSUPPORTED`。
- classic 仍用 fake runner 验证。2026-11-29 已用本机 LXD 6.10.2 真机验证 LXD 分支：`images:alpine/edge` + `nonet` profile + memory `512M`/cpus 1，provision → exec `echo hello-from-lxc` → destroy 全部成功，`limits.memory=512MiB`、未设置 `limits.disk`，容器已清理。

## tools-pc 策略与身份

- 身份：只从 `agentSoftwareRoles.resolveCaller(exec.agent)` 取；无角色 → `E_NO_ROLE`；无 manager → `E_NO_COMPUTER`；无可用后端 → `E_NO_BACKEND`。
- 策略顺序：硬禁止 → 配置 `denylist` → 配置 `allowlist`（每一段都要匹配）→ 危险命令（`dangerPolicy=deny|confirm|allow`）。
- `pc_destroy` 需 `confirm` 等于 `destroyConfirmation`，并受 `allowDestroy` 开关。
- 审计：`roles/<roleId>/pc-audit.jsonl`（可关）。
- 策略与 DSH 权限分离：插件不读 DSH permission mode，也不依赖 approval 服务；它是 guardrail，不是安全边界。

## 验证

```sh
# 全量（含另一会话的 P2 工具包）
node --test packages/*/test/*.test.mjs test/integration/*.test.mjs

# 本任务新增
node --test packages/agent-software-computer-{docker,podman,qemu,lxc}/test/*.test.mjs \
  packages/agent-software-tools-pc/test/*.test.mjs
```

临时 profile（不碰 3080/3912）：

```sh
export DSH_HOME=/tmp/dsh-as-p2pc
dsh plugin --profile p2pc add \
  packages/agent-software-core packages/agent-software-clock packages/agent-software-roles \
  packages/agent-software-computers packages/agent-software-tools-talk \
  packages/agent-software-tools-client packages/agent-software-tools-todo \
  packages/agent-software-tools-note packages/agent-software-tools-time \
  packages/agent-software-app packages/panel \
  packages/agent-software-computer-docker packages/agent-software-computer-podman \
  packages/agent-software-computer-qemu packages/agent-software-computer-lxc \
  packages/agent-software-tools-pc
dsh web --port 3987 --host 127.0.0.1 --no-open
```

### 2026-11-28 实测（临时 profile）

- `DSH_HOME=/tmp/dsh-as-p2pc`，profile `web`，端口 `3987`（未使用 3080/3912）。
- 16 个包安装成功（10 个 P1 + panel + 本任务 5 个）；web 正常返回 `http://127.0.0.1:3987/?token=…`。
- `settings.describe` 中 5 个新 namespace 全部存在，`autoGenerate:true`、`applies:"live"`：
  `agent-software-computer-docker`、`-podman`、`-qemu`、`-lxc`、`agent-software-tools-pc`。
- 面板 `snapshot` 的 `computerManager.backends`：
  `docker` 不可用（daemon 未运行）、`podman`/`qemu`/`lxc` 不可用（二进制未安装）、`local` 可用。
- 服务启动/调用期间 stdout 无插件激活报错。
- 2026-11-29 追加 LXD 真机验证（不是临时 profile）：本机 `lxc` 6.10.2、storage pool `default`、profile `nonet`、image `images:alpine/edge`、memory `512M`、cpus 1；provision → exec `echo hello-from-lxc` → destroy 成功，`lxc config get limits.memory` 为 `512MiB`，`limits.disk` 未设置，destroy 后 `lxc list` 为空。
- 注意：`agent-software-core` 的默认 `dataDir` 仍解析到 `~/.dsh/agent-software`（不是 `DSH_HOME`）；临时验证没有创建角色或电脑实例，但时钟在 21:00 向共享的 `events/2026-11-28.jsonl` 追加了一条 `hour` 事件（该文件同时被当前 3080 profile 使用）。后续临时验证应显式给 core 配一个 `/tmp` 下的 `dataDir`。

### 2026-11-30 3912 状态

- QEMU 通过 `agent-software-computer-qemu` 的 `enabled:false` 关闭；3912 面板显示「QEMU 后端未启用（enabled=false）」，Docker/Podman/LXD/local 四个后端可用。
- 默认角色 CEO/CFO/COO/HR 已用 `roles.hire()` 写入 3912，均有真实子代理会话，状态 idle；CEO 与 HR 已分别用 `role-ok` 做过轻量回话验证。
- 首次 hire 后角色互发消息产生了缺少 message id/role 的 DSH 会话日志，已备份并补全 id/role 后修复（备份 `~/.dsh-as-home/session-repair-backup-20261130-153651`）。
- 根因已修：`agent-software-roles` 的 delivery 此前把 `{ content, source }` 裸对象交给 `agent.followup()`，现在统一构造 `{ id: 'msg-<uuid>', role: 'user', content, source }`；`agent-software-tools-client/lib/session.js` 的 `followup()` 补上了 `await`。只保证后续写出的 `user/message` 事件合法，不改动任何历史会话日志。
- 截图：[总览](panel-3912-overview-2026-11-30.png)、[角色](panel-3912-roles-2026-11-30.png)、[电脑](panel-3912-computers-2026-11-30.png)。

最终安装与端口仍由总决策统一做；临时 profile 仅用于验证，验证后已停止。
