import { z } from "zod";
import { defineTool } from "./types.js";
import { errorEnvelope, toErrorEnvelope } from "../errors.js";
import { DataverseHttpError, getDefaultClient, type DataverseClient } from "../dataverse/client.js";
import {
  expanded,
  getRows,
  getRowsByIds,
  guidKey,
  isDisabledUser,
  str,
  SYSTEM_USER,
  type Row,
} from "../dataverse/paging.js";
import { parseAccessRights, SYSADMIN_TEMPLATE_ID, type Right } from "./checkUserAccess.js";

const DOCS_URL =
  "https://learn.microsoft.com/power-platform/admin/manage-principalobjectaccess-storage";

// The whole sweep stops starting requests after this; sections still running
// return what they have, flagged truncated.
const SWEEP_BUDGET_MS = 60_000;
// Held back from the share read so the top principals still get their names.
const NAME_LOOKUP_RESERVE_MS = 5_000;
const MAX_ROWS = 5000;
const EXPAND_LIMIT = 5000;
const MAX_LISTED = 100;
const MAX_TOP_SHARES = 20;
const GLOBAL_DEPTH_MASK = 8;
const EXPORT_PRIVILEGE = "prvExportToExcel";

const inputSchema = z.object({
  tables: z
    .array(z.string().trim().toLowerCase().regex(/^[a-z0-9_]+$/, "use table logical names"))
    .min(1)
    .max(20)
    .default(["account", "contact", "lead", "opportunity", "incident"])
    .describe(
      "Sensitive tables, by logical name, that decide whether a role is overly broad (1–20). " +
        "Tables missing from the org are skipped. Default: account, contact, lead, opportunity, incident.",
    ),
  maxShareRows: z
    .number()
    .int()
    .min(1000)
    .max(100_000)
    .default(20_000)
    .describe(
      "Most principalobjectaccess rows to read, 1000–100000 (default 20000). Above it the share " +
        "summary is partial and flagged truncated.",
    ),
});

export type AuditRolesAndSharingInput = z.infer<typeof inputSchema>;

interface Holder {
  id: string;
  name: string;
  isDisabled: boolean;
  isApplicationUser: boolean;
  via: Set<string>;
}

interface BroadRole {
  id: string;
  name: string;
  globalDelete: string[];
  globalRead: string[];
  canExport: boolean;
}

/** Dataverse's own account: always disabled, holds roles by design, is not a person to review. */
const isSystem = (user: Row): boolean => str(user["fullname"]) === SYSTEM_USER;

const USER_COLUMNS = ["systemuserid", "fullname", "isdisabled", "applicationid"];
const USER_SELECT = `$select=${USER_COLUMNS.join(",")}`;

function capped<T>(items: T[]): { count: number; items: T[]; listTruncated?: true } {
  return {
    count: items.length,
    items: items.slice(0, MAX_LISTED),
    ...(items.length > MAX_LISTED ? { listTruncated: true as const } : {}),
  };
}

/**
 * An expanded collection stops at 5000 rows. Its `@odata.nextLink` says nothing:
 * Dataverse returns one on complete and empty collections too.
 */
function expandTruncated(row: Row, property: string): boolean {
  return expanded(row, property).length >= EXPAND_LIMIT;
}

/** Users holding any of these role rows, directly or through a team. */
async function findHolders(
  client: Pick<DataverseClient, "get">,
  roleRows: Row[],
  deadline: number,
): Promise<{ holders: Holder[]; truncated: boolean }> {
  const holders = new Map<string, Holder>();
  let truncated = false;
  const add = (user: Row, via: string): void => {
    if (isSystem(user)) return;
    const id = guidKey(user["systemuserid"]);
    let holder = holders.get(id);
    if (holder === undefined) {
      holder = {
        id,
        name: str(user["fullname"]) ?? id,
        isDisabled: user["isdisabled"] === true,
        isApplicationUser: str(user["applicationid"]) !== null,
        via: new Set(),
      };
      holders.set(id, holder);
    }
    holder.via.add(via);
  };

  const teamIds = new Set<string>();
  for (const role of roleRows) {
    truncated ||=
      expandTruncated(role, "systemuserroles_association") ||
      expandTruncated(role, "teamroles_association");
    for (const user of expanded(role, "systemuserroles_association")) add(user, "direct");
    for (const team of expanded(role, "teamroles_association")) teamIds.add(guidKey(team["teamid"]));
  }
  const teams = await getRowsByIds(
    client,
    "teams",
    "teamid",
    teamIds,
    { select: ["teamid", "name"], expand: `teammembership_association(${USER_SELECT})` },
    MAX_ROWS,
    deadline,
  );
  truncated ||= teams.truncated;
  for (const team of teams.rows) {
    truncated ||= expandTruncated(team, "teammembership_association");
    const via = `team ${str(team["name"]) ?? guidKey(team["teamid"])}`;
    for (const user of expanded(team, "teammembership_association")) add(user, via);
  }
  return {
    holders: [...holders.values()].sort((a, b) => a.name.localeCompare(b.name)),
    truncated,
  };
}

const HOLDERS_EXPAND =
  `systemuserroles_association(${USER_SELECT}),` + "teamroles_association($select=teamid,name)";

async function auditSystemAdministrators(client: Pick<DataverseClient, "get">, deadline: number) {
  const roles = await getRows(
    client,
    "roles",
    {
      select: ["roleid", "name"],
      filter: `_roletemplateid_value eq ${SYSADMIN_TEMPLATE_ID}`,
      expand: HOLDERS_EXPAND,
    },
    MAX_ROWS,
    deadline,
  );
  const { holders, truncated } = await findHolders(client, roles.rows, deadline);
  return {
    ...capped(
      holders.map((h) => ({
        id: h.id,
        name: h.name,
        isDisabled: h.isDisabled,
        ...(h.isApplicationUser ? { isApplicationUser: true } : {}),
        via: [...h.via],
      })),
    ),
    enabledCount: holders.filter((h) => !h.isDisabled).length,
    ...(roles.truncated || truncated ? { truncated: true } : {}),
  };
}

/**
 * Overly broad = organization-level Delete on a sensitive table, or
 * organization-level Read on one together with Export to Excel. Read alone is
 * how most orgs are set up, so on its own it is not a finding.
 */
async function auditBroadRoles(
  client: Pick<DataverseClient, "get">,
  tables: string[],
  notes: string[],
  deadline: number,
) {
  const privileges = new Map<string, { kind: "Delete" | "Read" | "Export"; table: string }>();
  for (const table of new Set(tables)) {
    try {
      const meta = await client.get<{
        Privileges?: Array<{ PrivilegeId?: string; PrivilegeType?: string }>;
      }>(`EntityDefinitions(LogicalName='${table}')`, {
        select: ["LogicalName", "Privileges"],
        timeoutMs: Math.max(1, deadline - Date.now()),
      });
      for (const p of meta.Privileges ?? []) {
        if (p.PrivilegeType === "Delete" || p.PrivilegeType === "Read") {
          privileges.set(guidKey(p.PrivilegeId), { kind: p.PrivilegeType, table });
        }
      }
    } catch (err) {
      if (!(err instanceof DataverseHttpError && err.status === 404)) throw err;
      notes.push(`Table ${table} does not exist in this org; skipped.`);
    }
  }
  const exportRows = await getRows(
    client,
    "privileges",
    { select: ["privilegeid"], filter: `name eq '${EXPORT_PRIVILEGE}'` },
    1,
    deadline,
  );
  const exportId = guidKey(exportRows.rows[0]?.["privilegeid"]);
  if (exportId !== "") privileges.set(exportId, { kind: "Export", table: "" });
  else notes.push(`${EXPORT_PRIVILEGE} was not found; only organization-level Delete was checked.`);

  const grants = await getRowsByIds(
    client,
    "roleprivilegescollection",
    "privilegeid",
    privileges.keys(),
    { select: ["roleid", "privilegeid", "privilegedepthmask"] },
    MAX_ROWS * 4,
    deadline,
  );
  const grantedRoleIds = new Set(
    grants.rows
      .filter((g) => (Number(g["privilegedepthmask"]) & GLOBAL_DEPTH_MASK) !== 0)
      .map((g) => guidKey(g["roleid"])),
  );
  // Each BU has its own copy of a role; the copies are one role to the reader.
  const granted = await getRowsByIds(
    client,
    "roles",
    "roleid",
    grantedRoleIds,
    { select: ["roleid", "name", "_parentrootroleid_value", "_roletemplateid_value"] },
    MAX_ROWS,
    deadline,
  );
  const rootOf = new Map<string, string>();
  const byRoot = new Map<string, BroadRole>();
  for (const row of granted.rows) {
    if (guidKey(row["_roletemplateid_value"]) === SYSADMIN_TEMPLATE_ID) continue;
    const id = guidKey(row["roleid"]);
    const root = guidKey(row["_parentrootroleid_value"]) || id;
    rootOf.set(id, root);
    if (!byRoot.has(root)) {
      byRoot.set(root, {
        id: root,
        name: str(row["name"]) ?? root,
        globalDelete: [],
        globalRead: [],
        canExport: false,
      });
    }
  }
  for (const g of grants.rows) {
    const role = byRoot.get(rootOf.get(guidKey(g["roleid"])) ?? "");
    const privilege = privileges.get(guidKey(g["privilegeid"]));
    if (role === undefined || privilege === undefined) continue;
    if ((Number(g["privilegedepthmask"]) & GLOBAL_DEPTH_MASK) === 0) continue;
    if (privilege.kind === "Export") role.canExport = true;
    else {
      const list = privilege.kind === "Delete" ? role.globalDelete : role.globalRead;
      if (!list.includes(privilege.table)) list.push(privilege.table);
    }
  }
  const broad = [...byRoot.values()].filter(
    (r) => r.globalDelete.length > 0 || (r.globalRead.length > 0 && r.canExport),
  );

  // Holders sit on the per-BU copies, so expand every copy of each root role.
  const copies = await getRowsByIds(
    client,
    "roles",
    "_parentrootroleid_value",
    broad.map((r) => r.id),
    { select: ["roleid", "name", "_parentrootroleid_value"], expand: HOLDERS_EXPAND },
    MAX_ROWS,
    deadline,
  );
  let truncated = grants.truncated || granted.truncated || copies.truncated;
  const roles = [];
  for (const role of broad) {
    const rows = copies.rows.filter((c) => guidKey(c["_parentrootroleid_value"]) === role.id);
    const found = await findHolders(client, rows, deadline);
    truncated ||= found.truncated;
    const enabled = found.holders.filter((h) => !h.isDisabled);
    roles.push({
      id: role.id,
      name: role.name,
      globalDelete: role.globalDelete.sort(),
      globalRead: role.globalRead.sort(),
      exportToExcel: role.canExport,
      enabledUsers: enabled.length,
      disabledUsers: found.holders.length - enabled.length,
      users: enabled.slice(0, MAX_TOP_SHARES).map((h) => ({ id: h.id, name: h.name, via: [...h.via] })),
      ...(enabled.length > MAX_TOP_SHARES ? { usersTruncated: true } : {}),
    });
  }
  roles.sort((a, b) => b.enabledUsers - a.enabledUsers || a.name.localeCompare(b.name));
  return { ...capped(roles), ...(truncated ? { truncated: true } : {}) };
}

async function auditDisabledUsers(client: Pick<DataverseClient, "get">, deadline: number) {
  const users = await getRows(
    client,
    "systemusers",
    {
      select: ["systemuserid", "fullname"],
      filter: "isdisabled eq true",
      expand:
        "systemuserroles_association($select=name)," +
        "teammembership_association($select=name,isdefault)",
    },
    MAX_ROWS,
    deadline,
  );
  const found = users.rows
    .filter((u) => !isSystem(u))
    .map((u) => ({
      id: guidKey(u["systemuserid"]),
      name: str(u["fullname"]) ?? guidKey(u["systemuserid"]),
      roles: expanded(u, "systemuserroles_association").map((r) => str(r["name"]) ?? "(unnamed)"),
      // Every user is in their BU's default team and cannot be removed from it.
      teams: expanded(u, "teammembership_association")
        .filter((t) => t["isdefault"] !== true)
        .map((t) => str(t["name"]) ?? "(unnamed)"),
    }))
    .filter((u) => u.roles.length > 0 || u.teams.length > 0)
    .sort((a, b) => b.roles.length - a.roles.length || a.name.localeCompare(b.name));
  return {
    disabledUsersRead: users.rows.length,
    ...capped(found),
    ...(users.truncated ? { truncated: true } : {}),
  };
}

const RISKY_RIGHTS: Right[] = ["Write", "Delete", "Share", "Assign"];

async function auditShares(
  client: Pick<DataverseClient, "get">,
  maxRows: number,
  deadline: number,
) {
  // accessrightsmask is what was shared directly; rows that only carry
  // inheritedaccessrightsmask come from cascading and are left out. No $orderby:
  // sorting a large principalobjectaccess table is what makes it time out.
  const poa = await getRows(
    client,
    "principalobjectaccessset",
    {
      select: ["accessrightsmask", "objecttypecode", "principalid"],
      filter: "accessrightsmask ne 0",
    },
    maxRows,
    deadline - NAME_LOOKUP_RESERVE_MS,
  );
  interface Tally {
    shares: number;
    principals: Set<string>;
    rights: Map<Right, number>;
  }
  const tally = (map: Map<string, Tally>, key: string): Tally => {
    let t = map.get(key);
    if (t === undefined) map.set(key, (t = { shares: 0, principals: new Set(), rights: new Map() }));
    return t;
  };
  const byTable = new Map<string, Tally>();
  const byPrincipal = new Map<string, Tally>();
  for (const row of poa.rows) {
    const principal = guidKey(row["principalid"]);
    const type = row["objecttypecode"];
    const table = typeof type === "number" ? `object type ${type}` : (str(type) ?? "unknown");
    const rights = parseAccessRights(row["accessrightsmask"]).filter((r) => RISKY_RIGHTS.includes(r));
    for (const t of [tally(byTable, table), tally(byPrincipal, principal)]) {
      t.shares += 1;
      t.principals.add(principal);
      for (const r of rights) t.rights.set(r, (t.rights.get(r) ?? 0) + 1);
    }
  }
  const top = (map: Map<string, Tally>) =>
    [...map].sort(([, a], [, b]) => b.shares - a.shares).slice(0, MAX_TOP_SHARES);

  const topPrincipals = top(byPrincipal);
  const ids = topPrincipals.map(([id]) => id);
  const names = new Map<string, { type: string; name: string; isDisabled?: true }>();
  const users = await getRowsByIds(
    client, "systemusers", "systemuserid", ids, { select: USER_COLUMNS }, MAX_ROWS, deadline,
  );
  for (const u of users.rows) {
    names.set(guidKey(u["systemuserid"]), {
      type: "user",
      name: str(u["fullname"]) ?? "(unnamed)",
      ...(isDisabledUser(u) ? { isDisabled: true as const } : {}),
    });
  }
  const teams = await getRowsByIds(
    client,
    "teams",
    "teamid",
    ids.filter((id) => !names.has(id)),
    { select: ["teamid", "name", "teamtype"] },
    MAX_ROWS,
    deadline,
  );
  for (const t of teams.rows) {
    names.set(guidKey(t["teamid"]), {
      type: t["teamtype"] === 1 ? "access team" : "team",
      name: str(t["name"]) ?? "(unnamed)",
    });
  }
  return {
    directSharesRead: poa.rows.length,
    ...(poa.truncated ? { truncated: true } : {}),
    principals: byPrincipal.size,
    byTable: top(byTable).map(([table, t]) => ({
      table,
      shares: t.shares,
      principals: t.principals.size,
      rights: Object.fromEntries(t.rights),
    })),
    topPrincipals: topPrincipals.map(([id, t]) => ({
      id,
      ...(names.get(id) ?? { type: "unknown", name: "(not resolved)" }),
      shares: t.shares,
      rights: Object.fromEntries(t.rights),
    })),
  };
}

export async function auditRolesAndSharing(
  client: Pick<DataverseClient, "get">,
  input: AuditRolesAndSharingInput,
  budgetMs = SWEEP_BUDGET_MS,
): Promise<unknown> {
  const deadline = Date.now() + budgetMs;
  const notes: string[] = [];
  const failures: unknown[] = [];
  // Sections stand alone: one missing privilege must not hide the other three.
  const section = async <T>(label: string, read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch (err) {
      failures.push(err);
      notes.push(`${label} not checked: ${toErrorEnvelope(err).error}`);
      return null;
    }
  };

  const systemAdministrators = await section("System Administrators", () =>
    auditSystemAdministrators(client, deadline),
  );
  const broadRoles = await section("Overly broad roles", () =>
    auditBroadRoles(client, input.tables, notes, deadline),
  );
  const disabledUsersWithAccess = await section("Disabled users", () =>
    auditDisabledUsers(client, deadline),
  );
  const directShares = await section("Direct shares (principalobjectaccess)", () =>
    auditShares(client, input.maxShareRows, deadline),
  );

  if (failures.length === 4) {
    const denied = failures.find(
      (e): e is DataverseHttpError => e instanceof DataverseHttpError && e.status === 403,
    );
    if (denied === undefined) return toErrorEnvelope(failures[0]);
    return errorEnvelope(denied.dataverseMessage ?? denied.message, {
      hint:
        "The sweep requires organization-level read on User, Team, Security Role and Privilege. " +
        "Grant the connecting principal a role with those privileges (e.g. System Administrator).",
      docsUrl: DOCS_URL,
    });
  }

  const partial = [systemAdministrators, broadRoles, disabledUsersWithAccess, directShares].some(
    (s) => s !== null && "truncated" in s,
  );
  if (partial) {
    notes.push(
      "Sections marked truncated hit a row cap or the 60s budget: their counts are lower bounds.",
    );
  }
  const plus = (s: object): string => ("truncated" in s ? "+" : "");
  const summary = [
    "**Role and sharing sweep**",
    systemAdministrators === null
      ? "- System Administrators: not checked"
      : `- System Administrators: ${systemAdministrators.count}${plus(systemAdministrators)} (${systemAdministrators.enabledCount} enabled)`,
    broadRoles === null
      ? "- Overly broad roles: not checked"
      : `- Overly broad roles: ${broadRoles.count}${plus(broadRoles)}` +
        broadRoles.items.slice(0, 5).map((r) => `\n  - ${r.name}: ${r.enabledUsers} enabled users`).join(""),
    disabledUsersWithAccess === null
      ? "- Disabled users with roles or teams: not checked"
      : `- Disabled users with roles or teams: ${disabledUsersWithAccess.count}${plus(disabledUsersWithAccess)}`,
    directShares === null
      ? "- Direct shares: not checked"
      : `- Direct shares: ${directShares.directSharesRead}${plus(directShares)} across ${directShares.principals} principals` +
        directShares.byTable.slice(0, 5).map((t) => `\n  - ${t.table}: ${t.shares}`).join(""),
  ].join("\n");

  return {
    systemAdministrators,
    broadRoles,
    disabledUsersWithAccess,
    directShares,
    notes,
    summary,
  };
}

export const auditRolesAndSharingTool = defineTool({
  name: "audit_roles_and_sharing",
  description:
    "Assessment: who has too much access. Org-wide, read-only sweep: System Administrator holders " +
    "(direct and through teams), roles with organization-level Delete, or Read plus Export to " +
    "Excel, on sensitive tables, disabled users still holding roles or teams, and direct record " +
    "shares by table and principal. Row caps and a 60s budget apply; partial sections are flagged " +
    "truncated. For one user's access use check_user_access.",
  inputSchema,
  handler: async (input) => {
    try {
      return await auditRolesAndSharing(getDefaultClient(), input);
    } catch (err) {
      return toErrorEnvelope(err);
    }
  },
});
