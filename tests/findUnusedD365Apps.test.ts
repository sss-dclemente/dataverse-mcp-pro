import { describe, expect, it } from "vitest";
import {
  classify,
  findUnusedD365Apps,
  findUnusedD365AppsTool,
  installRuns,
} from "../src/tools/findUnusedD365Apps.js";
import { fakeOrg, loadRoutes, type Route } from "./fakeOrg.js";

// Fixture: Field Service (2 apps, empty tables), Sales Hub (own table empty,
// opportunity has rows), Voice (3 rows), Approvals (platform anchor), Empty Shell
// (no tables). SharedBase came with both Field Service and Sales.
const routes = loadRoutes("unusedApps.routes.json");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function run(overrides: Route[] = [], input: object = {}, budgetMs?: number): Promise<any> {
  const org = fakeOrg([...overrides, ...routes]);
  const result = await findUnusedD365Apps(
    org.client,
    findUnusedD365AppsTool.inputSchema.parse(input),
    budgetMs,
  );
  org.expectReadOnly();
  return Object.assign(result as object, { requests: org.requests });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const groupOf = (result: any, app: string) =>
  result.groups.find((g: { apps: Array<{ name: string }> }) => g.apps.some((a) => a.name === app));

it("applies input defaults and bounds", () => {
  const { inputSchema } = findUnusedD365AppsTool;
  expect(inputSchema.parse({})).toEqual({ lightMaxRows: 10, includeInUse: false });
  expect(() => inputSchema.parse({ lightMaxRows: 1001 })).toThrow();
  expect(() => inputSchema.parse({ lightMaxRows: -1 })).toThrow();
});

describe("scan", () => {
  it("groups apps by install run and ranks probably-unused first", async () => {
    const result = await run();
    expect(result.appsScanned).toBe(6); // Custom App is unmanaged
    expect(result.groups[0]).toMatchObject({
      verdict: "probably-unused",
      apps: [{ name: "Field Service", sharedWithRoles: 1 }, { name: "Field Service Mobile" }],
      solutions: ["FieldServiceApp", "FieldServiceCore", "SharedBase"],
      ownTableCount: 2, // shared msdyn_common and the virtual table do not count
      sharedTableCount: 1,
    });
    expect(groupOf(result, "Voice")).toMatchObject({ verdict: "light", apps: [{ sharedWithRoles: 0 }] });
    expect(groupOf(result, "Empty Shell").verdict).toBe("no-signal");
    expect(groupOf(result, "Approvals")).toBeUndefined();
    expect(result.totals).toMatchObject({ "probably-unused": 1, light: 1, platform: 1 });
    expect(result.summary).toContain("probably-unused: Field Service, Field Service Mobile");
  });

  it("does not call Sales unused while opportunity has rows", async () => {
    expect(groupOf(await run(), "Sales Hub")).toMatchObject({
      verdict: "inconclusive",
      reason: expect.stringContaining("opportunity"),
    });
  });

  it("lists platform groups on request", async () => {
    const result = await run([], { includeInUse: true });
    expect(groupOf(result, "Approvals").verdict).toBe("platform");
  });

  it("confirms a snapshot 0 with a one-row read", async () => {
    const result = await run(
      [{ match: "msdyn_workorders?$select=msdyn_workorderid&$top=1", body: { value: [{ x: 1 }] } }],
      { includeInUse: true },
    );
    expect(groupOf(result, "Field Service")).toMatchObject({ verdict: "in-use" });
  });

  it("drops a table the count refuses and still counts the rest", async () => {
    const result = await run([
      {
        match: '"msdyn_agreement"',
        status: 400,
        body: { error: { message: "Entity msdyn_agreement is not valid for read" } },
      },
    ]);
    expect(groupOf(result, "Voice").ownTables).toEqual([{ table: "msdyn_survey", rows: 3 }]);
    const counts = result.requests.filter((r: { url: string }) => r.url.includes("RetrieveTotalRecordCount"));
    expect(counts).toHaveLength(2);
  });
});

describe("never claims unused on partial evidence", () => {
  it("when a table cannot be counted", async () => {
    const result = await run([
      { match: "msdyn_workorders?", status: 403, body: { error: { message: "no" } } },
    ]);
    expect(groupOf(result, "Field Service")).toMatchObject({
      verdict: "inconclusive",
      reason: "1 of 2 own tables could not be counted",
    });
  });

  it("when solution history cannot be read", async () => {
    const result = await run([{ match: "msdyn_solutionhistories", status: 400, body: {} }]);
    expect(result.totals["probably-unused"]).toBe(0);
    expect(result.totals.light).toBe(0);
    expect(result.notes.join()).toContain("Solution history could not be read");
  });

  it("when the inventory is cut short", async () => {
    const result = await run(
      [
        {
          match: "solutioncomponents?",
          body: { value: [], "@odata.nextLink": "https://org.crm.dynamics.com/api/data/v9.2/more" },
        },
        { match: "more", body: { value: Array.from({ length: 50_001 }, () => ({})) } },
      ],
    );
    expect(result.error).toContain("could not be read in full");
  });
});

it("retries solution history without the filter its provider may reject", async () => {
  const result = await run([
    { match: "msdyn_correlationid&$filter=", status: 400, body: {} },
  ]);
  expect(result.groups[0].verdict).toBe("probably-unused");
});

it("explains an org with no managed app, and a 403", async () => {
  const empty = await run([{ match: "solutioncomponents?", body: { value: [] } }]);
  expect(empty).toMatchObject({ appsScanned: 0, hint: expect.stringContaining("managed solution") });
  const denied = await run([
    { match: "solutions?", status: 403, body: { error: { message: "missing prvReadSolution" } } },
  ]);
  expect(denied).toMatchObject({ error: "missing prvReadSolution", hint: expect.stringContaining("System Customizer") });
});

describe("pure helpers", () => {
  it("does not treat the all-zero correlation id as one run", () => {
    const zero = "00000000-0000-0000-0000-000000000000";
    const rows = ["a", "b"].map((n) => ({ msdyn_name: n, msdyn_correlationid: zero }));
    expect(installRuns(rows, new Set(["a", "b"]))).toEqual([new Set(["a"]), new Set(["b"])]);
  });

  it("applies the light threshold inclusively", () => {
    const at = (rows: number) => classify([{ table: "t", rows }], [], false, true, 10).verdict;
    expect([at(0), at(10), at(11)]).toEqual(["probably-unused", "light", "in-use"]);
  });
});
