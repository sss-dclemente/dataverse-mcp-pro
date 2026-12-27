# dataverse-ops-mcp

TypeScript MCP server for Microsoft Dataverse diagnostics. Runs over **stdio**
inside the user's MCP host (Claude Desktop, Claude Code, Grok, etc.) from source
(`npm run build` → `dist/server.js`) or from npm as
`@simplesmoothsafe/dataverse-ops-mcp`, published with provenance on `v*` tags.

## Runtime & toolchain

- Node **20+**, TypeScript **strict**, **ESM only** (`"type": "module"`, NodeNext resolution).
- MCP SDK: `@modelcontextprotocol/sdk` with the stdio transport.
- Dataverse **Web API v9.2** called via native `fetch`. No heavy SDK dependencies.
- Runtime deps: MCP SDK + `zod` only, plus `@azure/identity` (lazy-imported, needed
  for the DefaultAzureCredential fallback). Do not add others without strong reason.
- Tests: `vitest`. Mock Dataverse responses with fixtures under `tests/fixtures/`.
  CI is this fixture suite plus `tsc` — it does not talk to a live org.

## Authentication

User-supplied connection, two modes, resolved in `src/dataverse/client.ts`:

1. Client credentials from env: `DATAVERSE_URL`, `CLIENT_ID`, `CLIENT_SECRET`, `TENANT_ID`.
2. Fallback: `DefaultAzureCredential` (`@azure/identity`, dynamic import) when the
   secret vars are absent — `DATAVERSE_URL` is always required.

Tokens are cached in memory until near expiry. Requests retry on 429 honoring
`Retry-After`. **Never** log tokens or secrets.

## Privacy

There is no middleman: this process talks to the org Web API and Entra ID only.
A cloud MCP host still sends tool JSON (including tool results) to the model
vendor. No telemetry, ever — do not add analytics or any outbound call besides
Dataverse and Entra ID. The project is MIT-licensed and every tool is free;
there is no licensing gate — do not reintroduce one.

## Architecture

- `src/server.ts` — stdio bootstrap; registers every tool from `src/tools/index.ts`.
- `src/tools/<toolName>.ts` — **one file per tool**, exporting
  `{ name, description, inputSchema (zod), handler }`.
- `src/dataverse/client.ts` — thin Web API client (auth, retry, `$select`/`$filter`/`$top`).
- `src/dataverse/paging.ts` — `@odata.nextLink` paging with a row cap and deadline.
- `src/errors.ts` — error envelope `{ error, hint, docsUrl }`. Handlers return this
  shape on failure; never let raw exceptions escape to the host.

## Tool conventions

- Every tool returns **structured JSON**, never raw Dataverse payloads. Map/trim
  fields explicitly; truncate long text (e.g. exception details) into dedicated
  excerpt fields.
- Validate input with zod; apply defaults and max bounds in the schema.
- Known failure modes (403 missing privilege, feature disabled in org, empty
  results) get a specific `hint` + `docsUrl`, not a generic error.

## Consultant jobs

The 24 tools exist; the routing does not. A consultant uses four to six of them,
and which four depends on the job. `docs/consultants.md` holds the three
playbooks — **Go-live**, **Incident**, **Assessment** — with order, arguments,
what "done" looks like, and the cap on each result. Keep that page in step with
tool behaviour: a playbook that lies is worse than no playbook.

Each tool's `description` opens by naming the job it belongs to, because the MCP
host shows descriptions and nothing else. Preserve that lead when editing a
description, and do not let it drift from what the handler actually does.

- **`detect_automation_loops` is banned from demos, first passes and triage**
  until a live org has shown the guarded scan returns. It lists activated cloud
  flows up to `maxFlows` (10–1000, default 500; `truncated` when the cap is hit
  or a further `@odata.nextLink` is left unread) **without** `clientdata`, then
  reads each definition by id. It does not page. Each Web API call aborts after
  20s and the scan stops after 60s (`timedOut`); definitions over 4,000,000
  characters or 25,000 walked actions set `skippedOversized`. The **840s** hang
  was one list query that selected `clientdata` and had no deadline, on an org
  where only **one** flow matched the filter — not a flow-count problem, and
  not something `maxFlows` fixes. The walk is depth-capped and cycle search is
  length-capped; neither is that one-flow hang. Do not replace the guards with
  a new detection algorithm. Run it only on a written client request.
- **An empty result with a hint is a successful run**, not a broken tool. Trace
  tools return nothing when plug-in trace logging is off; flow tools cover
  solution-aware flows only. `get_org_automation_settings` is what tells you
  which case you are in, so it comes early in Go-live.
- **Honour the caps in what you claim.** `what_runs_on_table` scans cloud-flow
  definitions to 500 and sets `flowsScanTruncated`; `analyze_flow_runs` reads one
  500-row elastic page and sets `truncated`. It maps one table, never a whole
  environment — do not reintroduce a complete-automation-graph claim.
- **Access and unused-app verdicts must not outrun the evidence.**
  `check_user_access` reports the platform's verdict; its own explanation never
  overrides it. `find_unused_d365_apps` has row counts only, so it never says more
  than "probably unused", and not even that when a table went uncounted.
  `audit_roles_and_sharing` counts are lower bounds when `truncated`.
- **`get_solution_layers` must not assert managed/unmanaged status for lower
  layers.** The layer table carries no such flag.

## Style

- Minimal, YAGNI. No speculative abstractions, no plugin systems, no config
  files beyond env vars. Prefer plain functions over classes.
- Small modules; if a helper is used by one tool, it lives in that tool's file.
- Comments only for non-obvious constraints (API quirks, OData escaping, etc.).

## tsconfig guidance

Keep `tsconfig.json` aligned with:

- `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"target": "ES2022"`.
- `"strict": true` plus `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`.
- `"outDir": "dist"`, declarations on. Only `src/` is compiled; tests are
  type-checked by vitest, not shipped.
- ESM means local imports use explicit `.js` extensions in source.

## Commands

- `npm run build` — tsc to `dist/`.
- `npm test` — vitest run.
- `npm run dev` — run the server from source with tsx.

## Definition of done — for every tool

1. Input schema in zod with defaults + bounds, exercised by at least one test.
2. Fixture-based tests under `tests/` covering happy path and the tool's known
   failure modes (fixtures in `tests/fixtures/`).
3. Doc page stub at `docs/tools/<tool_name>.md` (inputs table, example call,
   example output, common errors).
4. Registered in `src/tools/index.ts`; `npm run build` and `npm test` green.
