# agent-software-computer-qemu

角色电脑的 QEMU/libvirt 后端：每个角色一个 libvirt domain，通过 `computerManager.register()` 挂进 `agent-software-computers`。

```sh
DSH_HOME=/tmp/dsh-as-home dsh plugin --profile web add /path/to/packages/agent-software-computer-qemu
```

## 连接方式

| `connection` | 命令 | 文件/磁盘 | 典型 URI |
| --- | --- | --- | --- |
| `local` | 本机 `virsh` | 本机 `qemu-img` / 文件系统 | — |
| `libvirt` | `virsh -c <libvirtUri>` | 需要 `sshHost`；或改用 `baseVolume`+`pool` | `qemu:///system`、`qemu+ssh://user@host/system` |
| `ssh` | `ssh <sshHost> <virshPath>` | 同一 SSH 主机上的 `qemu-img` / `tail` / `rm` | — |

`connection=libvirt` 且没有 `sshHost` 时，libvirt 命令仍可用，但“创建 overlay 磁盘、读 console 日志、删磁盘”会返回 `E_QEMU_REMOTE_FILE`，错误信息会说明需要 `sshHost` 或 `baseVolume+pool`。这是有意的能力探测，不是静默降级。

## 磁盘来源（二选一）

1. `image`：虚拟化主机上的基础 qcow2 绝对路径。provision 时执行
   `qemu-img create -f qcow2 -F qcow2 -b <image> <dataDir>/<roleId>.qcow2 <disk>`。
2. `baseVolume` + `pool`：libvirt 存储池里的基础卷。provision 时
   `virsh vol-clone <baseVolume> <roleId>.qcow2 --pool <pool>`，再用 `virsh vol-path` 取路径；不需要 `qemu-img`，因此适合纯 libvirt 远程。

两者都没配时 provision 返回 `E_QEMU_IMAGE`。磁盘已存在也会返回 `E_QEMU_IMAGE`（先 `pc_destroy` 或 `keepDisk`）。

## 命令执行

- 走 QEMU guest agent：`virsh qemu-agent-command <domain> '{"execute":"guest-exec",...}'` + 轮询 `guest-exec-status`。
- **guest 镜像必须安装并启动 `qemu-guest-agent`**；否则 provision 仍能成功（detail 会写 `guest agent 未就绪`），`exec`/copy 返回 `E_QEMU_AGENT`。
- 命令前缀 `cd <workdir> && ...`（默认 `/root`）；每个角色一台 VM，本身就是隔离边界。
- stdout/stderr 按 `maxOutputBytes` 截断；超时返回 `code:124, timedOut:true`（guest 内进程可能仍在跑，stderr 会说明）。
- `copyIn`/`copyOut` 走 guest agent 的 `guest-file-open/write/read/close`，路径限制在 `workdir` 内。

## 生命周期

- **provision**：`domstate` → 不存在则创建磁盘 → `virsh define -`（XML 走 stdin）→ `virsh start` → 等 guest agent → `mkdir -p workdir` → 写 `roles/<roleId>/computer/qemu.json`。
- **start**：不存在则 provision；已停止则 `virsh start`；paused 则 `virsh resume`；已运行不改。
- **stop**：`virsh shutdown`，`stopTimeoutMs` 内未关机则 `virsh destroy` 强制断电。
- **status**：`virsh domstate`；`ready = running`。
- **logs**：本地读 `dataDir/<roleId>.console.log`；ssh 用 `tail`；纯 libvirt 无 ssh 返回 `E_QEMU_REMOTE_FILE`。domain 的 console 由 domain XML 的 `<serial type='file'>` 写入。
- **destroy**：运行中先 `virsh destroy` → `virsh undefine --nvram`（失败再试不带 nvram）→ 删除磁盘（`keepDisk=false`）→ 删 state。

## 配置（全部 volatile）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用；`false` 时 `available:false`（detail「QEMU 后端未启用」），auto 选择跳过，显式操作抛 `E_QEMU`，但注册项保留方便面板显示 |
| `binary` | `virsh` | 本机 virsh |
| `qemuImg` | `qemu-img` | 本机 qemu-img |
| `connection` | `local` | `local` / `libvirt` / `ssh` |
| `libvirtUri` | `qemu:///system` | connection=libvirt |
| `sshBinary` | `ssh` | ssh 客户端 |
| `sshHost` / `sshUser` / `sshPort` / `sshIdentityFile` | `''` / `''` / `22` / `''` | SSH 目标；`sshHost` 可含 `user@` |
| `virshPath` / `qemuImgPath` | `virsh` / `qemu-img` | 远程主机上的命令 |
| `image` | `''` | 基础 qcow2 绝对路径 |
| `baseVolume` / `pool` | `''` / `''` | libvirt 基础卷与存储池；`baseVolume` 非空时 `pool` 必填 |
| `dataDir` | `/var/lib/libvirt/images/agent-software` | 角色磁盘/console 日志目录 |
| `disk` | `20G` | qcow2 虚拟大小 |
| `memory` | `2048` | MiB 整数 |
| `cpus` | `2` | vCPU |
| `network` | `default` | libvirt 网络名；`none` = 不加网卡 |
| `domainPrefix` | `agent-software-qemu-` | 域名前缀 |
| `domainType` | `kvm` | `kvm`（需 /dev/kvm）或 `qemu` |
| `workdir` | `/root` | guest 内工作目录 |
| `autoStart` | `true` | exec 时 stopped/paused 是否自动启动 |
| `guestAgent` | `true` | 是否使用 qemu-guest-agent |
| `keepDisk` | `false` | destroy 是否保留磁盘 |
| `stopTimeoutMs` / `bootTimeoutMs` | `30000` / `90000` | 关机等待 / agent 等待 |
| `execTimeoutMs` / `maxOutputBytes` | `30000` / `65536` | 单条命令超时 / 输出上限 |
| `probeTimeoutMs` / `probeCacheMs` | `4000` / `15000` | 探测超时 / 缓存 |

## 错误码

| 码 | 场景 |
| --- | --- |
| `E_BAD_ARGS` | 配置/参数非法、空命令、hostPath 非绝对路径 |
| `E_BACKEND_MISSING` | 找不到 virsh/qemu-img/ssh（探测 detail） |
| `E_BACKEND_UNAVAILABLE` | libvirt 连接或 SSH 主机不可达（探测 detail） |
| `E_SPAWN` | 命令无法启动 |
| `E_NOT_READY` | 域未运行且 `autoStart=false`，或启动后 agent 未就绪 |
| `E_PATH` | 复制路径越出 workdir |
| `E_QEMU` | virsh/libvirt 命令失败 |
| `E_QEMU_IMAGE` | 缺 image/baseVolume、基础镜像不存在、角色磁盘已存在、qemu-img 失败 |
| `E_QEMU_REMOTE_FILE` | 当前连接无法操作虚拟化主机文件，且没配 sshHost/baseVolume |
| `E_QEMU_AGENT` | guest agent 不可用/非 JSON/guest-file-* 失败 |
| `E_UNSUPPORTED` | 后端不支持（当前未使用） |

## 测试

```sh
node --test packages/agent-software-computer-qemu/test/*.test.mjs   # 25 项
```

覆盖：配置/volatile、enabled=false 不参与 auto 且显式操作拒绝、域名校验、XML 生成与转义、可用性（本地/SSH/缓存/失败）、overlay disk + define + start + state、baseVolume 克隆、paused resume、复用运行中的域、缺镜像/磁盘已存在/远程文件错误、guest agent 未就绪、status/stop/destroy、exec（workdir/退出码/截断/超时/agent 关闭）、logs（本地/SSH/libvirt 报错）、copyIn/copyOut（guest-file-*）、注册/卸载。

**开发环境没有 `virsh`/`qemu-system-*`/`qemu-img`**，因此这些测试全部用 fake runner；临时 profile 验证只会显示 qemu 后端不可用（`找不到 virsh…`），`local` 保留。

## 已知限制

- 不实现 cloud-init、VNC/SPICE、live migration、快照、GPU 直通；domain XML 保持最小可用集。
- 需要 `qemu-guest-agent` 才能 `exec`；没装时只能 lifecycle + console 日志。
- 纯 libvirt 远程（无 sshHost）不能创建/删除文件；用 `baseVolume+pool` 或补 sshHost。
- `stop` 超时后强制 `virsh destroy`，等价于断电；guest 文件系统可能未干净卸载。
- 不是安全边界：guest 内 root 仍可逃逸到虚拟化主机的风险取决于 QEMU/libvirt 配置；`tools-pc` 的策略与 VM 隔离是两层独立防线。
