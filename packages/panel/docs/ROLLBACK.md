# ROLLBACK.md — 回滚到迁移前

## 一分钟版

```sh
# 1. 回退十个包的十一行迁移（每个包删掉 apply() 第一行 configure）
git revert <migration-commit>          # 若迁移已提交
# 或手工删除这十个文件里的
#   ctx.inject?.(['settings'], child => { ... })

# 2. 卸载面板 bundle
dsh plugin --profile <name> remove agent-software-panel
# 并从 profile 的 dsh.profile.bundles 里移除 agent-software-panel（remove 会处理依赖，
# 若手改过 package.json 就一起删掉）

# 3. 重启该 profile
```

面板没有自己的持久数据；唯一会留下的文件都在数据目录与 DSH home 下：

| 路径 | 内容 | 处理 |
| --- | --- | --- |
| `<dataDir>/panel/audit.jsonl` | 面板动作审计 | 可删；删除后不影响任何插件 |
| `$DSH_HOME/backups/agent-software-panel/*.tar.gz` | 导入/重置前的数据备份 | 建议保留或手动清理 |
| profile 的 `cordis.patch.yml` 里的 `agent-software-panel` 行 | 面板配置（`hiddenPanels`/`devMode`） | 卸载后成为孤儿行；确认无 `id: agent-software-panel` 残留即可（`remove` 通常不会自动删 patch 覆盖，需手工删） |

## 迁移行回退的注意点

- 十行都是纯新增，删除后即恢复原行为；没有其他逻辑依赖它。
- 面板自己的 `index.js` 不在这十行里；卸载面板即可。
- 回退后 DSH 的自动设置页行为与迁移前**完全一致**：这十个包本来就没有自动设置页，DSH 这版也不渲染按 Config 生成的自动页（见 MIGRATION.md），所以视觉上不会有变化；面板页签和 DSH 设置里的「虚拟公司设置」section 一起消失，配置改回用 `cordis.patch.yml`。

## 配置值

迁移不改变任何默认值或用户覆盖值。回退十行不会改配置；卸载面板也不会。若在面板里改过配置，值已写入 profile 的 `cordis.patch.yml`，卸载后继续生效——这是 DSH 的正常配置语义，不是面板私有状态。

## 验证回滚

```sh
node --test packages/*/test/*.test.mjs test/integration/*.test.mjs   # 317
```

若只回退面板、保留十行：317 仍应通过（迁移行是可选注入）。
