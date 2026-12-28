import { z } from "zod";
import { defineTool } from "./types.js";
import {
  DataverseHttpError,
  getDefaultClient,
  type DataverseClient,
} from "../dataverse/client.js";
import { errorEnvelope, toErrorEnvelope } from "../errors.js";

const TRACING_DOCS_URL =
  "https://learn.microsoft.com/power-apps/developer/data-platform/logging-tracing";
const SECURITY_DOCS_URL =
  "https://learn.microsoft.com/power-platform/admin/security-roles-privileges";

const TRACING_OFF_HINT =
  "Plug-in trace logging is off: get_plugin_traces, explain_trace and analyze_plugin_performance " +
  "will return nothing. Enable it under Settings > Administration > System Settings > Customization > " +
  '"Enable logging to plug-in trace log" (or set plugintracelogsetting to 1/Exception or 2/All).';

const TRACING_EXCEPTION_HINT =
  "Plug-in trace logging is set to Exception: only failing executions are captured, so " +
  "durations and performance analysis (analyze_plugin_performance) cover errors only.";

const TRACING_ALL_HINT =
  "Plug-in trace logging is set to All: every execution is captured — full visibility, but " +
  "trace storage counts against org capacity; consider Exception for steady state.";

const AUDIT_DISABLED_HINT =
  "Auditing is disabled: field-change history is unavailable (who changed what, and when).";

const FLOW_RUNS_DOCS_URL =
  "https://learn.microsoft.com/power-automate/dataverse/cloud-flow-run-metadata";
const FLOW_RUNS_OFF_HINT =
  "Cloud-flow run history is off (flowruntimetoliveinseconds is 0): get_flow_runs, " +
  "explain_flow_failure and analyze_flow_runs will find no new runs. Set a retention above 0 to enable it.";

const MAX_COLUMNS = 50;

const inputSchema = z.object({
  tables: z
    .array(z.string().regex(/^[a-z][a-z0-9_]*$/, "Use logical names, e.g. 'account'"))
    .min(1)
    .max(20)
    .optional()
    .describe("Logical names of up to 20 tables. Adds the audit setting of each table and its columns."),
});

const SELECT_FIELDS = [
  "organizationid",
  "name",
  "plugintracelogsetting",
  "isauditenabled",
  "auditretentionperiodv2",
  "isreadauditenabled",
  "isuseraccessauditenabled",
  "flowruntimetoliveinseconds",
];

interface RawOrganization {
  organizationid?: string;
  name?: string | null;
  plugintracelogsetting?: number | null;
  isauditenabled?: boolean | null;
  auditretentionperiodv2?: number | null;
  isreadauditenabled?: boolean | null;
  isuseraccessauditenabled?: boolean | null;
  flowruntimetoliveinseconds?: number | null;
}

function mapTraceSetting(value: number): string {
  switch (value) {
    case 0:
      return "off";
    case 1:
      return "exception";
    case 2:
      return "all";
    default:
      return String(value);
  }
}

function traceSettingHint(setting: string): string {
  switch (setting) {
    case "off":
      return TRACING_OFF_HINT;
    case "exception":
      return TRACING_EXCEPTION_HINT;
    case "all":
      return TRACING_ALL_HINT;
    default:
      return `Unrecognized plugintracelogsetting value ${setting}; expected 0 (off), 1 (exception) or 2 (all).`;
  }
}

interface RawAuditFlag {
  Value?: boolean;
}
interface RawTable {
  LogicalName?: string;
  IsAuditEnabled?: RawAuditFlag;
  Attributes?: Array<{
    LogicalName?: string;
    AttributeOf?: string | null;
    IsValidForUpdate?: boolean;
    IsAuditEnabled?: RawAuditFlag;
  }>;
}

/** A change is recorded only when auditing is on for the org, the table and the column. */
async function readTableAuditing(
  client: Pick<DataverseClient, "get">,
  tables: string[],
): Promise<Record<string, unknown>> {
  try {
    const response = await client.get<{ value?: RawTable[] }>("EntityDefinitions", {
      select: ["LogicalName", "IsAuditEnabled"],
      filter: tables.map((t) => `LogicalName eq '${t}'`).join(" or "),
      expand: "Attributes($select=LogicalName,AttributeOf,IsValidForUpdate,IsAuditEnabled)",
    });
    const found = response.value ?? [];
    const names = new Set(found.map((t) => t.LogicalName));
    const missing = tables.filter((t) => !names.has(t));
    return {
      tables: found.map((t) => {
        // Shadow columns (AttributeOf) and read-only columns are never audited; listing them is noise.
        const off = (t.Attributes ?? [])
          .filter((a) => a.IsValidForUpdate === true && !a.AttributeOf && a.IsAuditEnabled?.Value === false)
          .map((a) => a.LogicalName ?? "")
          .sort();
        return {
          table: t.LogicalName,
          enabled: t.IsAuditEnabled?.Value ?? null,
          columnsNotAudited: off.slice(0, MAX_COLUMNS),
          columnsNotAuditedCount: off.length,
        };
      }),
      ...(missing.length > 0 ? { tablesNotFound: missing } : {}),
    };
  } catch (err) {
    return { tables: null, tablesNote: `Table settings could not be read: ${toErrorEnvelope(err).error}` };
  }
}

export async function queryOrgAutomationSettings(
  client: Pick<DataverseClient, "get" | "url">,
  input: z.infer<typeof inputSchema> = {},
): Promise<unknown> {
  try {
    // There is exactly one organization row per environment.
    const response = await client.get<{ value?: RawOrganization[] }>("organizations", {
      select: SELECT_FIELDS,
      top: 1,
    });

    const org = (response.value ?? [])[0];
    if (org === undefined) {
      return errorEnvelope("Organization record not readable", {
        hint:
          "The organizations query returned no rows. The connecting principal may lack read " +
          "access to the Organization table — verify it has a security role in this environment.",
        docsUrl: SECURITY_DOCS_URL,
      });
    }

    const hints: string[] = [];
    const result: Record<string, unknown> = {
      organization: org.name ?? null,
      url: client.url,
    };

    // Older orgs may omit columns entirely — spread conditionally, never crash.
    if (org.plugintracelogsetting != null) {
      const setting = mapTraceSetting(org.plugintracelogsetting);
      const hint = traceSettingHint(setting);
      result["pluginTraceLog"] = {
        setting,
        hint,
        ...(setting === "off" ? { docsUrl: TRACING_DOCS_URL } : {}),
      };
      hints.push(hint);
    }

    const tableAuditing =
      input.tables === undefined ? {} : await readTableAuditing(client, input.tables);
    if (org.isauditenabled != null) {
      const auditing: Record<string, unknown> = {
        enabled: org.isauditenabled,
        ...(org.auditretentionperiodv2 != null
          ? { retentionDays: org.auditretentionperiodv2 }
          : {}),
        ...(org.isreadauditenabled != null
          ? { readAuditEnabled: org.isreadauditenabled }
          : {}),
        ...(org.isuseraccessauditenabled != null
          ? { userAccessAuditEnabled: org.isuseraccessauditenabled }
          : {}),
        ...tableAuditing,
      };
      if (org.isauditenabled === false) {
        auditing["hint"] = AUDIT_DISABLED_HINT;
        hints.push(AUDIT_DISABLED_HINT);
      }
      result["auditing"] = auditing;
    } else if (input.tables !== undefined) {
      result["auditing"] = tableAuditing;
    }

    if (org.flowruntimetoliveinseconds != null) {
      const enabled = org.flowruntimetoliveinseconds !== 0;
      result["flowRunHistory"] = {
        enabled,
        ...(enabled
          ? { retentionDays: Math.round((org.flowruntimetoliveinseconds / 86_400) * 10) / 10 }
          : { hint: FLOW_RUNS_OFF_HINT, docsUrl: FLOW_RUNS_DOCS_URL }),
      };
      if (!enabled) hints.push(FLOW_RUNS_OFF_HINT);
    }

    result["hints"] = hints;
    return result;
  } catch (err) {
    if (err instanceof DataverseHttpError && err.status === 403) {
      return errorEnvelope(err.dataverseMessage ?? err.message, {
        hint:
          "Reading org settings requires read privilege on the Organization table. Almost every " +
          "security role (including the basic user role) grants it — check that the connecting " +
          "principal has at least a basic user role in this environment.",
        docsUrl: SECURITY_DOCS_URL,
      });
    }
    return toErrorEnvelope(err);
  }
}

export const getOrgAutomationSettings = defineTool({
  name: "get_org_automation_settings",
  description:
    "Go-live step 2: check the switches before chasing ghosts. Returns the org name and URL this server is connected to, and reads the org-level switches the other diagnostics tools depend on: plug-in trace log " +
    "setting (off/exception/all), auditing configuration (enabled, retention, read/user-access " +
    "audit) and cloud-flow run history retention. Pass `tables` for the audit setting of specific tables and their columns. Use this first to verify the switches before you chase ghosts.",
  inputSchema,
  handler: async (input) => {
    try {
      return await queryOrgAutomationSettings(getDefaultClient(), input);
    } catch (err) {
      return toErrorEnvelope(err);
    }
  },
});
