import { z } from "zod";
import { defineTool } from "./types.js";
import {
  DataverseHttpError,
  getDefaultClient,
  type DataverseClient,
} from "../dataverse/client.js";
import { getRows, getRowsByIds, guidKey, str, type Row } from "../dataverse/paging.js";
import { errorEnvelope, toErrorEnvelope } from "../errors.js";

const DOCS_URL =
  "https://learn.microsoft.com/microsoft-copilot-studio/guidance/kit-agent-inventory-data-source";
const BUDGET_MS = 60_000;
// Component definitions can reach 1 MB each, so few agents per request.
const AGENTS_PER_REQUEST = 5;
const MAX_COMPONENTS_PER_REQUEST = 2000;
const MAX_REFERENCES = 5000;
const MAX_LISTED = 50;

const TOPIC = 9;
const FILE = 14;
const KNOWLEDGE = 16;
const TRIGGER = 17;

const AUTHENTICATION: Record<number, string> = {
  0: "unspecified",
  1: "none",
  2: "integrated",
  3: "custom-entra-id",
  4: "generic-oauth2",
};
const ACCESS: Record<number, string> = {
  0: "any",
  1: "agent-readers",
  2: "group-membership",
  3: "any-multitenant",
};

function label(labels: Record<number, string>, value: unknown): string {
  return (typeof value === "number" ? labels[value] : undefined) ?? "unknown";
}

const VISIBILITY_NOTE =
  "Only agents the connecting user can read are listed. Without organization-level read on the " +
  "Agent (bot) table the list is partial and nothing says so.";
const COVERAGE_NOTE =
  "Not covered: channels, who an agent is shared with, components in shared component collections " +
  "and Microsoft 365 agents stored outside Dataverse. Definitions are read as saved, which can be " +
  "ahead of the published version.";

const inputSchema = z.object({
  maxAgents: z
    .number()
    .int()
    .min(1)
    .max(500)
    .default(200)
    .describe("Most agents to read, 1–500 (default 200). `truncated` is set when there are more."),
});

export type ListAgentsInput = z.infer<typeof inputSchema>;

interface AgentTool {
  name: string;
  action: string;
  operationId: string | null;
  connector: string | null;
  connectionReference: string | null;
  runsAs: "maker" | "user" | null;
}

interface Flag {
  severity: "high" | "medium" | "low";
  flag: string;
  evidence: string;
}

/** Value of a `key: value` line. Definitions are YAML; single keys do not need a parser. */
function yamlValue(text: string, key: string): string | null {
  const match = new RegExp(`^[ \\t-]*${key}:[ \\t]*(.+?)[ \\t]*$`, "m").exec(text);
  return str(match?.[1]?.replace(/^(["'])(.*)\1$/, "$2"));
}

/** Scheme, host and path only: query strings can carry keys. */
function safeUrl(raw: string | null, hostOnly = false): string | null {
  if (raw === null || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  return hostOnly ? url.host : `${url.origin}${url.pathname}`;
}

/** One entry per external call in a definition: connectors, MCP servers, flows, prompts, HTTP. */
function readCalls(
  name: string,
  data: string,
  connectors: Map<string, string>,
): { tools: AgentTool[]; httpHosts: string[]; httpRequests: number } {
  const calls = [...data.matchAll(/^[ \t-]*kind:[ \t]*["']?(Invoke\w+|HttpRequestAction)\b/gm)];
  const tools: AgentTool[] = [];
  const httpHosts: string[] = [];
  let httpRequests = 0;
  calls.forEach((call, i) => {
    // `kind` opens the node, so its properties run up to the next call.
    const node = data.slice(call.index, calls[i + 1]?.index);
    const action = call[1] ?? "";
    if (action === "HttpRequestAction") {
      httpRequests += 1;
      const url = /^[ \t-]*url:[^\n]*?(https?:\/\/[^\s"'&)]+)/m.exec(node)?.[1] ?? null;
      httpHosts.push(safeUrl(url, true) ?? "(set at run time)");
      return;
    }
    const reference = yamlValue(node, "connectionReference");
    // Other nodes have a `mode` too; only the one under connectionProperties counts.
    const mode = /connectionProperties:[ \t]*\r?\n(?:[ \t]+.*\n){0,5}?[ \t]+mode:[ \t]*["']?(\w+)/
      .exec(node)?.[1]
      ?.toLowerCase();
    tools.push({
      name,
      action,
      operationId: yamlValue(node, "operationId"),
      connector: reference === null ? null : (connectors.get(reference.toLowerCase()) ?? null),
      connectionReference: reference,
      runsAs: mode === "maker" ? "maker" : mode === "invoker" ? "user" : null,
    });
  });
  return { tools, httpHosts, httpRequests };
}

function readComponents(rows: Row[], connectors: Map<string, string>) {
  const tools: AgentTool[] = [];
  const httpHosts = new Set<string>();
  let httpRequests = 0;
  let files = 0;
  let unreadable = 0;
  const knowledge: Array<{ name: string; kind: string | null; site: string | null }> = [];
  const triggers: Array<{ name: string; type: string | null }> = [];
  for (const row of rows) {
    const name = str(row["name"]) ?? "(unnamed)";
    const type = row["componenttype"];
    if (type === FILE) {
      files += 1;
      continue;
    }
    const data = str(row["data"]) ?? "";
    if (type === TRIGGER) {
      triggers.push({ name, type: yamlValue(data, "triggerConnectionType") });
      continue;
    }
    if (!/^[ \t-]*kind:/m.test(data)) unreadable += 1;
    if (type === KNOWLEDGE) {
      const source = data.slice(Math.max(0, data.search(/^[ \t]*source:/m)));
      knowledge.push({
        name,
        kind: yamlValue(source, "kind"),
        site: safeUrl(yamlValue(source, "site")),
      });
      continue;
    }
    const calls = readCalls(name, data, connectors);
    tools.push(...calls.tools);
    httpRequests += calls.httpRequests;
    for (const host of calls.httpHosts) httpHosts.add(host);
  }
  return {
    components: rows.length,
    tools: tools.slice(0, MAX_LISTED),
    toolCount: tools.length,
    makerConnectionTools: tools.filter((t) => t.runsAs === "maker").length,
    httpRequests,
    httpHosts: [...httpHosts].slice(0, MAX_LISTED),
    knowledge: knowledge.slice(0, MAX_LISTED),
    knowledgeCount: knowledge.length,
    files,
    triggers: triggers.slice(0, MAX_LISTED),
    triggerCount: triggers.length,
    ...(unreadable > 0 ? { unreadableComponents: unreadable } : {}),
  };
}

type Capabilities = ReturnType<typeof readComponents>;

function buildFlags(
  agent: { authentication: string; access: string; published: boolean; ownerDisabled: boolean },
  capabilities: Capabilities | null,
): Flag[] {
  const flags: Flag[] = [];
  const open = agent.authentication === "none";
  const add = (severity: Flag["severity"], flag: string, evidence: string): void => {
    // Nobody can talk to an agent that was never published.
    flags.push({ severity: agent.published ? severity : "low", flag, evidence });
  };
  if (open) add("high", "no-authentication", "Users are not asked to sign in.");
  if (!open && agent.access === "any-multitenant") {
    add("medium", "multitenant", "Users from other tenants can use the agent.");
  }
  if (capabilities !== null && capabilities.makerConnectionTools > 0) {
    add(
      open ? "high" : "medium",
      "maker-connection",
      `${capabilities.makerConnectionTools} tool(s) run on the maker's connection: every user ` +
        "of the agent gets the maker's access through them.",
    );
  }
  if (capabilities !== null && capabilities.httpRequests > 0) {
    add("medium", "http-request", `${capabilities.httpRequests} HTTP request node(s).`);
  }
  if (capabilities !== null && capabilities.triggerCount > 0) {
    add("low", "autonomous", `${capabilities.triggerCount} external trigger(s) start it without a user.`);
  }
  if (agent.ownerDisabled) add("medium", "owner-disabled", "The owner is a disabled user.");
  return flags;
}

/** true/false from the bot.configuration JSON, wherever it is nested. */
function configFlag(configuration: string, key: string): boolean | null {
  const match = new RegExp(`"${key}"\\s*:\\s*(true|false)`, "i").exec(configuration);
  return match === null ? null : match[1]?.toLowerCase() === "true";
}

export async function listAgents(
  client: Pick<DataverseClient, "get">,
  input: ListAgentsInput,
): Promise<unknown> {
  try {
    const deadline = Date.now() + BUDGET_MS;
    const bots = await getRows(
      client,
      "bots",
      {
        select: [
          "botid",
          "name",
          "schemaname",
          "authenticationmode",
          "accesscontrolpolicy",
          "configuration",
          "publishedon",
          "ismanaged",
          "statecode",
          "_ownerid_value",
        ],
        orderby: "name asc",
      },
      input.maxAgents,
      deadline,
    );
    if (bots.rows.length === 0) {
      return { count: 0, agents: [], hint: `No agents found. ${VISIBILITY_NOTE}`, docsUrl: DOCS_URL };
    }

    const notes = [VISIBILITY_NOTE, COVERAGE_NOTE];
    // Lookups below are extras: without them the inventory still stands.
    const optional = async (what: string, read: () => Promise<{ rows: Row[]; truncated: boolean }>) => {
      try {
        const result = await read();
        if (result.truncated) notes.push(`${what}: only part was read.`);
        return result.rows;
      } catch (err) {
        notes.push(`${what} could not be read: ${toErrorEnvelope(err).error}`);
        return [];
      }
    };
    const owners = new Map<string, Row>();
    for (const user of await optional("Agent owners", () =>
      getRowsByIds(
        client,
        "systemusers",
        "systemuserid",
        bots.rows.map((b) => guidKey(b["_ownerid_value"])).filter((id) => id !== ""),
        { select: ["systemuserid", "fullname", "isdisabled"] },
        input.maxAgents,
        deadline,
      ),
    )) {
      owners.set(guidKey(user["systemuserid"]), user);
    }
    const connectors = new Map<string, string>();
    for (const ref of await optional("Connection references", () =>
      getRows(
        client,
        "connectionreferences",
        { select: ["connectionreferencelogicalname", "connectorid"] },
        MAX_REFERENCES,
        deadline,
      ),
    )) {
      // connectorid is a path: /providers/Microsoft.PowerApps/apis/shared_office365
      const connector = str(ref["connectorid"])?.split("/").pop();
      const name = str(ref["connectionreferencelogicalname"]);
      if (connector !== undefined && name !== null) connectors.set(name.toLowerCase(), connector);
    }

    const capabilities = new Map<string, Capabilities>();
    for (let i = 0; i < bots.rows.length; i += AGENTS_PER_REQUEST) {
      if (Date.now() >= deadline) break;
      const ids = bots.rows.slice(i, i + AGENTS_PER_REQUEST).map((b) => guidKey(b["botid"]));
      const types = [TOPIC, FILE, KNOWLEDGE, TRIGGER];
      const rows = await optional("Components of some agents", () =>
        getRows(
          client,
          "botcomponents",
          {
            select: ["name", "componenttype", "data", "_parentbotid_value"],
            filter:
              `(${ids.map((id) => `_parentbotid_value eq ${id}`).join(" or ")}) and ` +
              `(${types.map((t) => `componenttype eq ${t}`).join(" or ")}) and statecode eq 0`,
          },
          MAX_COMPONENTS_PER_REQUEST,
          deadline,
        ).then((result) => {
          // Part of a batch cannot be told apart per agent: leave the batch unassessed.
          if (result.truncated) throw new Error("too many components, or the 60s budget ran out");
          for (const id of ids) capabilities.set(id, readComponents([], connectors));
          return result;
        }),
      );
      for (const id of ids) {
        const own = rows.filter((r) => guidKey(r["_parentbotid_value"]) === id);
        if (own.length > 0) capabilities.set(id, readComponents(own, connectors));
      }
    }
    if (capabilities.size < bots.rows.length) {
      notes.push(
        `${bots.rows.length - capabilities.size} agent(s) have capabilities: null. Their tools, ` +
          "knowledge and triggers were not assessed.",
      );
    }

    const agents = bots.rows.map((bot) => {
      const id = guidKey(bot["botid"]);
      const ownerId = guidKey(bot["_ownerid_value"]);
      const owner = owners.get(ownerId);
      const configuration = str(bot["configuration"]) ?? "";
      const own = capabilities.get(id) ?? null;
      const authentication = label(AUTHENTICATION, bot["authenticationmode"]);
      const access = label(ACCESS, bot["accesscontrolpolicy"]);
      const publishedOn = str(bot["publishedon"]);
      const generative = configFlag(configuration, "GenerativeActionsEnabled");
      return {
        id,
        name: str(bot["name"]) ?? "(unnamed)",
        schemaName: str(bot["schemaname"]),
        active: bot["statecode"] === 0,
        managed: bot["ismanaged"] === true,
        publishedOn,
        owner: {
          id: ownerId,
          name: str(owner?.["fullname"]),
          ...(owner?.["isdisabled"] === true ? { isDisabled: true } : {}),
        },
        authentication,
        access,
        orchestration: generative === null ? null : generative ? "generative" : "classic",
        usesModelKnowledge: configFlag(configuration, "useModelKnowledge"),
        capabilities: own,
        flags: buildFlags(
          {
            authentication,
            access,
            published: publishedOn !== null,
            ownerDisabled: owner?.["isdisabled"] === true,
          },
          own,
        ),
      };
    });
    const flagged = (flag: string): number =>
      agents.filter((a) => a.flags.some((f) => f.flag === flag)).length;
    return {
      count: agents.length,
      ...(bots.truncated ? { truncated: true } : {}),
      summary: {
        published: agents.filter((a) => a.publishedOn !== null).length,
        noAuthentication: flagged("no-authentication"),
        makerConnection: flagged("maker-connection"),
        httpRequest: flagged("http-request"),
        autonomous: flagged("autonomous"),
        ownerDisabled: flagged("owner-disabled"),
        notAssessed: agents.filter((a) => a.capabilities === null).length,
      },
      agents,
      notes: [...new Set(notes)],
    };
  } catch (err) {
    if (err instanceof DataverseHttpError && err.status === 404) {
      return errorEnvelope(err.dataverseMessage ?? err.message, {
        hint: "The Agent (bot) table was not found: Copilot Studio is not installed in this environment.",
        docsUrl: DOCS_URL,
      });
    }
    if (err instanceof DataverseHttpError && err.status === 403) {
      return errorEnvelope(err.dataverseMessage ?? err.message, {
        hint:
          "Reading agents requires organization-level read on the Agent (bot) and Agent component " +
          "(botcomponent) tables. System Administrator and System Customizer have it.",
        docsUrl: DOCS_URL,
      });
    }
    return toErrorEnvelope(err);
  }
}

export const listAgentsTool = defineTool({
  name: "list_agents",
  description:
    "Assessment: which Copilot Studio agents exist and what they can reach. Per agent: owner, " +
    "authentication, who may use it, tools with their connector and whether each runs on the maker's " +
    "or the user's connection, HTTP requests, knowledge sources and external triggers. Flags agents " +
    "without authentication, tools on the maker's connection, HTTP requests and disabled owners. " +
    "Does not cover channels or sharing.",
  inputSchema,
  handler: async (input) => {
    try {
      return await listAgents(getDefaultClient(), input);
    } catch (err) {
      return toErrorEnvelope(err);
    }
  },
});
