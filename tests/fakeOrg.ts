import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { createDataverseClient } from "../src/dataverse/client.js";

export interface Route {
  /** Substring of the decoded path + query, after /api/data/v9.2/. */
  match: string;
  status?: number;
  body: unknown;
}

const ORG = "https://org.crm.dynamics.com";

export function loadRoutes(name: string): Route[] {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"),
  ) as Route[];
}

/**
 * The real client over a fake fetch, so tests see the HTTP requests a tool
 * sends and not just calls to `get`. First matching route wins: put overrides
 * first. An unmatched request is a 500, so nothing passes by accident.
 */
export function fakeOrg(routes: Route[]) {
  const requests: Array<{ method: string; url: string }> = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = decodeURIComponent(String(input).replace(/\+/g, " "));
    requests.push({ method: init?.method ?? "GET", url });
    const path = url.replace(`${ORG}/api/data/v9.2/`, "");
    const route = routes.find((r) => path.includes(r.match));
    return new Response(
      JSON.stringify(route?.body ?? { error: { message: `no fixture for ${path}` } }),
      { status: route === undefined ? 500 : (route.status ?? 200) },
    );
  }) as typeof fetch;
  return {
    client: createDataverseClient({ url: ORG }, fetchImpl, async () => "test-token"),
    requests,
    /** Read-only guarantee: only GET, and only to the org. */
    expectReadOnly() {
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.filter((r) => r.method !== "GET")).toEqual([]);
      expect(requests.filter((r) => !r.url.startsWith(`${ORG}/api/data/v9.2/`))).toEqual([]);
    },
  };
}
