import type { DataverseClient } from "./client.js";
import { getRowsByIds, guidKey, str } from "./paging.js";

/** Solution component types a consultant meets; others are shown by number. */
const COMPONENT_TYPES: Record<number, string> = {
  1: "table",
  2: "column",
  9: "choice",
  10: "relationship",
  20: "security role",
  26: "view",
  29: "process or flow",
  59: "chart",
  60: "form",
  61: "web resource",
  62: "site map",
  80: "model-driven app",
  91: "plug-in assembly",
  92: "plug-in step",
  300: "canvas app",
  380: "environment variable",
};

/** Where to read a component's name. Types not here are returned with the id only. */
const NAME_SOURCES: Record<number, [entitySet: string, id: string, name: string]> = {
  1: ["EntityDefinitions", "MetadataId", "LogicalName"],
  20: ["roles", "roleid", "name"],
  26: ["savedqueries", "savedqueryid", "name"],
  29: ["workflows", "workflowid", "name"],
  60: ["systemforms", "formid", "name"],
  61: ["webresourceset", "webresourceid", "name"],
  80: ["appmodules", "appmoduleid", "name"],
  91: ["pluginassemblies", "pluginassemblyid", "name"],
  92: ["sdkmessageprocessingsteps", "sdkmessageprocessingstepid", "name"],
  380: ["environmentvariabledefinitions", "environmentvariabledefinitionid", "schemaname"],
};

/** Readable name of a solution component type. */
export const typeName = (type: number): string => COMPONENT_TYPES[type] ?? `type ${type}`;

/** Names by lower-case id, for the types that can be read. Never throws. */
export async function readNames(
  client: Pick<DataverseClient, "get">,
  components: Array<{ type: number; id: string }>,
  deadline: number,
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const type of new Set(components.map((c) => c.type))) {
    const source = NAME_SOURCES[type];
    if (source === undefined) continue;
    const [entitySet, id, name] = source;
    const ids = components.filter((c) => c.type === type).map((c) => c.id);
    try {
      const { rows } = await getRowsByIds(client, entitySet, id, ids, { select: [id, name] }, ids.length, deadline);
      for (const row of rows) {
        const value = str(row[name]);
        if (value !== null) names.set(guidKey(row[id]), value);
      }
    } catch {
      // A name is a convenience: the id is still returned.
    }
  }
  return names;
}
