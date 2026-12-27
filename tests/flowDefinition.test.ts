import { expect, it } from "vitest";
import { detectFlowFailurePatterns } from "../src/tools/flowFailurePatterns.js";
import { childGroups } from "../src/tools/flowDefinition.js";

it("childGroups returns own actions, else, cases and the Switch default", () => {
  const branch = (name: string) => ({ actions: { [name]: {} } });
  const groups = childGroups({
    ...branch("own"),
    else: branch("else"),
    cases: { A: branch("caseA"), B: branch("caseB") },
    default: branch("default"),
  });
  expect(groups.flatMap((g) => Object.keys(g))).toEqual([
    "own",
    "else",
    "caseA",
    "caseB",
    "default",
  ]);
  expect(childGroups({ type: "Compose", cases: null, default: "x" })).toEqual([]);
});

it("status codes match as whole numbers, not inside identifiers", () => {
  const detect = (text: string) => detectFlowFailurePatterns({ text });
  expect(detect("run 1a40134b-5042-4293-8403-0a4290504401 ended")).toEqual([]);
  expect(detect("HTTP 403 returned")).toHaveLength(1);
});
