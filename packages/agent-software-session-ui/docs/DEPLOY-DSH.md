# DEPLOY-DSH — how this feature is applied, persisted, and re-applied after a DSH upgrade

This documents every change this feature makes on the DSH side, where it
lives, what survives a DSH upgrade (the global install at
`/usr/lib/node_modules/@deepseek-ai/dsh/` may be replaced wholesale), and the
runbook to re-apply or verify after one.

## 1. What was changed where

| Layer | Changed? | What |
| --- | --- | --- |
| Global DSH install (`/usr/lib/node_modules/@deepseek-ai/dsh/`) | **No** | Nothing is patched, overridden, or added inside the install. The page rides DSH's plugin module loader and the public `conversation.view` slot. |
| DSH web artifacts (`dsh-web-frontend/dist`, `dsh-client-ui-*/lib`) | **No** | No shell or web-artifact rebuild was needed or performed. The tab is a client plugin module (`client.js`), served by the plugin module route (`plugins/??…`) like every other bundle client. |
| Workspace repo (`packages/agent-software-session-ui/`) | Yes | The complete feature: Host service, client page, tests, docs. Committed to git. |
| Company GUI profile (3912): `~/.dsh-as-home/profiles/web/` | Yes | Bundle registered via `dsh plugin --profile web add` (link: dependency + bundle list entry). The bundle's own `cordis.patch.yml` inserts the plugin row with its config. |
| Harness GUI profile (3080): `~/.dsh/profiles/web/` | Yes | Same bundle, installed with DSH `plugin_manager` `install_bundle` (result: `application: applied`, no warnings). |
| Virtual company store (`~/.dsh-as-home/agent-software/`) | **No** | Read-only data source. The feature writes nothing (no new store). |
| DSH session logs (`~/.dsh-as-home/sessions/…`) | **No** | Read-only data source (session events are the source of truth for reasoning/tool calls). |

One environment repair was needed to install into the company profile: pnpm
had recorded `storeDir: /tmp/.pnpm-store/v11` in
`~/.dsh-as-home/profiles/web/node_modules/.modules.yaml`, but that /tmp store
no longer existed. The recorded storeDir was updated to the current default
(`~/.local/share/pnpm/store/v11`) — a pnpm metadata fix, not a DSH change. The
same repair may be needed again if that profile was created in an environment
with a /tmp pnpm store.

## 2. How the page reaches the session UI

- Host: a Cordis plugin (`agent-software-session-ui`) exporting the
  `agentSoftwareSessionUi` Remote namespace (Typert source-mode markers), the
  same pattern as agent-software-panel.
- Browser: a client plugin module registering one entry into the
  `conversation.view` slot (the view ring that hosts Chat and Trajectory):
  `id: 'employee-activity'`, order 20.
- No files of DSH itself are involved, so **a DSH upgrade cannot delete the
  feature**; it can only change APIs the feature relies on (see §4).

## 3. Persistence

| Artifact | Survives DSH upgrade? | Survives profile reinstall? | Notes |
| --- | --- | --- | --- |
| `packages/agent-software-session-ui/` (source) | Yes | Yes | Lives in git (`dsh-agent-software` repo). |
| Profile bundle entries (both `web` profiles) | **Yes** | No | Profile dirs live under `$DSH_HOME`, not under the global install. `dsh plugin add`/`install_bundle` records (`package.json` + `node_modules` link) are ordinary profile state. |
| Plugin row config (`pageSize`/`titleSync`/`maxBodyChars`) | Yes | No | Default values come from the bundle's own `cordis.patch.yml`; user overrides go to the profile's `cordis.patch.yml` (the user patch layer survives upgrades). |
| Session title pins (`session/title` events) | Yes | Yes | Durable session events, written by DSH's own `sessionTitle` service. |

## 4. Re-apply / verify runbook (after a DSH upgrade)

The global install being replaced does not remove the bundle, but re-run this
to catch contract drift (slot options, Typert descriptor version, session
services):

1. `cd dsh-agent-software && node --test packages/agent-software-session-ui/test/*.test.mjs`
   — must stay 37/37. The tests pin the wire contract (Remote marker version,
   parameter names) and the `conversation.view` registration shape.
2. Re-register per profile if a profile was recreated (idempotent):
   - `DSH_HOME=~/.dsh-as-home dsh plugin --profile web add <abs path>/packages/agent-software-session-ui`
   - the harness profile: DSH **Plugins → Add plugin** (or `plugin_manager`
     `install_bundle`) with the same absolute directory.
3. Confirm composition: `DSH_HOME=~/.dsh-as-home dsh --profile web --dump-config | grep -A6 agent-software-session-ui`.
4. Confirm the running GUI serves the module:
   `curl -s http://127.0.0.1:3912/ | grep agent-software-session-ui` (boot
   payload entry), then open an employee session and check the 员工动态 tab
   (see `REVIEW-CHECKLIST.md`).
5. If the slot name or options changed upstream, the tab disappears (console:
   `slot entry crashed` / registration throw). The only DSH-facing code is the
   `ctx.slots.inject('conversation.view', …)` registration in `client.js` and
   the Remote descriptor in `lib/remote.js` — both are single places to adapt.

## 5. Why this shape (and not patching the checkout)

The task allowed extending DSH's session UI inside the implementation
checkout. The plugin route was chosen because DSH's own extension model is
bundles + slots ("plugin UI is part of the Harness UI… contribute through
slots"), while hand-patching prebuilt `lib` bundles in the global install
would be lost on every upgrade and could not be rebuilt there (no web build
toolchain in the install). If the team later moves the page into `apps/web`
source instead, the shell-rebuild constraints apply: rebuild the web
artifacts, verify against the running GUI, and do not run a replacement GUI
server — the current delivery needed none of that.

## 6. Verification already performed (2026-12-03)

- 37/37 bundle unit tests; full repo suite green at the pushed HEAD (the
  parallel clock session's in-flight, uncommitted tests were excluded — they
  belong to that session's worktree state, not this change).
- 3912 profile: bundle registered (`dsh plugin list`), config composes
  (`--dump-config`), running GUI serves `agent-software-session-ui/client.js`
  (HTTP 200) and still serves `agent-software-panel/client.js` (HTTP 200).
- 3080 harness profile: `plugin_manager install_bundle` → `application:
  applied`, no warnings; boot payload lists the client module.
- Visual appearance is **pending human review** — no browser bridge was
  attached to this session; see `REVIEW-CHECKLIST.md`.
