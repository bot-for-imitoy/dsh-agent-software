# Architecture Review — DSH AgentSoftware plugin family

> **Follow-up (2026-12-05): Option B approved and implemented in R0/R3/R4; R1/R2/R6 deferred. See `ARCH-REFACTOR.md` for the protocol, guards and future increments.**
>
> **Phase 1 / read-only.** No plugin code, config, or running instance changed. This document is the only deliverable.
> Baseline: `dsh-agent-software` HEAD `b315886` (R1–R5 aligned), 23 packages, **1066 tests green**.
> Scope: the 23 `packages/*` plugins in this workspace. “Original” references are outside this review; here we judge the DSH port on its own boundaries.

---

## 0. Verdict (short)

**Not a bloated monolith at package level — the import graph is unusually clean. The bloat is concentrated in two files and two central registries.**

- **Fine as-is:** 21 of 23 packages have **zero** production imports from another family package. Tool packages are 1–2k LOC, single-purpose, service-mediated, independently testable.
- **Too fat:** `roles/lib/roles.js` (2,558 lines, 86 functions, 10 services) and `panel/client.js` (3,524 lines, 81 functions, 8 pages). These are the “shared giants” every round had to touch.
- **Too coupled:** two hardcoded inventories — `roles/lib/toolset.js` (12 providers / 43 tools) and `panel/lib/catalog.js` (17 namespaces). Adding a plugin requires editing both, which contradicts “every plugin standalone”.
- **Duplication:** `shipped.js` ×21, `process.js` ×4, `errors.js` ×10. Small per file, but 4 computer backends and 21 tools copy the same runtime seams.
- **Recommendation:** **targeted refactor, not a rewrite.** Split `roles.js` internally, replace the two hardcoded registries with self-registration, keep the panel client monolith (DSH requires a single self-contained `client.js`), and do **not** extract shared npm dependencies just to deduplicate 115-line helpers.
- **Effort:** **12–18 person-days**, 6 rounds, suite green after every round.

---

## 1. Architecture map

### 1.1 Package inventory (23)

| Group | Package | LOC (JS) | Role | Tests |
|---|---|---:|---|---:|
| Runtime | `agent-software-core` | 1,445 | store, atomic write, templates, journals, backup | 48 |
| Runtime | `agent-software-clock` | 2,028 | simulated calendar, shift events, timers, occupancy | 63 |
| Runtime | `agent-software-roles` | 4,981 | roles, sessions, membership, admission, tasks, recruitment, bootstrap | 108 |
| Meta | `agent-software-app` | 473 | composition self-check | 8 |
| Tools | `tools-talk` | 937 | talk / talk_group / list_roles | 29 |
| Tools | `tools-client` | 1,097 | customer channel + inbox/reply | 32 |
| Tools | `tools-todo` | 1,573 | todos + reminders | 34 |
| Tools | `tools-note` | 1,352 | Markdown notes | 49 |
| Tools | `tools-time` | 1,509 | time / rest / reminders | 70 |
| Tools | `tools-memory` | 1,505 | per-role memory + index | 22 |
| Tools | `tools-skill` | 1,472 | SKILL.md library | 17 |
| Tools | `tools-taskview` | 1,215 | company read-only task board | 22 |
| Tools | `tools-hr` | 1,526 | hire/fire/roster + admission | 27 |
| Tools | `tools-email` | 2,532 | local mailbox + SMTP/IMAP | 36 |
| Tools | `tools-mcp` | 1,497 | MCP allowlist + attach/call | 86 |
| Tools | `tools-pc` | 1,614 | `pc_*` command surface + policy | 43 |
| Computers | `computers` | 2,196 | backend registry + local + manager | 82 |
| Computers | `computer-docker` | 1,179 | Docker backend | 22 |
| Computers | `computer-podman` | 1,179 | Podman backend | 22 |
| Computers | `computer-qemu` | 1,721 | QEMU/libvirt/SSH backend | 28 |
| Computers | `computer-lxc` | 1,534 | LXC/LXD backend | 22 |
| UI | `panel` | 8,738 | unified panel Host + browser | 116 |
| UI | `session-ui` | 2,655 | employee activity tab | 60 |
| **Total** | **23** | **~46k** | | **1,066** |

> LOC excludes tests (`.mjs`) and `vendor/`; includes `lib`, `index.js`, `client.js`.

### 1.2 Real dependency graph

**Import-level (production): almost fully decoupled.**

- Only **two** cross-package imports exist:
  - `computer-qemu/lib/backend.js:31` → `computers/lib/remote.js`
  - `computer-lxc/lib/backend.js:37` → `computers/lib/remote.js`
- All other cross-package communication is runtime service lookup, not imports.
- 21/23 packages have **zero** production imports from siblings; their only external imports are DSH-shipped modules (`@deepseek-ai/dsh-tools`, `schemastery`, etc.).

**Runtime service graph (who calls whom):**

| Caller | Reaches |
|---|---|
| every package | `agentSoftwareStore` (56 `get` sites) |
| `roles` | `agentSoftwareStore`, `companyClock`, `agents`, `subagents`, `tools`, `computerManager`, `agentSoftwareHr`, `agentSoftwareMcp`, `agentSoftwareRoles` (10) |
| `panel` | `agentSoftwareStore`, `agentSoftwareRoles`, `agentSoftwareNote`, `agentSoftwareTodo`, `companyClock`, `computerManager`, `settings`, `configEditor` (8) |
| `session-ui` | `agentSoftwareStore`, `agentSoftwareRoles`, `agents`, `sessions`, `sessionController`, `sessionTitle` (6) |
| `tools-client` | `agents`, `sessions`, `agentSoftwareRoles`, `agentSoftwareStore`, `agentSoftwareEmail` (5) |
| `tools-pc` | `agentSoftwareRoles`, `agentSoftwareStore`, `computerManager`, `tools` (4) |
| `tools-email` | `agentSoftwareRoles`, `agentSoftwareStore`, `companyClock`, `tools` (4) |
| `tools-hr` / `tools-mcp` / `tools-memory` / `tools-note` / `tools-skill` | `agentSoftwareStore`, `agentSoftwareRoles`, `tools` (+ optional provider) |
| `tools-talk` / `tools-todo` / `tools-taskview` | `agentSoftwareStore`, `agentSoftwareRoles`, `companyClock`, `tools` |
| `computers` | `agentSoftwareStore`, `computerManager`, optional `agentSoftwareRoles` |
| `computer-*` | `computerManager` only |

**Shared data roots (company-global):**
`roles/`, `client/`, `mail/`, `computers.json`, `company.json`, `clock.json`, `membership/log.jsonl`, `company-root.json`, `groups.json`, `events/`, `journals/`, `notes/`, `todos.json`, `skills/`. All are relative to the core `dataDir`; no per-package private root except `roles/<id>/…`.

### 1.3 The “shared giants” R2–R4 touched

| File | Size | Why every round touched it |
|---|---:|---|
| `roles/lib/roles.js` | 2,558 lines / 86 functions | service assembly + membership + admission + sessions + tasks + recruitment + episode + panel + bootstrap |
| `panel/client.js` | 3,524 lines / 81 functions | single browser file: 8 pages + form model + UI primitives + remote calls |
| `panel/index.js` | 270 lines / 15 remote methods | Host façade over snapshot/settings/client/roles/dev |
| `panel/lib/catalog.js` | 17 hardcoded namespaces | settings whitelist + snapshot rows |
| `roles/lib/toolset.js` | 10 hardcoded providers / 40+ tools | role tool visibility |
| `panel/lib/labels.js` | 846 generated lines | config labels from 17 package locales |

---

## 2. Bloat assessment

### 2.1 What is genuinely too fat

**A. `roles.js` is a god object (high).**
- 2,558 lines, 86 functions, 10 services, 15 config fields.
- Mixes: role registry/state, persistent sessions, wake/assign, membership/admission, bootstrap/company root, recruitment requests/approval/fallback, tasks, episode, daily wrap, panel snapshot, delivery, tool restriction.
- Evidence: `roles.js:85-335` membership/admission; `:357-757` paths/stamp/session/wake; `:878-1121` hire/wake; `:1155-1300` recruitment; `:1302-1470` tasks/episode; `:1511-1860` roster/bootstrap; `:2021-2418` reply/assign/suspend/panel.
- Consequence: every feature round edits the same file; merge conflicts; unit tests are package-wide and hard to target.

**B. `panel/client.js` is a monolith, but constrained (medium).**
- 3,524 lines, 81 functions, 8 pages (`OverviewPage`, `ClockPage`, `RolesPage`, `CustomerWindow`, `ComputersPage`, `ToolsPage`, `SettingsPage`, `DevPage`), form model, UI primitives, remote calls.
- The file header says: “Loaded by DSH's client module loader … single self-contained file: no relative imports, no build step.” `package.json` exposes only `./client.js`.
- Consequence: cannot split into relative modules without adding a build step or multiple client plugins. **Do not “fix” this by adding a bundler for its own sake.** Reduce it by moving logic to Host and keeping page components in one file if necessary.

**C. Two hardcoded inventories (high architectural coupling).**
- `roles/lib/toolset.js:33-82` lists every provider service and every tool name (`agentSoftwareTalk`, `agentSoftwareTodo`, …). Adding a tool package requires editing roles.
- `panel/lib/catalog.js:27-107` lists every entry id/service/page. Adding a plugin requires editing panel.
- Both violate “every plugin standalone” more than file size does.

**D. Duplicated runtime seams (low–medium).**
- `shipped.js` ×21 (3 identical copies, 18 near-identical; ~115 lines each).
- `process.js` ×4 (Docker/Podman/QEMU/LXC; ~180 lines each).
- `errors.js` ×10.
- `computer-qemu`/`lxc` already share `computers/lib/remote.js`; the other three copies are maintenance risk but not correctness risk.

**E. `session-ui` reads DSH internals (medium, intentional).**
- `session-ui/lib/sessionlog.js:2-21` reads `session.v4.jsonl.zstd` directly; `activity.js` merges session log + company store. It is a UI adapter, but couples to DSH session-log format. This is unavoidable for “employee activity” and should be isolated behind `lib/sessionlog.js` (already is); no package-import coupling.

**F. Locale/config surface (low).**
- 23 packages, 184 KB locale JSON; `panel/lib/labels.js` generated from 17 package locales.
- Panel labels are build-time generated; no runtime import. Adding a package requires `gen-labels.js` + fixture regeneration. Acceptable, but should be automated in a guard test.

### 2.2 What is fine as-is

- **Tool packages:** 0.9–2.5k LOC, one service, one tool set, optional dependencies; no sibling imports. This is the right granularity.
- **Core/clock/computers:** clean contracts; `computers` as a registry is appropriate; four backends are genuinely different.
- **Panel Host:** already split into 16 `lib/*` files; only `client.js` is monolithic.
- **`shipped.js` duplication:** extracting a shared package would add an install-time dependency to every plugin for ~115 lines. **Do not** deduplicate for its own sake; if a real bug appears, fix all copies or extract a `computer-runtime` package for backends only.
- **Package count:** 23 for a virtual company + 12 tools + 4 computer backends + 2 UIs is reasonable. “Too many packages” is not the problem; two files are.

### 2.3 Coupling metrics (evidence)

| Metric | Value |
|---|---|
| Production cross-package imports | **2** (QEMU/LXC → `computers/lib/remote.js`) |
| Packages with zero sibling imports | **21 / 23** |
| `agentSoftwareStore` `get` sites | **56** |
| `agentSoftwareRoles` `get` sites | **37** |
| `companyClock` `get` sites | **22** |
| Largest file | `panel/client.js` 3,524 lines |
| Second largest | `roles/lib/roles.js` 2,558 lines |
| Functions in largest file | 81 (panel client), 86 (roles) |
| Hardcoded tool providers | 12 providers / 43 tools (`toolset.js:33-82`) |
| Hardcoded panel namespaces | 17 (`catalog.js:27-107`) |
| Duplicated `shipped.js` | 21 copies |
| Tests | 1,066 green |

---

## 3. Refactor proposal — “every plugin standalone”

### 3.1 Target boundaries

Keep **23 packages**. Do not add a generic framework package. Add only optional **registration interfaces** so plugins can describe themselves without a central editor.

**Tiny shared core (unchanged):**
- `agent-software-core`: store, atomic write, templates, errors, journal.
- `agent-software-clock`: time source.
- `agent-software-computers`: backend registry + local.

**Roles becomes a thin assembly + internal modules (no new package):**
```
roles/lib/
  roles.js          # service assembly, lifecycle, get/list/wake/suspend/resume/retire (target <800 lines)
  membership.js     # membership, roster, admission, membershipLog, bootstrapSessions (target ~450)
  sessions.js       # startSession, resolveParent, delivery, company root (target ~300)
  tasks.js          # already exists; assign/complete/tasks/episode (target ~350)
  recruitment.js    # already exists; request/approve/reject/fallback (target ~250)
  panel.js          # panel snapshot (target ~200)
  toolset.js        # provider registry consumer only (target ~150)
  tools/            # model-facing tool declarations (already tools.js; split per domain if desired)
```
- `roles.js` re-exports the same service methods; public service name/contract unchanged.
- No behavior change; tests move by import path, not by API.

**Self-registration interfaces (the important part):**
1. **Tool provider registry**
   - Add optional `agentSoftwareRoles.registerToolProvider({service, plugin, tools, always})` / `unregister`.
   - Each tool package calls it in `apply()` (optional `ctx.get('agentSoftwareRoles')`).
   - `toolset.js` keeps a small built-in fallback list for load-order/backward compatibility, but the registry is authoritative.
   - Result: adding a tool package no longer edits `roles`.
2. **Panel descriptor registry**
   - Add optional `agentSoftwarePanelRegistry` service (provided by `agent-software-app` or `core`) with `register({entryId, service, page, method, takesRole, labels})`.
   - Each family package registers its descriptor; `panel/lib/catalog.js` reads registry, with the current 17 rows as fallback.
   - Result: adding a package no longer edits panel; settings/snapshot rows appear automatically.
3. **Computer backend registry** already exists; keep. QEMU/LXC shared `remote.js` is acceptable; if deduplicating, extract `computer-runtime` for `process/errors/shipped` only, not for behavior.

**Panel client:** keep one self-contained `client.js` unless DSH adds a client bundler. Reduce it by:
- Moving pure form/schema logic to Host where possible (already partly in `lib/schema.js`).
- Keeping page components but extracting pure helpers within the same file (no relative imports).
- Do **not** count “3.5k lines in one browser file” as a reason to add a build step; it is a platform constraint.

**Session UI:** keep `lib/sessionlog.js` as the only DSH-session-format adapter; no other package should read session logs. Document it as a bounded anti-corruption layer.

### 3.2 What moves where (minimal, behavior-preserving)

| Current | Target | Notes |
|---|---|---|
| `roles.js` membership/roster/admission/bootstrap | `roles/lib/membership.js` + `sessions.js` | Public methods unchanged |
| `roles.js` recruitment orchestration | `roles/lib/recruitment.js` (extend existing) | Keep `E_HIRING_DISABLED` |
| `roles.js` task/episode | `roles/lib/tasks.js`/`episode.js` | Already partly extracted |
| `roles.js` panel snapshot | `roles/lib/panel.js` | Keep `panel()` shape |
| `roles/lib/toolset.js` hardcoded list | `registerToolProvider` + fallback | Add guard test: registry == fallback |
| `panel/lib/catalog.js` hardcoded 17 | `agentSoftwarePanelRegistry` + fallback | Add guard test: all installed family services appear |
| `panel/lib/labels.js` | generated from locales | Keep; add generation check |
| `computer-*/lib/process.js`/`errors.js` | optional `computer-runtime` | **Only if** duplication causes bugs; otherwise leave |

### 3.3 Migration order (suite green after every round)

| Round | Scope | Effort | Gate |
|---|---|---:|---|
| **R0** | Add architecture guard tests: allowed cross-package imports (only QEMU/LXC→computers), file-size budgets, registry parity, catalog coverage | 0.5–1d | 1066 green |
| **R1** | Extract `roles/lib/membership.js` + `sessions.js`; `roles.js` becomes assembly | 2–3d | 1066 green; public service unchanged |
| **R2** | Extract `roles/lib/tasks.js`/`panel.js`; recruitment orchestration cleanup | 2–3d | 1066 green |
| **R3** | Tool provider registry; tool packages self-register; toolset fallback + parity test | 2–3d | 1066 green; provider list identical |
| **R4** | Panel descriptor registry; packages self-register; catalog fallback + parity test | 2–3d | 1066 green; panel rows identical |
| **R5** | Panel host cleanup (thin `index.js`), label generation guard, docs | 1–2d | 1066 green |
| **R6** | Optional `computer-runtime` extraction **only if** duplication caused a bug; otherwise skip | 0–3d | 1066 green |
| **Total** | | **12–18d** | |

**Do not** do a big-bang rewrite. Each round preserves service names, data files, remote methods, and panel entry id.

### 3.4 Risks

| Risk | Mitigation |
|---|---|
| **DSH client single-file constraint** | Do not split `panel/client.js` into relative imports; verify loader before any split; keep page components in one file. |
| **Service load order** | Provider/panel registries are optional and idempotent; keep static fallback; add parity tests. |
| **Multi-instance isolation** | Registries must be per-Cordis-context services, not module globals; `company-root.json`/`membership` per `dataDir`; `instances.json` remains operational, not a service singleton. |
| **Existing companies** | No package renames; membership/company-root migration idempotent; preserve `agentSoftwareRoles` methods and data paths. |
| **R1–R5 features** | Characterization tests for admission, customer window, dev editor, bootstrap, CFO disable; no behavior changes in refactor rounds. |
| **Panel entry points** | Keep `agent-software-panel` id, `agentSoftware` remote namespace, 8 page ids, `hiddenPanels`; no URL changes. |
| **Over-refactor** | Do not extract `shipped.js`/small helpers; do not add packages for file-size alone; if a proposed split has no independent test surface, don’t do it. |
| **Test regression** | 1066 green after each round; run per-package + integration; architecture guard tests prevent re-coupling. |

### 3.5 Non-goals

- No new package for “framework” or “shared runtime” unless a real bug demands it.
- No client build step.
- No change to `agentSoftwareStore`/`companyClock`/`computerManager` contracts.
- No change to the 5 aligned requirements or panel UX in refactor rounds.

---

## 4. Recommendation

**Proceed with the targeted refactor.** The package family is *not* bloated overall; the problems are real but localized:

1. **Split `roles.js`** into membership/sessions/tasks/recruitment/panel modules (public service unchanged).
2. **Replace hardcoded tool/panel inventories** with optional self-registration + fallback.
3. **Keep the panel client monolith** (platform constraint) and keep `shipped.js` duplication (dependency avoidance).
4. **Guard the boundaries with tests** so future rounds cannot silently re-couple.

If the boss prefers **no refactor**, the honest alternative is to accept the two god objects and the two hardcoded registries, and document them as known architecture debt. The 2-import graph means the system already satisfies “plugin standalone” better than most plugin families; the refactor is about **maintainability of the two shared giants**, not about a broken package boundary.

---

## 5. Evidence index

| Claim | Evidence |
|---|---|
| 23 packages / ~46k LOC | `packages/*`, LOC table above |
| Only 2 production cross-package imports | `computer-qemu/lib/backend.js:31`, `computer-lxc/lib/backend.js:37` |
| Service fan-in | `grep ctx.get` counts: store 56, roles 37, clock 22 |
| Roles god object | `roles/lib/roles.js:1-2558`; functions at `:85-2418` |
| Panel client monolith + platform constraint | `panel/client.js:1-30` header; 3,524 lines; 8 page functions |
| Hardcoded tool providers | `roles/lib/toolset.js:33-82` |
| Hardcoded panel namespaces | `panel/lib/catalog.js:27-107` |
| Duplicated `shipped.js` | 21 copies; 3 identical hashes |
| Duplicated `process.js` | 4 copies (`computer-{docker,podman,qemu,lxc}`) |
| Config surface | 15 roles, 32 QEMU/LXC, 24 email |
| Locale surface | 184 KB across 23 packages; panel labels 846 generated lines |
| Test baseline | 1,066 pass (`node --test packages/*/test/*.test.mjs test/integration/*.test.mjs`) |
| DSH client single-file rule | `panel/client.js:1-8`; `panel/package.json` exports `./client.js` only |

---

> Read-only review; no source/config/runtime changes. Plan is for boss review before any refactor round.
