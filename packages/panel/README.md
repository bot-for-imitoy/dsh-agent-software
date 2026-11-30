# agent-software-panel — 虚拟公司面板

AgentSoftware 插件族的**统一面板**：侧栏一个「虚拟公司」入口，一页看完公司状态，并在面板里直接修改十个家族插件的配置。它同时是这些插件设置页的迁移目标，以及一个带审计的开发者区。

> 截图：[总览](docs/panel-overview.png)、[配置编辑](docs/panel-config.png)、[开发者区](docs/panel-dev.png)、[冲突横幅](docs/panel-conflict.png)、[暗色总览](docs/panel-overview-dark.png)、[设置页逃生舱](docs/panel-escape-hatch.png)、[滚动（普通缩放）](docs/panel-scroll.png)、[滚动（150% 缩放）](docs/panel-scroll-150.png)。
>
> 公司信息展示截图：[总览](docs/panel-info-overview.png)、[员工花名册](docs/panel-info-roles.png)、[员工详情](docs/panel-info-role-detail.png)、[电脑列表](docs/panel-info-computers.png)、[笔记](docs/panel-info-notes.png)、[笔记全文](docs/panel-info-note-full.png)、[公司动态](docs/panel-info-activity.png)、[暗色总览](docs/panel-info-overview-dark.png)。字段来源、空态与性能见 [`docs/PANEL-INFO.md`](docs/PANEL-INFO.md)。

## 它做什么

- **侧栏 + 主面板**：`sidebar.panellist` 一个入口，`main` 的 `agent-software` 页；不替换其他面板。
- **七个页面**：总览、时钟、角色、电脑、工具、设置、开发者。开发者页只在 `devMode` 打开时出现；设置页永远可见。
- **公司信息**：总览卡片与公司动态、员工花名册（可展开详情与期刊摘要）、五个电脑后端与实例、按角色的笔记浏览器（正文按需展开）。数据来自 Host 快照聚合，不直接读文件。
- **滚动**：面板是固定高度的一列，标题与页签固定，页面内容在独立滚动区里上下滚动（DSH 主题滚动条），1600×1000 与 1280×720 / 150% 缩放都能滚到底。
- **可见性**：面板自身 Config 的 `hiddenPanels: string[]` 决定隐藏哪些页（空数组 = 谁都不隐藏）；每页右上角「隐藏此页」，设置页有复选框与「全部显示」。
- **配置编辑**：`settings.describe / mutate / update / replace / reset` 五个方法覆盖十一个命名空间（十个家族包 + 面板自己）。字段按真实 schema 渲染成 string / number / boolean / enum / stringList / secret / raw；不认识的类型用原始 JSON 编辑器兜底，**绝不隐藏字段**。
- **冲突**：每次写入带 revision；别处改过时显示「已在别处修改」，可以「覆盖」或「放弃我的修改」。
- **开发者区**：只读的原始 `panel()` JSON、事件时间线、日志 tail、环境与契约/unknownKinds；危险操作（强制 tick、原始 JSON 导入、清理运行时数据）需要 `devMode` + 确认词 `CONFIRM`，Host 侧校验，写审计日志，导入/重置前先导出完整数据备份，导入还要先看 diff 预览。
- **安全动作**：刷新、健康检查、导出脱敏配置、暂停/继续时钟。

## 安装

面板和十个家族包一样是本地 bundle：

```sh
DSH_HOME=/tmp/dsh-as-home dsh plugin --profile web add \
  /path/to/dsh-agent-software/packages/agent-software-panel
dsh --profile web --port 3912 --host 127.0.0.1 --no-open
```

面板的 Host 半依赖 DSH 自带的 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-typert-protocol`、`@deepseek-ai/schemastery`（通过 `lib/shipped.js` 从 DSH 安装目录解析），不额外声明依赖。`snapshot` / `settings.*` / `action` / `dev` 走 `agentSoftware` Remote 命名空间。

## 配置

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `hiddenPanels` | `[]` | 隐藏的页 id：`overview`、`clock`、`roles`、`computers`、`tools`。`settings` 与 `dev` 不可隐藏。 |
| `devMode` | `false` | 显示开发者页，并允许 Host 的 `dev()` 操作。 |

两个字段都是 `.volatile()`。除了面板自己的「设置」页，面板还在 **DSH 设置**里注册了一个「虚拟公司设置」section 作为逃生舱：它通过 `ctx.configForms` 直接读写同一份字段，不经过面板自己的 Remote 命名空间，所以主面板 UI 坏掉时仍能改可见性与 `devMode`（截图见 `docs/panel-escape-hatch.png`）。两处实时同步。

**风险**：逃生舱与面板写的是同一份配置，没有额外审批；`devMode` 打开后浏览器可以触发危险操作，只有 `CONFIRM` 确认词与 Host 校验挡着。**注意**：当前 DSH 版本不会渲染“按 Config 自动生成的插件设置页”（见 `docs/PANEL.md` 的 S0），所以逃生舱是显式注册的 `settings.section`，不是自动页。

## 迁移

十个家族包各加一行 `ctx.inject?.(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })`，关掉它们“本应由 DSH 自动生成”的设置页。面板自己**不**加这行。详见 [`docs/MIGRATION.md`](docs/MIGRATION.md)。

重要事实（见 [`docs/PANEL.md`](docs/PANEL.md)）：在 DSH 0.2.2-rc.5 上，这十个包的 Config 没有 volatile 字段，`ctx.settings.describe()` 本来就不列出它们，所以它们**没有**可被关闭的自动设置页；这一行是面向未来的保险，当前为 no-op。面板因此从运行中的 Loader fiber 读完整 schema 与值，并通过 `ctx.configEditor` 写回（普通字段保存后插件重启）。

## 测试

```sh
node --test packages/panel/test/*.test.mjs
node --test packages/*/test/*.test.mjs test/integration/*.test.mjs   # 原有 317 项
```

面板测试 63 项，覆盖：schema 字段不丢失（门禁 1）、逐字段 round-trip（门禁 2）、冲突、secret 脱敏、white-list、devMode/确认词/审计/导入预览/重置、Remote marker 契约、十一行迁移不变量、中英词表一致。全量 `node --test packages/*/test/*.test.mjs test/integration/*.test.mjs` 为 662 项全过（其中本任务新增 12 项；其余为并行会话新增）。

## 已知限制

- 保存普通字段会重启对应插件（DSH 对非 volatile 字段的正常生命周期）；面板显示「保存后重启插件」。
- 不做拖拽排序、不做配置历史/撤销栈、不接管非 AgentSoftware 插件的设置页。
- 开发者日志只读 `$DSH_HOME/logs/startup-*.log` 的最新一份，并做机械脱敏（不是机密性保证）。
- `ctx.remote.$mount` 使用 DSH 的 source-mode（SRC）Remote 回退；strict 生成器产物是 DSH 自己的构建链，本包没有 TypeScript 构建步骤。
- 工具页的服务配置卡（待办/笔记/时间）仍作用域到快照选中的第一个角色；公司花名册、电脑页和公司笔记浏览器展示全部角色。
- 当前十个包没有真正的正则列表字段；「正则列表逐行校验」由单测里的合成 schema 覆盖，将来出现 `patterns`/`正则` 字段会自动生效。
- 普通（非 volatile）字段只能经 `configEditor` 写入并让插件重启；面板不假装它们是实时生效的（表单角标写明）。

## 回滚

见 [`docs/ROLLBACK.md`](docs/ROLLBACK.md)：回退十一行 + 卸载面板即可恢复原状。
