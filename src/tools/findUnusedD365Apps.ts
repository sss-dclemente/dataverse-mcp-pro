import { z } from "zod";
import { defineTool } from "./types.js";
import { errorEnvelope, toErrorEnvelope } from "../errors.js";
import { DataverseHttpError, getDefaultClient, type DataverseClient } from "../dataverse/client.js";
import { expanded, getRows, guidKey, str, type Row } from "../dataverse/paging.js";

const DOCS_URL =
  "https://learn.microsoft.com/power-apps/developer/data-platform/webapi/reference/retrievetotalrecordcount";

const SCAN_BUDGET_MS = 60_000;
const MAX_ROWS = 5000;
const MAX_COMPONENT_ROWS = 50_000;
const COUNT_CHUNK_SIZE = 50;
const CONCURRENCY = 4;
const MAX_TABLES_LISTED = 15;
const COMPONENT_TABLE = 1;
const COMPONENT_APP = 80;

// Anchors of packages Microsoft installs by itself: removal is refused, or they
// come back. Observed on a real tenant.
const PLATFORM_ANCHORS = new Set(
  [
    "msdyn_PowerAppsCheckerAnchor",
    "msdyn_FlowApprovals",
    "msdyn_AppDeploymentAnchor",
    "msdyn_AISolutionAnchor",
    "msdyn_ContextualHelpAnchor",
    "msdyn_AppProfileManagerAnchor",
    "DataverseAccelerator_Anchor",
    "MicrosoftDataflowAnchor",
    "PowerAppsSharePointIntegrationApp_Anchor",
    "PowerPlatformEnvironmentSettingsApp_Anchor",
    "PowerPlatformAppAgentsApp_Anchor",
    "PowerAppsUXAgentApp_Anchor",
    "MCPPlatform_Anchor",
    "DataValidationApp_Anchor",
  ].map((s) => s.toLowerCase()),
);

// Dynamics 365 business tables that metadata reports as standard, not custom.
// Several apps share them, so rows there prove some app is in use, not which.
const BUSINESS_TABLES = new Set([
  "lead", "opportunity", "quote", "salesorder", "invoice", "product", "pricelevel",
  "competitor", "incident", "entitlement", "contract", "campaign", "list",
]);

const inputSchema = z.object({
  lightMaxRows: z
    .number()
    .int()
    .min(0)
    .max(1000)
    .default(10)
    .describe(
      "An app whose largest own table has at most this many rows is 'light' (seed or " +
        "configuration data), 0–1000 (default 10).",
    ),
  includeInUse: z
    .boolean()
    .default(false)
    .describe("Also list app groups classified in-use or platform. Defaults to false."),
});

export type FindUnusedD365AppsInput = z.infer<typeof inputSchema>;

export type Verdict =
  | "probably-unused"
  | "light"
  | "inconclusive"
  | "no-signal"
  | "in-use"
  | "platform";

const VERDICT_ORDER: Verdict[] = [
  "probably-unused",
  "light",
  "inconclusive",
  "no-signal",
  "in-use",
  "platform",
];

interface TableCount {
  table: string;
  /** null = could not be counted. */
  rows: number | null;
  /** `rows` is a lower bound: the snapshot gave 0 or nothing, yet a row exists. */
  atLeast?: true;
}

/** Pure verdict from what was counted. */
export function classify(
  own: TableCount[],
  businessTablesWithRows: string[],
  hasPlatformAnchor: boolean,
  hasInstallHistory: boolean,
  lightMaxRows: number,
): { verdict: Verdict; reason: string } {
  const counted = own.filter((t) => t.rows !== null);
  const max = Math.max(0, ...counted.map((t) => t.rows ?? 0));
  if (counted.some((t) => t.atLeast === true)) {
    return { verdict: "in-use", reason: "an own table has rows the last count snapshot does not show" };
  }
  if (max > lightMaxRows) return { verdict: "in-use", reason: `largest own table has ${max} rows` };
  if (hasPlatformAnchor) {
    return { verdict: "platform", reason: "installed by the platform; it cannot be removed or comes back" };
  }
  if (counted.length === 0) {
    return {
      verdict: "no-signal",
      reason:
        own.length === 0
          ? "no custom table belongs to this app alone, so row counts say nothing"
          : "none of its own tables could be counted",
    };
  }
  if (businessTablesWithRows.length > 0) {
    return {
      verdict: "inconclusive",
      reason: `own tables are empty or nearly so, but its solutions include shared business tables with rows: ${businessTablesWithRows.join(", ")}`,
    };
  }
  if (!hasInstallHistory) {
    return {
      verdict: "inconclusive",
      reason:
        "own tables are empty or nearly so, but no install history says which other solutions came with the app",
    };
  }
  // An uncounted table may hold the data: never call the app unused past it.
  if (counted.length < own.length) {
    return {
      verdict: "inconclusive",
      reason: `${own.length - counted.length} of ${own.length} own tables could not be counted`,
    };
  }
  return max === 0
    ? { verdict: "probably-unused", reason: `all ${own.length} own tables are empty` }
    : { verdict: "light", reason: `largest own table has ${max} rows: seed or configuration data?` };
}

/**
 * Solutions installed together: rows of one run share msdyn_correlationid (the
 * all-zero id is a catch-all) or msdyn_packagename, which is often blank.
 */
export function installRuns(history: Row[], installed: ReadonlySet<string>): Set<string>[] {
  const runs = new Map<string, Set<string>>();
  for (const row of history) {
    if (row["msdyn_operation"] != null && Number(row["msdyn_operation"]) !== 0) continue; // 0 = Import
    if (row["msdyn_result"] === false) continue;
    const solution = str(row["msdyn_name"])?.toLowerCase();
    if (solution === undefined || !installed.has(solution)) continue;
    const correlation = guidKey(row["msdyn_correlationid"]);
    const keys = [
      /[1-9a-f]/.test(correlation) ? `run:${correlation}` : null,
      // A solution imported on its own is a run of one: its history is known.
      `solution:${solution}`,
      str(row["msdyn_packagename"]) ? `package:${str(row["msdyn_packagename"])!.toLowerCase()}` : null,
    ];
    for (const key of keys) {
      if (key === null) continue;
      runs.set(key, (runs.get(key) ?? new Set()).add(solution));
    }
  }
  return [...runs.values()];
}

/** RetrieveTotalRecordCount body: parallel Keys / Values arrays. */
function parseCounts(body: unknown): Map<string, number> {
  const counts = new Map<string, number>();
  const collection = (body as { EntityRecordCountCollection?: { Keys?: unknown; Values?: unknown } })
    ?.EntityRecordCountCollection;
  if (Array.isArray(collection?.Keys) && Array.isArray(collection.Values)) {
    for (const [i, key] of collection.Keys.entries()) {
      const n = Number(collection.Values[i]);
      if (typeof key === "string" && Number.isFinite(n)) counts.set(key.toLowerCase(), n);
    }
  }
  return counts;
}

async function pool<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item);
    }),
  );
}

interface TableDef {
  id: string;
  name: string;
  entitySet: string;
  primaryId: string;
}

/**
 * Row counts from the platform's snapshot (up to 24h old). Every 0 or missing
 * count is confirmed with a one-row read, which is what decides "unused".
 */
async function countTables(
  client: Pick<DataverseClient, "get">,
  tables: TableDef[],
  deadline: number,
): Promise<Map<string, TableCount>> {
  const timeoutMs = (): number => Math.max(1, deadline - Date.now());
  const snapshot = new Map<string, number>();
  const chunks: string[][] = [];
  for (let i = 0; i < tables.length; i += COUNT_CHUNK_SIZE) {
    chunks.push(tables.slice(i, i + COUNT_CHUNK_SIZE).map((t) => t.name));
  }
  await pool(chunks, async (chunk) => {
    let names = chunk;
    while (names.length > 0 && Date.now() < deadline) {
      try {
        const body = await client.get<unknown>(
          `RetrieveTotalRecordCount(EntityNames=@n)?@n=${encodeURIComponent(JSON.stringify(names))}`,
          { timeoutMs: timeoutMs() },
        );
        for (const [name, count] of parseCounts(body)) snapshot.set(name, count);
        return;
      } catch (err) {
        // One table the function refuses fails its whole batch, and metadata does
        // not flag it. Drop the one the message names; otherwise read one by one.
        const message = toErrorEnvelope(err).error.toLowerCase();
        const refused = names.find((n) => message.includes(`entity ${n} `));
        if (refused === undefined) return;
        names = names.filter((n) => n !== refused);
      }
    }
  });

  const counts = new Map<string, TableCount>();
  await pool(tables, async (t) => {
    const count = snapshot.get(t.name);
    if (count !== undefined && count > 0) {
      counts.set(t.id, { table: t.name, rows: count });
      return;
    }
    counts.set(t.id, { table: t.name, rows: null });
    if (Date.now() >= deadline) return;
    try {
      const page = await client.get<{ value?: unknown[] }>(t.entitySet, {
        select: [t.primaryId],
        top: 1,
        timeoutMs: timeoutMs(),
      });
      if (!Array.isArray(page.value)) return;
      const hasRow = page.value.length > 0;
      counts.set(t.id, {
        table: t.name,
        rows: hasRow ? 1 : 0,
        ...(hasRow ? { atLeast: true as const } : {}),
      });
    } catch {
      // stays null: not counted
    }
  });
  return counts;
}

export async function findUnusedD365Apps(
  client: Pick<DataverseClient, "get">,
  input: FindUnusedD365AppsInput,
  budgetMs = SCAN_BUDGET_MS,
): Promise<unknown> {
  const deadline = Date.now() + budgetMs;
  const notes: string[] = [];
  try {
    // --- managed solutions, and the apps and tables in them ---
    const solutionRows = await getRows(
      client,
      "solutions",
      { select: ["solutionid", "uniquename", "friendlyname"], filter: "ismanaged eq true" },
      MAX_ROWS,
      deadline,
    );
    const solutionKeyById = new Map<string, string>();
    const solutionNames = new Map<string, string>();
    for (const s of solutionRows.rows) {
      const unique = str(s["uniquename"]);
      if (unique === null) continue;
      solutionKeyById.set(guidKey(s["solutionid"]), unique.toLowerCase());
      solutionNames.set(unique.toLowerCase(), unique);
    }

    const appRows = await getRows(
      client,
      "appmodules",
      {
        select: ["appmoduleid", "name", "uniquename"],
        expand: "appmoduleroles_association($select=roleid)",
      },
      MAX_ROWS,
      deadline,
    );
    const apps = new Map(appRows.rows.map((a) => [guidKey(a["appmoduleid"]), a]));

    const components = await getRows(
      client,
      "solutioncomponents",
      {
        select: ["objectid", "componenttype", "_solutionid_value"],
        filter: `componenttype eq ${COMPONENT_TABLE} or componenttype eq ${COMPONENT_APP}`,
      },
      MAX_COMPONENT_ROWS,
      deadline,
    );
    const tablesBySolution = new Map<string, Set<string>>();
    const appSolutions = new Map<string, Set<string>>();
    for (const c of components.rows) {
      const solution = solutionKeyById.get(guidKey(c["_solutionid_value"]));
      if (solution === undefined) continue; // unmanaged
      const id = guidKey(c["objectid"]);
      const [map, key, value] =
        Number(c["componenttype"]) === COMPONENT_APP
          ? [appSolutions, id, solution]
          : [tablesBySolution, solution, id];
      map.set(key, (map.get(key) ?? new Set()).add(value));
    }
    const managedApps = [...appSolutions.keys()].filter((id) => apps.has(id));
    const inputsTruncated = solutionRows.truncated || appRows.truncated || components.truncated;
    if (inputsTruncated) {
      // A missing component could be the table that holds the data.
      return errorEnvelope("The solution inventory could not be read in full", {
        hint:
          "A verdict from a partial inventory could call an app unused when it is not. " +
          "The scan stops at 60s or 50000 components; retry when the org is less busy.",
      });
    }
    if (managedApps.length === 0) {
      return {
        appsScanned: 0,
        groups: [],
        notes,
        hint:
          "No model-driven app was found in a managed solution. Apps built in this org " +
          "(unmanaged) are out of scope, and apps not shared with the connecting principal may be hidden.",
      };
    }

    // --- install runs ---
    const select = [
      "msdyn_name",
      "msdyn_packagename",
      "msdyn_operation",
      "msdyn_result",
      "msdyn_correlationid",
    ];
    let runs: Set<string>[] = [];
    try {
      const history = await getRows(
        client,
        "msdyn_solutionhistories",
        { select, filter: "msdyn_operation eq 0" },
        MAX_COMPONENT_ROWS,
        deadline,
      ).catch(() =>
        // Virtual table: its provider does not support every filter.
        getRows(client, "msdyn_solutionhistories", { select }, MAX_COMPONENT_ROWS, deadline),
      );
      if (history.truncated) notes.push("Solution history was read in part; some groups may be split.");
      runs = installRuns(history.rows, new Set(solutionNames.keys()));
    } catch (err) {
      notes.push(
        `Solution history could not be read (${toErrorEnvelope(err).error}): without it ` +
          "no app can be called unused.",
      );
    }

    // --- group apps that share a solution or an install run ---
    const seeds = new Set(managedApps.flatMap((id) => [...appSolutions.get(id)!]));
    const parent = new Map([...seeds].map((s) => [s, s]));
    const find = (s: string): string => {
      let root = s;
      while (parent.get(root) !== root) root = parent.get(root)!;
      return root;
    };
    const join = (solutions: Iterable<string>): void => {
      const [first, ...rest] = [...solutions].filter((s) => seeds.has(s));
      if (first !== undefined) for (const s of rest) parent.set(find(s), find(first));
    };
    for (const id of managedApps) join(appSolutions.get(id)!);
    for (const run of runs) join(run);

    interface Group {
      apps: string[];
      solutions: Set<string>;
      tables: Set<string>;
      hasHistory: boolean;
    }
    const groups = new Map<string, Group>();
    for (const id of managedApps) {
      const root = find([...appSolutions.get(id)!][0]!);
      let group = groups.get(root);
      if (group === undefined) {
        group = { apps: [], solutions: new Set(), tables: new Set(), hasHistory: false };
        groups.set(root, group);
      }
      group.apps.push(id);
    }
    for (const seed of seeds) groups.get(find(seed))!.solutions.add(seed);
    for (const [root, group] of groups) {
      for (const run of runs) {
        if ([...run].some((s) => seeds.has(s) && find(s) === root)) {
          group.hasHistory = true;
          for (const s of run) group.solutions.add(s);
        }
      }
      for (const s of group.solutions) for (const t of tablesBySolution.get(s) ?? []) group.tables.add(t);
    }
    const tableGroups = new Map<string, number>();
    for (const g of groups.values()) {
      for (const t of g.tables) tableGroups.set(t, (tableGroups.get(t) ?? 0) + 1);
    }

    // --- tables ---
    const metadata = await client.get<{ value?: Row[] }>("EntityDefinitions", {
      select: [
        "MetadataId",
        "LogicalName",
        "EntitySetName",
        "PrimaryIdAttribute",
        "IsCustomEntity",
        "IsIntersect",
        "TableType",
      ],
      timeoutMs: Math.max(1, deadline - Date.now()),
    });
    const own = new Map<string, TableDef>();
    const business = new Map<string, TableDef>();
    for (const m of metadata.value ?? []) {
      const id = guidKey(m["MetadataId"]);
      if (!tableGroups.has(id) || m["IsIntersect"] === true || m["TableType"] === "Virtual") continue;
      const name = str(m["LogicalName"]);
      const entitySet = str(m["EntitySetName"]);
      const primaryId = str(m["PrimaryIdAttribute"]);
      if (name === null || entitySet === null || primaryId === null) continue;
      const def = { id, name, entitySet, primaryId };
      if (m["IsCustomEntity"] !== true) {
        if (BUSINESS_TABLES.has(name)) business.set(id, def);
      } else if (tableGroups.get(id) === 1) {
        // A table in two groups can hold either one's data.
        own.set(id, def);
      }
    }
    const counts = await countTables(client, [...own.values(), ...business.values()], deadline);
    if (Date.now() >= deadline) {
      notes.push("The 60s budget ran out: tables not counted in time leave their app inconclusive or no-signal.");
    }

    // --- verdicts ---
    const rows = (t: TableCount): number => t.rows ?? -1;
    const results = [...groups.values()].map((group) => {
      const ids = [...group.tables];
      const ownCounts = ids
        .filter((id) => own.has(id))
        .map((id) => counts.get(id)!)
        .sort((a, b) => rows(b) - rows(a) || a.table.localeCompare(b.table));
      const businessWithRows = ids
        .filter((id) => business.has(id) && (counts.get(id)?.rows ?? 0) > 0)
        .map((id) => business.get(id)!.name)
        .sort();
      const { verdict, reason } = classify(
        ownCounts,
        businessWithRows,
        [...group.solutions].some((s) => PLATFORM_ANCHORS.has(s)),
        group.hasHistory,
        input.lightMaxRows,
      );
      return {
        verdict,
        reason,
        apps: group.apps
          .map((id) => ({
            name: str(apps.get(id)!["name"]) ?? id,
            uniqueName: str(apps.get(id)!["uniquename"]),
            sharedWithRoles: expanded(apps.get(id), "appmoduleroles_association").length,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        solutions: [...group.solutions].map((s) => solutionNames.get(s)!).sort(),
        ownTableCount: ownCounts.length,
        ownTables: ownCounts.slice(0, MAX_TABLES_LISTED),
        ...(ownCounts.length > MAX_TABLES_LISTED ? { ownTablesTruncated: true } : {}),
        sharedTableCount: ids.filter((id) => (tableGroups.get(id) ?? 0) > 1).length,
      };
    });
    results.sort(
      (a, b) =>
        VERDICT_ORDER.indexOf(a.verdict) - VERDICT_ORDER.indexOf(b.verdict) ||
        a.apps[0]!.name.localeCompare(b.apps[0]!.name),
    );
    const totals = Object.fromEntries(
      VERDICT_ORDER.map((v) => [v, results.filter((r) => r.verdict === v).length]),
    );
    const listed = input.includeInUse
      ? results
      : results.filter((r) => r.verdict !== "in-use" && r.verdict !== "platform");

    return {
      appsScanned: managedApps.length,
      totals,
      groups: listed,
      notes: [
        "Row counts are the only evidence: no usage telemetry is readable through the Web API. " +
          "Confirm with the business before uninstalling; uninstalling a managed solution deletes its data.",
        ...notes,
      ],
      summary: [
        `**${managedApps.length} managed model-driven apps in ${results.length} install groups**`,
        ...listed.map((r) => `- ${r.verdict}: ${r.apps.map((a) => a.name).join(", ")} (${r.reason})`),
        ...(input.includeInUse
          ? []
          : [`- Not listed: ${totals["in-use"]} in use, ${totals["platform"]} platform`]),
      ].join("\n"),
    };
  } catch (err) {
    if (err instanceof DataverseHttpError && err.status === 403) {
      return errorEnvelope(err.dataverseMessage ?? err.message, {
        hint:
          "The scan requires read privilege on Solution, Solution Component and Model-driven App, " +
          "and on the apps' own tables. Grant the connecting principal System Administrator or " +
          "System Customizer.",
        docsUrl: DOCS_URL,
      });
    }
    return toErrorEnvelope(err);
  }
}

export const findUnusedD365AppsTool = defineTool({
  name: "find_unused_d365_apps",
  description:
    "Assessment: which installed apps nobody uses. Maps model-driven apps in managed solutions to " +
    "the solutions installed with them (solution history) and to the tables only they contain, " +
    "then classifies each install group by row counts: probably-unused, light, inconclusive, " +
    "no-signal, in-use or platform. Row counts are the only evidence, so 'probably-unused' is a " +
    "lead to confirm, not a decision to uninstall. Read-only.",
  inputSchema,
  handler: async (input) => {
    try {
      return await findUnusedD365Apps(getDefaultClient(), input);
    } catch (err) {
      return toErrorEnvelope(err);
    }
  },
});
