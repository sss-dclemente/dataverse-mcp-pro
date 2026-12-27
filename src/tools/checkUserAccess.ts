import { z } from "zod";
import { defineTool } from "./types.js";
import { errorEnvelope, toErrorEnvelope } from "../errors.js";
import {
  DataverseHttpError,
  escapeODataString,
  getDefaultClient,
  type DataverseClient,
} from "../dataverse/client.js";
import {
  expanded,
  getRows,
  getRowsByIds,
  guidKey,
  str,
  type Row,
} from "../dataverse/paging.js";

const DOCS_URL =
  "https://learn.microsoft.com/power-platform/admin/how-record-access-determined";

const MAX_ROWS = 5000;
const MAX_COLUMNS_LISTED = 100;
const MAX_PATHS_PER_RIGHT = 5;
const DEFAULT_HIERARCHY_DEPTH = 3;
// roletemplateid of System Administrator: same value in every environment and on
// every per-BU copy, so it survives renamed and localized roles.
export const SYSADMIN_TEMPLATE_ID = "627090ff-40a3-4053-8790-584edc5be201";

export const RIGHTS = [
  "Create",
  "Read",
  "Write",
  "Delete",
  "Append",
  "AppendTo",
  "Assign",
  "Share",
] as const;
export type Right = (typeof RIGHTS)[number];

// AccessRights enum bits.
const RIGHT_BITS: Record<Right, number> = {
  Read: 1,
  Write: 2,
  Append: 4,
  AppendTo: 16,
  Create: 32,
  Delete: 65536,
  Share: 262144,
  Assign: 524288,
};

const DEPTHS = ["Basic", "Local", "Deep", "Global"] as const;
type Depth = 0 | 1 | 2 | 3;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const inputSchema = z.object({
  user: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .describe(
      "The user to check: systemuserid (GUID), primary email or user name (UPN).",
    ),
  table: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9_]+$/, "table must be a logical name, e.g. account")
    .describe("Logical name of the table (singular lowercase, e.g. 'account')."),
  // z.guid(), not z.uuid(): Dataverse sequential GUIDs fail the RFC 4122 check.
  recordId: z
    .guid()
    .optional()
    .describe(
      "Record id. With it the verdict is for that record; without it the verdict " +
        "is the user's privilege depth on the table.",
    ),
});

export type CheckUserAccessInput = z.infer<typeof inputSchema>;

/** "ReadAccess, WriteAccess" or a numeric AccessRights mask → rights. */
export function parseAccessRights(value: unknown): Right[] {
  if (typeof value === "number") return RIGHTS.filter((r) => (value & RIGHT_BITS[r]) !== 0);
  if (typeof value !== "string") return [];
  if (/^\d+$/.test(value.trim())) return parseAccessRights(Number(value));
  const names = new Set(value.split(",").map((p) => p.trim().replace(/Access$/, "").toLowerCase()));
  return RIGHTS.filter((r) => names.has(r.toLowerCase()));
}

/** PrivilegeDepth arrives as an enum name ("Deep") or its number. */
function parseDepth(value: unknown): Depth | null {
  const n =
    typeof value === "string" && !/^\d+$/.test(value)
      ? DEPTHS.findIndex((d) => d.toLowerCase() === value.toLowerCase())
      : Number(value ?? -1);
  return n === 0 || n === 1 || n === 2 || n === 3 ? n : null;
}

interface Team {
  id: string;
  name: string;
  businessUnitId: string | null;
}

interface HeldRole {
  id: string;
  name: string;
  isSystemAdmin: boolean;
  /** False when role.isinherited = 0, "Team privileges only". */
  memberInherits: boolean;
  viaTeam: Team | null;
  /** BU that Local/Deep depth is measured from. */
  baseBuId: string | null;
}

interface RecordInfo {
  ownerUserId: string | null;
  ownerTeamId: string | null;
  businessUnitId: string | null;
}

/** Everything the explanation needs; no client access past this point. */
interface AccessFacts {
  userId: string;
  userDisabled: boolean;
  orgOwned: boolean;
  teamIds: ReadonlySet<string>;
  roles: HeldRole[];
  /** role id → right → depth. */
  roleDepths: Map<string, Partial<Record<Right, Depth>>>;
  /** BU id → parent BU id. */
  buParents: Map<string, string | null>;
  buNames: Map<string, string>;
  record: RecordInfo | null;
  /** Shares on the record that reach the user, direct or through a team. */
  shares: Array<{ via: string; rights: Right[] }>;
}

interface GrantPath {
  role: string;
  via: string;
  depth: string;
  reachesRecord?: boolean;
  reason?: string;
}

interface Explanation {
  granted: boolean;
  depth: Depth | null;
  why: string;
  paths: GrantPath[];
}

function isInSubtree(
  parents: Map<string, string | null>,
  baseId: string | null,
  buId: string | null,
): boolean {
  const seen = new Set<string>();
  for (let cur = buId; cur !== null && !seen.has(cur); cur = parents.get(cur) ?? null) {
    if (cur === baseId) return true;
    seen.add(cur);
  }
  return false;
}

/** Does this role, at this depth, reach the record? */
function reach(f: AccessFacts, role: HeldRole, depth: Depth): { ok: boolean; reason: string } {
  const rec = f.record!;
  if (f.orgOwned) return { ok: true, reason: "organization-owned table: any depth applies" };
  if (depth === 3) return { ok: true, reason: "Global depth reaches every record" };

  const buName = (id: string | null): string => (id && f.buNames.get(id)) || "an unknown BU";
  if (depth === 1 && rec.businessUnitId !== null && rec.businessUnitId === role.baseBuId) {
    return { ok: true, reason: `Local depth: record is in ${buName(rec.businessUnitId)}` };
  }
  if (depth === 2 && isInSubtree(f.buParents, role.baseBuId, rec.businessUnitId)) {
    return {
      ok: true,
      reason: `Deep depth: ${buName(rec.businessUnitId)} is at or below ${buName(role.baseBuId)}`,
    };
  }

  // Local and Deep include Basic, whatever BU the record is in.
  if (role.viaTeam !== null && !role.memberInherits) {
    // "Team privileges only": Basic covers that team's records, not the member's own.
    return rec.ownerTeamId === role.viaTeam.id
      ? { ok: true, reason: `record is owned by team ${role.viaTeam.name}` }
      : {
          ok: false,
          reason: `"Team privileges only" role: covers only records owned by team ${role.viaTeam.name}`,
        };
  }
  if (rec.ownerUserId === f.userId) return { ok: true, reason: "user owns the record" };
  if (rec.ownerTeamId !== null && f.teamIds.has(rec.ownerTeamId)) {
    return { ok: true, reason: "record is owned by one of the user's teams" };
  }
  return {
    ok: false,
    reason:
      depth === 0
        ? "Basic depth covers only records owned by the user or their teams"
        : `${DEPTHS[depth]} depth is measured from ${buName(role.baseBuId)}; record is in ${buName(rec.businessUnitId)}`,
  };
}

/** Pure: why the user does or does not have one right, from roles and shares. */
export function explainRight(f: AccessFacts, right: Right): Explanation {
  let best: Depth | null = null;
  const candidates: Array<{ path: GrantPath; depth: Depth; ok: boolean }> = [];
  for (const role of f.roles) {
    const depth = f.roleDepths.get(role.id)?.[right];
    if (depth === undefined) continue;
    if (best === null || depth > best) best = depth;
    const path: GrantPath = {
      role: role.name,
      via: role.viaTeam === null ? "direct" : `team ${role.viaTeam.name}`,
      depth: DEPTHS[depth],
    };
    const r = f.record === null ? null : reach(f, role, depth);
    if (r !== null) Object.assign(path, { reachesRecord: r.ok, reason: r.reason });
    candidates.push({ path, depth, ok: r?.ok ?? true });
  }
  candidates.sort((a, b) => Number(b.ok) - Number(a.ok) || b.depth - a.depth);
  const paths = candidates.slice(0, MAX_PATHS_PER_RIGHT).map((c) => c.path);
  const top = candidates[0];
  const done = (granted: boolean, why: string): Explanation => ({
    granted: granted && !f.userDisabled,
    depth: best,
    why: f.userDisabled ? `user is disabled; otherwise: ${why}` : why,
    paths,
  });

  const share = f.shares.find((s) => s.rights.includes(right));
  if (top === undefined) {
    // A share only takes effect when a role grants the privilege at some depth.
    return done(
      false,
      share === undefined
        ? "no role grants this privilege"
        : `shared (${share.via}), but no role grants the privilege, so the share has no effect`,
    );
  }
  const label = `${top.path.role} (${top.path.via})`;
  if (f.record === null) return done(true, `${top.path.depth} depth from ${label}`);
  if (top.ok) return done(true, `${label}: ${top.path.reason}`);
  if (share !== undefined) return done(true, `record is shared: ${share.via}`);
  return done(false, `${label}: ${top.path.reason}`);
}

/** Run an optional read: a failure becomes a note, not a failed check. */
async function optional<T>(
  notes: string[],
  label: string,
  read: () => Promise<T>,
): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    notes.push(`${label} could not be read: ${toErrorEnvelope(err).error}`);
    return null;
  }
}

function toRole(row: Row, viaTeam: Team | null, userBuId: string | null): HeldRole {
  const roleBuId = guidKey(row["_businessunitid_value"]) || null;
  const template = guidKey(row["_roletemplateid_value"]);
  return {
    id: guidKey(row["roleid"]),
    name: str(row["name"]) ?? guidKey(row["roleid"]),
    isSystemAdmin: template === SYSADMIN_TEMPLATE_ID,
    memberInherits: row["isinherited"] == null || Number(row["isinherited"]) !== 0,
    viaTeam,
    baseBuId: viaTeam?.businessUnitId ?? roleBuId ?? userBuId,
  };
}

interface RawPrivilege {
  PrivilegeId?: string;
  Name?: string;
  PrivilegeType?: string;
}

interface RawTable {
  EntitySetName?: string | null;
  PrimaryIdAttribute?: string;
  OwnershipType?: string | null;
  Privileges?: RawPrivilege[];
}

const ROLE_SELECT = "$select=roleid,name,_businessunitid_value,_roletemplateid_value,isinherited";
const PROFILE_SELECT = "$select=fieldsecurityprofileid,name";

async function hierarchyNote(
  client: Pick<DataverseClient, "get">,
  userId: string,
  ownerId: string,
): Promise<string | null> {
  const org = await client.get<{ value?: Row[] }>("organizations", {
    select: [
      "ishierarchicalsecuritymodelenabled",
      "usepositionhierarchy",
      "maxdepthforhierarchicalsecuritymodel",
    ],
    top: 1,
  });
  const settings = org.value?.[0];
  if (settings?.["ishierarchicalsecuritymodelenabled"] !== true) return null;
  if (settings["usepositionhierarchy"] === true) {
    return "Position hierarchy security is on: it can grant access that the role and share explanation does not show.";
  }
  const configured = Number(settings["maxdepthforhierarchicalsecuritymodel"]);
  const maxDepth = configured > 0 ? configured : DEFAULT_HIERARCHY_DEPTH;
  const seen = new Set<string>();
  let current = ownerId;
  for (let level = 1; level <= maxDepth && !seen.has(current); level += 1) {
    seen.add(current);
    const row = await client.get<Row>(`systemusers(${current})`, {
      select: ["_parentsystemuserid_value"],
    });
    const manager = guidKey(row["_parentsystemuserid_value"]);
    if (manager === "") return null;
    if (manager === userId) {
      return level === 1
        ? "User is the owner's direct manager: hierarchy security can grant Read, Write, Append and AppendTo."
        : `User is ${level} manager levels above the owner: hierarchy security can grant Read.`;
    }
    current = manager;
  }
  return null;
}

export async function checkUserAccess(
  client: Pick<DataverseClient, "get">,
  input: CheckUserAccessInput,
): Promise<unknown> {
  try {
    const notes: string[] = [];

    // --- user ---
    const literal = escapeODataString(input.user);
    const userRows = await client.get<{ value?: Row[] }>("systemusers", {
      select: [
        "systemuserid",
        "fullname",
        "domainname",
        "internalemailaddress",
        "isdisabled",
        "_businessunitid_value",
      ],
      filter: GUID.test(input.user)
        ? `systemuserid eq ${input.user}`
        : `internalemailaddress eq '${literal}' or domainname eq '${literal}'`,
      top: 5,
    });
    const matches = userRows.value ?? [];
    const user = matches[0];
    if (user === undefined) {
      return errorEnvelope(`User not found: "${input.user}"`, {
        hint:
          "Pass the systemuserid, primary email or user name (UPN) exactly as stored on the " +
          "SystemUser row. The connecting principal must be able to read that row.",
      });
    }
    if (matches.length > 1) {
      const list = matches
        .map((m) => `${m["systemuserid"]}${m["isdisabled"] === true ? " (disabled)" : ""}`)
        .join(", ");
      return errorEnvelope(`"${input.user}" matches ${matches.length} users`, {
        hint: `Call again with one systemuserid: ${list}.`,
      });
    }
    const userId = guidKey(user["systemuserid"]);
    const userBuId = guidKey(user["_businessunitid_value"]) || null;
    const userDisabled = user["isdisabled"] === true;

    // --- table ---
    let table: RawTable;
    try {
      table = await client.get<RawTable>(`EntityDefinitions(LogicalName='${input.table}')`, {
        select: ["LogicalName", "EntitySetName", "PrimaryIdAttribute", "OwnershipType", "Privileges"],
      });
    } catch (err) {
      if (err instanceof DataverseHttpError && err.status === 404) {
        return errorEnvelope(`Table not found: "${input.table}"`, {
          hint: "Pass the table's logical name, singular and lowercase, e.g. 'account'.",
        });
      }
      throw err;
    }
    // Privilege names do not follow prv{Right}{Table} everywhere (activities share
    // prv*Activity, annotation is prv*Note), so rights map through metadata.
    const rightById = new Map<string, Right>();
    const privilegeName = new Map<Right, string>();
    for (const p of table.Privileges ?? []) {
      const right = RIGHTS.find((r) => r === p.PrivilegeType);
      if (right === undefined || !p.PrivilegeId) continue;
      rightById.set(guidKey(p.PrivilegeId), right);
      if (p.Name) privilegeName.set(right, p.Name);
    }
    if (rightById.size === 0) {
      return errorEnvelope(`Table "${input.table}" exposes no security privileges`, {
        hint:
          "Intersect, virtual and some system tables carry no privileges of their own; " +
          "access follows the parent table. Check that table instead.",
        docsUrl: DOCS_URL,
      });
    }
    const orgOwned = !["UserOwned", "TeamOwned", "BusinessOwned"].includes(
      table.OwnershipType ?? "",
    );

    // --- roles, teams, business units ---
    const memberships = await client.get<{ value?: Row[] }>("systemusers", {
      select: ["systemuserid"],
      filter: `systemuserid eq ${userId}`,
      expand:
        `systemuserroles_association(${ROLE_SELECT}),` +
        "teammembership_association($select=teamid,name,_businessunitid_value)",
    });
    const membership = memberships.value?.[0];
    const teams = new Map<string, Team>();
    for (const t of expanded(membership, "teammembership_association")) {
      const id = guidKey(t["teamid"]);
      teams.set(id, {
        id,
        name: str(t["name"]) ?? id,
        businessUnitId: guidKey(t["_businessunitid_value"]) || null,
      });
    }
    const roles = expanded(membership, "systemuserroles_association").map((r) =>
      toRole(r, null, userBuId),
    );
    const teamRoles = await getRowsByIds(
      client,
      "teams",
      "teamid",
      teams.keys(),
      { select: ["teamid"], expand: `teamroles_association(${ROLE_SELECT})` },
      MAX_ROWS,
    );
    for (const row of teamRoles.rows) {
      const team = teams.get(guidKey(row["teamid"]));
      if (team === undefined) continue;
      for (const r of expanded(row, "teamroles_association")) roles.push(toRole(r, team, userBuId));
    }
    const isSystemAdmin = roles.some((r) => r.isSystemAdmin);

    const roleDepths: AccessFacts["roleDepths"] = new Map();
    await Promise.all(
      [...new Set(roles.map((r) => r.id))].map(async (roleId) => {
        const res = await client.get<{ RolePrivileges?: Row[] }>(
          `RetrieveRolePrivilegesRole(RoleId=${roleId})`,
        );
        const depths: Partial<Record<Right, Depth>> = {};
        for (const p of res.RolePrivileges ?? []) {
          const right = rightById.get(guidKey(p["PrivilegeId"]));
          const depth = parseDepth(p["Depth"]);
          if (right !== undefined && depth !== null) {
            depths[right] = Math.max(depth, depths[right] ?? 0) as Depth;
          }
        }
        roleDepths.set(roleId, depths);
      }),
    );

    const bus = await getRows(
      client,
      "businessunits",
      { select: ["businessunitid", "name", "_parentbusinessunitid_value"] },
      MAX_ROWS,
    );
    if (bus.truncated) notes.push(`Only the first ${MAX_ROWS} business units were read.`);
    const buParents = new Map<string, string | null>();
    const buNames = new Map<string, string>();
    for (const b of bus.rows) {
      const id = guidKey(b["businessunitid"]);
      buParents.set(id, guidKey(b["_parentbusinessunitid_value"]) || null);
      buNames.set(id, str(b["name"]) ?? id);
    }

    // --- record ---
    let record: RecordInfo | null = null;
    const shares: AccessFacts["shares"] = [];
    let sharedPrincipals: number | null = null;
    let platformRights: Right[] | null = null;
    let accessOrigin: string | null = null;
    let hierarchy: string | null = null;
    if (input.recordId !== undefined) {
      const recordId = guidKey(input.recordId);
      const recordPath = `${table.EntitySetName}(${recordId})`;
      const ownerColumns =
        table.OwnershipType === "BusinessOwned"
          ? ["_owningbusinessunit_value"]
          : ["_owninguser_value", "_owningteam_value", "_owningbusinessunit_value"];
      let row: Row;
      try {
        row = await client.get<Row>(recordPath, {
          select: [table.PrimaryIdAttribute ?? `${input.table}id`, ...(orgOwned ? [] : ownerColumns)],
        });
      } catch (err) {
        if (err instanceof DataverseHttpError && err.status === 404) {
          return errorEnvelope(`Record not found: ${input.table} ${recordId}`, {
            hint: "Check the id and the table. Omit recordId for a table-level check.",
          });
        }
        throw err;
      }
      record = {
        ownerUserId: guidKey(row["_owninguser_value"]) || null,
        ownerTeamId: guidKey(row["_owningteam_value"]) || null,
        businessUnitId: guidKey(row["_owningbusinessunit_value"]) || null,
      };

      const target = encodeURIComponent(JSON.stringify({ "@odata.id": recordPath }));
      platformRights = await optional(notes, "Platform verdict (RetrievePrincipalAccess)", async () => {
        const res = await client.get<Row>(
          `systemusers(${userId})/Microsoft.Dynamics.CRM.RetrievePrincipalAccess(Target=@t)?@t=${target}`,
        );
        // An unexpected shape must not read as "no access".
        if (res["AccessRights"] === undefined) throw new Error("response carried no AccessRights");
        return parseAccessRights(res["AccessRights"]);
      });
      accessOrigin = await optional(notes, "Access origin (RetrieveAccessOrigin)", async () =>
        str(
          (
            await client.get<Row>(
              "RetrieveAccessOrigin(ObjectId=@o,LogicalName=@l,PrincipalId=@p)" +
                `?@o=${recordId}&@l='${input.table}'&@p=${userId}`,
            )
          )["Response"],
        ),
      );
      if (!orgOwned) {
        const raw = await optional(notes, "Shares (RetrieveSharedPrincipalsAndAccess)", async () =>
          client.get<{ PrincipalAccesses?: Row[] }>(
            `RetrieveSharedPrincipalsAndAccess(Target=@t)?@t=${target}`,
          ),
        );
        if (raw !== null) {
          const entries = raw.PrincipalAccesses ?? [];
          sharedPrincipals = entries.length;
          for (const entry of entries) {
            const principal = (entry["Principal"] ?? {}) as Row;
            const id = guidKey(principal["teamid"] ?? principal["systemuserid"] ?? principal["ownerid"]);
            const team = teams.get(id);
            if (id !== userId && team === undefined) continue;
            shares.push({
              via: team === undefined ? "directly with the user" : `with team ${team.name}`,
              rights: parseAccessRights(entry["AccessMask"]),
            });
          }
        }
      }
      const ownerId = record.ownerUserId;
      if (ownerId !== null && ownerId !== userId) {
        hierarchy = await optional(notes, "Hierarchy security", () =>
          hierarchyNote(client, userId, ownerId),
        );
      }
    }

    // --- table-level platform verdict ---
    let platformDepths: Map<Right, Depth | null> | null = null;
    if (record === null) {
      // Not RetrieveUserPrivileges: it reports team-inherited privileges as Basic
      // whatever depth the team's roles grant.
      platformDepths = await optional(
        notes,
        "Platform verdict (RetrieveUserPrivilegeByPrivilegeName)",
        async () =>
          new Map(
            await Promise.all(
              [...privilegeName].map(async ([right, name]): Promise<[Right, Depth | null]> => {
                const res = await client.get<{ RolePrivileges?: Row[] }>(
                  `systemusers(${userId})/Microsoft.Dynamics.CRM.RetrieveUserPrivilegeByPrivilegeName` +
                    `(PrivilegeName='${escapeODataString(name)}')`,
                );
                const depths = (res.RolePrivileges ?? [])
                  .map((p) => parseDepth(p["Depth"]))
                  .filter((d): d is Depth => d !== null);
                return [right, depths.length === 0 ? null : (Math.max(...depths) as Depth)];
              }),
            ),
          ),
      );
    }

    // --- verdicts ---
    const facts: AccessFacts = {
      userId,
      userDisabled,
      orgOwned,
      teamIds: new Set(teams.keys()),
      roles,
      roleDepths,
      buParents,
      buNames,
      record,
      shares,
    };
    const available = new Set(rightById.values());
    const rights = RIGHTS.filter((r) => available.has(r)).map((right) => {
      const { granted, depth, why, paths } = explainRight(facts, right);
      const platform =
        record !== null
          ? (platformRights?.includes(right) ?? null)
          : platformDepths === null
            ? null
            : platformDepths.get(right) != null;
      const effectiveDepth = platformDepths?.get(right) ?? depth;
      return {
        right,
        allowed: platform ?? granted,
        source: platform === null ? "computed" : "platform",
        ...(platform !== null && platform !== granted ? { explanationDisagrees: true } : {}),
        ...(effectiveDepth === null ? {} : { depth: DEPTHS[effectiveDepth] }),
        why,
        paths,
      };
    });

    if (userDisabled) notes.push("User is disabled and cannot sign in, whatever roles it holds.");
    if (roles.length === 0) notes.push("User holds no security role, directly or through a team.");
    if (hierarchy !== null) notes.push(hierarchy);
    if (rights.some((r) => r.explanationDisagrees)) {
      notes.push(
        "The platform verdict differs from the role and share explanation for at least one right. " +
          "Trust the platform; hierarchy security, inherited access and sharing through a parent " +
          "record are the usual causes.",
      );
    }

    // --- column security ---
    const columnSecurity = await optional(notes, "Column security", () =>
      readColumnSecurity(client, input.table, userId, teams, isSystemAdmin),
    );

    const name = str(user["fullname"]) ?? userId;
    const allowed = rights.filter((r) => r.allowed).map((r) => r.right);
    const denied = rights.filter((r) => !r.allowed).map((r) => r.right);
    const summary = [
      `**${name}** on **${input.table}**${record === null ? " (table level)" : ` record ${input.recordId}`}`,
      `- Allowed: ${allowed.join(", ") || "none"}`,
      `- Denied: ${denied.join(", ") || "none"}`,
      ...rights.map((r) => `- ${r.right}: ${r.why}`),
      ...(columnSecurity !== null && columnSecurity.securedColumns > 0
        ? [`- Secured columns: ${columnSecurity.securedColumns}, readable: ${columnSecurity.readable}`]
        : []),
    ].join("\n");

    return {
      user: {
        id: userId,
        name,
        userName: str(user["domainname"]),
        isDisabled: userDisabled,
        businessUnit: userBuId === null ? null : (buNames.get(userBuId) ?? userBuId),
        isSystemAdministrator: isSystemAdmin,
      },
      table: { logicalName: input.table, ownershipType: table.OwnershipType ?? "unknown" },
      level: record === null ? "table" : "record",
      rights,
      roles: roles.map((r) => ({
        name: r.name,
        via: r.viaTeam === null ? "direct" : `team ${r.viaTeam.name}`,
        ...(r.viaTeam !== null && !r.memberInherits ? { teamPrivilegesOnly: true } : {}),
      })),
      ...(record === null
        ? {}
        : {
            record: {
              id: input.recordId,
              ownedBy: orgOwned
                ? "organization"
                : record.ownerUserId === userId
                  ? "this user"
                  : record.ownerTeamId !== null
                    ? `team ${teams.get(record.ownerTeamId)?.name ?? record.ownerTeamId}`
                    : record.ownerUserId === null
                      ? "business unit"
                      : `user ${record.ownerUserId}`,
              businessUnit:
                record.businessUnitId === null
                  ? null
                  : (buNames.get(record.businessUnitId) ?? record.businessUnitId),
              accessOrigin,
              sharedPrincipals,
              sharesReachingUser: shares,
            },
          }),
      columnSecurity,
      notes,
      summary,
    };
  } catch (err) {
    if (err instanceof DataverseHttpError && err.status === 403) {
      return errorEnvelope(err.dataverseMessage ?? err.message, {
        hint:
          "Checking another user's access requires read privilege on User, Team, Security Role, " +
          "Business Unit and, for a record check, the record itself. Grant the connecting " +
          "principal a role with organization-level read on those tables.",
        docsUrl: DOCS_URL,
      });
    }
    return toErrorEnvelope(err);
  }
}

async function readColumnSecurity(
  client: Pick<DataverseClient, "get">,
  table: string,
  userId: string,
  teams: Map<string, Team>,
  isSystemAdmin: boolean,
) {
  const attributes = await client.get<{ value?: Row[] }>(
    `EntityDefinitions(LogicalName='${table}')/Attributes`,
    { select: ["LogicalName", "IsSecured"], filter: "IsSecured eq true" },
  );
  const secured = (attributes.value ?? [])
    .map((a) => str(a["LogicalName"]))
    .filter((n): n is string => n !== null)
    .sort();
  if (secured.length === 0) return { securedColumns: 0, readable: 0, columns: [] };

  const profiles = new Map<string, string>();
  const permissions = new Map<string, Row[]>();
  if (!isSystemAdmin) {
    const direct = await client.get<{ value?: Row[] }>("systemusers", {
      select: ["systemuserid"],
      filter: `systemuserid eq ${userId}`,
      expand: `systemuserprofiles_association(${PROFILE_SELECT})`,
    });
    const viaTeams = await getRowsByIds(
      client,
      "teams",
      "teamid",
      teams.keys(),
      { select: ["teamid"], expand: `teamprofiles_association(${PROFILE_SELECT})` },
      MAX_ROWS,
    );
    for (const p of [
      ...expanded(direct.value?.[0], "systemuserprofiles_association"),
      ...viaTeams.rows.flatMap((t) => expanded(t, "teamprofiles_association")),
    ]) {
      profiles.set(guidKey(p["fieldsecurityprofileid"]), str(p["name"]) ?? "(unnamed profile)");
    }
    if (profiles.size > 0) {
      const rows = await getRows(
        client,
        "fieldpermissions",
        {
          select: [
            "attributelogicalname",
            "canread",
            "cancreate",
            "canupdate",
            "_fieldsecurityprofileid_value",
          ],
          filter: `entityname eq '${table}'`,
        },
        MAX_ROWS,
      );
      if (rows.truncated) throw new Error(`more than ${MAX_ROWS} column permissions on ${table}`);
      for (const row of rows.rows) {
        if (!profiles.has(guidKey(row["_fieldsecurityprofileid_value"]))) continue;
        const column = String(row["attributelogicalname"]);
        permissions.set(column, [...(permissions.get(column) ?? []), row]);
      }
    }
  }

  // Field permission value 4 = Allowed, 0 = Not Allowed.
  const columns = secured.map((column) => {
    const rows = permissions.get(column) ?? [];
    const can = (key: string): boolean => isSystemAdmin || rows.some((r) => Number(r[key]) === 4);
    return {
      column,
      read: can("canread"),
      create: can("cancreate"),
      update: can("canupdate"),
      profiles: [
        ...new Set(rows.map((r) => profiles.get(guidKey(r["_fieldsecurityprofileid_value"]))!)),
      ],
    };
  });
  return {
    securedColumns: columns.length,
    readable: columns.filter((c) => c.read).length,
    ...(isSystemAdmin ? { bypassedBySystemAdministrator: true } : {}),
    columns: columns.slice(0, MAX_COLUMNS_LISTED),
    ...(columns.length > MAX_COLUMNS_LISTED ? { columnsTruncated: true } : {}),
  };
}

export const checkUserAccessTool = defineTool({
  name: "check_user_access",
  description:
    "Incident: why a user can or cannot do something. Evaluates one user's Create/Read/Write/" +
    "Delete/Append/AppendTo/Assign/Share rights on a table or on one record. The verdict is the " +
    "platform's own; the explanation covers direct and team security roles, privilege depth, " +
    "business unit position, ownership, shares, hierarchy security and column security profiles. " +
    "Read-only.",
  inputSchema,
  handler: async (input) => {
    try {
      return await checkUserAccess(getDefaultClient(), input);
    } catch (err) {
      return toErrorEnvelope(err);
    }
  },
});
