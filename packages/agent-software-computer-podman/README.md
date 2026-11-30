# agent-software-computer-podman

角色电脑的 Podman 后端：每个角色一个容器，通过 `computerManager.register()` 挂进 `agent-software-computers`。

```sh
# 临时 profile 试装
DSH_HOME=/tmp/dsh-as-home dsh plugin --profile web add /path/to/packages/agent-software-computer-podman
```

## 它做什么

- 角色第一次 `provision`/`start` 时创建容器；之后的 `exec` 在同一个容器里执行。
- 容器名 `<namePrefix><roleId>`，默认 `agent-software-podman-role-a`；带 `dsh.agent-software.backend=podman` 与 `dsh.agent-software.role=<roleId>` 标签。
- Host 侧 `roles/<roleId>/computer` 默认 bind mount 到容器 `/work`；命令的 `cwd` 也是 `/work`，文件随角色目录保留。
- 生命周期：`start`（创建/启动）、`stop`（停止、保留容器与文件）、`status`、`exec`、`logs`、`destroy`（`podman rm -f`）、`copyIn`/`copyOut`（`podman cp`）。
- 镜像、内存、CPU、磁盘、网络、用户、工作目录、拉取策略全部可配。

**激活不需要 Podman 正在运行。** 没有 podman CLI 或 podmand 不可达时，插件照常注册后端，`backends()` 标为 `available:false` 并给出原因；`computerManager` 仍可使用 `local` 兜底。

## 配置（全部 volatile）

DSH 设置页可直接改，下一次操作生效，不需要重载插件。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `binary` | `podman` | podman CLI 路径/命令名 |
| `host` | `''` | 可选 `podman --url`，例如 unix:///run/user/1000/podman/podman.sock |
| `image` | `docker.io/library/debian:bookworm-slim` | 每角色容器镜像 |
| `pullPolicy` | `missing` | `missing` 本地没有才拉；`always` 每次 provision 拉；`never` 缺镜像直接报错 |
| `memory` | `1g` | `--memory` |
| `cpus` | `2` | `--cpus`（可小数） |
| `disk` | `''` | 可选 `--storage-opt size=`；留空不限制（overlay2 等驱动可能不支持该选项） |
| `network` | `podman` | `--network`；设为 `none` 可断网 |
| `user` | `''` | 可选 `--user` |
| `workdir` | `/work` | 容器内工作目录 |
| `mountRoleDir` | `true` | 是否 bind mount 角色目录到 workdir |
| `autoStart` | `true` | exec 时容器已停止是否自动 start |
| `init` | `false` | 是否 `--init`（需要 catatonit） |
| `namePrefix` | `agent-software-podman-` | 容器名前缀 |
| `stopTimeoutSec` | `5` | `podman stop --time` |
| `execTimeoutMs` | `30000` | 单条 podman 命令默认超时；`tools-pc` 可传更短值 |
| `pullTimeoutMs` | `300000` | `podman pull` 超时 |
| `maxOutputBytes` | `65536` | stdout/stderr 各自上限 |
| `probeTimeoutMs` | `3000` | `podman info` 探测超时 |
| `probeCacheMs` | `15000` | 可用性探测缓存；0 = 每次探测 |

`cordis.patch.yml` 里是同一组默认值。

## 生命周期细节

- **provision**：按 `pullPolicy` 确保镜像 → `podman inspect` 容器 → 不存在则 `podman create` → 未运行则 `podman start` → `podman exec mkdir -p <workdir>` → 写 `roles/<roleId>/computer/podman.json`。
- **start**：与 provision 相同的创建/启动路径；已在运行则不改。
- **stop**：`podman stop --time <stopTimeoutSec>`；已停止/不存在时幂等返回。文件保留。
- **status**：`podman inspect --format '{{.State.Status}}|{{.Config.Image}}'`；`ready = running`。
- **exec**：`podman exec --workdir <workdir> <name> /bin/sh -c <command>`。容器已停止且 `autoStart=true` 时先 start；`autoStart=false` 返回 `E_NOT_READY`。超时/输出上限沿用 `computerManager` 传入的 limits。
- **logs**：`podman logs --tail N`；stdout/stderr 合并，`tail` 限制 1..10000。
- **destroy**：`podman rm -f`，删除 `podman.json`；角色目录里的文件保留（`destroy` 不删 Host 文件）。
- **copyIn/copyOut**：`podman cp`；容器内路径必须位于 `workdir` 内（越界 `E_PATH`），`hostPath` 必须是绝对路径。

## 数据

| 路径 | 内容 |
| --- | --- |
| `computers.json` | manager 的实例记录（后端 = `podman`） |
| `roles/<roleId>/computer/podman.json` | 本后端的容器名、镜像、资源、provision 时间 |
| `roles/<roleId>/computer/` | 默认 bind mount 到 `/work` 的角色文件 |

## 错误码

| 码 | 场景 |
| --- | --- |
| `E_BAD_ARGS` | 配置字段非法、空命令、hostPath 不是绝对路径 |
| `E_BACKEND_MISSING` | 找不到 podman CLI（探测 detail） |
| `E_BACKEND_UNAVAILABLE` | podmand 不可用（探测 detail） |
| `E_SPAWN` | podman 进程起不来 |
| `E_NOT_READY` | 容器不存在/未运行且 `autoStart=false`，或 logs 时容器不存在 |
| `E_PATH` | 复制路径越出 workdir |
| `E_PODMAN` | podman 命令失败（create/start/stop/rm/cp/inspect/logs） |
| `E_PODMAN_PULL` | 镜像缺失且 `pullPolicy=never`，或 pull 失败 |

后端抛 `PodmanError`（带 `.code` / `.details`）；`computerManager` 负责降级/记录，`tools-pc` 负责翻译成工具结果。

## 测试

```sh
node --test packages/agent-software-computer-podman/test/*.test.mjs   # 22 项
```

覆盖：配置/volatile 解包、可用性探测与缓存、容器名/路径、provision（pull/create/start/state）、复用已有容器、pullPolicy=never、create 失败、start 停止的容器、status/stop/destroy、exec（workdir/退出码/超时/截断/自动 start）、logs、copyIn/copyOut/越界、注册与卸载、缺 manager/重复注册。

测试全部使用 fake runner，**不要求安装 Podman**。当前开发环境没有 podman；本包的临时 profile 验证会显示 `podman 后端已注册但不可用：找不到 podman 可执行文件…`，`local` 后端仍可用。

## 已知限制

- 一条命令一个 `podman exec`，没有交互式 shell、没有后台任务句柄；长命令受 `execTimeoutMs`/`tools-pc` 超时限制。
- `disk` 依赖 Podman storage driver 支持 `--storage-opt size`；overlay2 通常不支持，失败会明确报 `E_PODMAN`。
- `podman cp` 到已存在的 Host 目录时会按 podman 语义放进目录；本包不额外改写。
- 不实现端口映射、GPU、自定义 DNS、compose；这些留给用户镜像或后续扩展。
- 后端不是安全边界：真正隔离靠 Podman（网络、内存、capabilities）与 `tools-pc` 的策略；两者都不是对抗恶意模型的证明。
