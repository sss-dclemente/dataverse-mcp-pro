import { z } from "zod";
import { defineTool } from "./types.js";
import { errorEnvelope, toErrorEnvelope } from "../errors.js";
import { DataverseTimeoutError, getDefaultClient, type DataverseClient } from "../dataverse/client.js";
import { expanded, getRows, getRowsByIds, guidKey, str, type Row } from "../dataverse/paging.js";

const DOCS_URL = "https://learn.microsoft.com/power-apps/maker/data-platform/solution-history";

const SCAN_BUDGET_MS = 60_000;
const MAX_ROWS = 5000;
const MAX_HISTORY = 20_000;
const MAX_OPERATIONS = 100;
const ERROR_MAX_CHARS = 300;

const inputSchema = z.object({
  hoursBack: z
    .number()
    .int()
    .min(1)
    .max(4320)
    .default(24)
    .describe("How far back to look, 1–4320 hours (default 24). Solution history is kept for 180 days."),
  top: z.number().int().min(1).max(500).default(100).describe("Maximum changes listed, 1–500 (default 100)."),
});

export type WhatChangedInput = z.infer<typeof inputSchema>;

// msdyn_operation values that change the environment; exports do not.
const OPERATIONS: Record<number, string> = { 0: "import", 1: "uninstall", 4: "publish all" };
const SUBOPERATIONS: Record<number, string> = { 1: "new", 2: "upgrade", 3: "update", 4: "delete", 5: "upgrade" };
const PROCESS_TYPES: Record<number, string> = {
  0: "classic workflow",
  1: "dialog",
  2: "business rule",
  3: "custom action",
  4: "business process flow",
  5: "cloud flow",
  6: "desktop flow",
  7: "AI flow",
};

/** Tables with modifiedon and _modifiedby_value, and the column that names the row. */
const SOURCES: Array<{ type: string; set: string; id: string; name: string; filter?: string }> = [
  { type: "process", set: "workflows", id: "workflowid", name: "name", filter: "type eq 1" },
  { type: "plug-in step", set: "sdkmessageprocessingsteps", id: "sdkmessageprocessingstepid", name: "name" },
  { type: "plug-in assembly", set: "pluginassemblies", id: "pluginassemblyid", name: "name" },
  { type: "web resource", set: "webresourceset", id: "webresourceid", name: "name" },
  { type: "view", set: "savedqueries", id: "savedqueryid", name: "name" },
  { type: "security role", set: "roles", id: "roleid", name: "name", filter: "_parentroleid_value eq null" },
  { type: "model-driven app", set: "appmodules", id: "appmoduleid", name: "name" },
  {
    type: "environment variable",
    set: "environmentvariabledefinitions",
    id: "environmentvariabledefinitionid",
    name: "schemaname",
  },
  {
    type: "environment variable value",
    set: "environmentvariablevalues",
    id: "environmentvariablevalueid",
    name: "schemaname",
  },
  {
    type: "connection reference",
    set: "connectionreferences",
    id: "connectionreferenceid",
    name: "connectionreferencelogicalname",
  },
];

interface Change {
  when: string;
  type: string;
  name: string;
  id: string | null;
  action: "created" | "modified";
  by: string | null;
}

export async function whatChanged(
  client: Pick<DataverseClient, "get">,
  input: WhatChangedInput,
  now = Date.now(),
  budgetMs = SCAN_BUDGET_MS,
): Promise<unknown> {
  const deadline = Date.now() + budgetMs;
  const since = new Date(now - input.hoursBack * 3_600_000).toISOString();
  const sinceMs = Date.parse(since);
  const notes: string[] = [];
  let failures = 0;
  const attempt = async (label: string, read: () => Promise<{ rows: Row[]; truncated: boolean }>): Promise<Row[]> => {
    try {
      const { rows, truncated } = await read();
      if (truncated) notes.push(`${label}: read in part, some changes may be missing.`);
      return rows;
    } catch (err) {
      failures++;
      notes.push(
        err instanceof DataverseTimeoutError
          ? `${label}: not read, the scan ran out of time.`
          : `${label} could not be read: ${toErrorEnvelope(err).error}`,
      );
      return [];
    }
  };

  // --- solution imports, uninstalls and publish-all ---
  const failuresBefore = failures;
  // No date filter: this virtual table answers one with the wrong rows and no error.
  const history = await attempt("Solution history", () =>
    getRows(
      client,
      "msdyn_solutionhistories",
      {
        select: [
          "msdyn_name",
          "msdyn_solutionversion",
          "msdyn_operation",
          "msdyn_suboperation",
          "msdyn_result",
          "msdyn_ismanaged",
          "msdyn_starttime",
          "msdyn_endtime",
          "msdyn_exceptionmessage",
        ],
      },
      MAX_HISTORY,
      deadline,
    ),
  );
  const historyRead = failures === failuresBefore;
  const operations = history
    .filter((h) => OPERATIONS[Number(h["msdyn_operation"])] !== undefined)
    .map((h) => {
      const start = str(h["msdyn_starttime"]);
      const end = str(h["msdyn_endtime"]);
      const failed = h["msdyn_result"] === false;
      const kind = SUBOPERATIONS[Number(h["msdyn_suboperation"])];
      return {
        when: start ?? "",
        operation: OPERATIONS[Number(h["msdyn_operation"])]!,
        ...(kind === undefined ? {} : { kind }),
        solution: str(h["msdyn_name"]),
        version: str(h["msdyn_solutionversion"]),
        managed: h["msdyn_ismanaged"] === true,
        // Without an end time the operation is still running or never closed.
        result: end === null ? "not finished" : failed ? "failed" : "succeeded",
        ...(failed && str(h["msdyn_exceptionmessage"]) !== null
          ? { error: str(h["msdyn_exceptionmessage"])!.slice(0, ERROR_MAX_CHARS) }
          : {}),
        startMs: Date.parse(start ?? ""),
        endMs: end === null ? Number.NaN : Date.parse(end),
      };
    })
    // One that began earlier and ended inside the window also changed things in it.
    .filter((o) => o.startMs >= sinceMs || o.endMs >= sinceMs)
    .sort((a, b) => b.startMs - a.startMs);

  // --- components, by their last change ---
  const changes: Change[] = [];
  const push = (row: Row, type: string, id: string, name: string, created: string, modified: string): void => {
    const when = str(row[modified]);
    if (when === null) return;
    const createdOn = Date.parse(str(row[created]) ?? "");
    changes.push({
      when,
      type,
      name: str(row[name]) ?? "(unnamed)",
      id: str(row[id]),
      action: createdOn >= sinceMs ? "created" : "modified",
      by: str(row["_modifiedby_value"]),
    });
  };
  for (const s of SOURCES) {
    const rows = await attempt(s.type, () =>
      getRows(
        client,
        s.set,
        {
          select: [s.id, s.name, "createdon", "modifiedon", "_modifiedby_value", ...(s.type === "process" ? ["category"] : [])],
          filter: `modifiedon ge ${since}${s.filter === undefined ? "" : ` and ${s.filter}`}`,
          orderby: "modifiedon desc", // so a partial read keeps the newest
        },
        MAX_ROWS,
        deadline,
      ),
    );
    for (const row of rows) {
      const type = s.type === "process" ? (PROCESS_TYPES[Number(row["category"])] ?? s.type) : s.type;
      push(row, type, s.id, s.name, "createdon", "modifiedon");
    }
  }
  // Metadata queries reject ge with HTTP 501; gt works.
  const tables = await attempt("Tables and columns", () =>
    getRows(
      client,
      "EntityDefinitions",
      {
        select: ["MetadataId", "LogicalName", "CreatedOn", "ModifiedOn"],
        expand: `Attributes($select=MetadataId,LogicalName,AttributeOf,CreatedOn,ModifiedOn;$filter=ModifiedOn gt ${since})`,
      },
      Number.MAX_SAFE_INTEGER,
      deadline,
    ),
  );
  for (const t of tables) {
    if (Date.parse(str(t["ModifiedOn"]) ?? "") >= sinceMs) {
      push(t, "table", "MetadataId", "LogicalName", "CreatedOn", "ModifiedOn");
    }
    for (const a of expanded(t, "Attributes")) {
      if (a["AttributeOf"]) continue; // shadow column
      push(
        { ...a, LogicalName: `${String(t["LogicalName"])}.${String(a["LogicalName"])}` },
        "column",
        "MetadataId",
        "LogicalName",
        "CreatedOn",
        "ModifiedOn",
      );
    }
  }

  if (failures === SOURCES.length + 2) {
    return errorEnvelope("No change could be read", {
      hint: `First failure: ${notes[0]} Grant the connecting principal System Customizer or System Administrator.`,
      docsUrl: DOCS_URL,
    });
  }

  // An import touches every component in the solution. Those changes are the import.
  const solutionWindows = operations.filter((o) => o.operation !== "publish all" && !Number.isNaN(o.endMs));
  const unfinished = operations.filter((o) => o.operation !== "publish all" && Number.isNaN(o.endMs)).length;
  if (unfinished > 0) {
    // It may have died long ago, so it cannot claim every later change.
    notes.push(`${unfinished} imports or uninstalls have no end time: what they changed is listed under directChanges.`);
  }
  const direct = changes.filter((c) => {
    const at = Date.parse(c.when);
    // modifiedon has no milliseconds: allow one second on each side.
    return !solutionWindows.some((o) => at >= o.startMs - 1000 && at <= o.endMs + 1000);
  });
  direct.sort((a, b) => b.when.localeCompare(a.when) || a.name.localeCompare(b.name));
  const byType: Record<string, number> = {};
  for (const c of direct) byType[c.type] = (byType[c.type] ?? 0) + 1;

  const items = direct.slice(0, input.top);
  const userNames = new Map<string, string | null>();
  const userIds = items.flatMap((c) => (c.by === null ? [] : [guidKey(c.by)]));
  for (const u of await attempt("User names", () =>
    getRowsByIds(
      client,
      "systemusers",
      "systemuserid",
      userIds,
      { select: ["systemuserid", "fullname"] },
      input.top,
      deadline,
    ),
  )) {
    userNames.set(guidKey(u["systemuserid"]), str(u["fullname"]));
  }

  return {
    since,
    solutionOperations: historyRead
      ? {
          total: operations.length,
          items: operations.slice(0, MAX_OPERATIONS).map(({ startMs: _s, endMs: _e, ...o }) => o),
        }
      : null,
    directChanges: { total: direct.length, byType, items: items.map((c) => ({ ...c, by: userNames.get(guidKey(c.by)) ?? null })) },
    changesDuringSolutionOperations: changes.length - direct.length,
    notes: [
      "Components show their last change only: earlier changes, deletions and previous values are not here. " +
        "Forms, canvas apps and role assignments are not covered.",
      ...notes,
    ],
    ...(operations.length === 0 && direct.length === 0 && notes.length === 0
      ? { hint: `Nothing changed in the last ${input.hoursBack} hours. Try a larger hoursBack.` }
      : {}),
  };
}

export const whatChangedTool = defineTool({
  name: "what_changed",
  description:
    "Incident: what changed in the environment before it broke. Timeline of solution imports, " +
    "upgrades and uninstalls, and of components changed outside them: flows, workflows, business " +
    "rules, plug-in steps and assemblies, web resources, views, roles, apps, environment variables, " +
    "connection references, tables and columns, with who changed them. Shows only the last change " +
    "of each component, not deletions or old values. Read-only.",
  inputSchema,
  handler: async (input) => {
    try {
      return await whatChanged(getDefaultClient(), input);
    } catch (err) {
      return toErrorEnvelope(err);
    }
  },
});
