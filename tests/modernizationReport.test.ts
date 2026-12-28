import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findDeprecatedControls,
  modernizationReport,
  modernizationReportTool,
} from "../src/tools/modernizationReport.js";
import { DataverseHttpError, DataverseTimeoutError, type DataverseClient } from "../src/dataverse/client.js";

const DOCS_URL =
  "https://learn.microsoft.com/power-automate/replace-workflows-with-flows";

function loadFixture<T = unknown>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"),
  ) as T;
}

interface RawProcess {
  workflowid: string;
  name?: string;
  statecode: number;
  mode?: number;
  primaryentity?: string;
  modifiedon?: string;
}

interface ProcessItem {
  id: string;
  name: string;
  primaryEntity: string | null;
  mode?: string;
  lastModified: string | null;
}

interface Finding {
  severity: string;
  flag: string;
  issue: string;
  recommendation: string;
  evidence: Record<string, number>;
}

interface Report {
  categories: {
    classicWorkflows: {
      total: number;
      active: number;
      syncActive: number;
      asyncActive: number;
      items: ProcessItem[];
    };
    dialogs: { total: number; active: number; items: ProcessItem[] };
    businessRules: { total: number; active: number; items: ProcessItem[] };
    businessProcessFlows: { total: number; active: number };
  };
  findings: Finding[];
  sectionNotes?: string[];
  truncationNotes?: string[];
  hint?: string;
}

interface Envelope {
  error: string;
  hint?: string;
  docsUrl?: string;
}

function makeFakeClient() {
  const get = vi.fn().mockResolvedValue({ value: [] });
  return { client: { get } as unknown as Pick<DataverseClient, "get">, get };
}

type QueryArg = { select?: string[]; filter?: string; top?: number };

function callArgs(
  mock: ReturnType<typeof vi.fn>,
  index: number,
): [string, QueryArg] {
  const call = mock.mock.calls[index];
  if (call === undefined) throw new Error(`no call at index ${index}`);
  return call as unknown as [string, QueryArg];
}

function makeClassicDrafts(count: number): RawProcess[] {
  return Array.from({ length: count }, (_, i) => ({
    workflowid: `aaaa0000-0000-0000-0000-1000000000${String(i).padStart(2, "0")}`,
    name: `Draft workflow ${i + 1}`,
    statecode: 0,
    mode: 0,
    primaryentity: "account",
    modifiedon: "2023-01-01T00:00:00Z",
  }));
}

const EMPTY = { value: [] };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("modernization_report input schema", () => {
  it("applies the default and enforces bounds and integrality", () => {
    const schema = modernizationReportTool.inputSchema;
    expect(schema.parse({})).toEqual({ top: 25 });
    expect(schema.parse({ top: 5 })).toEqual({ top: 5 });
    expect(schema.parse({ top: 100 })).toEqual({ top: 100 });
    expect(() => schema.parse({ top: 4 })).toThrow();
    expect(() => schema.parse({ top: 101 })).toThrow();
    expect(() => schema.parse({ top: 10.5 })).toThrow();
  });
});

describe("deprecated controls", () => {
  const xml = (...names: string[]) =>
    `<form><controlDescriptions>${names.map((n) => `<customControl formFactor="2" name="${n}"/>`).join("")}</controlDescriptions></form>`;

  it("matches technical names once each and ignores current controls", () => {
    expect(
      findDeprecatedControls(
        xml(
          "MscrmControls.FlipSwitch.FlipSwitchControl",
          "MscrmControls.FlipSwitch.FlipSwitchControl",
          "MscrmControls.FieldControls.ToggleControl",
          "MscrmControls.FieldControls.FloatingPointNumberInput",
          "Microsoft.PowerApps.PowerAppsOneGrid",
          "new_Contoso.StarRating",
        ),
      ),
    ).toEqual([
      {
        control: "Flip Switch",
        controlName: "MscrmControls.FlipSwitch.FlipSwitchControl",
        deprecatedSince: "2021-04",
      },
    ]);
  });

  it("lists unmanaged forms and table grids first and raises a finding", async () => {
    const { client, get } = makeFakeClient();
    get.mockImplementation(async (set: string) => {
      if (set === "systemforms") {
        return {
          value: [
            { name: "Lead", objecttypecode: "lead", type: 2, ismanaged: true, formxml: xml("MscrmControls.Knob.ArcKnobControl") },
            { name: "Order", objecttypecode: "new_order", type: 7, ismanaged: false, formxml: xml("MscrmControls.Rating.StarRatingControl") },
            // The server filter matched text outside a control name.
            { name: "Noise", objecttypecode: "account", type: 2, ismanaged: false, formxml: "<form>Multimedia</form>" },
          ],
        };
      }
      if (set === "customcontroldefaultconfigs") {
        return {
          value: [{ primaryentitytypecode: "contact", ismanaged: false, controldescriptionxml: xml("MscrmControls.Grid.GridControl") }],
        };
      }
      return { value: [] };
    });
    const result = (await modernizationReport(client, { top: 25 })) as Report & {
      deprecatedControls: { total: number; unmanaged: number; items: Array<Record<string, unknown>> };
    };
    expect(result.deprecatedControls).toMatchObject({ total: 3, unmanaged: 2 });
    expect(result.deprecatedControls.items.map((i) => [i["where"], i["table"], i["managed"]])).toEqual([
      ["table default grid", "contact", false],
      ["quick create", "new_order", false],
      ["main form", "lead", true],
    ]);
    expect(result.findings).toMatchObject([
      { flag: "deprecated-controls", severity: "medium", evidence: { total: 3, unmanaged: 2 } },
    ]);
    expect(result.hint).toBeUndefined();
  });

  it("searches forms in batches of ids and keeps what it read when time runs out", async () => {
    const { client, get } = makeFakeClient();
    let batches = 0;
    get.mockImplementation(async (set: string, options: { filter?: string }) => {
      if (set !== "systemforms") return { value: [] };
      if (!options.filter!.includes("contains(")) {
        return { value: Array.from({ length: 41 }, (_, i) => ({ formid: `f${i}` })) };
      }
      if (++batches === 2) throw new DataverseTimeoutError(1);
      expect(options.filter).toMatch(/^\(formid eq f0 or .*\) and \(contains\(formxml/);
      return { value: [{ name: "Lead", objecttypecode: "lead", type: 2, formxml: xml("MscrmControls.Knob.ArcKnobControl") }] };
    });
    const result = (await modernizationReport(client, { top: 25 })) as unknown as Record<string, unknown>;
    expect(batches).toBe(2);
    expect(result["deprecatedControls"]).toMatchObject({ total: 1 });
    expect(JSON.stringify(result["truncationNotes"])).toContain("before every form was read");
  });

  it.each([
    ["keeps the table grids", [{ primaryentitytypecode: "lead", controldescriptionxml: xml("MscrmControls.Knob.ArcKnobControl") }], 1],
    ["does not call the org modern", [], 0],
  ])("%s when the form ids time out", async (_name, tables, total) => {
    const { client, get } = makeFakeClient();
    get.mockImplementation(async (set: string) => {
      if (set === "systemforms") throw new DataverseTimeoutError(1);
      return { value: set === "customcontroldefaultconfigs" ? tables : [] };
    });
    const result = (await modernizationReport(client, { top: 25 })) as unknown as Record<string, unknown>;
    expect(result["deprecatedControls"]).toMatchObject({ total });
    expect(JSON.stringify(result["truncationNotes"])).toContain("before every form was read");
    expect(result["hint"]).toBeUndefined();
  });

  it("keeps the report when forms cannot be read", async () => {
    const { client, get } = makeFakeClient();
    get.mockImplementation(async (set: string) => {
      if (set === "systemforms") throw new Error("no contains on formxml");
      return { value: [] };
    });
    expect(await modernizationReport(client, { top: 25 })).toMatchObject({
      deprecatedControls: null,
      sectionNotes: ["deprecatedControls: query failed — no contains on formxml"],
    });
  });
});

describe("modernizationReport happy path", () => {
  it("queries the four categories, counts, labels modes and orders findings", async () => {
    const { client, get } = makeFakeClient();
    const classicFixture = loadFixture<{ value: RawProcess[] }>(
      "modernization.classic.json",
    );
    get
      .mockResolvedValueOnce({
        value: [...classicFixture.value, ...makeClassicDrafts(11)],
      })
      .mockResolvedValueOnce(loadFixture("modernization.dialogs.json"))
      .mockResolvedValueOnce(loadFixture("modernization.businessRules.json"))
      .mockResolvedValueOnce(loadFixture("modernization.bpfs.json"));

    const result = (await modernizationReport(client, { top: 25 })) as Report;

    // One workflows query per category with the documented filters.
    expect(get).toHaveBeenCalledTimes(6);
    const [classicPath, classicQuery] = callArgs(get, 0);
    expect(classicPath).toBe("workflows");
    expect(classicQuery.filter).toBe("category eq 0 and type eq 1");
    expect(classicQuery.select).toEqual([
      "workflowid",
      "name",
      "statecode",
      "mode",
      "primaryentity",
      "modifiedon",
    ]);
    expect(classicQuery.top).toBe(500);

    const [dialogsPath, dialogsQuery] = callArgs(get, 1);
    expect(dialogsPath).toBe("workflows");
    expect(dialogsQuery.filter).toBe("category eq 1 and type eq 1");
    expect(dialogsQuery.select).toEqual([
      "workflowid",
      "name",
      "statecode",
      "primaryentity",
      "modifiedon",
    ]);
    expect(dialogsQuery.top).toBe(500);

    const [rulesPath, rulesQuery] = callArgs(get, 2);
    expect(rulesPath).toBe("workflows");
    expect(rulesQuery.filter).toBe("category eq 2 and type eq 1");

    const [bpfPath, bpfQuery] = callArgs(get, 3);
    expect(bpfPath).toBe("workflows");
    expect(bpfQuery.filter).toBe("category eq 4 and type eq 1");

    // Counts per category.
    const { classicWorkflows, dialogs, businessRules, businessProcessFlows } =
      result.categories;
    expect(classicWorkflows.total).toBe(14);
    expect(classicWorkflows.active).toBe(3);
    expect(classicWorkflows.syncActive).toBe(1);
    expect(classicWorkflows.asyncActive).toBe(2);
    expect(dialogs.total).toBe(2);
    expect(dialogs.active).toBe(1);
    expect(businessRules.total).toBe(30);
    expect(businessRules.active).toBe(30);
    expect(businessProcessFlows.total).toBe(2);
    expect(businessProcessFlows.active).toBe(2);

    // Classic items: active only, sorted by modifiedon desc, mode labeled.
    expect(classicWorkflows.items.map((i) => i.name)).toEqual([
      "Sync account owner (real-time)",
      "Escalate overdue cases",
      "Send welcome email",
    ]);
    expect(classicWorkflows.items.map((i) => i.mode)).toEqual([
      "real-time (sync)",
      "background (async)",
      "background (async)",
    ]);
    expect(classicWorkflows.items[0]).toEqual({
      id: "aaaa0000-0000-0000-0000-000000000002",
      name: "Sync account owner (real-time)",
      primaryEntity: "account",
      mode: "real-time (sync)",
      lastModified: "2026-06-01T12:00:00Z",
    });

    // Dialog items exclude the draft and carry no mode field.
    expect(dialogs.items).toHaveLength(1);
    const dialogItem = dialogs.items[0] as ProcessItem;
    expect(dialogItem.name).toBe("Case triage dialog");
    expect("mode" in dialogItem).toBe(false);

    // 30 active business rules are capped at top (25), newest first.
    expect(businessRules.items).toHaveLength(25);
    expect((businessRules.items[0] as ProcessItem).name).toBe("Business rule 30");
    expect((businessRules.items[24] as ProcessItem).name).toBe("Business rule 06");

    // Findings ordered high → low with the expected flags and evidence.
    expect(result.findings.map((f) => f.flag)).toEqual([
      "active-dialogs",
      "active-classic-workflows",
      "classic-workflow-drafts",
      "business-rules-inventory",
    ]);
    expect(result.findings.map((f) => f.severity)).toEqual([
      "high",
      "medium",
      "low",
      "low",
    ]);
    const [high, medium, drafts, rules] = result.findings as [
      Finding,
      Finding,
      Finding,
      Finding,
    ];
    expect(high.issue).toContain("removed");
    expect(high.evidence).toEqual({ activeDialogs: 1 });
    expect(medium.evidence).toEqual({
      activeClassicWorkflows: 3,
      syncActive: 1,
      asyncActive: 2,
    });
    expect(medium.recommendation).toContain("cloud flows");
    expect(drafts.evidence).toEqual({ draftClassicWorkflows: 11 });
    expect(rules.evidence).toEqual({ activeBusinessRules: 30 });

    expect(result.sectionNotes).toBeUndefined();
    expect(result.truncationNotes).toBeUndefined();
    expect(result.hint).toBeUndefined();
  });

  it("returns the modern hint when every category is empty", async () => {
    const { client, get } = makeFakeClient();
    get
      .mockResolvedValueOnce(loadFixture("modernization.empty.json"))
      .mockResolvedValueOnce(loadFixture("modernization.empty.json"))
      .mockResolvedValueOnce(loadFixture("modernization.empty.json"))
      .mockResolvedValueOnce(loadFixture("modernization.empty.json"));

    const result = (await modernizationReport(client, { top: 25 })) as Report;

    expect(get).toHaveBeenCalledTimes(6);
    expect(result.categories.classicWorkflows).toEqual({
      total: 0,
      active: 0,
      syncActive: 0,
      asyncActive: 0,
      items: [],
    });
    expect(result.categories.dialogs).toEqual({ total: 0, active: 0, items: [] });
    expect(result.categories.businessRules).toEqual({
      total: 0,
      active: 0,
      items: [],
    });
    expect(result.categories.businessProcessFlows).toEqual({ total: 0, active: 0 });
    expect(result.findings).toEqual([]);
    expect(result.hint).toBe(
      "No legacy automation or deprecated controls found — this environment is already modern.",
    );
  });

  it("adds a truncation note when a category hits the 500-row cap", async () => {
    const { client, get } = makeFakeClient();
    const rows: RawProcess[] = Array.from({ length: 500 }, (_, i) => ({
      workflowid: `aaaa0000-0000-0000-0000-2${String(i).padStart(11, "0")}`,
      name: `Workflow ${i}`,
      statecode: 0,
      mode: 0,
      primaryentity: "account",
      modifiedon: "2024-01-01T00:00:00Z",
    }));
    get
      .mockResolvedValueOnce({ value: rows })
      .mockResolvedValueOnce(EMPTY)
      .mockResolvedValueOnce(EMPTY)
      .mockResolvedValueOnce(EMPTY);

    const result = (await modernizationReport(client, { top: 25 })) as Report;

    expect(result.categories.classicWorkflows.total).toBe(500);
    expect(result.categories.classicWorkflows.active).toBe(0);
    expect(result.truncationNotes).toEqual([
      "classicWorkflows: only the first 500 rows were scanned; totals may undercount.",
    ]);
    // 500 drafts trip the cleanup finding; nothing is active.
    expect(result.findings.map((f) => f.flag)).toEqual(["classic-workflow-drafts"]);
    expect(result.hint).toBeUndefined();
  });
});

describe("modernizationReport failure isolation", () => {
  it("degrades a failed dialogs query to a sectionNote and keeps other categories", async () => {
    const { client, get } = makeFakeClient();
    get
      .mockResolvedValueOnce(loadFixture("modernization.classic.json"))
      .mockRejectedValueOnce(new Error("dialogs exploded"))
      .mockResolvedValueOnce(loadFixture("modernization.businessRules.json"))
      .mockResolvedValueOnce(loadFixture("modernization.bpfs.json"));

    const result = (await modernizationReport(client, { top: 25 })) as Report;

    expect(get).toHaveBeenCalledTimes(6);
    expect(result.sectionNotes).toEqual([
      "dialogs: query failed — dialogs exploded",
    ]);
    expect(result.categories.dialogs).toEqual({ total: 0, active: 0, items: [] });
    expect(result.categories.classicWorkflows.active).toBe(3);
    expect(result.categories.businessRules.active).toBe(30);
    expect(result.categories.businessProcessFlows.total).toBe(2);
    // Findings from the surviving categories are still produced; no dialog finding.
    expect(result.findings.map((f) => f.flag)).toEqual([
      "active-classic-workflows",
      "business-rules-inventory",
    ]);
    expect(result.hint).toBeUndefined();
  });

  it("maps a 403 on the first query to an envelope with a privilege hint", async () => {
    const fixture = loadFixture<{ status: number; message: string }>(
      "modernization.error403.json",
    );
    const { client, get } = makeFakeClient();
    get.mockRejectedValueOnce(new DataverseHttpError(fixture.status, fixture.message));

    const result = (await modernizationReport(client, { top: 25 })) as Envelope;

    expect(get).toHaveBeenCalledTimes(1);
    expect(result.error).toBe(fixture.message);
    expect(result.hint).toContain("read privilege on the Process (workflow) table");
    expect(result.docsUrl).toBe(DOCS_URL);
  });

  it("wraps an unexpected error on the first query in a generic envelope", async () => {
    const { client, get } = makeFakeClient();
    get.mockRejectedValueOnce(new Error("socket hang up"));

    const result = (await modernizationReport(client, { top: 25 })) as Envelope;

    expect(result.error).toBe("socket hang up");
    expect(result.docsUrl).toBeUndefined();
  });
});
