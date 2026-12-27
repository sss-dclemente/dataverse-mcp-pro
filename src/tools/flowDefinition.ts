/** Shared readers for a cloud-flow definition (workflow.clientdata). */

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Child action maps of a container: own actions, If else, Switch cases and default. */
export function childGroups(node: JsonRecord): JsonRecord[] {
  return [
    node,
    node["else"],
    ...Object.values(asRecord(node["cases"]) ?? {}),
    node["default"],
  ]
    .map((branch) => asRecord(asRecord(branch)?.["actions"]))
    .filter((actions): actions is JsonRecord => actions !== null);
}

/** workflow.statecode: 0 = Draft, 1 = Activated, 2 = Suspended. */
export function flowStateLabel(statecode: number | null | undefined): string {
  switch (statecode) {
    case 0:
      return "draft";
    case 1:
      return "activated";
    case 2:
      return "suspended";
    default:
      return String(statecode ?? "unknown");
  }
}
