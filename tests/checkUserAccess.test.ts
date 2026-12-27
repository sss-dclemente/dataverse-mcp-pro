import { describe, expect, it } from "vitest";
import {
  checkUserAccess,
  checkUserAccessTool,
  parseAccessRights,
  SYSADMIN_TEMPLATE_ID,
} from "../src/tools/checkUserAccess.js";
import { fakeOrg, loadRoutes, type Route } from "./fakeOrg.js";

// Fixture: BUs Root > Sales. Ana (Sales) holds "Sales Person" directly and,
// through team "Sales EU", "Sharer" and the team-privileges-only "Team Assigner".
const routes = loadRoutes("checkUserAccess.routes.json");
const USER = "ana@contoso.com";
const BRUNOS_ACCOUNT = "000000f1-0000-0000-0000-000000000000"; // owner in Sales, reports to Ana
const CARLAS_ACCOUNT = "000000f2-0000-0000-0000-000000000000"; // owner in Root, shared with team

interface Result {
  error?: string;
  hint?: string;
  user: { isDisabled: boolean; isSystemAdministrator: boolean; businessUnit: string };
  level: string;
  rights: Array<{
    right: string;
    allowed: boolean;
    source: string;
    depth?: string;
    why: string;
    explanationDisagrees?: boolean;
    paths: Array<{ role: string; via: string; depth: string; reachesRecord?: boolean }>;
  }>;
  record?: {
    ownedBy: string;
    accessOrigin: string | null;
    sharedPrincipals: number | null;
    sharesReachingUser: Array<{ via: string; rights: string[] }>;
  };
  columnSecurity: {
    securedColumns: number;
    readable: number;
    bypassedBySystemAdministrator?: boolean;
    columns: Array<{ column: string; read: boolean; update: boolean; profiles: string[] }>;
  } | null;
  notes: string[];
  summary: string;
}

async function run(
  args: { user?: string; table?: string; recordId?: string } = {},
  overrides: Route[] = [],
) {
  const org = fakeOrg([...overrides, ...routes]);
  const input = checkUserAccessTool.inputSchema.parse({ user: USER, table: "account", ...args });
  const result = (await checkUserAccess(org.client, input)) as Result;
  org.expectReadOnly();
  const right = (name: string) => result.rights.find((r) => r.right === name)!;
  return { result, right, org };
}

describe("input", () => {
  const parse = (v: object) => () => checkUserAccessTool.inputSchema.parse(v);
  it("normalizes the table and accepts sequential GUIDs", () => {
    expect(
      checkUserAccessTool.inputSchema.parse({
        user: " a ",
        table: " Account ",
        recordId: "00000000-0000-0000-00aa-000010001002",
      }),
    ).toMatchObject({ user: "a", table: "account" });
  });
  it("rejects a table or record id that could alter the URL", () => {
    expect(parse({ user: "a", table: "account')/x" })).toThrow();
    expect(parse({ user: "a", table: "account", recordId: "1 or true" })).toThrow();
    expect(parse({ user: "", table: "account" })).toThrow();
  });
});

describe("parseAccessRights", () => {
  it("reads enum names, masks and None", () => {
    expect(parseAccessRights("AppendToAccess, ReadAccess")).toEqual(["Read", "AppendTo"]);
    expect(parseAccessRights(65539)).toEqual(["Read", "Write", "Delete"]);
    expect(parseAccessRights("65539")).toEqual(["Read", "Write", "Delete"]);
    expect(parseAccessRights("None")).toEqual([]);
  });
});

describe("table level", () => {
  it("reports platform depth and names the role and team behind it", async () => {
    const { result, right } = await run();
    expect(result.level).toBe("table");
    expect(right("Read")).toMatchObject({
      allowed: true,
      source: "platform",
      depth: "Deep",
      why: "Deep depth from Sales Person (direct)",
    });
    expect(right("Share")).toMatchObject({ depth: "Local", why: expect.stringContaining("team Sales EU") });
    expect(right("Delete")).toMatchObject({ allowed: false, why: "no role grants this privilege" });
    expect(result.rights.some((r) => r.explanationDisagrees)).toBe(false);
    expect(result.summary).toContain("Denied: Delete");
  });

  it("maps column security through a team profile and ignores other profiles", async () => {
    const { result } = await run();
    expect(result.columnSecurity).toMatchObject({ securedColumns: 2, readable: 1 });
    expect(result.columnSecurity!.columns).toEqual([
      { column: "sss_cost", read: false, create: false, update: false, profiles: [] },
      { column: "sss_margin", read: true, create: false, update: false, profiles: ["Margin Readers"] },
    ]);
  });
});

describe("record level", () => {
  it("evaluates depth against the record's BU and flags the manager relation", async () => {
    const { result, right } = await run({ recordId: BRUNOS_ACCOUNT });
    expect(right("Read")).toMatchObject({ allowed: true, why: expect.stringContaining("Deep depth") });
    expect(right("Share").allowed).toBe(true);
    expect(right("Write")).toMatchObject({
      allowed: false,
      why: expect.stringContaining("Basic depth covers only"),
    });
    expect(right("Assign").why).toContain("Team privileges only");
    expect(result.notes.join()).toContain("direct manager");
  });

  it("applies a team share only where a role grants the privilege", async () => {
    const { result, right } = await run({ recordId: CARLAS_ACCOUNT });
    expect(right("Write")).toMatchObject({
      allowed: true,
      why: "record is shared: with team Sales EU",
    });
    expect(right("Delete")).toMatchObject({
      allowed: false,
      why: expect.stringContaining("the share has no effect"),
    });
    expect(right("Read")).toMatchObject({ allowed: false, why: expect.stringContaining("record is in Root") });
    expect(result.record).toMatchObject({ sharedPrincipals: 2 });
    expect(result.record!.sharesReachingUser).toHaveLength(1);
    expect(result.record!.accessOrigin).toContain("poa access");
  });

  it("keeps the platform verdict when the explanation disagrees", async () => {
    const { result, right } = await run({ recordId: BRUNOS_ACCOUNT }, [
      { match: "RetrievePrincipalAccess", body: { AccessRights: "ReadAccess, WriteAccess" } },
    ]);
    expect(right("Write")).toMatchObject({ allowed: true, explanationDisagrees: true });
    expect(result.notes.join()).toContain("Trust the platform");
  });

  it("falls back to the computed verdict, and says so, when the platform call fails", async () => {
    const { result, right } = await run({ recordId: BRUNOS_ACCOUNT }, [
      { match: "RetrievePrincipalAccess", status: 403, body: { error: { message: "no" } } },
    ]);
    expect(right("Read")).toMatchObject({ allowed: true, source: "computed" });
    expect(right("Write")).toMatchObject({ allowed: false, source: "computed" });
    expect(result.notes.join()).toContain("RetrievePrincipalAccess");
  });

  it("does not read an unexpected platform response as no access", async () => {
    const { right } = await run({ recordId: BRUNOS_ACCOUNT }, [
      { match: "RetrievePrincipalAccess", body: {} },
    ]);
    expect(right("Read")).toMatchObject({ allowed: true, source: "computed" });
  });
});

describe("special users", () => {
  it("recognises a renamed System Administrator by role template", async () => {
    const { result } = await run({}, [
      {
        match: "systemuserroles_association",
        body: {
          value: [
            {
              systemuserroles_association: [
                {
                  roleid: "000000d1-0000-0000-0000-000000000000",
                  name: "Administrador do Sistema",
                  _roletemplateid_value: SYSADMIN_TEMPLATE_ID.toUpperCase(),
                },
              ],
              teammembership_association: [],
            },
          ],
        },
      },
    ]);
    expect(result.user.isSystemAdministrator).toBe(true);
    expect(result.columnSecurity).toMatchObject({ readable: 2, bypassedBySystemAdministrator: true });
  });

  it("denies a disabled user in the computed verdict", async () => {
    const { result, right } = await run({}, [
      {
        match: "internalemailaddress eq",
        body: { value: [{ systemuserid: "000000a1-0000-0000-0000-000000000000", isdisabled: true }] },
      },
      { match: "RetrieveUserPrivilegeByPrivilegeName", status: 400, body: {} },
    ]);
    expect(right("Read")).toMatchObject({ allowed: false, source: "computed" });
    expect(result.notes.join()).toContain("disabled");
  });
});

describe("failure modes", () => {
  it("explains an unknown user, and escapes quotes in the lookup", async () => {
    const { result, org } = await run({ user: "o'neil@contoso.com" }, [
      { match: "internalemailaddress eq", body: { value: [] } },
    ]);
    expect(result.error).toContain("User not found");
    expect(org.requests[0]!.url).toContain("internalemailaddress eq 'o''neil@contoso.com'");
  });

  it("asks for an id when several users match", async () => {
    const { result } = await run({}, [
      {
        match: "internalemailaddress eq",
        body: { value: [{ systemuserid: "id-1" }, { systemuserid: "id-2", isdisabled: true }] },
      },
    ]);
    expect(result.error).toContain("matches 2 users");
    expect(result.hint).toContain("id-2 (disabled)");
  });

  it("explains an unknown table, record and a missing privilege", async () => {
    const notFound = { status: 404, body: { error: { message: "nope" } } };
    expect((await run({}, [{ match: "EntityDefinitions(", ...notFound }])).result.error).toContain(
      "Table not found",
    );
    expect(
      (await run({ recordId: BRUNOS_ACCOUNT }, [{ match: "accounts(000000f1-0000-0000-0000-000000000000)?", ...notFound }]))
        .result.error,
    ).toContain("Record not found");
    const denied = await run({}, [
      { match: "systemusers?", status: 403, body: { error: { message: "missing prvReadUser" } } },
    ]);
    expect(denied.result.error).toBe("missing prvReadUser");
    expect(denied.result.hint).toContain("read privilege");
  });
});
