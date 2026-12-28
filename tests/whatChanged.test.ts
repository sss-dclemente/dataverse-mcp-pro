import { expect, it } from "vitest";
import { DataverseTimeoutError } from "../src/dataverse/client.js";
import { whatChanged, whatChangedTool } from "../src/tools/whatChanged.js";
import { fakeOrg, loadRoutes, type Route } from "./fakeOrg.js";

// Fixture, seen from 2026-12-27T12:00Z: Sales imported 10:00–10:05 (touching the
// step at 10:03), a failed import at 11:00, an export to ignore, an old import;
// a flow edited at 11:30, a role created at 09:00, a column at 08:00.
const NOW = Date.parse("2026-12-27T12:00:00Z");
const routes = loadRoutes("whatChanged.routes.json");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function run(overrides: Route[] = [], input: object = {}): Promise<any> {
  const org = fakeOrg([...overrides, ...routes, { match: "", body: { value: [] } }]);
  const result = await whatChanged(org.client, whatChangedTool.inputSchema.parse(input), NOW);
  org.expectReadOnly();
  return Object.assign(result as object, { requests: org.requests });
}

it("applies defaults and bounds", () => {
  const { inputSchema } = whatChangedTool;
  expect(inputSchema.parse({})).toEqual({ hoursBack: 24, top: 100 });
  expect(() => inputSchema.parse({ hoursBack: 4321 })).toThrow();
  expect(() => inputSchema.parse({ top: 0 })).toThrow();
});

it("lists solution operations newest first, without exports or old rows", async () => {
  const { solutionOperations } = await run();
  expect(solutionOperations.total).toBe(2);
  expect(solutionOperations.items[0]).toMatchObject({ solution: "Broken", result: "failed", error: "missing dependency" });
  expect(solutionOperations.items[1]).toEqual({
    when: "2026-12-27T10:00:00Z",
    operation: "import",
    kind: "upgrade",
    solution: "Sales",
    version: "1.2.0.0",
    managed: true,
    result: "succeeded",
  });
});

it("separates direct changes from those an import made", async () => {
  const result = await run();
  expect(result.directChanges.items).toEqual([
    { when: "2026-12-27T11:30:00Z", type: "cloud flow", name: "Notify", id: "f1", action: "modified", by: "Ana" },
    { when: "2026-12-27T09:00:00Z", type: "security role", name: "Auditor", id: "r1", action: "created", by: null },
    { when: "2026-12-27T08:00:00Z", type: "column", name: "account.new_x", id: "c1", action: "created", by: null },
  ]);
  expect(result.changesDuringSolutionOperations).toBe(1);
});

it("caps the list but not the total", async () => {
  const { directChanges } = await run([], { top: 1 });
  expect(directChanges).toMatchObject({ total: 3, byType: { "cloud flow": 1, "security role": 1, column: 1 } });
  expect(directChanges.items).toHaveLength(1);
});

it("avoids the filters and columns a live org rejects or answers wrongly", async () => {
  const { requests } = await run();
  const urls: string[] = requests.map((r: { url: string }) => r.url);
  // The virtual history table returns the wrong rows for a date filter, with no error.
  expect(urls.find((u) => u.includes("msdyn_solutionhistories"))).not.toContain("$filter");
  // Metadata queries answer ge with HTTP 501.
  expect(urls.find((u) => u.includes("EntityDefinitions"))).toContain("ModifiedOn gt 2026-12-26T12:00:00.000Z");
  expect(urls.find((u) => u.includes("savedqueries"))).toMatch(/orderby=modifiedon(%20|\+| )desc/);
  // appmodule has no modifiedby navigation property.
  expect(urls.join()).not.toContain("modifiedby(");
});

it("returns null operations, not an empty list, when history cannot be read", async () => {
  const result = await run([
    { match: "msdyn_solutionhistories", status: 403, body: { error: { message: "no read" } } },
  ]);
  expect(result.solutionOperations).toBeNull();
  expect(result.directChanges.total).toBe(4);
  expect(result.notes.join()).toContain("Solution history could not be read");
});

it("keeps an import that began before the window, and does not let an unfinished one claim changes", async () => {
  const op = { msdyn_operation: 0, msdyn_result: true, msdyn_name: "Long" };
  const history = (rows: object[]): Route => ({ match: "msdyn_solutionhistories", body: { value: rows } });
  const straddling = await run([
    history([{ ...op, msdyn_starttime: "2026-12-26T11:00:00Z", msdyn_endtime: "2026-12-27T08:30:00Z" }]),
  ]);
  expect(straddling.solutionOperations.total).toBe(1);
  expect(straddling.changesDuringSolutionOperations).toBe(1); // the column at 08:00
  const open = await run([history([{ ...op, msdyn_starttime: "2026-12-27T07:00:00Z" }])]);
  expect(open.solutionOperations.items[0].result).toBe("not finished");
  expect(open.changesDuringSolutionOperations).toBe(0);
  expect(open.notes.join()).toContain("1 imports or uninstalls have no end time");
});

it("reports a timeout as a partial scan, not as a quiet window", async () => {
  const get = async (set: string) => {
    if (set !== "msdyn_solutionhistories") throw new DataverseTimeoutError(1);
    return { value: [] };
  };
  const result = (await whatChanged({ get } as never, { hoursBack: 1, top: 100 }, NOW)) as Record<string, unknown>;
  expect(JSON.stringify(result["notes"])).toContain("view: not read, the scan ran out of time");
  expect(result["hint"]).toBeUndefined();
});

it("gives a hint when nothing changed and an error when nothing is readable", async () => {
  const quiet = fakeOrg([{ match: "", body: { value: [] } }]);
  expect(await whatChanged(quiet.client, { hoursBack: 1, top: 100 }, NOW)).toMatchObject({
    hint: expect.stringContaining("last 1 hours"),
  });
  const denied = await run([{ match: "", status: 403, body: { error: { message: "denied" } } }]);
  expect(denied).toMatchObject({ error: "No change could be read", hint: expect.stringContaining("denied") });
});
