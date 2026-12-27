# Live smoke checklist

CI is fixture-based (`vitest` against recorded payloads under `tests/fixtures/`).
It does **not** talk to a Dataverse org. A green CI run is not live-org validation.

The ordered release steps, in Portuguese, are in
[`docs/release-checklist.md`](release-checklist.md). This page is the live-org
part of that list.

Run this against a real org **after merge**, before any `v*` tag. Use the
run-from-source path:

```bash
git clone https://github.com/sss-dclemente/dataverse-mcp-pro.git
cd dataverse-mcp-pro
npm install
npm run build
```

Point the MCP host at **this build's** `dist/server.js` (see the README) — not at
`npx -y @simplesmoothsafe/dataverse-ops-mcp`. Both launch the same server, but `npx` runs the last
*published* release, and the whole point of this checklist is to exercise the commit you are
about to tag.

1. `ping` → `{ "ok": true }` (no Dataverse call).
2. `get_plugin_traces` with defaults → structured results, an empty-with-hint payload, or a specific privilege/feature envelope — never a raw exception.
3. `get_flow_runs` with defaults → same shape. `flowrun` is an elastic table (Dataverse page cap 500); this tool's `top` max is 100.
4. `what_runs_on_table` on a table you know (e.g. `account`) → plug-in / cloud-flow / classic-workflow / business-rule sections. Cloud-flow scan cap 500 (`flowsScanTruncated` when hit).
5. Optional: `analyze_flow_runs` — if the window has 500 runs, expect `truncated: true`. `runHistoryGaps` must be a list; `null` means `flowevents` cannot be read, so keep the note.
6. `check_user_access` on a record you know, for a user with a team role → `source: "platform"` on every right and no `explanationDisagrees`. Compare with **Check Access** in the app.
7. `audit_roles_and_sharing` with defaults → all four sections non-null. `directShares: null` means this org refuses to list `principalobjectaccess`; read the note.
8. `find_unused_d365_apps` with `includeInUse: true` → an app you know is used must not come back `probably-unused` or `light`.
9. `list_agents` → open one agent in Copilot Studio and compare sign-in, tools, knowledge and triggers. `runsAs` must match each tool's credential setting. `capabilities: null` everywhere means `botcomponents` cannot be read.
10. `check_solution_alm` → `environmentType` must match the admin center, and no section may be `null`. Open one reported cycle and confirm it with **Show dependencies** on the example component.
11. `modernization_report` → `deprecatedControls` must not be `null`. Put an Editable Grid on one table and check that it is listed with the right `controlName`.
12. `environment_complexity` → no count may be `null`. Compare `customColumns` of one table you know with the table designer.
13. `what_changed` → `solutionOperations` must not be `null`, and must match **Solutions > History**. Rename one flow and check that it is listed under `directChanges`.
14. `impact_of_change` on a column used in one form and one flow → both must be listed. Compare with **Show dependencies** on the column.

Do not tag and do not `npm publish` from the honesty PR. Live smoke is a human step after merge.

## Before tagging: verify the packed artifact

This checklist covers behaviour against a real org. It does not check what
`npm pack` actually produces, and the release workflow publishes on any `v*`
tag, so run this too:

```bash
npm run verify:package
```

It packs the tarball, checks the file list and `bin` entry, unpacks it, boots
the packed server over stdio, and checks the tools it exposes: the **count**
against `src/tools/index.ts`, the **names** against the built registry
(`dist/tools/index.js`). The two differ on purpose — checking only against the
built registry compares the build to itself, so a tool dropped during build
agrees on both sides and passes. That is why a count failure and a name pass can
appear together, and the count is the one to trust.

No Dataverse org or credentials needed — the client is built lazily, so
`tools/list` answers without any environment set. It exits non-zero and names
the failing check, and `release.yml` runs it before `npm publish`, so a broken
artifact cannot reach the registry.
