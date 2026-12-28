import { z } from "zod";
import { defineTool } from "./types.js";
import { errorEnvelope, toErrorEnvelope } from "../errors.js";
import { getDefaultClient, type DataverseClient } from "../dataverse/client.js";
import { expanded, getRows, hasMicrosoftPrefix, str, type Row } from "../dataverse/paging.js";

const DOCS_URL =
  "https://learn.microsoft.com/power-apps/maker/data-platform/define-rollup-fields#rollup-column-considerations";

const SCAN_BUDGET_MS = 60_000;
const MAX_ROWS = 20_000;
// Microsoft: more than 100 rollup columns in an environment can degrade performance.
const ROLLUP_WARNING = 100;
const SOURCE_CALCULATED = 1;
const SOURCE_ROLLUP = 2;

const METRICS = [
  "customColumns",
  "rollupColumns",
  "mainForms",
  "pluginSteps",
  "businessRules",
  "classicWorkflows",
] as const;
type Metric = (typeof METRICS)[number];

// workflow.category of activated definitions.
const PROCESS_CATEGORIES: Record<number, string> = {
  0: "classicWorkflows",
  1: "dialogs",
  2: "businessRules",
  3: "customActions",
  4: "businessProcessFlows",
  5: "cloudFlows",
};

const inputSchema = z.object({
  top: z
    .number()
    .int()
    .min(1)
    .max(25)
    .default(5)
    .describe("Tables to take from the top of each metric, 1–25 (default 5)."),
});

export type EnvironmentComplexityInput = z.infer<typeof inputSchema>;

export async function environmentComplexity(
  client: Pick<DataverseClient, "get">,
  input: EnvironmentComplexityInput,
  budgetMs = SCAN_BUDGET_MS,
): Promise<unknown> {
  const deadline = Date.now() + budgetMs;
  const notes: string[] = [];
  let failures = 0;
  let reads = 0;
  /** null = could not be read. A count from a partial read is noted as a lower bound. */
  const read = async (label: string, set: string, options: Parameters<typeof getRows>[2]): Promise<Row[] | null> => {
    reads++;
    try {
      const { rows, truncated } = await getRows(client, set, options, MAX_ROWS, deadline);
      if (truncated) notes.push(`${label}: read in part, counts are lower bounds.`);
      return rows;
    } catch (err) {
      failures++;
      notes.push(`${label} could not be read: ${toErrorEnvelope(err).error}`);
      return null;
    }
  };

  const tables = await read("Tables and columns", "EntityDefinitions", {
    select: ["LogicalName", "IsCustomEntity", "IsIntersect"],
    expand: "Attributes($select=LogicalName,AttributeOf,SourceType;$filter=IsCustomAttribute eq true)",
  });
  const forms = await read("Forms", "systemforms", {
    select: ["objecttypecode"],
    filter: "type eq 2 and formactivationstate eq 1",
  });
  const steps = await read("Plug-in steps", "sdkmessageprocessingsteps", {
    select: ["sdkmessageprocessingstepid", "ishidden"],
    // Large orgs have tens of thousands of Microsoft steps. Webhook steps have no plug-in type.
    filter:
      "statecode eq 0 and (_plugintypeid_value eq null or not startswith(plugintypeid/typename,'Microsoft.'))",
    expand: "plugintypeid($select=typename),sdkmessagefilterid($select=primaryobjecttypecode)",
  });
  const processes = await read("Processes and flows", "workflows", {
    select: ["category", "primaryentity"],
    filter: "type eq 1 and statecode eq 1",
  });
  const scripts = await read("JavaScript web resources", "webresourceset", {
    select: ["name"],
    filter: "webresourcetype eq 3",
  });
  const assemblies = await read("Plug-in assemblies", "pluginassemblies", {
    select: ["name"],
    filter: "ishidden/Value eq false",
  });
  const canvasApps = await read("Canvas apps", "canvasapps", { select: ["name"] });
  const modelApps = await read("Model-driven apps", "appmodules", { select: ["uniquename"] });

  if (failures === reads) {
    return errorEnvelope("Nothing in the environment could be read", {
      hint:
        `First failure: ${notes[0]} Check the connection with ping and get_org_automation_settings, ` +
        "and grant the connecting principal System Customizer.",
    });
  }

  const perTable = new Map<string, Record<Metric, number>>();
  const add = (table: unknown, metric: Metric, n = 1): void => {
    const name = str(table)?.toLowerCase();
    if (name === undefined || name === "none") return;
    const counts =
      perTable.get(name) ?? (Object.fromEntries(METRICS.map((m) => [m, 0])) as Record<Metric, number>);
    counts[metric] += n;
    perTable.set(name, counts);
  };

  // --- schema ---
  let calculated = 0;
  let customTables = 0;
  for (const t of tables ?? []) {
    const name = str(t["LogicalName"]) ?? "";
    if (t["IsIntersect"] === true) continue;
    if (t["IsCustomEntity"] === true && !hasMicrosoftPrefix(name)) customTables++;
    // AttributeOf marks a shadow column (lookup name, choice label), not one somebody added.
    const columns = expanded(t, "Attributes").filter(
      (a) => !a["AttributeOf"] && !hasMicrosoftPrefix(str(a["LogicalName"]) ?? ""),
    );
    add(name, "customColumns", columns.length);
    add(name, "rollupColumns", columns.filter((a) => Number(a["SourceType"]) === SOURCE_ROLLUP).length);
    calculated += columns.filter((a) => Number(a["SourceType"]) === SOURCE_CALCULATED).length;
  }
  for (const f of forms ?? []) add(f["objecttypecode"], "mainForms");

  // --- automation ---
  const customSteps = (steps ?? []).filter((s) => {
    const type = str((s["plugintypeid"] as Row | null | undefined)?.["typename"]) ?? "";
    const hidden = (s["ishidden"] as { Value?: boolean } | null | undefined)?.Value === true;
    return !hidden && !type.startsWith("Microsoft.");
  });
  for (const s of customSteps) {
    add((s["sdkmessagefilterid"] as Row | null | undefined)?.["primaryobjecttypecode"], "pluginSteps");
  }
  const processCounts = Object.fromEntries(Object.values(PROCESS_CATEGORIES).map((c) => [c, 0]));
  for (const p of processes ?? []) {
    const category = PROCESS_CATEGORIES[Number(p["category"])];
    if (category === undefined) continue;
    processCounts[category]!++;
    if (category === "businessRules" || category === "classicWorkflows") add(p["primaryentity"], category);
  }

  const sum = (metric: Metric): number => [...perTable.values()].reduce((n, c) => n + c[metric], 0);
  const custom = (rows: Row[] | null, column: string): number | null =>
    rows === null
      ? null
      : rows.filter((r) => {
          const name = str(r[column]) ?? "";
          return !hasMicrosoftPrefix(name) && !/^(microsoft|crm)\b/i.test(name);
        }).length;

  // --- hotspots: the leaders of each metric. There is no combined score. ---
  // A metric that could not be read is left out, never shown as 0.
  const unread = new Set<Metric>([
    ...(tables === null ? (["customColumns", "rollupColumns"] as const) : []),
    ...(forms === null ? (["mainForms"] as const) : []),
    ...(steps === null ? (["pluginSteps"] as const) : []),
    ...(processes === null ? (["businessRules", "classicWorkflows"] as const) : []),
  ]);
  const shown = METRICS.filter((m) => !unread.has(m));
  const topFor = new Map<string, Metric[]>();
  for (const metric of shown) {
    [...perTable]
      .filter(([, c]) => c[metric] > 0)
      .sort(([a, x], [b, y]) => y[metric] - x[metric] || a.localeCompare(b))
      .slice(0, input.top)
      .forEach(([table]) => topFor.set(table, [...(topFor.get(table) ?? []), metric]));
  }
  const hotspots = [...topFor]
    .map(([table, leads]) => ({
      table,
      topFor: leads,
      ...Object.fromEntries(shown.map((m) => [m, perTable.get(table)![m]])),
    }))
    .sort((a, b) => b.topFor.length - a.topFor.length || a.table.localeCompare(b.table));

  const rollups = tables === null ? null : sum("rollupColumns");
  if (rollups !== null && rollups > ROLLUP_WARNING) {
    notes.push(`${rollups} rollup columns: Microsoft warns of degraded performance above ${ROLLUP_WARNING}.`);
  }
  return {
    schema: {
      customTables: tables === null ? null : customTables,
      customColumns: tables === null ? null : sum("customColumns"),
      calculatedColumns: tables === null ? null : calculated,
      rollupColumns: rollups,
    },
    automation: {
      pluginAssemblies: custom(assemblies, "name"),
      pluginSteps: steps === null ? null : customSteps.length,
      ...(processes === null
        ? Object.fromEntries(Object.keys(processCounts).map((c) => [c, null]))
        : processCounts),
    },
    apps: {
      modelDrivenApps: custom(modelApps, "uniquename"),
      canvasApps: custom(canvasApps, "name"),
      javascriptWebResources: custom(scripts, "name"),
      mainForms: forms === null ? null : forms.length,
    },
    hotspots,
    notes: [
      "Counts show size, not quality. Names with a known Microsoft prefix are left out, except in forms and processes.",
      ...notes,
    ],
    ...(rollups !== null && rollups > ROLLUP_WARNING ? { docsUrl: DOCS_URL } : {}),
  };
}

export const environmentComplexityTool = defineTool({
  name: "environment_complexity",
  description:
    "Assessment: how big and how customized the environment is, for scoping and estimates. Counts " +
    "custom tables, columns, forms, plug-in steps, processes, cloud flows, apps and scripts, and " +
    "lists the tables that lead each count. Counts only: no score and no judgement of quality. " +
    "Cloud flows are counted for the environment, not per table: use what_runs_on_table. Read-only.",
  inputSchema,
  handler: async (input) => {
    try {
      return await environmentComplexity(getDefaultClient(), input);
    } catch (err) {
      return toErrorEnvelope(err);
    }
  },
});
