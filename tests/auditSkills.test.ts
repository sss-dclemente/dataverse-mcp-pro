import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { tools } from "../src/tools/index.js";

// The skills name tools and arguments in prose; a rename would only surface on a client run.
const read = (name: string) =>
  readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), "utf8");
const skills = {
  "dataverse-cost-usage-audit": read("dataverse-cost-usage-audit"),
  "dataverse-ai-agent-readiness-audit": read("dataverse-ai-agent-readiness-audit"),
};

// Not registered on main yet. Remove each name when its tool lands.
const PENDING = new Set(["find_unused_d365_apps", "audit_roles_and_sharing", "check_user_access"]);

test.each(Object.entries(skills))("every call in %s matches a registered tool", (_, skill) => {
  const calls = [...skill.matchAll(/^\| \d+ \| `(\w+)` \| `(\{.*?\})` \|/gm)];
  expect(calls).toHaveLength(6);
  for (const [, name, args] of calls) {
    const tool = tools.find((t) => t.name === name);
    if (!tool && PENDING.has(name!)) continue;
    expect(tool, name).toBeDefined();
    const input = JSON.parse(args!) as Record<string, unknown>;
    expect(Object.keys(tool!.inputSchema.shape)).toEqual(
      expect.arrayContaining(Object.keys(input)),
    );
    expect(tool!.inputSchema.safeParse(input).success, name).toBe(true);
  }
});

test("both audit skills carry the same report core", () => {
  const [a, b] = Object.values(skills).map((s) => s.split("# --- shared core")[1]);
  expect(a).toBeTruthy();
  expect(a).toBe(b);
});
