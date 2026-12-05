# ARCH-REFACTOR — Option B registration protocol and guards

> Status: **Option B implemented** (R0 + R3 + R4 + R5 docs).
> Deferred by decision: **R1/R2** (`roles.js` god-object split) and **R6** (computer runtime extraction).
> Baseline: 23 packages, **1084 tests green** at `97000a8` (R4), plus R5 doc commit.
> No package was renamed; no service key, data path, remote namespace, or panel entry id changed.

---

## 1. What Option B is

Option B keeps the 23-package layout and removes the two central edit points without a big-bang split:

1. **Tool providers self-register** — a tool package declares its service/tool names; `roles` no longer needs an edit to see it.
2. **Panel entries self-register** — a family package declares its panel row; `panel/lib/catalog.js` no longer needs an edit to show it.
3. **The shipped arrays remain the seed and the fallback** — packages that have not been updated, or that load before the service exists, keep working exactly as before.
4. **Guard tests** lock the boundaries and reconcile the seed against every package descriptor.

This is deliberately **not** a new framework package and **not** a client build step.

---

## 2. Registration protocol

### 2.1 Tool providers (`agent-software-roles`)

Each tool package exports:

```js
export const TOOL_PROVIDER = Object.freeze({
  service: 'agentSoftwareTalk',
  plugin: 'agent-software-tools-talk',
  tools: ['talk', 'talk_group', 'list_roles'],
  // optional: always: true
})
```

In `apply()` it calls a small local `registerToolProvider(ctx)` helper:

```js
const bind = target => {
  const roles = target?.get?.('agentSoftwareRoles')
  if (typeof roles?.registerToolProvider === 'function') roles.registerToolProvider(TOOL_PROVIDER)
}
bind(ctx)
if (ctx.get?.('agentSoftwareRoles') === undefined) ctx.inject?.(['agentSoftwareRoles'], bind)
```

Roles service:

| API | Behaviour |
|---|---|
| `registerToolProvider(provider)` | Per-context; validates `service/plugin/tools`; idempotent by `plugin`; identical descriptor → `{added:false, changed:false}`; a changed descriptor replaces it and returns `{changed:true}`. |
| `listToolProviders()` | Effective list = seed `TOOL_PROVIDERS` + registrations. |
| seed | `roles/lib/toolset.js:TOOL_PROVIDERS` (12 providers / 43 tools) remains the fallback. |

Consumption: `resolveRoleTools()` / `allowedToolNames()` / `applyRoleToolRestriction()` take the effective provider list; no caching, so a late registration is visible on the next wake.

**Why the seed stays:** a profile may load a tool package without roles, or roles before the tool package. The seed is the compatibility path; the reconciliation guard fails if a package descriptor and the seed drift.

### 2.2 Panel entries (`agent-software-panel`)

Each of the 17 catalogued packages exports:

```js
export const PANEL_ENTRY = Object.freeze({
  entryId: 'agent-software-tools-talk',
  service: 'agentSoftwareTalk',
  page: 'tools',
  method: 'panel',          // or null = not a snapshot target
  takesRole: false,
  packageName: 'agent-software-tools-talk',
  zh: '角色对话',
  en: 'Role talk',
})
```

In `apply()` it calls a local `registerPanelEntry(ctx)` helper with the same `bind` + `ctx.inject(['agentSoftwarePanel'])` pattern.

Panel service:

| API | Behaviour |
|---|---|
| `registerEntry(entry)` | Per-context; validates `entryId/service/page/method`; identical descriptor → `{added:false}`; a different descriptor for an existing `entryId` **throws** (a package cannot silently redefine another package's row). |
| `listEntries()` | Effective list = seed `CATALOG` + registrations. |
| seed | `panel/lib/catalog.js:CATALOG` (17 entries) remains the fallback. |

Derived lists read the registry, not the static arrays:

- `snapshot.js` → `registry.snapshotTargets()` (entries with `method !== null`);
- `describe.js` → `registry.whitelist()` and `registry.get(ns)`;
- `dev.js` → `registry.list()` and `registry.serviceKeys()`.

When all seed descriptors self-register, the derived lists are byte-for-byte the same as before; the panel tests assert this.

### 2.3 Context isolation and idempotency

- Both registries are created **inside the service instance** (`createRolesService`, `AgentSoftwarePanel` constructor), never module-level.
- Two Cordis contexts therefore have independent registries (covered by dual-context tests).
- Both `register*` methods are idempotent for identical descriptors.
- `unregisterToolProvider` / `unregisterEntry` exist for tests/tools but are not exposed as remote methods.

### 2.4 Load order

Neither protocol depends on package load order:

```
roles package          panel package
  seed registry          seed registry
       ▲                      ▲
       │ inject               │ inject
tool packages            family packages
```

If the service already exists, the package registers immediately; otherwise `ctx.inject([...])` binds when it appears. No global queue, no module singleton, no cross-package import.

---

## 3. Guard rules

File: `packages/agent-software-app/test/architecture-guards.test.mjs` (R0, extended in R3/R4).

| Guard | Rule | Evidence |
|---|---|---|
| **Cross-package imports** | Production JS may import a sibling package only for the two allowed pairs: `computer-qemu → computers`, `computer-lxc → computers` (shared `lib/remote.js`). Everything else must use Cordis services. | exact edge set assertion |
| **File-size budgets** | Default **1,500 lines**; two documented exceptions: `panel/client.js` **3,600** (DSH single-file client platform constraint), `roles/lib/roles.js` **2,600** (future R1/R2 split). | per-file assertion with reason |
| **Tool registry reconciliation** | Every package `TOOL_PROVIDER` matches the seed provider for that plugin; tool names unique; services/plugins unique. | R3 test |
| **Panel registry reconciliation** | Every package `PANEL_ENTRY` matches the `CATALOG` row; entry ids unique; page ids valid; label rows cover every entry. | R4 test |
| **Feature baseline** | R1 fixed roster/CFO; R2 admission service + HR tools; R3/R4 remote methods; recruitment off. | `feature-baseline.test.mjs` |

### Bidirectional verification (red → green)

Every guard was deliberately broken, observed red, then restored and observed green; the red→green record is in each commit message.

| Commit | Red test | Green after restore |
|---|---|---|
| R0 `13e4624` | talk → computers import; 200 lines appended to `clock.js`; duplicate tool; unlabelled catalogue entry; forced `enableRecruitment` | 1073 pass |
| R3 `089e486` | `drift_tool` added to talk descriptor; identical register forced to `added:true` | 1078 pass |
| R4 `97000a8` | panel descriptor zh title changed; identical `registerEntry` forced to `added:true` | 1084 pass |

The guard suite also pins the **client.js platform exception**: the test itself carries the reason string, so a future reader cannot “fix” the size by splitting into relative imports without seeing why it is one file.

### Label guard

`panel/lib/labels.js` is generated by `scripts/gen-labels.js`. The guard asserts:

- every `CATALOG` entry has a `LABELS[entryId]` row with non-empty `zhTitle`/`enTitle`;
- the label key set and catalogue key set are equal.

It does not re-run the generator (that would mutate the tree in a test); generation remains a pre-commit step when a Config/locale field changes.

---

## 4. Future increments (explicitly deferred)

### R1/R2 — `roles.js` split (documented, not started)

Target modules, public service unchanged:

| Module | Responsibility | Target |
|---|---|---:|
| `roles.js` | service assembly, lifecycle, get/list/wake/suspend/resume/retire | <800 lines |
| `membership.js` | membership, roster, admission, membership log, bootstrap | ~450 |
| `sessions.js` | startSession, resolveParent, delivery, company root | ~300 |
| `tasks.js` | assign/complete/tasks/episode | ~350 |
| `recruitment.js` | request/approve/reject/fallback | ~250 |
| `panel.js` | panel snapshot | ~200 |

Why deferred: B delivers the standalone contracts without moving behaviour; the split is a mechanical refactor with a larger review surface and should be its own reviewed batch. The size-budget guard marks `roles.js` as a documented exception so it cannot silently grow.

### R6 — computer runtime extraction (optional)

`shipped.js` ×21, `process.js` ×4, `errors.js` ×10. Extract `computer-runtime` only if a real bug is caused by duplication; otherwise leave the copies (they keep each package installable without a shared runtime dependency).

### Panel client monolith (not planned)

`panel/client.js` is 3,524 lines because DSH's client module loader requires one self-contained file with no relative imports and no build step. Do not add a bundler just to split it; reduce it only by moving pure logic to the Host if the loader contract changes.

---

## 5. Compatibility and migration

- **No package rename.** All `agent-software-*` ids, service keys, data paths, remote namespace `agentSoftware`, panel id `agent-software`, and 8 page ids are unchanged.
- **Existing companies:** no data migration for R3/R4. The registries start from the same seed; existing `roles/`, `membership/`, `company-root.json`, `client/`, `computers.json` are untouched.
- **Profiles that omit a package:** seed entries still render; missing services degrade as before.
- **Profiles that add a package:** the package self-registers; panel/snapshot/settings pick it up without editing panel code. If the package is added to the DSH profile but not the family seed, it can still register at runtime; the guard only reconciles the 17 shipped entries.
- **Multi-instance:** registries are per-context; two profiles in one process do not share entries. Data isolation is still `dataDir`; `instances.json` is operational metadata, not a registry.

---

## 6. Verification

```sh
# full suite (R5 baseline)
node --test packages/*/test/*.test.mjs test/integration/*.test.mjs
# 1084 pass / 0 fail

# focused
node --test packages/agent-software-app/test/architecture-guards.test.mjs
node --test packages/agent-software-app/test/feature-baseline.test.mjs
node --test packages/agent-software-roles/test/tool-provider-registry.test.mjs
node --test packages/panel/test/panel-registry.test.mjs
```

Commits:

| Commit | Content |
|---|---|
| `b66b48b` | R1 alignment |
| `691c04a` | R2–R4 alignment |
| `a315cfd` | R5 diff/regression docs |
| `b315886` | company-root bootstrap |
| `13e4624` | R0 guards + feature baseline |
| `089e486` | R3 tool self-registration |
| `97000a8` | R4 panel self-registration |
| R5 doc commit | this document |

All commits are pushed to `origin/master`; the original AgentSoftware repository was not touched.
