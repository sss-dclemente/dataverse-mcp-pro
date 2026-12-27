import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { tools } from "../src/tools/index.js";

// The skill names tools and arguments in prose; a rename would only surface on a client run.
const skill = readFileSync(
  new URL("../skills/dataverse-health-check/SKILL.md", import.meta.url),
  "utf8",
);

test("every call in the health-check skill matches a registered tool and its schema", () => {
  const calls = [...skill.matchAll(/^\| \d+ \| `(\w+)` \| `(\{.*?\})` \|/gm)];
  expect(calls).toHaveLength(10);
  for (const [, name, args] of calls) {
    const tool = tools.find((t) => t.name === name);
    expect(tool, name).toBeDefined();
    const input = JSON.parse(args!) as Record<string, unknown>;
    expect(Object.keys(tool!.inputSchema.shape)).toEqual(
      expect.arrayContaining(Object.keys(input)),
    );
    expect(tool!.inputSchema.safeParse(input).success, name).toBe(true);
  }
});
