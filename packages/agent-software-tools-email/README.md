# agent-software-tools-email

模拟公司的「公司邮箱」：角色收发邮件，本地优先，SMTP/IMAP 可选。

邮件**先落盘再联网**：每封邮件都会写入 `mail/outbox.jsonl` 和每个内部收件人自己的 `mail/inbox/*.jsonl`，同时给收件角色写一份 `roles/<roleId>/inbox.jsonl` 并尽量唤醒它。没有配置 SMTP 时，外部邮件只保存在本地 outbox，并在结果里明确写 `remote.code = "E_NO_SMTP"` + `notice`，不会假装发送成功。

**凭据隔离**：本包只读自己的 `smtpUser` + `smtpPasswordEnv` / `imapUser` + `imapPasswordEnv`，不会读取、复用 DSH 邮件插件的配置或凭据。

## 工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `send_email` | `{ to, cc?, subject, body }` | `to`/`cc` 可写角色 id、角色名或完整邮箱，逗号分隔多个。先本地投递，再按配置尝试 SMTP 外发。 |
| `list_email` | `{ box?, unreadOnly?, limit?, since? }` | `box` = `inbox`（默认）/`outbox`；inbox 返回未读数、摘要、已读标记。 |
| `read_email` | `{ id, box? }` | 读全文；读 inbox 会写 `mail/read.json` 标记已读。 |
| `fetch_email` | `{ limit? }` | 配置了 IMAP 时拉取未读并导入当前角色邮箱；未配置时返回 `mode:"local"` + 明确提示（不是错误）。 |

`send_email` 返回：

```js
{
  ok, id, at, from, to, cc, subject, status,      // status: sent | local-only | local
  local: { delivered: [{ address, roleId, woken }], skipped: [] },
  remote: { mode: 'local'|'smtp', attempted, sent, skipped?, code?, error?, accepted? },
  notice?, warning?
}
```

## 地址与收件人

- 角色默认地址：`<roleId>@<companyDomain>`（默认域名 `agent-software.local`）。角色 profile 里若手写了合法 `email`，优先用它。
- `to` 的 token 依次按「完整地址 → 角色 id → 角色名 → 中文岗位名」解析；公司域名下但找不到角色的地址返回 `E_UNKNOWN_RECIPIENT`，不会静默建一个没人看的邮箱。
- 外部地址受 `allowExternal` 控制；地址里的 `/`、`\`、`..`、换行、引号等一律拒绝（`E_BAD_ADDRESS`）。
- 邮箱目录 key 由 `keyForAddress()` 生成：小写 + 安全字符 + 8 位 hash，永远不会把用户输入直接拼进路径。

## 数据

| 路径 | 内容 |
| --- | --- |
| `mail/outbox.jsonl` | 每封发出邮件一行，含 `from/to/cc/subject/body/messageId/status/remote`。 |
| `mail/inbox/<mailbox-key>.jsonl` | 每个地址的收件箱，一行一封，含 `id/at/from/to/subject/body/messageId/read`。 |
| `mail/read.json` | 已读标记：`{ updatedAt, read: { <key>: [id...] } }`，每个邮箱最多 2000 个 id。 |
| `mail/inbound.jsonl` | IMAP 导入审计：`{ id, at, address, roleId, remoteKey, uid, mailbox, from, subject }`，`remoteKey` 用于 UID 去重。 |
| `roles/<roleId>/inbox.jsonl` | 内部收件人的角色收件箱副本（kind=`email`，由本包追加）。 |

## SMTP（可选）

配置 `smtpHost` 后启用。Node 内置 `net`/`tls` 实现，无第三方依赖：问候 → `EHLO` → 可选 `STARTTLS` → `AUTH PLAIN`/`AUTH LOGIN` → `MAIL FROM` → 每个 `RCPT TO` → `DATA`（正文 base64、点号转义）→ `QUIT`。超时由 `smtpTimeoutMs` 控制。

- 默认只把**外部**收件人交给 SMTP；`smtpRelayInternal: true` 才把内部收件人也外发。
- `smtpFrom` 留空时用发件角色的公司地址；外发时可用它设置信封/From 地址。
- 密码只从 `process.env[<smtpPasswordEnv>]` 读；变量为空返回 `E_NO_SMTP_PASSWORD`。
- SMTP 失败不会丢邮件：本地 outbox/内部收件箱已写，结果 `ok:true` + `warning` + `remote.code`。

## IMAP（可选）

配置 `imapHost` 后，`fetch_email` 用最小 IMAP4rev1 子集同步：`LOGIN` → `SELECT <imapMailbox>` → `UID SEARCH UNSEEN` → `UID FETCH BODY.PEEK[]` → 可选 `UID STORE +FLAGS (\Seen)` → `LOGOUT`。支持 literal、base64/quoted-printable、multipart/alternative、RFC 2047 编码主题，不支持附件/IDLE/多文件夹。

- 导入到**调用角色**的公司邮箱；同一 `mailbox:uid` 只导入一次（查 `mail/inbound.jsonl`）。
- 未配置 IMAP：`{ ok:true, mode:"local", fetched:0, notice }`。
- 配置了但连接/认证失败：返回 `E_IMAP_CONNECT` / `E_IMAP` / `E_NO_IMAP_PASSWORD` 等，提示本地邮箱仍可用。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `companyDomain` | `agent-software.local` | 内部邮箱域名（必须是带点的合法域名）。 |
| `allowExternal` | `true` | 是否允许外发。 |
| `wakeRecipients` | `true` | 内部收件人是否同时写角色 inbox 并唤醒。 |
| `maxBodyChars` | `20000` | 正文上限，超出 `E_TOO_LARGE`。 |
| `maxRecipients` | `20` | to + cc 总数上限，超出 `E_RECIPIENT_LIMIT`。 |
| `smtpHost` / `smtpPort` / `smtpSecure` / `smtpStartTls` | `''` / `587` / `false` / `true` | SMTP 连接；`smtpHost` 为空即本地模式。 |
| `smtpUser` / `smtpPasswordEnv` / `smtpFrom` / `smtpTimeoutMs` | `''` / `AGENT_SOFTWARE_SMTP_PASSWORD` / `''` / `15000` | 认证与信封；密码只在环境变量里。 |
| `smtpRelayInternal` | `false` | 内部收件人是否也走 SMTP。 |
| `imapHost` / `imapPort` / `imapSecure` / `imapUser` / `imapPasswordEnv` | `''` / `993` / `true` / `''` / `AGENT_SOFTWARE_IMAP_PASSWORD` | IMAP 连接与认证。 |
| `imapMailbox` / `imapTimeoutMs` / `imapMaxMessages` / `imapMarkSeen` | `INBOX` / `15000` / `20` / `true` | 同步范围与已读回写。 |
| `wakeMaxChars` | `800` | 唤醒消息里引用正文的长度上限。 |

## 可选服务 `agentSoftwareEmail`

`agent-software-tools-client` 的 `notifyEmail` 会探测 `ctx.get('agentSoftwareEmail') ?? ctx.get('agentSoftwareMail')` 并调用 `.send({ to, subject, body, requestId, roleId })`。本包提供：

```js
agentSoftwareEmail.send({ to, cc?, subject, body })  // 系统发件人（smtpFrom 或 noreply@<domain>），失败抛带 code 的 Error
agentSoftwareEmail.status()                          // mode/smtp/imap 配置快照（不联网）
agentSoftwareEmail.panel()                           // status + outbox/box/inbound 计数 + 最近 10 封
```

`send` 只会因为「什么都没落盘」（如 store 不可用、参数非法、收件人全无效）抛错；SMTP 失败仍返回 `ok:true`，由 client 记录 `email.sent:false`。

## 降级

| 情况 | 行为 |
| --- | --- |
| store 缺失 | `E_NO_STORE`（服务 `send` 抛错）。 |
| roles 缺失 | 工具返回 `E_NO_ROLE`；服务 `send` 仍可发外部地址。 |
| 主会话调用工具 | `E_NO_ROLE`：邮箱按角色隔离。 |
| 角色已离职 | `E_ROLE_RETIRED`。 |
| 未配置 SMTP 且收件人全为内部 | 正常本地投递，`status:"local"`，`notice` 说明本地模式。 |
| 未配置 SMTP 且有外部收件人 | `status:"local-only"`，`remote.code:"E_NO_SMTP"`，明确提示未真正发出。 |
| SMTP 失败 | 本地副本保留，`ok:true` + `warning` + `remote.code`。 |
| 未配置 IMAP | `fetch_email` 返回本地模式提示，不报错。 |
| IMAP 失败 | 返回错误码 + 本地邮箱不受影响提示。 |
| outbox 写失败 | 返回 `E_STORE`，`warning` 提示内部收件箱可能已收到。 |

## 测试

```sh
node --test packages/agent-software-tools-email/test/*.test.mjs
```

用真实临时目录 store、roles 桩和脚本化 SMTP/IMAP wire，不建 socket、不联网、不发真实邮件。覆盖内部/外部投递、SMTP 成功与失败、未配置降级、参数与地址校验、权限/离职、收件箱排序与已读、IMAP 导入去重与失败、服务 `send/status/panel`、SMTP 协议（EHLO/AUTH PLAIN/RCPT 拒绝/点号转义）、MIME 解码和路径安全。
