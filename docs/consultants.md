# Consultant playbooks

Twenty-eight tools is too many to hold in your head on a client call. In practice a
consultant lives on four to six of them, and which four depends on the job you
were hired to do. This page is the routing the MCP host does not give you.

Three jobs, three orders. Run them in sequence — each step tells you whether the
next one is worth running.

Nothing here adds a tool or changes one. It is the order, the arguments that
matter, what "done" looks like, and where each tool stops being trustworthy.

> **Observed behaviour below** comes from a run against a live production org
> (`sss-prod`, 2026-08-25). The automated suite is fixture-based and does not
> talk to a Dataverse org, so treat those numbers as one org's reality rather
> than a guarantee about yours.

---

## Playbook A — Go-live

*"We cut over last night and something is wrong."*

| # | Tool | Arguments | Why here |
| --- | --- | --- | --- |
| 1 | `ping` | none | Is the process even up? |
| 2 | `get_org_automation_settings` | none | Are the switches the other tools depend on turned on? |
| 3 | `what_runs_on_table` | `{ "table": "<logical name>" }` | The headline: what actually runs on this table |
| 4 | `get_solution_layers` | the broken form or view | Who overwrote it |
| 5 | `document_table` / `document_flow` | as needed | Only if the SOW calls for an artefact |
| 6 | `check_step_config` | table or assembly | Only if step 3 showed sync Update steps |

### 1. `ping` — no arguments

Returns `{ "ok": true }` without contacting Dataverse. It confirms the host
spawned the server and nothing more.

**Done:** `{ ok: true }`. **If it fails, stop** — everything downstream is
meaningless until the process is up.

**It does not diagnose the org.** A green `ping` says nothing about credentials,
privileges, or whether the org is reachable.

### 2. `get_org_automation_settings` — no arguments

Reads the plug-in trace log setting (off / exception / all), the auditing
configuration and cloud-flow run history retention.

**Done:** you know whether traces and flow-run history are on.

**This step decides whether steps in Playbook B are worth running.** On
`sss-prod` the trace log was **off** and auditing **disabled**. With traces off,
`get_plugin_traces`, `explain_trace` and `analyze_plugin_performance` will come
back empty — correctly. That is not a broken tool and not an empty org; it is a
switch. Say so out loud on the call before someone concludes the diagnostics
"don't work".

### 3. `what_runs_on_table` — `{ "table": "<logical name>" }`

The headline tool. Five sections in one view: plug-in steps (message, stage,
mode, rank), custom steps registered for all tables, solution-aware cloud flows that trigger on or write to the table,
classic workflows, and business rules.

Takes the **logical name** (`account`, `contoso_order`), not the display name.

**Done:** five sections, and you can name what fires on write.

**Caps, and say them:**

- Cloud-flow definitions are scanned client-side up to **500**. When that cap is
  hit the payload sets `flowsScanTruncated: true` — check for it before calling
  a list complete.
- Solution-aware cloud flows only.
- **This is one table, not a whole-environment automation graph.** Do not
  present it as one.

On `sss-prod`, `account` returned **54 plug-in steps, 0 cloud flows, 0 classic
workflows, 0 business rules** — including `PSA_Plugins.accountCreateHandler` and
`accountUpdateHandler`. A heavily pro-code org with no low-code automation on
its busiest table is a finding in itself, and this is the tool that shows it.

### 4. `get_solution_layers` — the component that is misbehaving

Lists every solution layer on one component from the winning (top) layer down.

**Done:** you can name the solution whose version is actually in effect.

**The top layer is the one that wins.** Read the list downward from there.

**Do not invent managed/unmanaged status for the lower layers.** The layer table
exposes no such flag, so the tool does not claim one and neither should you. An
unmanaged `Active` layer sitting on top is worth flagging; what sits *beneath*
it is not something this tool can tell you.

### 5. `document_table` / `document_flow` — only if the SOW needs an artefact

`document_table` returns columns, relationships, alternate keys and attached
automation — **not** raw `EntityDefinitions`. `document_flow` builds from
`workflow.clientdata`: triggers, an action outline with nesting and `runAfter`
dependencies, and the connectors used. Both also return ready-to-share markdown.

**Done:** a document you can hand over.

Skip this step during triage. It produces deliverables, not answers.

### 6. `check_step_config` — only if step 3 showed sync Update steps

Lints plug-in step registrations. The **high**-severity finding is an **Update
step with no filtering attributes**: it fires on every column change, including
ones it does not care about.

**Done:** you can point at a specific registration and say what to change.

---

## Playbook B — Incident

*"Something failed in production."*

Pick **one lane** by what actually failed. Running all five is not thoroughness,
it is noise.

### Any lane, first: `what_changed` — `{ "hoursBack": 24 }`

Set `hoursBack` to just before the problem started. Solution operations and direct
changes come apart, so a hand edit in production stands out from a deployment.

It shows the last change of each component, not deletions or old values, and it does not
cover forms, canvas apps or role assignments. A change close to the failure is a lead,
not a cause.

**Done:** one or two suspects to check in the lane below.

### Lane: solution import failed

`explain_import_failure`

Reads the import job's result XML and returns each failed component with a
plain-language cause — missing dependencies, version conflicts,
duplicates, SQL errors — plus a dependencies-first resolution order.

**Done:** you know which component to fix first.

You should never be reading raw `importexportxml` on a call. If a failure is
attributed to `componentType: "unknown"`, that is a gap in the parser, not in
your understanding — manifest-level failures (`solutionManifest`) were fixed in
0.3.1.

### Lane: plug-in failed

`get_org_automation_settings` → `get_plugin_traces` → `explain_trace`

**Check the settings first.** With trace logging off there is nothing to read
and the next two steps waste the call.

`get_plugin_traces` defaults to `onlyErrors: true`, `hoursBack: 24`,
`top` between 1 and 100.

**An empty result plus a hint is a successful run when logging is off.** On
`sss-prod` the defaults returned **count 0 with a hint** — the tool worked; the
switch was off.

Then `explain_trace` with the `correlationId` from a trace that matters. It
correlates the step registration, reconstructs the sibling traces in the same
correlation, parses the exception, and matches known patterns.

**Done:** a named exception, a named step, and a reason.

### Lane: cloud flow failed

`get_flow_runs` → `explain_flow_failure`

`get_flow_runs` takes `hoursBack` 1–168 and `top` up to 100.

**Caps:** `flowrun` is an **elastic** table with a Dataverse page cap of **500**
(this tool's `top` maxes at 100, comfortably inside it). Run history covers
**solution-aware cloud flows only**. On `sss-prod` a 24-hour window returned
**count 0 with a hint** — no runs in the window, not a broken tool.

Then `explain_flow_failure` on a failed run: failed-action guess, definition
context, and known patterns (expired connections, throttling, timeouts,
permissions, expression errors, pagination limits, plug-in errors).

**Done:** a named action and a likely fix.

### Lane: a user cannot see or change something

`check_user_access` with `{ "user": "<email>", "table": "<logical name>", "recordId": "<guid>" }`

`allowed` is the platform's verdict. `why` is this tool's explanation of it. When
`explanationDisagrees` is set, quote the verdict and not the explanation.

Always pass the `recordId` when there is one. Without it you get the user's depth
on the table, which does not say whether that depth reaches the record.

**Done:** you can name the role, team, share or business unit that decides it.

### Lane: jobs are piling up

`find_stuck_jobs` → `get_failed_async_jobs`

`find_stuck_jobs` shows the waiting/in-progress backlog past an age threshold.
Postponed jobs (`postponeuntil` in the future) are reported **separately as
scheduled** — they are not stuck, do not report them as such.

`get_failed_async_jobs` covers what already died, grouped by **job name + error
code** so recurring failures stand out from one-offs.

**Done:** you can say whether the queue is backed up, broken, or both.

---

## Playbook C — Assessment

*"Tell us what we've got."*

Not a triage path. This is the inventory you bill for.

The [`dataverse-health-check` skill](../skills/dataverse-health-check/SKILL.md)
runs this playbook, plus the job and trace checks, in Claude and writes the
report.

### 1. `modernization_report`

Classic workflows (background and real-time), dialogs (removed technology),
business rules, and business process flows — with migration priorities.

`deprecatedControls` lists forms and table grids on controls Microsoft has deprecated.
Controls set on a single view are not covered.

**Done:** a list of legacy automation with a reason to care about each.

### 1b. `analyze_business_rules` — when step 1 flags business rules

`modernization_report` counts business rules and tells you to consolidate them.
This is the step that says *which ones can move.* One table per call — run it on
the table step 1 pointed at.

`{ "table": "<logical name>" }`

Each rule comes back classified against the documented action table:

- **portable** — Set Field Value / Set Default Value / Show Error Message only.
  These run server-side and can move into a plug-in.
- **form-only** — visibility, lock, business required, recommendation. A plug-in
  **cannot** do these. Never quote a merge that includes them.
- **partial** — both. Must be split, not moved.

Two things to read before recommending anything:

- **`scope`.** Entity-scoped rules already run server-side. "A plug-in enforces
  it everywhere, business rules don't" is only true for form-scoped rules, and
  saying it about an entity-scoped one is wrong in front of the client.
- **`overlapping-fields`.** Rules contending for one column are the usual cause
  of "these rules are unmanageable" — and merging them is far cheaper than an
  assembly and an ALM pipeline.

Where anything is portable, `pluginProposal` gives the step to register: one
step on Create + Update, PreOperation, sync, with the filtering attributes. It
proposes; it does not register.

**Cap:** 200 rules per table, `truncated` when hit. Rules whose stored
definition could not be recognised come back as `verdict: "unknown"` — classify
those by hand rather than assuming they are movable.

**Done:** a per-rule verdict, and either a step worth registering or a clear
statement that this pile is UI behaviour and a plug-in is the wrong tool.

### 2. `flow_governance_report` → `check_flow_connections` → `analyze_flow_runs`

- `flow_governance_report` — activated/draft/suspended counts, owner table, and
  findings: flows owned by disabled users, suspended flows, stale drafts, owner
  concentration (bus-factor).
- `check_flow_connections` — unbound references used by active flows, disabled
  owners, owner mismatches, unused references.
- `analyze_flow_runs` — per-flow success rate, duration percentiles, error
  clusters, failure streaks.

**Gaps:** `runHistoryGaps` lists reasons Dataverse logged for missing run records.
When it has entries, success rates cover recorded runs only.

**Cap:** `analyze_flow_runs` reads a single page of **500** runs (the Dataverse
elastic-table page cap) and sets `truncated: true` when it hits it. Narrow
`hoursBack` or scope by `flowId` for a complete picture, and check the flag
before quoting a success rate.

**Done:** you can name who owns what and which flows are unreliable.

### 3. `analyze_plugin_performance` — only if traces are on

p50/p95/avg/max duration, depth, sync vs async, and anti-pattern flags: slow
synchronous steps, deep cascades, N+1 firing within one correlation.

Requires plug-in trace logging. With it off you get an empty table, correctly.

**Done:** a ranked list of what is slow and why.

### 4. `audit_roles_and_sharing`

System Administrator holders, roles with organization-level Delete or Read plus
Export to Excel, disabled users still holding access, and direct shares.

Pass the client's own sensitive tables in `tables`; the default is five standard
Dynamics 365 tables, and an org without them gets notes instead of findings.

**Cap:** 60 seconds and `maxShareRows` shares (default 20000). A section marked
`truncated` holds lower bounds. Say "at least" when you quote it.

**Done:** a list of names and roles the client has to justify.

### 5. `find_unused_d365_apps`

Installed apps whose own tables are empty. `probably-unused` is a lead: there is
no usage telemetry behind it, and uninstalling a managed solution deletes its
data. Never put it in a report as "safe to remove".

**Done:** a short list of apps to ask the business about.

### 6. `list_agents`

Copilot Studio agents: who can talk to each one, what it reaches, and whose
connection it uses. A tool that runs as `maker` gives every user of the agent the
maker's access, so check the maker with `check_user_access`.

**Cap:** 500 agents (`maxAgents`, default 200) and 60 seconds. `capabilities: null`
means not assessed. Channels and sharing are not covered: ask for the admin center
export.

**Done:** a list of agents to close, fix or accept, each with an owner.

### 7. `check_solution_alm`

Circular dependencies, components in several unmanaged solutions, upgrades staged and
never applied, and variables without a value. Run it in development, where the
structure can be fixed, and in production, where unmanaged solutions should not exist.

**Cap:** 60 seconds, 50000 rows per read. Cycles between unmanaged solutions are
inferred, so an empty list there is not proof. Unmanaged changes over managed
components are not covered: use `get_solution_layers`.

**Done:** a list of solutions to untangle before the next deployment.

### 8. `environment_complexity`

Size of the environment and the tables that lead each count. Use it to scope and price
the work. It gives counts, not a score, and says nothing about quality: do not call an
environment "complex" from it without the numbers.

**Cap:** 60 seconds, 20000 rows per read. Cloud flows are counted for the environment,
not per table.

**Done:** a sized estimate, and the two or three tables to open first with
`what_runs_on_table`.

### 9. `impact_of_change` — before touching a column

`{ "table": "<logical name>", "column": "<logical name>" }`

What Dataverse tracks as dependent, what blocks deletion, and the step filters, cloud
flows and scripts that name the column.

**Cap:** 60 seconds, 500 flows, 1000 scripts. It cannot see plug-in or PCF code, canvas apps,
reports or external systems. Never tell a client that a column is safe to delete from an
empty result.

**Done:** a list of things to test or fix before the change.

---

## Reading empty results

The most common misreading on a live call: an empty result is not a failure.

| Result | What it usually means |
| --- | --- |
| `count: 0` + a hint | The window is genuinely empty, or a switch is off. Read the hint. |
| Trace tools empty | Check `get_org_automation_settings` first. |
| Flow tools empty | Check `flowRunHistory` in `get_org_automation_settings`. Run history covers solution-aware flows only. |
| `truncated` / `flowsScanTruncated` | You are looking at a **partial** answer. Narrow the window before quoting numbers. |

Every tool returns a structured error envelope — `{ error, hint, docsUrl }` —
rather than a raw exception. Known failure modes (missing privilege, feature
disabled, empty result) carry a specific hint. If you get a bare exception, that
is a bug worth reporting.

---

## What these tools do not do

- **They are read-only.** The client exposes only reads. Nothing here creates,
  updates or deletes anything in the org.
- **They do not map a whole environment.** `what_runs_on_table` and
  `analyze_business_rules` are one table each.
- **They complement rather than replace** Microsoft's
  [Dataverse MCP server](https://learn.microsoft.com/power-apps/maker/data-platform/data-platform-mcp)
  (data operations — query, create, update) and FlowAgent (which writes flows).
  Running this alongside the official server is a reasonable setup.
- **A cloud MCP host still sends tool JSON — including results — to the model
  vendor.** This process talks only to your org's Web API and Entra ID, but that
  is a statement about this process, not about your whole toolchain. Know which
  host you are running before you put a client's data through it.
