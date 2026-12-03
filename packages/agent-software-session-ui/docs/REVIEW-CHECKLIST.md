# REVIEW-CHECKLIST — 人工视觉验收清单（给老板）

Status: **needs human review** (this session had no browser bridge, so the
screenshots below are the *expected* behavior verified by unit tests and
server-side probes; please confirm each point visually).

Surface: **http://127.0.0.1:3912** (the virtual-company GUI; employee sessions
live in its home). Same page also appears in the 3080 harness GUI.

## A. Session naming (requirement 1)

- [ ] **A1** In the 3912 session list, open each employee session once (or open
  the 员工动态 tab once): its name becomes exactly `CEO`, `CFO`, `COO`, `HR`,
  `business_analyst`, `frontend_dev_1`, `qa_engineer` — and stays that way
  (the auto-titler must not overwrite it later).
- [ ] **A2** The page header shows `员工: <name>（<role id>）`, the session
  title chip, and the mapping basis chip (`角色登记的会话 id` or `会话名`).

## B. The page inside the session interface (requirement 2)

- [ ] **B1** In an employee session, the view ring (top of the conversation
  area) shows a **员工动态 / Employee activity** tab beside **Chat**.
- [ ] **B2** The stream shows three bubble types with **different colors**:
  对话 (blue band), 思考 (amber band), 工具调用 (green band).
- [ ] **B3** **Every bubble has an icon + a text label** (`对话`/`思考`/
  `工具调用`) plus a kind chip (收件箱 / 发言 / 推理 / 记忆 / 调用 / 任务) —
  confirm the types are distinguishable with color vision off (e.g. grayscale
  screenshot) and by screen-reader label (switches and bubbles announce
  themselves).
- [ ] **B4** Dialogue bubbles show who→whom (`CFO → CEO`, `来自 human`,
  `发给 COO`); tool bubbles show the tool name chip (`talk`, `bash`,
  `complete_task`, …); thinking bubbles show reasoning and 记忆 entries.
- [ ] **B5** Expand 展开工具详情 on a tool bubble: arguments and result appear
  (result prefixed ✓/✗).
- [ ] **B6** Timestamps show real time; records carrying virtual time also show
  a `虚拟 2026-12-07 10:27` chip.
- [ ] **B7** A very long body truncates with `正文过长已截断（共 N 字符）`.

## C. Filters (requirement 3)

- [ ] **C1** The toolbar has three switches (对话 / 思考 / 工具调用) with live
  counts; each toggle hides/shows exactly that bubble type; the counts and the
  `共 N 条` line update accordingly.
- [ ] **C2** Switches are keyboard-operable and expose `开/关` state (not
  color-only).
- [ ] **C3** Turning all three off shows `当前过滤条件隐藏了全部事件。`

## D. Performance (requirement 4)

- [ ] **D1** The first page loads 50 events (config `pageSize`) almost
  instantly even for the biggest employee session (business_analyst, 80+ tool
  calls); **加载更早** appends the next older page each click; nothing re-fetches
  the whole stream.
- [ ] **D2** With a running/woken employee, click 刷新 — new events appear; the
  already-loaded pages do not jump or duplicate.

## E. Empty & degradation states

- [ ] **E1** Open a non-employee session (e.g. a human task session):
  `此会话没有映射到任何员工。` + the hint sentence — no crash, no spinner.
- [ ] **E2** Source row shows `会话记录: live|file` and `公司档案: ✓/—`; when a
  source is missing a warning chip explains it (e.g. `agentSoftwareStore 未加载`).

## F. Regression guard

- [ ] **F1** The 虚拟公司 panel at 3912 still works: sidebar entry opens, all
  seven pages (总览/时钟/角色/电脑/工具/设置/开发者) render, company snapshot
  loads, note expansion works.
- [ ] **F2** Chat and Trajectory tabs in the employee sessions still work
  (this page must not disturb the view ring).
- [ ] **F3** Light **and** dark theme: bubbles, chips, and buttons are readable
  in both (bubble tints are translucent; text uses theme tokens).

## G. Config knobs (optional)

- [ ] **G1** Set `titleSync: false` in the profile's `cordis.patch.yml` → the
  tab still works but session names stop being pinned.
- [ ] **G2** Set `pageSize: 20` → each 加载更早 click brings 20 events.
