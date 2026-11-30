# MIGRATION.md — 把十个包的设置页迁进面板

## 结论（先读）

在 DSH 0.2.2-rc.5 上，这十个包的 Config 没有 `.volatile()` 字段，`ctx.settings.describe()` 从不列出它们，因此它们**没有**自动生成的设置页可消失。迁移行按要求加上，作用是：

- 现在：no-op（没有可关闭的页；DSH 这版也不渲染自动页）；
- 将来：这些包一旦增加 volatile 字段（或 DSH 恢复消费 `autoGenerate`），自动页不会重新冒出来；
- 机制已用控制实验验证：同一行临时加到面板自己身上，`agent-software-panel` 的 `autoGenerate` 从 `true` 变为 `false`，移除后恢复。

详见 [`PANEL.md`](PANEL.md) 的 S0 结论。

## 十一处位置

| # | 文件 | 位置 | 行 |
| --- | --- | --- | --- |
| 1 | `packages/agent-software-core/index.js` | `apply()` 第一行 | `ctx.inject?.(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })` |
| 2 | `packages/agent-software-clock/index.js` | `apply()` 第一行 | 同上 |
| 3 | `packages/agent-software-roles/index.js` | `apply()` 第一行 | 同上 |
| 4 | `packages/agent-software-computers/index.js` | `apply()` 第一行 | 同上 |
| 5 | `packages/agent-software-tools-talk/index.js` | `apply()` 第一行 | 同上 |
| 6 | `packages/agent-software-tools-client/index.js` | `apply()` 第一行 | 同上 |
| 7 | `packages/agent-software-tools-todo/index.js` | `apply()` 第一行 | 同上 |
| 8 | `packages/agent-software-tools-note/index.js` | `apply()` 第一行 | 同上 |
| 9 | `packages/agent-software-tools-time/index.js` | `apply()` 第一行 | 同上 |
| 10 | `packages/agent-software-app/index.js` | `apply()` 第一行 | 同上 |
| 11 | `packages/panel/index.js` | — | **不加**：面板的 `hiddenPanels`/`devMode` 由面板设置页 + DSH 设置里的「虚拟公司设置」section 暴露 |

为什么不是 `ctx.get('settings')?.configure?.({ auto: false })` 一行：

- 普通字段保存会重启插件，同一个 fiber 再次 `apply` 时 `configure` 会抛“already configured”；
- DSH 自己的包统一用 `ctx.inject(['settings'], child => child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)))`，把 disposer 绑在子 effect 上，重启时先释放再注册；
- 外面再套 `ctx.inject?.()`，让没有 `inject` 的单元测试 fake context 不报错。

## 门禁结果

### 门禁 1：十个 ns 无字段丢失

`packages/panel/test/form-model.test.mjs`

- 用 `test/fixtures/describe.json`（`scripts/dump-describe.js` 从真实 `Config.toJSON()` 冻结）逐命名空间验证：schema 的每个顶层字段恰好生成一个控件；
- 每个控件都有 zh/en 标签（`lib/labels.js` 由各包 locale 生成并有同步测试）；
- unknown schema 类型自动落到 raw JSON 编辑器，不隐藏字段。

结果：11 个命名空间、全部顶层字段通过。

### 门禁 2：逐字段 round-trip

`packages/panel/test/roundtrip.test.mjs`

- 对每个命名空间的每个字段，用当前值走 `settings.mutate`，再读回要求完全相等；
- 再对每种 kind 写一个安全的新值（number/boolean/enum/stringList/raw/dict），确认真实 `Config` 接受；
- 非法值（如 `searchSnippetRadius: 5`）被真实 schema 拒绝并归为 `agentSoftware/rejected`，不落盘；
- 写一个字段不影响其他命名空间。

结果：11 个命名空间、44+ 字段全部通过（`node --test packages/panel/test/*.test.mjs` 共 56 项）。

### 门禁 3：设置页消失、值不变、317 绿

- **设置页**：这十个包在迁移前就不在 `ctx.settings.describe()`（见上），迁移后仍不在；控制实验证明 `autoGenerate` 机制有效。
- **值不变**：迁移前 fixture 与迁移后实时 dump 逐 ns diff，唯一差异是临时 profile 故意配置的 `dataDir: /tmp/dsh-as-home/agent-software`；其余 9 个命名空间的所有字段完全一致。面板自身只差 `devMode`/`hiddenPanels`（测试中打开过 devMode）。复现：

  ```sh
  # 面板 → 总览 → 导出脱敏配置，保存下载文件后：
  node packages/panel/scripts/diff-config.js /path/to/agent-software-config-*.json
  # → OK: 11 namespaces match the frozen fixture (allowed temp-profile overrides ignored).
  ```
- **测试**：`node --test packages/*/test/*.test.mjs test/integration/*.test.mjs` → **317 / 317 通过**。
- **diff 形状**：`git diff --stat` 只有十个包各 1 行；新包未跟踪文件不属于 diff。

## 恢复

见 [`ROLLBACK.md`](ROLLBACK.md)。
