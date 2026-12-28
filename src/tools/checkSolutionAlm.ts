import { z } from "zod";
import { defineTool } from "./types.js";
import { errorEnvelope, toErrorEnvelope } from "../errors.js";
import { DataverseHttpError, getDefaultClient, type DataverseClient } from "../dataverse/client.js";
import { expanded, getRows, getRowsByIds, guidKey, str, type Row } from "../dataverse/paging.js";

const DOCS_URL = "https://learn.microsoft.com/power-platform/alm/organize-solutions";

const SCAN_BUDGET_MS = 60_000;
const MAX_SOLUTIONS = 5000;
const MAX_ROWS = 50_000;
const MAX_LISTED = 50;
const MAX_EDGE_EXAMPLES = 3;

// Same ids in every org. Active holds all unmanaged changes; the other two exist by default.
const ACTIVE_SOLUTION = "fd140aae-4df4-11dd-bd17-0019b9312238";
const DEFAULT_SOLUTION = "fd140aaf-4df4-11dd-bd17-0019b9312238";
const CDS_DEFAULT_SOLUTION = "00000001-0000-0000-0001-00000000009b";
const BUILT_IN = new Set([ACTIVE_SOLUTION, DEFAULT_SOLUTION, CDS_DEFAULT_SOLUTION]);

const MICROSOFT_PUBLISHER = /^(microsoft|msdyn|dynamics365|dynamics 365|powerapps)/i;
const MICROSOFT_VARIABLE = /^(msdyn|msft|mspp|mserp|mscrm|adx)[a-z0-9]*_/i;

const ENVIRONMENT_TYPES: Record<string, string> = {
  customer: "production",
  secondary: "production",
  customertest: "sandbox",
  customerfreetest: "sandbox",
  customerpreview: "preview",
  default: "default",
  developer: "developer",
  trial: "trial",
  testdrive: "trial",
  emailtrial: "trial",
  teams: "teams",
};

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

type Client = Pick<DataverseClient, "get">;

const typeName = (type: number): string => COMPONENT_TYPES[type] ?? `type ${type}`;

/** Groups of nodes that can all reach each other: every circular dependency is inside one. */
export function findCycles(edges: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  const reach = new Map<string, Set<string>>();
  for (const start of edges.keys()) {
    const seen = new Set<string>();
    const stack = [...edges.get(start)!];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      if (seen.has(node)) continue;
      seen.add(node);
      stack.push(...(edges.get(node) ?? []));
    }
    reach.set(start, seen);
  }
  const done = new Set<string>();
  const cycles: string[][] = [];
  for (const [node, seen] of reach) {
    if (done.has(node) || !seen.has(node)) continue;
    const group = [...seen].filter((other) => reach.get(other)?.has(node));
    for (const member of group) done.add(member);
    cycles.push(group.sort());
  }
  return cycles;
}

async function readEnvironmentType(client: Client, timeoutMs: number): Promise<string> {
  const body = await client.get<{ Detail?: { OrganizationType?: unknown } }>(
    "RetrieveCurrentOrganization(AccessType=@p1)?@p1=Microsoft.Dynamics.CRM.EndpointAccessType'Default'",
    { timeoutMs },
  );
  const raw = str(body.Detail?.OrganizationType);
  return raw === null ? "unknown" : (ENVIRONMENT_TYPES[raw.toLowerCase()] ?? raw);
}

async function readNames(
  client: Client,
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
      const { rows } = await getRowsByIds(client, entitySet, id, ids, { select: [id, name] }, MAX_LISTED, deadline);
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

export async function checkSolutionAlm(client: Client, budgetMs = SCAN_BUDGET_MS): Promise<unknown> {
  const deadline = Date.now() + budgetMs;
  const notes: string[] = [];
  /** Optional sections: a failure leaves the section null and says so. */
  const attempt = async <T>(label: string, read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch (err) {
      notes.push(`${label} could not be checked: ${toErrorEnvelope(err).error}`);
      return null;
    }
  };

  try {
    const solutionRows = await getRows(
      client,
      "solutions",
      {
        select: ["solutionid", "uniquename", "friendlyname", "version", "ismanaged", "_parentsolutionid_value"],
        filter: "isvisible eq true",
        expand: "publisherid($select=uniquename,friendlyname)",
      },
      MAX_SOLUTIONS,
      deadline,
    );
    if (solutionRows.truncated) notes.push("Solutions were read in part: every list is a lower bound.");

    const publisher = (s: Row): string | null => {
      const p = s["publisherid"] as Row | null | undefined;
      return str(p?.["friendlyname"]) ?? str(p?.["uniquename"]);
    };
    const isMicrosoft = (s: Row): boolean => {
      const p = s["publisherid"] as Row | null | undefined;
      return [p?.["uniquename"], p?.["friendlyname"]].some((n) => MICROSOFT_PUBLISHER.test(str(n) ?? ""));
    };
    const custom = new Map(
      solutionRows.rows
        .filter((s) => !BUILT_IN.has(guidKey(s["solutionid"])) && !isMicrosoft(s))
        .map((s) => [guidKey(s["solutionid"]), s]),
    );
    const nameOf = (id: string): string => str(custom.get(id)?.["uniquename"]) ?? id;
    // A patch repeats its parent's components by design, so it counts as the parent.
    const rootOf = (id: string): string => {
      const parent = guidKey(custom.get(id)?.["_parentsolutionid_value"]);
      return custom.has(parent) ? parent : id;
    };
    const unmanaged = [...custom].filter(([, s]) => s["ismanaged"] !== true).map(([id]) => id);
    const managed = [...custom].filter(([, s]) => s["ismanaged"] === true).map(([id]) => id);

    const environmentType = await attempt("Environment type", () =>
      readEnvironmentType(client, Math.max(1, deadline - Date.now())),
    );

    // --- upgrades staged and never applied ---
    const allNames = new Set(solutionRows.rows.map((s) => (str(s["uniquename"]) ?? "").toLowerCase()));
    const pendingUpgrades = solutionRows.rows
      .map((s) => str(s["uniquename"]) ?? "")
      .filter((n) => /_upgrade$/i.test(n) && allNames.has(n.toLowerCase().replace(/_upgrade$/, "")))
      .sort();

    // --- which unmanaged solutions hold each component ---
    const holders = new Map<string, { type: number; id: string; solutions: Set<string> }>();
    const membership = await attempt("Components of unmanaged solutions", async () => {
      const { rows, truncated } = await getRowsByIds(
        client,
        "solutioncomponents",
        "_solutionid_value",
        [...unmanaged, CDS_DEFAULT_SOLUTION],
        { select: ["objectid", "componenttype", "_solutionid_value"] },
        MAX_ROWS,
        deadline,
      );
      if (truncated) {
        notes.push("Components of unmanaged solutions were read in part: shared components are a lower bound.");
      }
      for (const c of rows) {
        const id = guidKey(c["objectid"]);
        const holder = holders.get(id) ?? { type: Number(c["componenttype"]), id, solutions: new Set() };
        holder.solutions.add(rootOf(guidKey(c["_solutionid_value"])));
        holders.set(id, holder);
      }
      return !truncated;
    });
    // With part of the rows, a shared component can look like it belongs to one solution only.
    const membershipComplete = membership === true;
    const ownSolutions = (id: string): string[] =>
      [...(holders.get(id)?.solutions ?? [])].filter((s) => s !== CDS_DEFAULT_SOLUTION);

    const shared = [...holders.values()]
      .filter((h) => ownSolutions(h.id).length > 1)
      .sort((a, b) => a.type - b.type || a.id.localeCompare(b.id));
    const listed = shared.slice(0, MAX_LISTED);
    const names = await readNames(client, listed, deadline);

    // --- circular dependencies ---
    // Managed components name their base solution. Unmanaged ones all name Active,
    // so their solution is the only unmanaged one that holds them or their parent.
    const managedSet = new Set(managed);
    const ownerOf = (base: unknown, id: unknown, parent: unknown): string | null => {
      const baseId = guidKey(base);
      if (managedSet.has(baseId)) return rootOf(baseId);
      if (baseId !== ACTIVE_SOLUTION) return null;
      const direct = ownSolutions(guidKey(id));
      const candidates = direct.length > 0 ? direct : ownSolutions(guidKey(parent));
      return candidates.length === 1 ? candidates[0]! : null;
    };
    const circular = await attempt("Circular dependencies", async () => {
      const select = ["dependent", "required"].flatMap((side) => [
        `${side}componentobjectid`,
        `${side}componenttype`,
        `${side}componentparentid`,
        `${side}componentbasesolutionid`,
      ]);
      const dependencies = (where: (id: string) => string, bases: string[]) =>
        getRowsByIds(client, "dependencies", where, bases, { select }, MAX_ROWS, deadline);
      // Most rows link components of one managed solution: leave those on the server.
      const ofManaged = await dependencies(
        (id) => `(dependentcomponentbasesolutionid eq ${id} and requiredcomponentbasesolutionid ne ${id})`,
        managed,
      );
      if (ofManaged.truncated) {
        notes.push("Dependencies of managed solutions were read in part: more circular dependencies may exist.");
      }
      const rows = ofManaged.rows;
      // Active holds every unmanaged solution, so its internal links matter. It can be huge:
      // read it last and with its own cap, so it never displaces the managed ones.
      if (unmanaged.length > 0) {
        const ofActive = membershipComplete
          ? await attempt("Dependencies of unmanaged solutions", () =>
              dependencies((id) => `dependentcomponentbasesolutionid eq ${id}`, [ACTIVE_SOLUTION]),
            )
          : null;
        if (ofActive === null || ofActive.truncated) {
          notes.push(
            `Dependencies of unmanaged solutions were ${ofActive === null ? "not checked" : "read in part"}: ` +
              "circular dependencies that involve them may be missing.",
          );
        }
        rows.push(...(ofActive?.rows ?? []));
      }
      const edges = new Map<string, Set<string>>();
      const evidence = new Map<string, { count: number; examples: unknown[] }>();
      for (const d of rows) {
        const [from, to] = (["dependent", "required"] as const).map((side) =>
          ownerOf(d[`${side}componentbasesolutionid`], d[`${side}componentobjectid`], d[`${side}componentparentid`]),
        ) as [string | null, string | null];
        if (from === null || to === null || from === to) continue;
        edges.set(from, (edges.get(from) ?? new Set()).add(to));
        const key = `${from}>${to}`;
        const entry = evidence.get(key) ?? { count: 0, examples: [] };
        entry.count++;
        if (entry.examples.length < MAX_EDGE_EXAMPLES) {
          entry.examples.push({
            dependentType: typeName(Number(d["dependentcomponenttype"])),
            dependentId: guidKey(d["dependentcomponentobjectid"]),
            requiredType: typeName(Number(d["requiredcomponenttype"])),
            requiredId: guidKey(d["requiredcomponentobjectid"]),
          });
        }
        evidence.set(key, entry);
      }
      return findCycles(edges).map((group) => ({
        solutions: group.map(nameOf).sort(),
        links: group.flatMap((from) =>
          group
            .filter((to) => edges.get(from)?.has(to))
            .map((to) => ({ from: nameOf(from), dependsOn: nameOf(to), ...evidence.get(`${from}>${to}`)! })),
        ),
      }));
    });

    // --- environment variables with neither a default nor a current value ---
    const variables = await attempt("Environment variables", async () => {
      const { rows, truncated } = await getRows(
        client,
        "environmentvariabledefinitions",
        {
          // The values themselves are never read.
          select: ["schemaname", "displayname"],
          filter: "statecode eq 0 and defaultvalue eq null",
          expand:
            "environmentvariabledefinition_environmentvariablevalue($select=environmentvariablevalueid;$filter=value ne null)",
        },
        MAX_SOLUTIONS,
        deadline,
      );
      if (truncated) notes.push("Environment variables were read in part.");
      return rows
        .filter((v) => expanded(v, "environmentvariabledefinition_environmentvariablevalue").length === 0)
        .map((v) => str(v["schemaname"]) ?? "")
        .filter((n) => !MICROSOFT_VARIABLE.test(n))
        .sort();
    });

    const outsideSolutions =
      !membershipComplete
        ? null
        : [...holders.values()].filter(
            (h) => h.solutions.has(CDS_DEFAULT_SOLUTION) && ownSolutions(h.id).length === 0,
          ).length;

    if (environmentType === "production" && unmanaged.length > 0) {
      notes.push(
        "This is a production environment with unmanaged solutions. Microsoft recommends only managed " +
          "solutions outside development. Use get_solution_layers on a component to see unmanaged changes over it.",
      );
    }
    return {
      environmentType,
      counts: {
        managedSolutions: managed.length,
        unmanagedSolutions: unmanaged.length,
        microsoftSolutions: solutionRows.rows.filter(
          (s) => !BUILT_IN.has(guidKey(s["solutionid"])) && isMicrosoft(s),
        ).length,
      },
      unmanagedSolutions: unmanaged
        .map((id) => custom.get(id)!)
        .map((s) => ({
          uniqueName: str(s["uniquename"]),
          name: str(s["friendlyname"]),
          version: str(s["version"]),
          publisher: publisher(s),
          ...(rootOf(guidKey(s["solutionid"])) !== guidKey(s["solutionid"])
            ? { patchOf: nameOf(rootOf(guidKey(s["solutionid"]))) }
            : {}),
        }))
        .sort((a, b) => (a.uniqueName ?? "").localeCompare(b.uniqueName ?? ""))
        .slice(0, MAX_LISTED),
      circularDependencies: circular,
      sharedComponents:
        membership === null
          ? null
          : {
              total: shared.length,
              items: listed.map((h) => ({
                type: typeName(h.type),
                id: h.id,
                name: names.get(h.id) ?? null,
                solutions: ownSolutions(h.id).map(nameOf).sort(),
              })),
            },
      componentsOnlyInDefaultSolution: outsideSolutions,
      pendingUpgrades,
      environmentVariablesWithoutValue:
        variables === null ? null : { total: variables.length, items: variables.slice(0, MAX_LISTED) },
      notes,
    };
  } catch (err) {
    if (err instanceof DataverseHttpError && err.status === 403) {
      return errorEnvelope(err.dataverseMessage ?? err.message, {
        hint:
          "The check requires read privilege on Solution and Publisher. Grant the connecting " +
          "principal System Customizer or System Administrator.",
        docsUrl: DOCS_URL,
      });
    }
    return toErrorEnvelope(err);
  }
}

export const checkSolutionAlmTool = defineTool({
  name: "check_solution_alm",
  description:
    "Assessment: whether solutions are set up for safe deployment. Reports circular dependencies " +
    "between solutions, components held by more than one unmanaged solution, unmanaged solutions " +
    "and the environment type, components left only in the default solution, upgrades staged and " +
    "never applied, and environment variables without a value (names only). Microsoft solutions are " +
    "left out. Does not detect unmanaged changes over managed components: use get_solution_layers. Read-only.",
  inputSchema: z.object({}),
  handler: async () => {
    try {
      return await checkSolutionAlm(getDefaultClient());
    } catch (err) {
      return toErrorEnvelope(err);
    }
  },
});
