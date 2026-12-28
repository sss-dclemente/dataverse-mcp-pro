import { expect, it } from "vitest";
import { hasMicrosoftPrefix } from "../src/dataverse/paging.js";
import { environmentComplexity, environmentComplexityTool } from "../src/tools/environmentComplexity.js";
import { fakeOrg, loadRoutes, type Route } from "./fakeOrg.js";

const routes = loadRoutes("complexity.routes.json");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function run(overrides: Route[] = [], input: object = {}): Promise<any> {
  const org = fakeOrg([...overrides, ...routes]);
  const result = await environmentComplexity(org.client, environmentComplexityTool.inputSchema.parse(input));
  org.expectReadOnly();
  return result;
}

it("applies the default and bounds", () => {
  const { inputSchema } = environmentComplexityTool;
  expect(inputSchema.parse({})).toEqual({ top: 5 });
  expect(() => inputSchema.parse({ top: 0 })).toThrow();
  expect(() => inputSchema.parse({ top: 26 })).toThrow();
});

it("counts customizations and leaves Microsoft and shadow columns out", async () => {
  const result = await run();
  expect(result.schema).toEqual({ customTables: 1, customColumns: 5, calculatedColumns: 1, rollupColumns: 1 });
  expect(result.automation).toMatchObject({
    pluginAssemblies: 1,
    pluginSteps: 3,
    businessRules: 1,
    classicWorkflows: 1,
    cloudFlows: 2,
    dialogs: 0,
  });
  expect(result.apps).toEqual({ modelDrivenApps: 1, canvasApps: 1, javascriptWebResources: 1, mainForms: 3 });
});

it("lists the leaders of each metric, with no score", async () => {
  const { hotspots } = await run([], { top: 1 });
  expect(hotspots).toEqual([
    {
      table: "account",
      topFor: ["rollupColumns", "mainForms", "pluginSteps", "businessRules"],
      customColumns: 2,
      rollupColumns: 1,
      mainForms: 2,
      pluginSteps: 2,
      businessRules: 1,
      classicWorkflows: 0,
    },
    expect.objectContaining({ table: "new_order", topFor: ["customColumns", "classicWorkflows"] }),
  ]);
});

it("returns null, not zero, for what it could not read", async () => {
  const result = await run([{ match: "workflows?", status: 403, body: { error: { message: "no read" } } }]);
  expect(result.automation.cloudFlows).toBeNull();
  expect(result.automation.pluginSteps).toBe(3);
  expect(result.notes.join()).toMatch(/Processes and flows could not be read: .*no read/);
  expect(result.hotspots[0]).not.toHaveProperty("businessRules");
});

it("warns above 100 rollup columns", async () => {
  const Attributes = Array.from({ length: 101 }, (_, i) => ({ LogicalName: `new_${i}`, SourceType: 2 }));
  const result = await run([
    { match: "EntityDefinitions?", body: { value: [{ LogicalName: "account", Attributes }] } },
  ]);
  expect(result.notes.join()).toContain("101 rollup columns");
  expect(result.docsUrl).toContain("rollup");
});

it("returns an error when nothing can be read", async () => {
  const result = await run([{ match: "", status: 403, body: { error: { message: "denied" } } }]);
  expect(result).toMatchObject({ error: expect.any(String), hint: expect.stringContaining("denied") });
});

it("knows Microsoft prefixes beyond msdyn", () => {
  expect(["msfp_survey", "msevtmgt_event", "msdynmkt_x"].every(hasMicrosoftPrefix)).toBe(true);
  expect(["new_order", "msc_order", "account"].some(hasMicrosoftPrefix)).toBe(false);
});
