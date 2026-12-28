import {
  DataverseTimeoutError,
  type DataverseClient,
  type QueryOptions,
} from "./client.js";

export type Row = Record<string, unknown>;

export interface RowsResult {
  rows: Row[];
  /** True when the row cap or the deadline stopped the read: rows are partial. */
  truncated: boolean;
}

interface Page {
  value?: Row[];
  "@odata.nextLink"?: string;
}

// `field eq <guid>` is ~52 characters, so a chunk keeps $filter near 2 kB.
const ID_CHUNK_SIZE = 40;

/**
 * Read a collection across @odata.nextLink pages, up to maxRows and never
 * starting a page after `deadline` (epoch ms). Do not pass `top`: Dataverse
 * returns no nextLink with $top.
 */
export async function getRows(
  client: Pick<DataverseClient, "get">,
  entitySet: string,
  options: Omit<QueryOptions, "top">,
  maxRows: number,
  deadline = Number.POSITIVE_INFINITY,
): Promise<RowsResult> {
  const rows: Row[] = [];
  const pageOptions = (): QueryOptions =>
    deadline === Number.POSITIVE_INFINITY
      ? {}
      : { timeoutMs: Math.max(1, deadline - Date.now()) };

  let page = await client.get<Page>(entitySet, { ...options, ...pageOptions() });
  for (;;) {
    rows.push(...(page.value ?? []));
    const next = page["@odata.nextLink"];
    if (rows.length > maxRows) return { rows: rows.slice(0, maxRows), truncated: true };
    if (typeof next !== "string" || next === "") return { rows, truncated: false };
    if (rows.length === maxRows || Date.now() >= deadline) return { rows, truncated: true };
    try {
      page = await client.get<Page>(next, pageOptions());
    } catch (err) {
      // The pages already read are worth more than an error.
      if (err instanceof DataverseTimeoutError) return { rows, truncated: true };
      throw err;
    }
  }
}

/**
 * getRows for a list of GUIDs, split into `field eq id or ...` filters. A `filter`
 * applies on top. Out of time, it returns the rows it has with truncated: true.
 */
export async function getRowsByIds(
  client: Pick<DataverseClient, "get">,
  entitySet: string,
  /** Column to match, or the whole condition for one id. */
  field: string | ((id: string) => string),
  ids: Iterable<string>,
  options: Omit<QueryOptions, "top">,
  maxRows: number,
  deadline?: number,
): Promise<RowsResult> {
  const unique = [...new Set(ids)];
  const rows: Row[] = [];
  let truncated = false;
  for (let i = 0; i < unique.length; i += ID_CHUNK_SIZE) {
    if (rows.length >= maxRows || (deadline !== undefined && Date.now() >= deadline)) {
      return { rows, truncated: true };
    }
    const byId = unique
      .slice(i, i + ID_CHUNK_SIZE)
      .map((id) => (typeof field === "string" ? `${field} eq ${id}` : field(id)))
      .join(" or ");
    const filter = options.filter === undefined ? byId : `(${byId}) and ${options.filter}`;
    try {
      const chunk = await getRows(client, entitySet, { ...options, filter }, maxRows - rows.length, deadline);
      rows.push(...chunk.rows);
      truncated ||= chunk.truncated;
    } catch (err) {
      if (err instanceof DataverseTimeoutError) return { rows, truncated: true };
      throw err;
    }
  }
  return { rows, truncated };
}

/** Non-empty string, or null. */
export function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** GUIDs compare case-insensitively; every map key goes through here. */
export function guidKey(value: unknown): string {
  return String(value ?? "").toLowerCase();
}

/** Name with a known Microsoft publisher prefix (msdyn_, msdynmkt_, mspp_...). Not every one is listed. */
export function hasMicrosoftPrefix(name: string): boolean {
  return /^(msdyn|msevtmgt|msfp|msft|msgdpr|mspcat|mspp|mserp|mscrm|adx)[a-z0-9]*_/i.test(name);
}

/** Rows of an expanded collection-valued navigation property. */
export function expanded(row: Row | undefined, property: string): Row[] {
  const value = row?.[property];
  return Array.isArray(value) ? (value as Row[]) : [];
}

/** fullname of Dataverse's own account. */
export const SYSTEM_USER = "SYSTEM";

/**
 * Disabled user, except SYSTEM: Dataverse's own account is always disabled and
 * owns what the platform and solution imports create, so it is not a finding.
 */
export function isDisabledUser(user: { fullname?: unknown; isdisabled?: unknown } | undefined): boolean {
  return user?.isdisabled === true && user.fullname !== SYSTEM_USER;
}
