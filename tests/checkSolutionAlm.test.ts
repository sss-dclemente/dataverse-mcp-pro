import { describe, expect, it } from "vitest";
import { checkSolutionAlm, checkSolutionAlmTool, findCycles } from "../src/tools/checkSolutionAlm.js";
import { fakeOrg, loadRoutes, type Route } from "./fakeOrg.js";

// Fixture: managed Base <-> Sales cycle, Reports depends on Base only; unmanaged
// Dev1 <-> Dev2 cycle through a column whose table Dev1 holds; Dev1_Patch repeats
// a Dev1 component; web resource f1 sits in Dev1 and Dev2.
const routes = loadRoutes("solutionAlm.routes.json");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function run(overrides: Route[] = [], budgetMs?: number): Promise<any> {
  const org = fakeOrg([...overrides, ...routes]);
  const result = await checkSolutionAlm(org.client, budgetMs);
  org.expectReadOnly();
  return Object.assign(result as object, { requests: org.requests });
}

it("takes no input", () => {
  expect(checkSolutionAlmTool.inputSchema.parse({})).toEqual({});
});

it("findCycles returns only mutually reachable nodes", () => {
  const edges = new Map([
    ["a", new Set(["b"])],
    ["b", new Set(["c"])],
    ["c", new Set(["a", "d"])],
    ["d", new Set(["e"])],
    ["f", new Set(["a"])],
  ]);
  expect(findCycles(edges)).toEqual([["a", "b", "c"]]);
  expect(findCycles(new Map())).toEqual([]);
});

describe("check", () => {
  it("finds cycles between managed solutions and between unmanaged ones", async () => {
    const { circularDependencies, requests } = await run();
    // Links inside one managed solution stay on the server; links inside Active are read.
    // Active is a request of its own, after the managed ones: its size must not displace them.
    const urls = requests.map((r: { url: string }) => r.url).filter((u: string) => u.includes("dependencies?"));
    expect(urls).toHaveLength(2);
    expect(urls[0]).toMatch(/\(dependentcomponentbasesolutionid eq (\S+) and requiredcomponentbasesolutionid ne \1\)/);
    expect(urls[0]).not.toContain("fd140aae");
    expect(urls[1]).toContain("$filter=dependentcomponentbasesolutionid eq fd140aae-4df4-11dd-bd17-0019b9312238");
    expect(circularDependencies.map((c: { solutions: string[] }) => c.solutions)).toEqual([
      ["Base", "Sales"],
      ["Dev1", "Dev2"],
    ]);
    expect(circularDependencies[0].links).toContainEqual(
      expect.objectContaining({ from: "Sales", dependsOn: "Base", count: 2 }),
    );
  });

  it("lists shared components with names, counting a patch as its parent", async () => {
    const result = await run();
    expect(result.sharedComponents).toEqual({
      total: 1,
      items: [
        {
          type: "web resource",
          id: "00000000-0000-0000-0000-0000000000f1",
          name: "new_/main.js",
          solutions: ["Dev1", "Dev2"],
        },
      ],
    });
    expect(result.componentsOnlyInDefaultSolution).toBe(1);
  });

  it("claims nothing about unmanaged solutions when their components were not all read", async () => {
    const all = (routes.find((r) => r.match === "solutioncomponents?")!.body as { value: object[] }).value;
    const value = Array.from({ length: 50_001 }, (_, i) => all[i % all.length]);
    const result = await run([{ match: "solutioncomponents?", body: { value } }]);
    expect(result.componentsOnlyInDefaultSolution).toBeNull();
    expect(result.circularDependencies.map((c: { solutions: string[] }) => c.solutions)).toEqual([["Base", "Sales"]]);
    expect(result.notes.join()).toContain("Dependencies of unmanaged solutions were not checked");
  });

  it("keeps managed cycles when the Active read fails", async () => {
    const result = await run([
      { match: "$filter=dependentcomponentbasesolutionid eq fd140aae", status: 500, body: { error: { message: "too slow" } } },
    ]);
    expect(result.circularDependencies.map((c: { solutions: string[] }) => c.solutions)).toEqual([["Base", "Sales"]]);
    expect(result.notes.join()).toMatch(/too slow.*Dependencies of unmanaged solutions were not checked/);
  });

  it("reports unmanaged solutions in production and leaves Microsoft and built-in ones out", async () => {
    const result = await run();
    expect(result.environmentType).toBe("production");
    expect(result.counts).toEqual({ managedSolutions: 4, unmanagedSolutions: 3, microsoftSolutions: 1 });
    expect(result.unmanagedSolutions.map((s: { uniqueName: string }) => s.uniqueName)).toEqual([
      "Dev1",
      "Dev1_Patch",
      "Dev2",
    ]);
    expect(result.unmanagedSolutions[1].patchOf).toBe("Dev1");
    expect(result.notes.join()).toContain("production environment with unmanaged solutions");
    expect(result.pendingUpgrades).toEqual(["Base_Upgrade"]);
  });

  it("names variables without a value and never reads values", async () => {
    const result = await run();
    expect(result.environmentVariablesWithoutValue).toEqual({ total: 1, items: ["new_ApiUrl"] });
    const url = result.requests.find((r: { url: string }) => r.url.includes("environmentvariabledefinitions")).url;
    expect(url).not.toMatch(/\$select=[^&]*value[,&]/);
  });

  it("keeps the other checks when one cannot be read", async () => {
    const result = await run([
      { match: "dependencies?", status: 403, body: { error: { message: "no read on Dependency" } } },
    ]);
    expect(result.circularDependencies).toBeNull();
    expect(result.sharedComponents.total).toBe(1);
    expect(result.notes.join()).toContain("Circular dependencies could not be checked");
  });

  it("says when dependencies were read in part", async () => {
    const page = routes.find((r) => r.match === "dependencies?")!.body as object;
    const org = "https://org.crm.dynamics.com/api/data/v9.2/";
    const result = await run([
      { match: "dependencies?$skiptoken", status: 500, body: {} },
      { match: "dependencies?", body: { ...page, "@odata.nextLink": `${org}dependencies?$skiptoken=2` } },
    ]);
    // A failed page is not partial data: the check is reported as not done.
    expect(result.circularDependencies).toBeNull();
    const late = await run([], 0);
    expect(late.notes.join()).toMatch(/in part|could not be checked/);
  });

  it("returns a privilege hint on 403", async () => {
    const result = await run([
      { match: "solutions?", status: 403, body: { error: { message: "missing prvReadSolution" } } },
    ]);
    expect(result).toMatchObject({ error: "missing prvReadSolution", hint: expect.stringContaining("Solution") });
  });
});
