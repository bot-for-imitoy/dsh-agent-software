# agent-software-session-ui — 会话界面「员工动态」页

One tab inside the **DSH session interface** (the conversation view ring beside
Chat / Trajectory) that shows everything one virtual-company employee did —
**conversations (dialogue), thinking, and tool calls** — as colored message
bubbles, plus the employee ↔ DSH-session name mapping.

- Every bubble type carries an **icon and a text label** in addition to its
  color (accessible without color perception).
- Each category has its own **show/hide toggle** (对话 / 思考 / 工具调用).
- Long event streams are **cursor-paged** (加载更早 / Load older); a live
  stream never shifts already-loaded pages.

## Employee ↔ session mapping (requirement)

Every employee maps to one DSH session and the **session name is the employee
name** (`CEO`, `CFO`, `COO`, `HR`, `business_analyst`, `frontend_dev_1`,
`qa_engineer`). Resolution order:

1. the role whose `state.json` recorded this `sessionId`
   (written by agent-software-roles at hire — authoritative);
2. the session title equals the employee name (role id) or display name.

With `titleSync: true` (default) the plugin pins each employee session's title
to the employee name through DSH's `sessionTitle` service (a pinned `user`
title beats the automatic titler). The sync runs when the activity tab opens
and can be observed in `mapping.syncTitles` results.

## Data sources — existing records only

No new store is written. The page merges:

| Category | Session log (`$DSH_HOME/sessions/…/session.v4.jsonl.zstd`) | Virtual company store (via `agentSoftwareStore`) |
| --- | --- | --- |
| 💬 对话 Dialogue | `user/message` text, assistant `text` blocks, `talk`/`assign_task`/… calls (with recipient + message) | `roles/<id>/inbox.jsonl`, `client/inbox.jsonl`, `client/replies.jsonl` |
| 💭 思考 Thinking | assistant `reasoning` blocks, `remember` calls | `roles/<id>/memory.jsonl` |
| 🔧 工具调用 Tool calls | every other tool call + folded `tool/result` | `roles/<id>/tasks.json` (fallback / enrichment) |

Cross-source duplicates collapse to one bubble per act: the store record wins
for delivered messages (it knows the sender), the session call wins for
actions (it knows arguments and result), and a `tasks.json` record folds into
its matching `assign_task`/`complete_task` bubble. `wakes.jsonl`, `journals/`,
`notes/` and clock `events/` are deliberately excluded (no body / already
represented / company-level).

## Layout

```
index.js           Host: agentSoftwareSessionUi service + Remote namespace
client.js          Browser: conversation.view tab + bubble UI (no build step)
lib/mapping.js     employee ↔ session mapping + title-sync plan (pure)
lib/activity.js    event aggregation, category mapping, dedup, paging (pure)
lib/sessionlog.js  session log discovery/parsing with identity cache
lib/config.js      Config schema (pageSize / titleSync / maxBodyChars)
lib/remote.js      Typert source-mode wire markers
```

## Install / test

```sh
node --test packages/agent-software-session-ui/test/*.test.mjs   # 37 tests
DSH_HOME=~/.dsh-as-home dsh plugin --profile web add \
  /home/bot-for-imitoy/workspace/dsh-agent-software/packages/agent-software-session-ui
```

Deployment, persistence across DSH upgrades and the re-apply runbook:
[`docs/DEPLOY-DSH.md`](docs/DEPLOY-DSH.md). Boss visual review checklist:
[`docs/REVIEW-CHECKLIST.md`](docs/REVIEW-CHECKLIST.md). Feature reference:
[`docs/DETAIL.md`](docs/DETAIL.md).

## Tests

37 unit tests cover the mapping rules, the three category mappings, the three
cross-source dedup rules, cursor paging stability, session-log parsing/caching,
Config normalization, the Typert marker parameter contract, Host Remote
methods against fake family services, and the client dictionaries/helpers
(loaded exactly as the browser loads them).
