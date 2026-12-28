import { expect, it } from "vitest";
import { impactOfChange, impactOfChangeTool, mentions } from "../src/tools/impactOfChange.js";
import { fakeOrg, type Route } from "./fakeOrg.js";

const id = (s: string) => `00000000-0000-0000-0000-${s.padStart(12, "0")}`;
const b64 = (s: string) => Buffer.from(s).toString("base64");
const dep = (o: string, t: number) => ({ dependentcomponentobjectid: id(o), dependentcomponenttype: t });
const list = (...value: object[]) => ({ value });

const flows = [
  { workflowid: id("f1"), name: "Uses it", clientdata: '{"item/new_code":"x"}' },
  { workflowid: id("f2"), name: "Similar", clientdata: '{"item/new_codes":"x"}' },
];
const scripts = [
  { webresourceid: id("e1"), name: "new_/form.js", content: b64('getAttribute("new_code")') },
  { webresourceid: id("e2"), name: "new_/other.js", content: b64("nothing") },
  { webresourceid: id("e3"), name: "msdyn_/x.js", content: b64("new_code") },
  { webresourceid: id("e4"), name: "cc_Contoso.Control/bundle.js", content: b64("new_code") },
];
const step = (n: string, attrs: string, table: string | null) => ({
  sdkmessageprocessingstepid: id(n),
  name: `Step ${n}`,
  filteringattributes: attrs,
  statecode: 0,
  sdkmessagefilterid: table === null ? null : { primaryobjecttypecode: table },
});
const routes: Route[] = [
  { match: "EntityDefinitions(LogicalName='account')", body: { MetadataId: id("c1"), LogicalName: "x" } },
  { match: "RetrieveDependentComponents(", body: list(dep("a1", 60), dep("a2", 26)) },
  { match: "RetrieveDependenciesForDelete(", body: list(dep("a1", 60)) },
  { match: "systemforms?", body: list({ formid: id("a1"), name: "Account main" }) },
  { match: "savedqueries?", body: list({ savedqueryid: id("a2"), name: "Active accounts" }) },
  {
    match: "sdkmessageprocessingsteps?",
    body: list(
      step("91", "name,new_code", "account"),
      step("92", "new_codes", "account"),
      step("93", "new_code", "contact"),
      step("94", "new_code", null),
    ),
  },
  { match: "workflows?", body: list(...flows) },
  // The second request must not ask for the Microsoft script.
  { match: "webresourceset?$select=webresourceid,name,content", body: list(...scripts.slice(0, 2)) },
  { match: "webresourceset?", body: list(...scripts) },
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function run(overrides: Route[] = [], input: object = { table: "account", column: "new_code" }): Promise<any> {
  const org = fakeOrg([...overrides, ...routes]);
  const result = await impactOfChange(org.client, impactOfChangeTool.inputSchema.parse(input));
  org.expectReadOnly();
  return Object.assign(result as object, { requests: org.requests });
}

it("accepts logical names only", () => {
  const { inputSchema } = impactOfChangeTool;
  expect(inputSchema.parse({ table: "account" })).toEqual({ table: "account" });
  expect(() => inputSchema.parse({})).toThrow();
  expect(() => inputSchema.parse({ table: "Account" })).toThrow();
  expect(() => inputSchema.parse({ table: "account", column: "x') or (1 eq 1" })).toThrow();
});

it("matches whole names only", () => {
  expect(mentions('"item/new_code"', "new_code")).toBe(true);
  expect(mentions("item/_new_code_value", "new_code")).toBe(true); // lookup
  expect(mentions("new_codes my_new_code", "new_code")).toBe(false);
});

it("lists tracked dependencies and marks the ones that block deletion", async () => {
  const result = await run();
  expect(result.trackedDependencies).toEqual({
    total: 2,
    blockDeletion: 1,
    byType: { view: 1, form: 1 },
    items: [
      { type: "form", id: id("a1"), name: "Account main", blocksDeletion: true },
      { type: "view", id: id("a2"), name: "Active accounts", blocksDeletion: false },
    ],
  });
});

it("says when the dependency list is cut, and keeps the blocking ones", async () => {
  const many = Array.from({ length: 201 }, (_, i) => dep(String(i), 26));
  const { trackedDependencies, notes } = await run([
    { match: "RetrieveDependentComponents(", body: list(...many, dep("a1", 60)) },
  ]);
  expect(trackedDependencies).toMatchObject({ total: 202, items: { length: 200, 0: { id: id("a1") } } });
  expect(notes.join()).toContain("lists 200 of 202");
});

it("finds the column in step filters, flows and scripts", async () => {
  const result = await run();
  expect(result.textMatches).toEqual({
    pluginSteps: [
      { id: id("91"), name: "Step 91", enabled: true },
      { id: id("94"), name: "Step 94", enabled: true, allTables: true },
    ],
    cloudFlows: [{ id: id("f1"), name: "Uses it" }],
    javascript: [{ id: id("e1"), name: "new_/form.js" }],
  });
  const contentRequests = result.requests.filter((r: { url: string }) => r.url.includes("name,content"));
  expect(contentRequests).toHaveLength(1);
  expect(contentRequests[0].url).not.toContain(id("e3"));
  expect(contentRequests[0].url).not.toContain(id("e4"));
});

it("skips the text search for a whole table", async () => {
  const result = await run([], { table: "account" });
  expect(result.textMatches).toBeNull();
  expect(result.notes.join()).toContain("what_runs_on_table");
  expect(result.requests.some((r: { url: string }) => r.url.includes("@type=1"))).toBe(true);
});

it("returns null for a section it could not read", async () => {
  const denied = { status: 403, body: { error: { message: "denied" } } };
  const result = await run([
    { match: "RetrieveDepend", ...denied },
    { match: "workflows?", ...denied },
  ]);
  expect(result.trackedDependencies).toBeNull();
  expect(result.textMatches.cloudFlows).toBeNull();
  expect(result.textMatches.javascript).toHaveLength(1);
  expect(result.notes.join()).toContain("Cloud flows could not be checked");
});

it("says when the column does not exist", async () => {
  const result = await run([{ match: "EntityDefinitions", status: 404, body: { error: { message: "nope" } } }]);
  expect(result).toMatchObject({ error: "account.new_code does not exist", hint: expect.stringContaining("logical") });
});
