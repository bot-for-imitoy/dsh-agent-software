# PANEL.md — S0 结论、架构与边界

本文记录开工前的 spike 结论，以及面板为什么这样实现。结论均在本机 DSH **0.2.2-rc.5**（`/usr/lib/node_modules/@deepseek-ai/dsh`）上验证。

## S0 的四个问题

### 1. `settings.describe` 会不会列出这十个包？

**不会。** DSH 的设置服务只投影 **volatile** Config 字段：

- `packages/settings/settings/src/schema.ts` 的 `volatileForm(schema)` 在没有 volatile 字段时返回 `undefined`；
- `SettingsForms.describe()` 遇到 `form === undefined` 直接跳过该条目；
- 十个家族包的 Config 都没有 `.volatile()`，所以它们不在 `describe()` 里，也没有自动生成的设置页。

实测（临时 profile，可复现）：

1. 插件页「内置插件配置」只有 DSH 自带的 4 个可配置插件；十个 AgentSoftware 插件只有安装行，没有配置表单。
2. 面板开发者区 `原始 panel() JSON → 自动设置页` 显示十个包全部 `not listed`，只有面板自己是 `autoGenerate=true`。
3. 面板自己的 `autoGenerate=true` 也没有渲染成任何表单：这版 DSH 的插件管理页不消费 `autoGenerate`，`ctx.configForms` 只服务显式调用它的插件。

**因此面板没有依赖自动页做逃生舱，而是显式注册 DSH 设置的 `settings.section`（id `agent-software`），用 `ctx.configForms` 读写同一份 `hiddenPanels`/`devMode`。这个 section 不经过面板 Remote，主面板打不开时仍可用。**

### 2. `ctx.settings.configure` 的 owner 语义，能否集中关闭？

- 签名是 `configure(presentation, owner = this.ctx.fiber)`。Cordis 的 Service 视图会把 `this.ctx` 重绑到**访问者**的 context，所以默认 owner 是调用方插件的 fiber。`test/configure-owner.test.mjs` 用真实 Cordis 树验证了两个消费者各自拿到不同的 fiber，且都不是 root/settings 的 fiber。
- **不能集中关闭**：policy 按 fiber 存在 `SettingsForms.presentations` 里，一个实例一份，没有 profile 级开关。十个包只能各写一行。
- **重复 apply 的坑**：普通字段保存会重启插件；如果 `configure` 的 disposer 没被持有，同一个 fiber 再次 apply 时 `configure` 会抛 `Settings presentation is already configured for this plugin instance`。DSH 自己的包统一写成：

  ```js
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  ```

  迁移行采用同样的写法，并加上可选链 `ctx.inject?.(...)`，让没有 `inject` 的单元测试 fake context 与没有 settings 的 profile 都不报错。

### 3. 迁移门禁 3 的“设置页消失”是否可观察？

在 0.2.2-rc.5 上**不能直接观察**：这十个包本来就没有自动设置页。`configure({auto:false})` 只把 `describe()` 里的 `autoGenerate` 置 false，而当前这版 DSH 的客户端没有消费 `autoGenerate` 的页面（全仓库 grep 无 client 读取）。

因此门禁 3 拆成三份证据：

1. **值不变**：迁移前冻结 `test/fixtures/describe.json`（真实 `Config.toJSON()` + `Config({})` 默认值）；迁移后在临时 profile 用面板「导出脱敏配置」dump 实时值，与 fixture 逐命名空间 diff —— 唯一差异是临时 profile 故意覆盖的 `dataDir`。
2. **机制有效**：控制实验把同一行临时加到面板自己身上，重启后开发者区从 `agent-software-panel autoGenerate=true` 变为 `autoGenerate=false`，随后移除该行恢复 `true`。说明这一行确实能关掉一个 volatile 实例的自动页。
3. **原有测试**：`node --test packages/*/test/*.test.mjs test/integration/*.test.mjs` 仍是 **317 项全过**。

**结论**：这一行按要求加上，作为未来 Config 增加 volatile 字段（或 DSH 恢复消费 `autoGenerate`）时的保险；在当前版本它是 no-op，文档与汇报都如实说明。

### 4. 那面板怎么读写这十个包的配置？

- **读**：`ctx.configEditor.configuration()` 给出每个 entry 的 `inherited` / `override`；`entry.fiber.runtime.Config` 是活的 schemastery schema；`entry.fiber.effectiveConfig` 是当前生效值。面板用 `plainConfig` 去掉 volatile 引用，得到与 `settings.describe` 同形状的 `{ schema, value, base, user, revision, secrets }`。
- **写**：`ctx.configEditor.edit(entry, change)`。它校验候选、原子写 profile patch、串行化并发，并让普通字段走 Loader 的重启生命周期。面板在外面包一层 revision 检查与错误归类。
- **volatile 命名空间**（面板自己的 `hiddenPanels` / `devMode`）：仍走 `ctx.settings.mutate/update/replace`，与 DSH 自动页共享 revision 与写入路径。
- **白名单**：只有 `lib/catalog.js` 的十一个 entry id 能被读写；其他命名空间一律 `agentSoftware/unknown-namespace`。

## Remote 传输

浏览器不能直接调用任意 Host 服务。面板分两半：

- Host：`agentSoftwarePanel` 服务，`bindTypertRemote(this, 'agentSoftwarePanel', { namespace: 'agentSoftware' })`，方法通过版本 1 的 SRC marker descriptor 声明（`lib/remote.js`，因为本包没有 TypeScript 构建步骤，写不了 `@Remote` 装饰器）。
- Client：`window.__ModuleLoader__` 工厂里用 `ctx.remote.$mount({ package, descriptors })` 注册同一命名空间，descriptor 使用 strict JSON codec。Host 端由 Gateway 的 source-mode 回退按方法源码解析参数名。

为什么不直接 `inject: ['remote.agentSoftware']`：命名空间是面板自己 `$mount` 出来的，注入会死等。`createCall` 用 `ctx.get('remote.agentSoftware')` 读取，避免 Cordis 的“未注入属性”拒绝。

风险：SRC 是 DSH 的 development fallback，不是生成的 strict descriptor；DSH 改 marker 格式时，面板会在第一次调用时报错而不是静默半可用。`lib/remote.js` 对 `version: 1` 与每个方法的存在性做启动断言。

## 安全模型

| 层 | 措施 |
| --- | --- |
| 命名空间 | 十一个 entry id 白名单；未知 ns / 未知路径 / 非 JSON 值拒绝 |
| Secret | Host 用与 DSH 同构的 walker 剥离 `role('secret')`，只回 `{path, set}`；未触碰的 secret 不提交；客户端不把 secret 放进 draft |
| 开发者 | `devMode` 关闭时 Host 拒绝所有 `dev()`；危险操作额外要求确认词 `CONFIRM` |
| 审计 | 每次动作（含被拒绝）写 `panel/audit.jsonl` 与内存环；不记录配置值/导入正文 |
| 破坏性写 | 导入与重置前先 `store.backup()` 到 `$DSH_HOME/backups/agent-software-panel/`；导入走 preview → apply 两段，preview 10 分钟过期、单次使用 |
| 日志 | 只读最新 `startup-*.log` 的尾部 64 KiB，机械脱敏 `password/token/authorization/sk-/Bearer`；仅开发者页可见 |

## 边界（明确不做）

- 不做拖拽排序；页顺序固定。
- 不做配置历史/撤销栈；revision 冲突只提供覆盖/放弃。
- 不接管非 AgentSoftware 插件的设置页；`settings.describe` 的白名单之外一律不列。
- 不提供"非 volatile 字段也能实时生效"的假象：十个包的字段全部经 `configEditor` 写入，保存后插件重启，表单角标显示「插件 Config（保存后重启插件）」；只有面板自己的 volatile 字段走 DSH settings 实时路径。
- 不把面板设置页做成第二个 root，不 append 到 `document.body` 之外；样式由插件自带的 `<style>` 注入并在卸载时移除。

## 关键文件

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 服务 + SRC marker + apply |
| `lib/catalog.js` | 十一命名空间白名单与页面映射 |
| `lib/describe.js` | settings/configEditor 薄代理、revision、冲突、secret |
| `lib/schema.js` | schema JSON/活节点、字段分类、path op、脱敏 |
| `lib/snapshot.js` | 十个 `panel()` 聚合 |
| `lib/company.js` | 员工/电脑/笔记/动态聚合（`snapshot.company`） |
| `lib/actions.js` | 安全动作与健康检查 |
| `lib/dev.js` | 开发者操作、导入预览、重置、备份 |
| `lib/logtail.js` | 日志 tail 与脱敏 |
| `client.js` | 侧栏、主面板、七个页面、表单模型（浏览器实际执行的唯一文件） |
| `docs/PANEL-INFO.md` | 公司信息展示的字段来源、空态、性能与截图 |
| `scripts/dump-describe.js` | 冻结真实 schema fixture |
| `scripts/gen-labels.js` | 从各包 locale 生成字段标签 |
