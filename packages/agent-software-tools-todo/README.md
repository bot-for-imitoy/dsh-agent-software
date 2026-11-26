# agent-software-tools-todo

给模拟公司里的每个角色一份**按角色隔离**的待办：`todo_add`、`todo_list`、`todo_update`、`todo_delete`。

待办存在 `roles/<roleId>/todos.json`；带 `dueAt` 的待办会通过 `companyClock` 注册提醒，到点后写一条 `kind:'reminder'` 到该角色的收件箱 `roles/<roleId>/inbox.jsonl`，并 best-effort 唤醒角色。身份只来自 `agentSoftwareRoles.resolveCaller(agent)`，绝不拿会话 id 猜角色。数据只通过 `agentSoftwareStore` 读写，不写死任何绝对路径。

## 工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `todo_add` | `{ title, body?, dueAt?, remindMinutes?, tags? }` | 新增待办。`dueAt` 是 ISO 8601；`remindMinutes` 为 0–10080 的整数，缺省取配置 `defaultRemindMinutes`。有 `dueAt` 时按 `reminder.at = dueAt - remindMinutes` 注册时钟提醒。返回 `{ ok:true, id, item }`。 |
| `todo_list` | `{ status?, dueBefore?, limit? }` | 列出待办。`status` 为 `open`（默认）/`done`/`all`；`dueBefore` 只保留该时间**之前或正好**到期的（无截止时间的会被过滤）；`limit` 1–200，默认 50。按 `dueAt` 升序、无 `dueAt` 的排最后、同 `dueAt` 按 `createdAt` 升序。返回 `{ ok:true, items, counts:{ open, done, overdue }, total }`。 |
| `todo_update` | `{ id, title?, body?, dueAt?, remindMinutes?, done?, tags? }` | 修改一条待办。改 `dueAt` / `remindMinutes` / `done` 时先取消旧定时器再按新值重排；`done:true` 取消提醒并令 `registered:false`；`dueAt:''`（或 `null`）清除截止时间。返回 `{ ok:true, item }`。 |
| `todo_delete` | `{ id }` | 删除待办并取消它的定时器。返回 `{ ok:true, deleted:true, id }`。 |

返回值统一 `{ ok, ... }`；失败时是 `{ ok:false, code, error }`。

补充约定：

- `title` 去首尾空白后不能为空，最长 500 字；`body` 最长 8000 字；`tags` 自动去空白、去重，最多 20 个、每个最长 50 字（非字符串项忽略）。
- `dueAt` 一律规范化为 `...000Z` 形式；`todo_add` 里非法 `dueAt`、`remindMinutes` 越界、`tags` 不是数组都返回 `E_BAD_ARGS`。
- `todo_update` 只改标题/说明/标签时不动提醒；改 `dueAt` 但没给 `remindMinutes` 时用配置里的默认提前量（因为 `remindMinutes` 不落盘，见「偏差」）。
- `counts` 统计的是该角色**全部**待办，不受 `status` / `dueBefore` / `limit` 影响；`overdue` 指未完成且 `dueAt < 当前时钟`（无时钟时用真实时间）。
- 提醒时间可能已经过去（例如 `dueAt` 很近、提前量很大）。`companyClock` 对过期定时器会在微任务里立即回调，所以提醒会立刻触发，而不是丢失。

## 数据

| 路径 | 内容 |
| --- | --- |
| `roles/<roleId>/todos.json` | `{ roleId, updatedAt, items: TodoItem[] }`。 |
| `roles/<roleId>/inbox.jsonl` | 提醒记录：`{ id, ts, kind:'reminder', from:'system', fromName:'待办提醒', to:roleId, message, todoId }`。 |

`TodoItem` 形状：

```json
{
  "id": "todo-<uuid>",
  "title": "交周报",
  "body": "附上本周进展",
  "tags": ["周报"],
  "done": false,
  "createdAt": "2026-03-02T09:00:00.000Z",
  "updatedAt": "2026-03-02T09:00:00.000Z",
  "dueAt": "2026-03-02T18:00:00.000Z",
  "reminder": {
    "at": "2026-03-02T17:45:00.000Z",
    "registered": true,
    "timerId": "timer-7",
    "firedAt": null
  }
}
```

- `reminder.code` 只在降级时出现：`E_NO_CLOCK`（没有 `companyClock`）或 `E_CLOCK`（`scheduleTimer` 抛错）。此时待办照样保存，整体仍 `ok:true`。
- 定时器是进程内的，Host 重启后不会自动重排；`todos.json` 里的 `reminder.at` / `firedAt` 保留，数据不丢，下次编辑该条待办会重新注册。
- 提醒回调是同步函数：重新读 `todos.json`、找到对应 item、写 `reminder.firedAt`、追加收件箱、调用 `roles.wake()`。回调里任何异常（包括 `wake` 同步抛错或返回 rejected Promise）都被捕获并记日志，不会冒泡到 clock。
- 坏 JSON 由 core 的 `readJson` 负责备份成 `<file>.corrupt-<ts>` 再抛错；本插件捕获后返回 `E_STORE`，不会崩溃。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `defaultRemindMinutes` | `15` | 新增待办时默认提前多少分钟提醒（0–10080）。 |
| `maxItems` | `500` | 每个角色最多保留多少条待办；达到上限后 `todo_add` 返回 `E_TODO_LIMIT`。 |
| `wakeMaxChars` | `500` | 提醒唤醒消息引用正文的字符上限；完整消息始终在收件箱里。 |

`cordis.patch.yml` 会插入一项 `agent-software-tools-todo`，默认值同上。配置值非法（不是数字、越界）时按默认值处理，不会让工具崩溃。

## 错误码

| code | 含义 |
| --- | --- |
| `E_NO_STORE` | `agentSoftwareStore` 缺失。 |
| `E_NO_ROLE` | `agentSoftwareRoles` 缺失，或 `resolveCaller()` 返回空/抛错。 |
| `E_BAD_ARGS` | 参数不合法（空 title/id、非法时间、`limit`/`remindMinutes` 越界、`tags` 不是数组等）。参数校验先于服务检查。 |
| `E_NO_TODO` | `todo_update` / `todo_delete` 找不到该 id。 |
| `E_TODO_LIMIT` | 该角色待办数已达到 `maxItems`。 |
| `E_STORE` | `todos.json` 读不出来（坏 JSON、IO 错误）或写不进去。 |
| `E_NO_CLOCK` | 仅出现在 `item.reminder.code`：没有时钟，提醒未注册，待办已保存。 |
| `E_CLOCK` | 仅出现在 `item.reminder.code`：`scheduleTimer` 抛错，提醒未注册，待办已保存。 |

## 降级路径

| 情况 | 行为 |
| --- | --- |
| `agentSoftwareStore` 缺失 | 四个工具都返回 `E_NO_STORE`。 |
| `agentSoftwareRoles` 缺失 | 四个工具都返回 `E_NO_ROLE`（不做无身份的读写）。 |
| `resolveCaller()` 返回空或抛错 | 返回 `E_NO_ROLE`；不会用会话 id 顶替。 |
| `companyClock` 缺失 | `todo_add` / `todo_update` 仍然成功保存，`reminder.registered=false`、`reminder.code='E_NO_CLOCK'`。 |
| `scheduleTimer()` 抛错 | 待办保存成功，`reminder.registered=false`、`reminder.code='E_CLOCK'`，只记日志。 |
| `roles.wake()` 缺失/抛错/返回 rejected Promise | 提醒仍已写入收件箱；异常被捕获并记日志。 |
| `todos.json` 坏 JSON | `store.readJson` 先备份再抛错；工具返回 `E_STORE`，不崩溃、不覆盖坏文件。 |
| `limit` / `remindMinutes` / `maxItems` 配置越界 | 工具参数越界返回 `E_BAD_ARGS`；配置值越界回落到默认值。 |

## 面板

本包**没有独立 UI**。DSH 设置页由 `Config` 自动生成表单（三个配置项），待办数据由模型通过 `todo_list` 读取；P1 不做逐角色待办 Web 面板（见 `docs/ARCH.md` 的 P3「面板打磨」）。

如果 future UI 需要只读快照，可以用 `lib/panel.js`：

```js
// 包内相对引用；package.json 的 exports 只暴露 "." 与 locale
import { panel } from './lib/panel.js'

const { counts, items, error } = panel({ store, roleId, clock })
```

- 返回 `{ counts:{ open, done, overdue }, items }`，`items` 是全部待办按 `todo_list` 同样的规则排序后的副本。
- 只读，不写文件；store 缺失时返回 `error:'E_NO_STORE'`，roleId 缺失时 `error:'E_BAD_ARGS'`，读取失败时 `error:'E_STORE'` 并带 `message`。
- 不新增 Cordis 服务，也不写死数据路径。future UI 若要从包外引用，需要先在 `package.json` 的 `exports` 里加一条子路径（本包按 talk 的结构只暴露根入口与 locale）。

## 可选服务 `agentSoftwareTodo`

`ctx.provide('agentSoftwareTodo', { plugin, tools, panel(roleId) })`：roles 插件解析角色工具集时探测它；`panel(roleId)` 复用 `lib/panel.js`，返回 `{ counts: { open, done, overdue }, items, error? }`（store 缺失时 `error:'E_NO_STORE'`，不抛错）。

## 测试

```sh
node --test packages/agent-software-tools-todo/test/*.test.mjs
```

共 33 项，只用内存版 store / roles / clock 桩，不启动 DSH、不联网、不碰真实文件系统。另有动态 import `lib/tools.js` 的 schema 冒烟测试：拿不到 `@deepseek-ai/dsh-tools` 时自动 `skip`。

## 与 SPEC / 参考实现的偏差

- **先 store 后 roles**：与 `tools-talk` 一致，先判 `E_NO_STORE` 再判 `E_NO_ROLE`；但参数校验仍然最先执行。
- **新增 `E_STORE`**：SPEC 没有为坏数据文件定义码，这里用 `E_STORE` 明确区分「服务缺失」和「文件坏了」，README 与 locale 都写了。
- **`dueBefore` 是闭区间**（`<=`），无截止时间的待办不会被 `dueBefore` 命中；SPEC 未细化。
- **`counts` 统计全部待办**，不是当前页/当前过滤结果；`total` 是过滤后、分页前的条数。
- **`todo_update` 改 `dueAt` 未给 `remindMinutes` 时用配置默认提前量**：SPEC 的 item 形状没有 `remindMinutes` 字段，无法还原旧值；如果想保留原提前量，请在调用时一起传 `remindMinutes`。
- **`done:true` 保留 `reminder.at`**（只把 `registered`/`timerId` 清空），这样 `done:false` 可以按原提醒时间重新注册。
- **Host 重启不自动重排定时器**：`companyClock` 的定时器只在内存里；`todos.json` 的 `reminder.at`、`firedAt` 仍保留，数据不丢。
- **`tags` 非字符串项被忽略**而不是整条调用失败；`title`/`body` 超长按上限截断（与 `tools-talk` 的 `cleanText` 风格一致）。
- **`lib/panel.js` 是可选的只读快照**，SPEC 只要求「面板说明」，这里额外提供一个纯函数，便于 future UI 复用排序/统计。
