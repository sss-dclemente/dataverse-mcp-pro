import { z } from "zod";
import { defineTool } from "./types.js";
import { errorEnvelope, toErrorEnvelope } from "../errors.js";
import { DataverseHttpError, getDefaultClient, type DataverseClient } from "../dataverse/client.js";
import { readNames, typeName } from "../dataverse/components.js";
import { getRows, getRowsByIds, guidKey, hasMicrosoftPrefix, str, type Row } from "../dataverse/paging.js";

const DOCS_URL = "https://learn.microsoft.com/power-apps/maker/data-platform/view-component-dependencies";

const SCAN_BUDGET_MS = 60_000;
const MAX_FLOWS = 500;
const MAX_SCRIPTS = 1000;
// Names are cheap, and most belong to Microsoft: drop those before the cap on content.
const MAX_NAMES = 20_000;
// Every step in the org that names such a column, before the table check: keep it far above that.
const MAX_STEPS = 5000;
const MAX_LISTED = 200;
const TYPE_TABLE = 1;
const TYPE_COLUMN = 2;

const logicalName = z.string().regex(/^[a-z][a-z0-9_]*$/, "Use the logical name, e.g. 'account'");

const inputSchema = z.object({
  table: logicalName.describe("Logical name of the table, e.g. 'account'."),
  column: logicalName
    .optional()
    .describe("Logical name of the column to change or delete. Leave out to ask about the whole table."),
});

export type ImpactOfChangeInput = z.infer<typeof inputSchema>;

/** Compiled code component (PCF): bound columns are tracked dependencies of the form. */
const isPcfBundle = (r: Row): boolean => /^cc_/i.test(str(r["name"]) ?? "") && r["webresourceid"] !== undefined;

/** Whole-word, case-insensitive: new_code must not match new_codes. Lookups read as _name_value. */
export function mentions(text: string, name: string): boolean {
  return new RegExp(`(?<![a-z0-9_])(${name}|_${name}_value)(?![a-z0-9_])`, "i").test(text);
}

export async function impactOfChange(
  client: Pick<DataverseClient, "get">,
  input: ImpactOfChangeInput,
  budgetMs = SCAN_BUDGET_MS,
): Promise<unknown> {
  const deadline = Date.now() + budgetMs;
  const timeoutMs = (): number => Math.max(1, deadline - Date.now());
  const { table, column } = input;
  const notes: string[] = [];
  const attempt = async <T>(label: string, read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch (err) {
      notes.push(`${label} could not be checked: ${toErrorEnvelope(err).error}`);
      return null;
    }
  };

  // --- the component itself ---
  let id: string;
  try {
    const path =
      column === undefined
        ? `EntityDefinitions(LogicalName='${table}')`
        : `EntityDefinitions(LogicalName='${table}')/Attributes(LogicalName='${column}')`;
    const definition = await client.get<Row>(path, { select: ["MetadataId", "LogicalName"], timeoutMs: timeoutMs() });
    id = guidKey(definition["MetadataId"]);
  } catch (err) {
    if (err instanceof DataverseHttpError && err.status === 404) {
      return errorEnvelope(`${column === undefined ? table : `${table}.${column}`} does not exist`, {
        hint: "Use logical names, singular and lower case. document_table lists the columns of a table.",
      });
    }
    return toErrorEnvelope(err);
  }

  // --- dependencies Dataverse tracks ---
  const type = column === undefined ? TYPE_TABLE : TYPE_COLUMN;
  const dependents = async (fn: string): Promise<Map<string, { type: number; id: string }>> => {
    const body = await client.get<{ value?: Row[] }>(
      `${fn}(ObjectId=@id,ComponentType=@type)?@id=${id}&@type=${type}`,
      { timeoutMs: timeoutMs() },
    );
    return new Map(
      (body.value ?? []).map((d) => {
        const key = guidKey(d["dependentcomponentobjectid"]);
        return [key, { type: Number(d["dependentcomponenttype"]), id: key }];
      }),
    );
  };
  const usedBy = await attempt("Tracked dependencies", () => dependents("RetrieveDependentComponents"));
  const blocking = await attempt("Dependencies that block deletion", () =>
    dependents("RetrieveDependenciesForDelete"),
  );
  const blocks = (d: { id: string }): number => Number(blocking?.has(d.id) ?? false);
  // Blocking ones first, so the cap on the list cannot hide them behind the others.
  const tracked = [...new Map([...(usedBy ?? []), ...(blocking ?? [])]).values()].sort(
    (a, b) => blocks(b) - blocks(a) || a.type - b.type || a.id.localeCompare(b.id),
  );
  if (tracked.length > MAX_LISTED) {
    notes.push(`trackedDependencies lists ${MAX_LISTED} of ${tracked.length}${blocking === null ? "" : ", the ones that block deletion first"}.`);
  }
  const names = await readNames(client, tracked.slice(0, MAX_LISTED), deadline);
  const byType: Record<string, number> = {};
  for (const d of tracked) byType[typeName(d.type)] = (byType[typeName(d.type)] ?? 0) + 1;

  // --- places Dataverse does not track: text search for the column name ---
  const inList = async (
    label: string,
    set: string,
    idColumn: string,
    text: string,
    filter: string,
    max: number,
    decode: (raw: string) => string,
  ): Promise<Array<{ id: string; name: string }> | null> =>
    attempt(label, async () => {
      // Names first, content after: one page of full definitions can be hundreds of MB.
      const list = await getRows(client, set, { select: [idColumn, "name"], filter }, MAX_NAMES, deadline);
      const own = list.rows.filter((r) => !hasMicrosoftPrefix(str(r["name"]) ?? "") && !isPcfBundle(r));
      const content = await getRowsByIds(
        client,
        set,
        idColumn,
        own.slice(0, max).map((r) => guidKey(r[idColumn])),
        { select: [idColumn, "name", text] },
        max,
        deadline,
      );
      if (list.truncated || own.length > max || content.truncated) {
        notes.push(`${label}: stopped at ${max} rows or 60 seconds, so more may use the column.`);
      }
      return content.rows
        .filter((r) => mentions(decode(str(r[text]) ?? ""), column!))
        .map((r) => ({ id: guidKey(r[idColumn]), name: str(r["name"]) ?? "(unnamed)" }))
        .sort((a, b) => a.name.localeCompare(b.name));
    });

  const textMatches =
    column === undefined
      ? null
      : {
          pluginSteps: await attempt("Plug-in steps", async () => {
            const { rows, truncated } = await getRows(
              client,
              "sdkmessageprocessingsteps",
              {
                select: ["sdkmessageprocessingstepid", "name", "filteringattributes", "statecode"],
                filter: `contains(filteringattributes,'${column}')`,
                expand: "sdkmessagefilterid($select=primaryobjecttypecode)",
              },
              MAX_STEPS,
              deadline,
            );
            if (truncated) notes.push(`Plug-in steps: stopped at ${MAX_STEPS} rows.`);
            // A step without a message filter runs on every table.
            const tableOf = (s: Row): string | null =>
              str((s["sdkmessagefilterid"] as Row | null | undefined)?.["primaryobjecttypecode"]);
            return rows
              .filter(
                (s) =>
                  mentions(str(s["filteringattributes"]) ?? "", column) &&
                  (!s["sdkmessagefilterid"] || tableOf(s) === table),
              )
              .map((s) => ({
                id: guidKey(s["sdkmessageprocessingstepid"]),
                name: str(s["name"]) ?? "(unnamed)",
                enabled: Number(s["statecode"]) === 0,
                ...(s["sdkmessagefilterid"] ? {} : { allTables: true }),
              }));
          }),
          cloudFlows: await inList(
            "Cloud flows",
            "workflows",
            "workflowid",
            "clientdata",
            "category eq 5 and type eq 1",
            MAX_FLOWS,
            (raw) => raw,
          ),
          javascript: await inList(
            "JavaScript web resources",
            "webresourceset",
            "webresourceid",
            "content",
            "webresourcetype eq 3",
            MAX_SCRIPTS,
            (raw) => Buffer.from(raw, "base64").toString("utf8"),
          ),
        };

  return {
    component: { table, column: column ?? null, id },
    trackedDependencies:
      usedBy === null && blocking === null
        ? null
        : {
            total: tracked.length,
            blockDeletion: blocking?.size ?? null,
            byType,
            items: tracked.slice(0, MAX_LISTED).map((d) => ({
              type: typeName(d.type),
              id: d.id,
              name: names.get(d.id) ?? null,
              blocksDeletion: blocking?.has(d.id) ?? null,
            })),
          },
    textMatches,
    notes: [
      "Not checked: code inside plug-in assemblies and PCF controls, canvas apps, reports, and systems outside Dataverse. " +
        "An empty result is not proof that nothing uses it.",
      ...(column === undefined
        ? ["For the automation on a whole table, run what_runs_on_table."]
        : [
            "cloudFlows and javascript match the column name as text. Another table may have a column with the same name.",
          ]),
      ...notes,
    ],
  };
}

export const impactOfChangeTool = defineTool({
  name: "impact_of_change",
  description:
    "Assessment: what may break if a column or table is changed or deleted. Lists the components " +
    "Dataverse tracks as dependent and which of them block deletion, and for a column also searches " +
    "plug-in step filters, cloud flows and JavaScript for its name. Does not see plug-in code, canvas " +
    "apps, reports or external systems, so an empty result is not proof. Read-only.",
  inputSchema,
  handler: async (input) => {
    try {
      return await impactOfChange(getDefaultClient(), input);
    } catch (err) {
      return toErrorEnvelope(err);
    }
  },
});
