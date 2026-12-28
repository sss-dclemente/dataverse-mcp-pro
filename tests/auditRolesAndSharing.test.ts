import { describe, expect, it } from "vitest";
import {
  auditRolesAndSharing,
  auditRolesAndSharingTool,
} from "../src/tools/auditRolesAndSharing.js";
import { getRows, getRowsByIds } from "../src/dataverse/paging.js";
import { DataverseTimeoutError } from "../src/dataverse/client.js";
import { fakeOrg, loadRoutes, type Route } from "./fakeOrg.js";

// Fixture: only account and contact exist. Ana and Bot are direct admins, Ana
// and Bruno through team Admins, Old (disabled) on a per-BU copy of the role.
const routes = loadRoutes("auditRoles.routes.json");
const DENIED = { status: 403, body: { error: { message: "missing privilege" } } };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function run(overrides: Route[] = [], input: object = {}): Promise<any> {
  const org = fakeOrg([...overrides, ...routes]);
  const result = await auditRolesAndSharing(
    org.client,
    auditRolesAndSharingTool.inputSchema.parse(input),
  );
  org.expectReadOnly();
  return result;
}

describe("input", () => {
  it("applies defaults and bounds", () => {
    const { inputSchema } = auditRolesAndSharingTool;
    expect(inputSchema.parse({})).toEqual({
      tables: ["account", "contact", "lead", "opportunity", "incident"],
      maxShareRows: 20_000,
    });
    expect(() => inputSchema.parse({ maxShareRows: 100_001 })).toThrow();
    expect(() => inputSchema.parse({ maxShareRows: 999 })).toThrow();
    expect(() => inputSchema.parse({ tables: [] })).toThrow();
    expect(() => inputSchema.parse({ tables: ["x')"] })).toThrow();
  });
});

describe("sweep", () => {
  it("lists System Administrators across role copies and teams, once each", async () => {
    const { systemAdministrators: admins } = await run();
    expect(admins).toMatchObject({ count: 4, enabledCount: 3 });
    expect(admins.items.map((a: { name: string }) => a.name)).toEqual(["Ana", "Bot", "Bruno", "Old"]);
    expect(admins.items[0].via).toEqual(["direct", "team Admins"]);
    expect(admins.items[1].isApplicationUser).toBe(true);
    expect(admins.items[3].isDisabled).toBe(true);
  });

  it("never returns user names (UPNs), even if the org sends them", async () => {
    expect(JSON.stringify(routes)).toContain("domainname");
    expect(JSON.stringify(await run())).not.toMatch(/userName|domainname|@contoso/);
  });

  it("flags global Delete, and global Read only together with export", async () => {
    const { broadRoles, notes } = await run();
    // Reader (Read without global export) and System Administrator are not listed.
    expect(broadRoles.items).toEqual([
      expect.objectContaining({ name: "Exporter", globalRead: ["account"], exportToExcel: true, enabledUsers: 2 }),
      expect.objectContaining({ name: "Purger", globalDelete: ["account"], enabledUsers: 1, disabledUsers: 1 }),
    ]);
    expect(notes.filter((n: string) => n.includes("does not exist"))).toHaveLength(3);
  });

  it("leaves the SYSTEM account out of role holders", async () => {
    const renamed = JSON.parse(JSON.stringify(routes).replaceAll('"Old"', '"SYSTEM"')) as Route[];
    const { systemAdministrators: admins, broadRoles, directShares } = await run(renamed);
    expect(admins).toMatchObject({ count: 3, enabledCount: 3 });
    expect(broadRoles.items[1]).toMatchObject({ name: "Purger", disabledUsers: 0 });
    expect(directShares.topPrincipals[1]).not.toHaveProperty("isDisabled");
  });

  it("leaves the SYSTEM account out of disabled users", async () => {
    const { disabledUsersWithAccess: disabled } = await run([
      {
        match: "systemusers?$select=systemuserid,fullname&$filter=isdisabled eq true",
        body: { value: [{ systemuserid: "s", fullname: "SYSTEM", systemuserroles_association: [{ name: "System Administrator" }] }] },
      },
    ]);
    expect(disabled).toMatchObject({ disabledUsersRead: 1, count: 0 });
  });

  it("reports disabled users with roles or non-default teams only", async () => {
    const { disabledUsersWithAccess: disabled } = await run();
    expect(disabled).toMatchObject({ disabledUsersRead: 3, count: 2 });
    expect(disabled.items[0]).toMatchObject({ name: "Old", roles: ["System Administrator", "Purger"], teams: [] });
    expect(disabled.items[1]).toMatchObject({ name: "Team Only", teams: ["Sales"] });
  });

  it("summarizes direct shares across pages", async () => {
    const { directShares, summary } = await run();
    expect(directShares).toMatchObject({ directSharesRead: 4, principals: 2 });
    expect(directShares.truncated).toBeUndefined();
    expect(directShares.byTable).toEqual([
      { table: "account", shares: 3, principals: 2, rights: { Write: 1, Delete: 1 } },
      { table: "object type 10042", shares: 1, principals: 1, rights: {} },
    ]);
    expect(directShares.topPrincipals[0]).toMatchObject({ type: "access team", name: "Sales", shares: 2 });
    expect(directShares.topPrincipals[1]).toMatchObject({ type: "user", name: "Old", isDisabled: true });
    expect(summary).toContain("Direct shares: 4 across 2 principals");
  });
});

describe("failure modes", () => {
  it("keeps the other sections when principalobjectaccess cannot be read", async () => {
    const result = await run([{ match: "principalobjectaccessset", ...DENIED }]);
    expect(result.directShares).toBeNull();
    expect(result.systemAdministrators.count).toBe(4);
    expect(result.notes.join()).toContain("Direct shares (principalobjectaccess) not checked: ");
    expect(result.summary).toContain("Direct shares: not checked");
  });

  it("returns an envelope when nothing can be read", async () => {
    const result = await run([{ match: "", ...DENIED }]);
    expect(result).toMatchObject({ error: "missing privilege", hint: expect.stringContaining("Security Role") });
  });

  // Dataverse puts @odata.nextLink on every expanded collection, complete or
  // empty (seen on a live org); the fixture does the same.
  it("does not call a complete expanded collection truncated", async () => {
    const result = await run();
    for (const section of ["systemAdministrators", "broadRoles", "disabledUsersWithAccess", "directShares"]) {
      expect(result[section]).not.toHaveProperty("truncated");
    }
    expect(result.notes.join()).not.toContain("lower bounds");
  });

  it("flags an expanded collection that reached the 5000-row limit", async () => {
    const users = Array.from({ length: 5000 }, (_, i) => ({ systemuserid: `u${i}`, fullname: `U${i}` }));
    const result = await run([
      {
        match: "roles?$select=roleid,name&",
        body: { value: [{ roleid: "r", systemuserroles_association: users }] },
      },
    ]);
    expect(result.systemAdministrators).toMatchObject({ count: 5000, truncated: true });
    expect(result.notes.join()).toContain("lower bounds");
  });
});

describe("paging", () => {
  const BASE = "https://org.crm.dynamics.com/api/data/v9.2/";
  const endless: Route[] = [
    { match: "things", body: { value: [{ a: 1 }, { a: 2 }], "@odata.nextLink": `${BASE}things?next` } },
  ];

  it("stops at the row cap and says so", async () => {
    const org = fakeOrg(endless);
    expect(await getRows(org.client, "things", {}, 5)).toMatchObject({ rows: { length: 5 }, truncated: true });
    expect(await getRows(org.client, "things", {}, 4)).toMatchObject({ rows: { length: 4 }, truncated: true });
    expect(org.requests).toHaveLength(5);
    org.expectReadOnly();
  });

  it("starts no page after the deadline", async () => {
    const org = fakeOrg(endless);
    const slow = {
      get: async <T,>(path: string): Promise<T> => {
        await new Promise((r) => setTimeout(r, 20));
        return org.client.get<T>(path);
      },
    };
    const result = await getRows(slow, "things", {}, 1000, Date.now() + 10);
    expect(result).toEqual({ rows: [{ a: 1 }, { a: 2 }], truncated: true });
    expect(org.requests).toHaveLength(1);
  });

  it("keeps the pages already read when a later page times out", async () => {
    let calls = 0;
    const client = {
      get: async <T,>(): Promise<T> => {
        calls += 1;
        if (calls > 1) throw new DataverseTimeoutError(1);
        return { value: [{ a: 1 }], "@odata.nextLink": "next" } as T;
      },
    };
    expect(await getRows(client, "things", {}, 100)).toEqual({ rows: [{ a: 1 }], truncated: true });
  });

  it("splits long id lists and drops duplicates", async () => {
    const org = fakeOrg([{ match: "things", body: { value: [{ a: 1 }] } }]);
    const ids = Array.from({ length: 81 }, (_, i) => `id-${i}`);
    const result = await getRowsByIds(org.client, "things", "thingid", [...ids, ...ids], {}, 100);
    expect(org.requests).toHaveLength(3);
    expect(result.truncated).toBe(false);
  });
});
