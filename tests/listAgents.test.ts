import { afterEach, describe, expect, it, vi } from "vitest";
import { listAgents, listAgentsTool } from "../src/tools/listAgents.js";
import { fakeOrg, loadRoutes, type Route } from "./fakeOrg.js";

// Open: published, no sign-in, all kinds of capability. Internal: multitenant,
// disabled owner. Draft: no sign-in but never published, no components.
const routes = loadRoutes("listAgents.routes.json");
const DENIED = { status: 403, body: { error: { message: "missing prvReadbot" } } };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function run(overrides: Route[] = [], input: object = {}): Promise<any> {
  const org = fakeOrg([...overrides, ...routes]);
  const result = await listAgents(org.client, listAgentsTool.inputSchema.parse(input));
  org.expectReadOnly();
  return result;
}

afterEach(() => vi.useRealTimers());

describe("input", () => {
  it("applies the default and bounds", () => {
    const { inputSchema } = listAgentsTool;
    expect(inputSchema.parse({})).toEqual({ maxAgents: 200 });
    expect(inputSchema.safeParse({ maxAgents: 0 }).success).toBe(false);
    expect(inputSchema.safeParse({ maxAgents: 501 }).success).toBe(false);
  });
});

describe("inventory", () => {
  it("reads tools, connection identity, HTTP, knowledge, files and triggers", async () => {
    const { agents } = await run();
    expect(agents[0]).toMatchObject({
      name: "Open",
      owner: { name: "Ana" },
      authentication: "none",
      access: "any",
      orchestration: "generative",
      usesModelKnowledge: false,
    });
    expect(agents[0].capabilities).toEqual({
      components: 7,
      tools: [
        {
          name: "Send mail",
          action: "InvokeConnectorTaskAction",
          operationId: "SendEmailV2",
          connector: "shared_office365",
          connectionReference: "ref_mail",
          runsAs: "maker",
        },
        {
          name: "MCP",
          action: "InvokeExternalAgentTaskAction",
          operationId: "InvokeMCP",
          connector: null,
          connectionReference: "ref_mcp",
          runsAs: "user",
        },
        {
          name: "Search",
          action: "InvokeFlowAction",
          operationId: null,
          connector: null,
          connectionReference: null,
          runsAs: null,
        },
      ],
      toolCount: 3,
      makerConnectionTools: 1,
      httpRequests: 2,
      httpHosts: ["api.contoso.com", "(set at run time)"],
      knowledge: [
        {
          name: "Handbook",
          kind: "SharePointSearchSource",
          site: "https://contoso.sharepoint.com/sites/HR",
        },
      ],
      knowledgeCount: 1,
      files: 1,
      triggers: [{ name: "On new mail", type: "Office 365 Outlook" }],
      triggerCount: 1,
      unreadableComponents: 1,
    });
  });

  it("never returns query strings from definitions", async () => {
    expect(JSON.stringify(routes)).toContain("SECRET");
    expect(JSON.stringify(await run())).not.toContain("SECRET");
  });

  it("flags exposure, and lowers it for agents never published", async () => {
    const { agents, summary } = await run();
    const flags = (i: number) =>
      agents[i].flags.map((f: { severity: string; flag: string }) => `${f.severity} ${f.flag}`);
    expect(flags(0)).toEqual([
      "high no-authentication",
      "high maker-connection",
      "medium http-request",
      "low autonomous",
    ]);
    expect(flags(1)).toEqual(["medium multitenant", "medium owner-disabled"]);
    expect(flags(2)).toEqual(["low no-authentication"]);
    expect(agents[2]).toMatchObject({ access: "unknown", orchestration: null });
    expect(summary).toEqual({
      published: 2,
      noAuthentication: 2,
      makerConnection: 1,
      httpRequest: 1,
      autonomous: 1,
      ownerDisabled: 1,
      notAssessed: 0,
    });
  });

  it("does not call an agent owned by the SYSTEM account orphaned", async () => {
    const fixture = routes.find((r) => r.match === "systemusers?")!.body as { value: object[] };
    const { agents, summary } = await run([
      { match: "systemusers?", body: { value: fixture.value.map((u) => ({ ...u, fullname: "SYSTEM", isdisabled: true })) } },
    ]);
    expect(summary.ownerDisabled).toBe(0);
    expect(agents[1].owner).toEqual({ id: expect.any(String), name: "SYSTEM" });
  });

  it("sets truncated past maxAgents", async () => {
    const result = await run([], { maxAgents: 2 });
    expect(result).toMatchObject({ count: 2, truncated: true });
  });
});

describe("partial reads and failures", () => {
  it("reports capabilities null, not empty, when components cannot be read", async () => {
    const { agents, summary, notes } = await run([{ match: "botcomponents?", ...DENIED }]);
    expect(agents.map((a: { capabilities: unknown }) => a.capabilities)).toEqual([null, null, null]);
    expect(summary.notAssessed).toBe(3);
    expect(agents[0].flags.map((f: { flag: string }) => f.flag)).toEqual(["no-authentication"]);
    expect(notes.join(" ")).toContain("were not assessed");
  });

  it("keeps the inventory when owners and connection references are denied", async () => {
    const { agents, notes } = await run([
      { match: "systemusers?", ...DENIED },
      { match: "connectionreferences?", ...DENIED },
    ]);
    expect(agents[0].owner.name).toBeNull();
    expect(agents[0].capabilities.tools[0].connector).toBeNull();
    expect(notes.filter((n: string) => n.includes("could not be read"))).toHaveLength(2);
  });

  it("returns a hint about visibility when no agent is readable", async () => {
    const result = await run([{ match: "bots?", body: { value: [] } }]);
    expect(result).toMatchObject({ count: 0, agents: [] });
    expect(result.hint).toContain("connecting user can read");
  });

  it("maps 403 and 404 on the agent table to envelopes", async () => {
    expect((await run([{ match: "bots?", ...DENIED }])).hint).toContain("System Customizer");
    const missing = { status: 404, body: { error: { message: "Resource not found: bots" } } };
    expect((await run([{ match: "bots?", ...missing }])).hint).toContain("not installed");
  });
});
