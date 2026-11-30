# agent-software-computer-lxc

角色电脑的 LXC/LXD 后端：每个角色一个容器，通过 `computerManager.register()` 挂进 `agent-software-computers`。

```sh
DSH_HOME=/tmp/dsh-as-home dsh plugin --profile web add /path/to/packages/agent-software-computer-lxc
```

## 两种驱动

| `driver` | 使用的命令 | 适用 |
| --- | --- | --- |
| `lxd` | `lxc launch/exec/stop/delete/info/file` | LXD 或 Incus 的 `lxc` CLI |
| `classic` | `lxc-create/start/info/attach/stop/destroy/cgroup` | 传统 LXC 工具集 |
| `auto`（默认） | 先 `lxc list --format csv` 探测 LXD，再 `lxc-create --version` 探测 classic | 两种都装时优先 LXD |

探测结果在 `backends()` 的 detail 中；不可用时 detail 会说明是缺二进制、LXD 守护进程不可用，还是 SSH 主机不可达。

## 远程

- **classic**：`connection=ssh`，所有命令（`lxc-*`、`tail`）都走 `sshHost`；容器在远程主机上。
- **LXD**：配置 `remote`（LXD remote 名），容器名/镜像使用 `<remote>:` 前缀；也可以把 `connection=ssh` 指向一台运行 LXD 的主机（此时用远程默认 remote）。
- 远程 classic 的 `copyIn/copyOut` 返回 `E_UNSUPPORTED`（明确提示改用 LXD file 或在容器内下载）；本地 classic 直接操作 `lxcRoot/<name>/rootfs`。

## 配置（全部 volatile）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `driver` | `auto` | `auto` / `classic` / `lxd` |
| `binary` | `lxc` | LXD CLI |
| `connection` | `local` | `local` / `ssh` |
| `sshBinary` / `sshHost` / `sshUser` / `sshPort` / `sshIdentityFile` | `ssh` / `''` / `''` / `22` / `''` | SSH 目标 |
| `remote` | `''` | LXD remote 名 |
| `image` | `images:debian/bookworm` | LXD 镜像 |
| `distro` / `release` / `arch` / `template` | `debian` / `bookworm` / `amd64` / `download` | classic 创建参数 |
| `backingStore` | `''` | classic `-B`（dir/lvm/btrfs/zfs/overlay） |
| `disk` | `10G` | **只对 classic**：有 backingStore 时作 `--fssize`；LXD 容器不做磁盘限额，启动时不会传 `limits.disk` |
| `memory` | `1G` | LXD `limits.memory`，自动规范化为 `GiB`/`MiB`（`512M`→`512MiB`、`1G`→`1GiB`）；classic 转成字节写 `memory.max` |
| `cpus` | `2` | LXD `limits.cpu`；classic `cpu.max` |
| `profile` | `''` | LXD profile |
| `namePrefix` | `agent-software-lxc-` | 容器名前缀 |
| `workdir` | `/root` | exec 的 `cd` 目录 |
| `lxcRoot` / `logDir` | `/var/lib/lxc` / `/var/log/lxc` | classic 本地 rootfs / 日志 |
| `autoStart` | `true` | exec 时 stopped 是否自动 start |
| `sudo` | `false` | 本机命令加 `sudo -n`（classic 常需 root） |
| `applyLimits` | `true` | classic 启动后写 cgroup；失败只告警 |
| `startTimeoutMs` | `60000` | 创建/启动/等待 running |
| `stopTimeoutSec` | `10` | 优雅停止秒数，超时 `-k` / `--force` |
| `execTimeoutMs` / `maxOutputBytes` | `30000` / `65536` | 单条命令超时 / 输出上限 |
| `probeTimeoutMs` / `probeCacheMs` | `4000` / `15000` | 探测超时 / 缓存 |

## 生命周期

- **provision**
  - LXD：`lxc launch <image> <remote:name> -c limits.memory=<规范化的 GiB/MiB> -c limits.cpu=… [--profile …]`，等待 `Status: Running`。**不传 `limits.disk`**：LXD 容器不支持该键。
  - classic：`lxc-create -n <name> -t download [-B <store> --fssize <disk>] -- -d <distro> -r <release> -a <arch>` → `lxc-start -n <name> -d` → 等 `State: RUNNING` → `lxc-cgroup` 写 `memory.max`/`cpu.max`。
  - 写 `roles/<roleId>/computer/lxc.json`。
- **start**：不存在则 provision；stopped 则 `lxc start` / `lxc-start -d`。
- **stop**：LXD `lxc stop`，失败/超时 `--force`；classic `lxc-stop -t <sec>`，失败 `-k`。
- **status**：LXD `lxc info` 的 `Status:`；classic `lxc-info -s` 的 `State:`；`ready = running`。
- **logs**：LXD `lxc info --show-log`；classic 本地读 `logDir/<name>.log`，远程 `tail`。日志按 `tail` 截断。
- **destroy**：LXD `lxc delete --force`；classic `lxc-destroy -f`；删 state。
- **copy**：LXD `lxc file push/pull`；本地 classic 复制 rootfs；路径限制在 `workdir` 内。

## 错误码

| 码 | 场景 |
| --- | --- |
| `E_BAD_ARGS` | 配置/参数非法、空命令、hostPath 非绝对路径 |
| `E_BACKEND_MISSING` | 找不到 lxc / lxc-create（探测 detail） |
| `E_BACKEND_UNAVAILABLE` | LXD 与 classic 都不可达，或 auto 未选出驱动 |
| `E_SPAWN` | 命令无法启动 |
| `E_NOT_READY` | 容器未运行且 `autoStart=false`；或创建后未进入 running |
| `E_PATH` | 复制路径越出 workdir |
| `E_LXC` | LXC/LXD 命令失败 |
| `E_UNSUPPORTED` | 远程 classic copy 等组合 |

## 测试

```sh
node --test packages/agent-software-computer-lxc/test/*.test.mjs   # 21 项
```

覆盖：配置/大小换算、名称/路径、auto 探测 LXD/classic、不可用与 SSH detail、LXD launch/limits/state、classic create/start/cgroup/backingStore、复用运行中容器、status/stop/destroy、exec（LXD/classic/workdir/超时/自动 start）、logs（LXD show-log/classic 本地/SSH）、copy（LXD file/本地 rootfs/远程 classic 拒绝）、注册/卸载。

单元测试全部用 fake runner，不需要真实 LXD/classic LXC。2026-11-29 另做了真机验证（LXD 6.10.2、`default` storage pool、`nonet` profile、`images:alpine/edge`、memory `512M`、cpus 1）：

```text
provision: running，512MiB/1 CPU，LXD 容器不做磁盘限额
lxc config get limits.memory -> 512MiB
lxc config get limits.disk   -> （空，未设置）
exec: "hello-from-lxc"
destroy: 容器删除后 lxc list 为空
```

classic 分支仍只有 fake runner 覆盖（本机没有 classic `lxc-*` 工具）。

## 已知限制

- classic 的 `disk` 只在配置 `backingStore` 时以 `--fssize` 传给 `lxc-create`；`dir` 后端通常忽略它，真正的磁盘配额依赖底层文件系统。
- **LXD 容器不做磁盘限额**：LXD 6.10.2 对容器直接报 `"limits.disk" is not supported for "container"`；本后端不传该键，`disk` 配置只影响 classic。
- classic 的 cgroup 限制按 cgroup v2 的 `memory.max` / `cpu.max` 写；cgroup v1 或权限不足时只记 warn，不阻断 provision。
- classic 远程 copy 不支持；LXD 的 `lxc file` 以容器根路径为准，本包只允许 `workdir` 下的路径。
- 不实现 LXD profile 管理、网络设备热插、快照/迁移。
- 不是安全边界：classic 容器共享 Host 内核，LXD 的隔离也取决于配置；`tools-pc` 的策略与容器隔离是两层独立防线。
