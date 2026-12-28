# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Removed

- `detect_automation_loops`. No playbook or skill used it and it was banned from demos and
  triage. `what_runs_on_table` still shows, per table, the flows that trigger on it and the
  flows that write to it. Cycles across 2 or 3 flows are no longer detected.
- `userName` (UPN) from `audit_roles_and_sharing`: tool results reach the model vendor.

### Changed

- Tool results are compact JSON instead of indented.

### Fixed

- `flow_governance_report`, `check_flow_connections` and `audit_roles_and_sharing` no longer
  report the SYSTEM account as a disabled user. It is always disabled and still runs its work.
- `flow_governance_report` raises no stale-draft or owner-concentration finding on flows owned
  by SYSTEM.

### Added

- `check_solution_alm`: circular dependencies between solutions, components in several
  unmanaged solutions, unmanaged solutions and environment type, pending upgrades, and
  environment variables without a value.
- `impact_of_change`: what depends on a column or table, including flows, scripts and step
  filters that Dataverse does not track.
- `what_changed`: solution operations and direct component changes in a time window.
- `environment_complexity`: size of an environment and the tables that lead each count.
- `modernization_report` lists forms, dashboards and table grids that use deprecated controls.
- `list_agents`: inventory of Copilot Studio agents with sign-in, access, tools and whose
  connection they use, HTTP calls, knowledge, triggers and exposure flags. The agent
  readiness skill uses it first and needs the client export only for channels and sharing.
- `get_org_automation_settings` returns the `url` of the connected org and, with `tables`,
  the audit setting of those tables and their columns.
- `analyze_flow_runs` returns `runHistoryGaps`: reasons Dataverse logged for missing runs.
- Claude Desktop extension: `npm run build:mcpb` packs the server and its
  dependencies into one `.mcpb` file. The org URL and optional app registration
  are entered in a form. CI builds it and boots it.
- `dataverse-health-check` skill: runs the assessment tools in order and builds a
  branded Word, PDF and Excel report from a fixed template.
- `check_user_access`: why a user can or cannot act on a table or record. The
  verdict comes from `RetrievePrincipalAccess` or
  `RetrieveUserPrivilegeByPrivilegeName`; the explanation covers roles, teams,
  depth, business units, ownership, shares, hierarchy and column security.
- `audit_roles_and_sharing`: org-wide sweep of System Administrator holders,
  overly broad roles, disabled users with access and direct shares, with row caps
  and a 60s budget.
- `find_unused_d365_apps`: managed model-driven apps that look unused, from
  solution history and row counts. No admin API.

The three tools are ported from `sss-pptb` or built on it, send only `GET` requests, and
have run against one live org.

## [0.4.0] - 2026-12-27

Prepared, not published. Tagging `v0.4.0` is a separate human step; see
`docs/release-checklist.md`. This version includes the `detect_automation_loops`
deadline and size guard.

### Fixed

- `detect_automation_loops` no longer waits without a deadline on one list query
  that selects `clientdata`. That query is what did not return for 840s on an org
  where a single activated cloud flow matched the filter, so the hang was not a
  flow-count problem and `maxFlows` was not the constraint. The list now selects
  `workflowid` and `name` only; each definition is read by primary key. Each Web
  API call aborts after 20s (retry waits included) and the scan stops after 60s
  (`timedOut`). A response body over 8,000,000 bytes, a definition over 4,000,000
  characters, or an action walk over 25,000 nodes is skipped (`skippedOversized`)
  instead of being parsed part-way. `@odata.nextLink` is still not followed; a
  leftover next link sets `truncated`. The self-loop and 2–3 flow cycle rules are
  unchanged. A list-query timeout is an error envelope; a later timeout is a
  partial result. CI still does not call a live org.
- Actions inside a Switch **default** branch were invisible to `what_runs_on_table`,
  `detect_automation_loops`, `document_flow` and `explain_flow_failure`. All four now
  share one definition reader.
- `explain_import_failure`: missing dependencies are recognised by the documented codes
  (`0x8004801D`, `0x80048034`, `0x8004F036`, `0x80072039`). `0x8004F036` was explained as an
  unmanaged-layer conflict; it is InvalidDependency. `0x80048264`, the only code recognised
  before, is not in the Microsoft reference.
- Every Web API GET now has a 120s deadline by default, retry waits included, and the
  client-credentials token request aborts after 30s. Only `detect_automation_loops` had one.
- `DATAVERSE_URL` must be `https`, and is reduced to its origin, so a pasted app link works.
- Error envelopes returned by a tool now set MCP `isError`.
- `analyze_flow_runs`: `Running` and `Waiting` runs no longer count against `successRate`
  (`null` when no run has finished) or hide a failure streak.
- `analyze_plugin_performance`: `slow-sync` uses synchronous durations only, exposed as
  `syncP95DurationMs`.
- `check_step_config`: no rank collisions between async steps; plug-in type ids are chunked.
- `check_flow_connections`: a reference whose name is a prefix of another is no longer
  counted as used by the other's flows.
- `find_stuck_jobs`: no "healthy" verdict when the 500-row page is all postponed jobs.
- `document_table`: matches flows on `EntitySetName` from metadata instead of a guessed
  plural, normalises the table name, and says when the 300-flow scan cap is hit.
- `explain_flow_failure`: status codes match as whole numbers, not inside GUIDs.
- `flow_governance_report`: dropped a `statuscode` fallback that read Activated as suspended.
- Suspended flows show as `suspended`, not `2`, in `document_flow` and `explain_flow_failure`.
- `analyze_flow_runs` and `get_flow_runs` accept the run status `Success`, which Microsoft
  documents, as well as `Succeeded`.
- `get_failed_async_jobs` windows on `completedon`, so an older job that failed recently is
  no longer missed.
- `what_runs_on_table` and `detect_automation_loops` match flow writes on `EntitySetName` from
  metadata instead of a guessed plural or singular. `detect_automation_loops` returns an error
  if that metadata cannot be read, because an empty result would read as "no loops".

### Added

- `analyze_business_rules`: every business rule on one table, activated and draft,
  classified portable / form-only / partial against the action markers in `clientdata`
  and `xaml`. Scope comes from `processtriggerscope` (Form vs Entity), not from
  `scope` (ownership). Where any logic is portable it proposes one plug-in step and
  does not register it. Cap 200 rules. Twenty-one tools.
- `docs/consultants.md`: three playbooks — **Go-live**, **Incident**, **Assessment** — giving the
  order to run tools in, the arguments that matter, what "done" looks like at each step, and the
  cap on each result. The set had no routing; a consultant uses four to six,
  chosen by job. Includes the misreading that derails live calls most often: an empty result with
  a hint is usually a switch turned off, not a broken tool.
- `docs/roadmap.md` and `docs/release-checklist.md` (pt-PT). `.github/dependabot.yml`
  opens one grouped npm pull request and one grouped GitHub Actions pull request each week.
- `README.md`: a "For consultants" section linking that page.
- `CLAUDE.md`: a "Consultant jobs" section recording the routing, the `detect_automation_loops`
  ban on demos and first passes, and the caps a claim must honour. The 840s timeout is not
  attributed to flow volume: a read-only cross-check of the org it was observed on found
  **one** flow matching the tool's filter (`category eq 5 and type eq 1 and statecode eq 1`)
  out of 102 cloud flows, 101 of them drafts. One definition to parse, and it still did not
  return — so the cap is not the binding constraint and lowering `maxFlows` is not a fix.
  Same correction in `docs/consultants.md`, `README.md` and the tool description. The
  deadline and size guard are under Fixed.
- `what_runs_on_table`: `allTableSteps`, custom plug-in steps registered with no table.
- `get_org_automation_settings`: `flowRunHistory`, from `flowruntimetoliveinseconds`. A value
  of 0 means run history is off and flow-run tools find nothing new.

### Changed

- Every tool `description` now opens by naming the job it belongs to (`Go-live step 2: …`,
  `Incident lane — cloud flow failed: …`, `Assessment: …`). MCP hosts surface descriptions and
  nothing else, so that lead is the only routing a host can see. Behaviour is unchanged.
- `what_runs_on_table` no longer describes itself as mapping "every piece" of automation: it
  scans cloud-flow definitions to a cap of 500 and sets `flowsScanTruncated`. The description now
  states the cap and that it maps one table, not a whole-environment graph.
- `get_solution_layers` no longer claims an unmanaged `Active` layer "blocks managed updates".
  The layer table carries no managed/unmanaged flag for the layers underneath, so none is claimed
  — matching the finding text already corrected in 0.3.1.

- Install docs: the quickstart claimed the package being "published with provenance" is what makes
  `npx` work. Publishing is what makes `npx` resolve; provenance is a separate attestation that
  lets you verify which commit and workflow built the tarball. Both facts kept, no longer welded
  by a false "so".
- `docs/smoke-test.md` now says explicitly to point the host at *this build's* `dist/server.js`
  rather than `npx -y …`, and why: `npx` runs the last published release, while the checklist
  exists to exercise the commit about to be tagged. Previously it mentioned both launch paths in
  a way that could read as "use both", and spelled the `npx` command without `-y` while the
  README used `-y` — a copy-paste of the one you are told not to use would have stopped on an
  install prompt.
- Runtime dependencies: `@modelcontextprotocol/sdk` 1.32.3, `@azure/identity` 4.14.1 and
  `zod` 4, with the minimums raised so installs get the security fixes. GUID inputs still
  accept Dataverse sequential GUIDs, which zod 4's `uuid()` rejects.

### Removed

- `batchGet` from the internal client; no tool used it.
- `get_failed_async_jobs`: the `retryable` field. Failed and canceled jobs are Completed, and
  Dataverse resumes only Suspended jobs, so `true` was never right.

## [0.3.2] - 2026-08-25

### Changed

- Install docs now lead with `npx @simplesmoothsafe/dataverse-ops-mcp`, which resolves since
  0.3.1 was published from the `v0.3.1` tag. The README, `CLAUDE.md` and `docs/smoke-test.md` all
  still said the package was unpublished and told readers not to use `npx` — accurate when written,
  wrong the moment the release workflow succeeded, and the first thing a visitor to a public repo
  reads. Run-from-source stays documented as an equal path and is what the live-org checklist uses,
  so the smoke test exercises the commit being tagged rather than the last published one.
- `actions/checkout` and `actions/setup-node` bumped v4 → v5 in both `ci.yml` and `release.yml`.
  Runners were already forcing the v4 actions onto Node 24 and annotating every run as deprecated;
  v5 declares `runs.using: node24`, so this clears the warning rather than waiting for the forced
  migration to break the release path. `node-version: 20` is unchanged — that is the Node the
  project builds and tests against, not the action runtime.
- `@modelcontextprotocol/sdk` updated 1.29.0 → 1.30.0. Lockfile-only; the existing `^1.12.0`
  range already permitted it. None of the SDK's pinned dependencies moved, so the `npm audit`
  findings that reach us through its HTTP transport (`hono`, `fast-uri`, `ip-address`) are
  unchanged. Those paths stay unreachable regardless: the server connects over stdio only.
- `allowScripts` in `package.json` approves the `esbuild` install script, silencing the npm
  install-scripts warning on a fresh `npm ci`. esbuild arrives dev-only via `vitest` → `vite`.

## [0.3.1] - 2026-08-25

### Added

- `npm run verify:package` (`scripts/verify-package.mjs`): verifies the artifact npm would
  actually publish. It packs the tarball, checks the file list and `bin` entry, unpacks it, boots
  the packed server over stdio, and checks the tools it exposes against `src/tools/index.ts` —
  identifier names from `export const tools = [ ... ]`, resolved to each module's `name`, compared
  to packed `tools/list` (not only a count). CI (`ci.yml`) and `prepublishOnly` run
  `node scripts/verify-package.mjs` after build and test so a broken pack fails the PR and a
  laptop `npm publish`, not only a `v*` tag. `release.yml` still runs it before `npm publish`.
  The check is anchored to source rather than to the built registry — comparing the packed server
  against `dist/tools/index.js` alone compares the build to itself and agrees with a tool that was
  dropped during build. Needs no Dataverse org: the client is lazily constructed, so `tools/list`
  answers with no environment set.

### Changed

- `package-lock.json` root and `packages.""` `version` / `license` synced to `package.json`
  (`0.3.1`, MIT). Dependency versions unchanged.
- README honesty pass: run-from-source is the real install path (`npx @simplesmoothsafe/dataverse-ops-mcp` does not resolve until the first `v*` git tag); dropped the complete-automation-graph claim; data flow is no-middleman Web API + Entra, with the caveat that a cloud MCP host still sends tool JSON to the model vendor; documented the real caps (`flowrun` elastic page 500, `analyze_flow_runs` truncated at 500, `detect_automation_loops` definition-based cloud-flow only, `what_runs_on_table` cloud-flow scan cap 500).
- `docs/smoke-test.md` tightened to a short live-org checklist. CI remains fixture-based and is not live-org validation.
- Removed the leftover "Free tier." suffix from six tool descriptions and the `**Tier:** Free`
  line from five doc pages. The tiers were removed in 0.3.0, and labelling only some tools
  implied the rest were paid. A registry test now fails if tier wording reappears.

### Fixed

- `configFromEnv` now treats blank `CLIENT_ID` / `CLIENT_SECRET` / `TENANT_ID` as unset and trims
  surrounding whitespace. Previously an empty-but-declared variable (common in `.env` templates
  and CI) forced the client-credentials flow with empty values instead of falling back to
  `DefaultAzureCredential`.
- `analyze_plugin_performance` now derives an N+1 offender's `messageName` from the offending
  correlation rather than a window-wide histogram, so a plug-in type registered on several
  messages is no longer mislabelled.
- `explain_import_failure` attributes failures on `<solutionManifest>`, which previously surfaced
  as `componentType: "unknown"`.
- `get_solution_layers` no longer describes the lower layers as managed: the layer table carries
  no managed/unmanaged flag, so the finding now says "lower layer(s)".
- `get_flow_runs` bounds both workflow name lookups with `$top`; the `contains()` fallback was
  unbounded even though only five matches are ever used.
- Pattern matchers reset `lastIndex` before `exec`, so a future `/g` rule cannot skip matches.
- `analyze_flow_runs` requested a 5000-row page and only reported `truncated` at exactly 5000
  rows. `flowrun` is an elastic table, for which Dataverse serves at most 500 rows per page, so
  the flag could never fire and a partial window was reported as complete. The cap is now 500.
- `flowrun` was described as a "virtual table" throughout the flow tools and their docs. It is an
  **elastic** table (Cosmos-backed, partitioned per user, 500-row page cap). `msdyn_componentlayer`
  really is virtual, so the two were being conflated. Documented the partitioning and page-cap
  consequences in `docs/tools/get_flow_runs.md`.
- `docs/smoke-test.md` referenced a `0.1.0` tarball that `npm pack` no longer produces, and told
  readers to expect "exactly seven tools" from `tools/list` when the registry holds 20 — so the
  release gate failed against a correct build.

## [0.3.0] - 2026-07-11

### Changed

- **Now fully open source (MIT), every tool free.** The paid tiers and the licensing gate are gone: all 20 tools run without a license key. Removed the `src/licensing.ts` module, the startup validation, the `LICENSE_KEY` / `DVOPS_LICENSE_URL` / `DVOPS_CACHE_DIR` environment variables, and all per-tool gating. The `LICENSE` file is now MIT.

### Added

Thirteen tools bringing the set to 20, spanning plug-in diagnostics, Power Automate flow diagnostics, and Dataverse governance/documentation:

- `get_flow_runs`: filtered Power Automate cloud-flow run history (flow, status, time window) via the Dataverse `flowrun` elastic table.
- `document_flow`: structured documentation for a cloud flow parsed from its definition — triggers, action tree with dependencies, connectors, and a ready-to-share markdown document.
- `analyze_flow_runs`: per-flow reliability report with success rates, duration percentiles, error clusters, and flags for high failure rates, failure streaks and slow p95 durations.
- `get_org_automation_settings`: org-level plug-in trace logging and auditing switches with actionable hints.
- `find_stuck_jobs`: async jobs stuck in waiting/in-progress beyond a threshold, with postponed (scheduled) jobs excluded.
- `explain_flow_failure`: root-cause analysis for a failed cloud-flow run with failed-action guess and known-pattern detection.
- `check_flow_connections`: connection-reference health audit (unbound references, disabled owners, owner mismatches, unused references).
- `flow_governance_report`: flow ownership/state inventory flagging disabled owners, suspended flows, stale drafts and owner concentration.
- `what_runs_on_table`: unified map of plug-in steps, cloud flows, classic workflows and business rules registered on one table.
- `detect_automation_loops`: suspected trigger→write cycles between cloud flows (self-loops and 2–3 flow cycles).
- `document_table`: table documentation from EntityDefinitions metadata with attached automation and markdown output.
- `get_solution_layers`: solution layering of one component, flagging unmanaged Active layers that block managed updates.
- `modernization_report`: inventory of legacy automation (dialogs, classic workflows, business rules) with migration priorities.

## [0.2.0] - 2026-07-10

### Changed

- Licensing stub replaced by real remote validation: `LICENSE_KEY` is now checked once at startup against the license service, with a 7-day offline grace window backed by an on-disk cache (`~/.dvops/license-cache.json`, storing only a SHA-256 hash of the key). Validation failures never crash the server and never block free tools.

### Added

- Checkout/pricing URL included in Pro upgrade messages (`checkoutUrl` field).
- `DVOPS_LICENSE_URL` env var to override the license validation endpoint.
- `DVOPS_CACHE_DIR` env var to relocate the license cache directory.

## [0.1.0] - 2026-07-10

### Added

- Stdio MCP server for Microsoft Dataverse diagnostics, runnable via `npx @simplesmoothsafe/dataverse-ops-mcp` inside any MCP host.
- `ping` (free): health check that returns `{ ok: true }` without contacting Dataverse.
- `get_plugin_traces` (free): recent plug-in trace logs, defaulting to executions with exceptions, trimmed to one-line summaries plus excerpts.
- `get_failed_async_jobs` (free): failed/canceled async jobs over a time window, grouped by job name and error code, with the ten most recent failures.
- `check_step_config` (pro): lints plug-in step registrations for missing filtering attributes, synchronous steps on high-volume entities, and rank collisions.
- `explain_trace` (pro): root-cause analysis of a single failing plug-in execution — step registration, sibling traces in the same correlation, and parsed exception.
- `explain_import_failure` (pro): explains a failed solution import with per-component causes and missing-dependency resolution.
- `analyze_plugin_performance` (pro): per-plugin/message performance table (p50/p95, sync vs async, depth) with anti-pattern flags.
- Authentication via client credentials (`CLIENT_ID`/`CLIENT_SECRET`/`TENANT_ID`) with `DefaultAzureCredential` fallback when the trio is absent.
- Automatic retry on HTTP 429 honoring `Retry-After`, with in-memory token caching.
- Licensing stub gate: pro tools return a friendly upgrade message when `LICENSE_KEY` is not set; free tools are never blocked.
