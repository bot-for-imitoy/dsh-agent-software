# Employee activity in the session UI

## What it does

One tab inside the DSH session interface (the conversation view ring that
hosts Chat and Trajectory), showing **everything the mapped employee did** as
message bubbles:

| Bubble type | Color band | Icon + label | Content |
| --- | --- | --- | --- |
| 对话 Dialogue | blue | speech-bubble icon + `对话` | What was said to the employee (inbox/client messages) and by the employee (session narration, `talk`/`assign_task`/… calls with their recipient and message) |
| 思考 Thinking | amber | lightbulb icon + `思考` | The employee's reasoning blocks in its session, `remember` calls, and `memory.jsonl` entries |
| 工具调用 Tool calls | green | wrench icon + `工具调用` | Every other tool call with its arguments and folded result, plus `tasks.json` task lifecycle when no call covers it |

Every bubble carries an **icon and a text label** in addition to its color, so
the types are distinguishable without color perception.

## Employee ↔ session mapping

A DSH session shows this page when it maps to an employee:

1. the role whose `state.json` recorded this `sessionId` (authoritative), or
2. the session title equals the employee name (role id) or display name.

With `titleSync: true` (default) the plugin pins each employee session's title
to the employee name (role id) through DSH's `sessionTitle` service, so the
session name *is* the employee name (`CEO`, `CFO`, `COO`, `HR`,
`business_analyst`, `frontend_dev_1`, `qa_engineer`). The pin is a `user`
title, which stops the automatic titler from renaming the session again.

## Data sources (nothing new is written)

The page reads records that already exist:

- DSH session log: `session.v4.jsonl.zstd` under `$DSH_HOME/sessions/…` (the
  source of truth for reasoning, tool calls and narration);
- virtual company store (via `agentSoftwareStore`): `roles/<id>/inbox.jsonl`,
  `roles/<id>/memory.jsonl`, `roles/<id>/tasks.json`, `client/inbox.jsonl`,
  `client/replies.jsonl`.

Cross-source duplicates are collapsed to one bubble per act: the store record
wins for delivered messages (it knows the sender), the session call wins for
actions (it knows the arguments and result), and a `tasks.json` record folds
into its matching `assign_task`/`complete_task` call.

## Usage

Open an employee session (e.g. the session named `CEO`) and choose the
**员工动态 / Employee activity** tab next to Chat. The toolbar toggles show or
hide each category; **加载更早 / Load older** pages further back (cursor
paging, so a live stream never shifts already-loaded pages).

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `pageSize` | `50` | Events per page (10–200; out-of-range falls back to 50) |
| `titleSync` | `true` | Allow pinning employee session titles to employee names |
| `maxBodyChars` | `2000` | Body truncation per bubble (200–20000); the original length is always shown |

## Limitations

- Live updates are pull-based: press 刷新 / Refresh for events recorded after
  the page opened; the stream does not stream.
- Outgoing `talk`/`assign_task` messages appear as their tool-call bubble on
  the sender's page (with recipient + message); the delivered copy appears on
  the recipient's page from `inbox.jsonl`.
- `wakes.jsonl`, `journals/`, `notes/` and clock `events/` are deliberately not
  shown: wake records carry no body (the inbox record does), journals and
  notes are already represented by the acts that wrote them, and clock events
  are company-level, not one employee's acts.
- Without the family services (`agentSoftwareRoles` / `agentSoftwareStore`)
  the page still shows session-derived events and reports the missing source
  in the source row.
