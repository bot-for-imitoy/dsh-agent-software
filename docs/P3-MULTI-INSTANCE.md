# P3-4 多实例：profile 级隔离（A 案）

**结论先行：多实例 = 多个 `dsh web` 进程，各自独立的 `DSH_HOME`、监听端口、
公司数据目录。这是零代码方案**——现有的 profile 能力已经够用，缺的是**把三个
隔离轴说清楚**，以及一个能发现"配了但没隔开"的校验脚本。

B 案（`computers.json` 升 `{instances:{...}}`，每角色多台电脑）**暂不做**，
等真实需求。

---

## 1. 为什么不做"一个面板里跑 N 家公司"

审计 C3 列了三种可能的语义：

| 语义 | 说明 | 代价 |
| --- | --- | --- |
| **多公司实例** | 一个 DSH 里跑 N 家公司，各自 dataDir/时钟/角色/面板 | 需要 Cordis 服务命名空间化，**改动所有包的注入方式**，10–15 人日 |
| **每角色多电脑** | 一个角色 docker+lxc+qemu 各一台，`instanceId` 维度 | 3–5 人日，需迁移 `computers.json` |
| **多 DSH 进程 / 多 profile** | 各自 `DSH_HOME`，端口与数据目录隔开 | **几乎零代码** |

整套架构的硬约束是 **15 个全局单例服务**（`agentSoftwareStore` /
`companyClock` / `agentSoftwareRoles` / `computerManager` / …，见
`grep ctx.provide`）。在一个进程里做多公司，意味着每个服务都要带 instanceId，
面板要按实例切换，事件与时钟要隔离——这等于重写注入层。

**而"多公司"的实际需求，用多进程已经满足了**：两个 `dsh web` 就是两家互不
相干的公司。所以先做 A 案。

---

## 2. 三个隔离轴

多实例要真的隔离，三个轴必须**两两不重叠**。

### 2.1 `DSH_HOME`

```sh
DSH_HOME=/srv/dsh-prod dsh web --port 3912 --host 127.0.0.1
DSH_HOME=/srv/dsh-dev  dsh web --port 3913 --host 127.0.0.1
```

`DSH_HOME` 决定 profile 目录、会话、配置落点。

### 2.2 监听端口

两个实例不能共用端口——第二个要么起不来，要么被 launcher 悄悄换端口（那样
你连它实际在哪都不知道）。用 `--port` 显式指定，并确保彼此不同。

### 2.3 公司数据目录 `dataDir` ⚠ **最容易踩的坑**

```yaml
# $DSH_HOME/profiles/<name>/cordis.patch.yml
- id: agent-software-core
  config:
    dataDir: /srv/dsh-prod/company     # 必须显式配！
```

**`dataDir` 不跟 `DSH_HOME` 走。** 它的解析在
`packages/agent-software-core/lib/config.js`：

```js
const home = path.resolve(options.home ?? os.homedir())
const dataDir = resolveConfiguredPath(setting(config.dataDir), home,
                                      path.join(home, DEFAULT_DATA_DIR))
```

用的是 **`os.homedir()`**，不是 `DSH_HOME`。所以：

```
DSH_HOME=/srv/dsh-prod  →  dataDir 仍是 /home/<user>/.dsh/agent-software
DSH_HOME=/srv/dsh-dev   →  dataDir 仍是 /home/<user>/.dsh/agent-software
                                        ↑ 同一个目录
```

两个 profile 会写同一份 `company.json`、同一批角色、同一本期刊、同一份
`computers.json`。**这看起来像多实例，实际上是同一个实例配了两遍**，而且要等到
数据互相覆盖才会发现。

> 这条是 A 案里唯一的真实陷阱，`check-instances.mjs` 专门检测它。

---

## 3. 校验脚本

```sh
node packages/agent-software-core/scripts/check-instances.mjs instances.json
node packages/agent-software-core/scripts/check-instances.mjs --json < instances.json
```

输入（裸数组或 `{ "instances": [...] }` 均可）：

```json
[
  { "name": "prod", "dshHome": "/srv/dsh-prod", "port": 3912, "dataDir": "/srv/dsh-prod/company" },
  { "name": "dev",  "dshHome": "/srv/dsh-dev",  "port": 3913, "dataDir": "/srv/dsh-dev/company" }
]
```

退出码：`0` 无致命冲突、`1` 有致命冲突、`2` 输入不合法。可以直接拿来做部署
前的门禁。

### 它能发现的"假隔离"

| 检测 | 严重度 | 典型成因 |
| --- | --- | --- |
| `data-dir-collision` | **error** | 两个实例共用同一个 `dataDir`（含"都没配，都用默认值"） |
| `dsh-home-collision` | **error** | 两个实例共用 `DSH_HOME` |
| `port-collision` | **error** | 两个实例监听同一端口 |
| `port-missing` | **error** | 没声明端口，无法证明隔离 |
| `dataDir-default` | warn | 某个实例的 `dataDir` 落到了默认值 |
| `data-dir-nested` | warn | 一个实例的 `dataDir` 在另一个的 `DSH_HOME` 里（清理一个会带走另一个的数据） |

### 实测：只改 `DSH_HOME` 不配 `dataDir`

```
$ node .../check-instances.mjs instances-fake.json
实例数：2
  - prod  dshHome=/srv/dsh-prod  port=3912  dataDir=/home/tester/.dsh/agent-software（默认值）
  - dev   dshHome=/srv/dsh-dev   port=3913  dataDir=/home/tester/.dsh/agent-software（默认值）

⚠ [dataDir-default] prod：dataDir 未配置，落到默认 ...。默认值来自进程的 home，
  不跟 DSH_HOME 走，所以两个 profile 会共用同一个公司数据目录。
⚠ [dataDir-default] dev：...
✗ [data-dir-collision] prod ↔ dev：两个实例共用公司数据目录 ...：company.json、
  角色、期刊、电脑记录会互相覆盖。（其中至少一个是默认值——这正是 dataDir 不跟
  DSH_HOME 走的后果）

✗ 存在致命冲突：这不是多实例，是同一实例配了两遍。
$ echo $?
1
```

---

## 4. 判定细节（两个容易写错的地方）

### 路径比较不能用前缀

`/srv/a` 与 `/srv/ab` 是两个不同目录，纯 `startsWith` 会把后者误判成"嵌套在
前者里"。正确做法是比较时带上路径分隔符：

```js
const nested = (outer, inner) => inner.startsWith(`${outer}${path.sep}`)
```

有专门测试（`does not flag a sibling directory that merely shares a prefix`）。

### `dataDir` 的解析必须复刻插件的行为

脚本不"猜"路径，而是照 `resolveDataDir()` 的规则算：`~` 展开、相对路径按
**进程 home** 解析、空值落到 `<进程 home>/.dsh/agent-software`。所以它报的
`dataDir` 就是插件实际会用的那个——这正是它有价值的原因。

---

## 5. 不做的事

- **B 案**（`computers.json` 升 `{instances:{...}}`）：等真实需求。当前
  `roleId → 单条记录` 的形态够用。
- **服务命名空间化**：代价 10–15 人日，且会改动所有包。除非"一个进程里跑
  多家公司"成为硬需求，否则不做。
- **自动分配端口**：脚本只校验声明，不替你选端口。选端口是部署决定。

---

## 6. 最小可用清单

```sh
# 1. 每个实例独立 DSH_HOME
# 2. 每个实例独立端口
# 3. 每个实例显式配 dataDir（关键！）
# 4. 部署前跑一次校验脚本
node packages/agent-software-core/scripts/check-instances.mjs instances.json || exit 1
```
