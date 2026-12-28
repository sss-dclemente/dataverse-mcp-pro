# get_org_automation_settings

Reads the organization-level switches (`organizations` table) that the other
diagnostics tools depend on: the plug-in trace log setting, the auditing
configuration and cloud-flow run history retention. Verify the switches before you chase ghosts — if trace logging
is off, `get_plugin_traces`, `explain_trace` and `analyze_plugin_performance`
will return nothing no matter how broken the plug-in is, and if auditing is off
there is no field-change history to consult.

`url` is the org this server is connected to. Compare it with the client before an
assessment: the display name alone can be the same in two environments.

## Inputs

| Name     | Type     | Required | Description |
| -------- | -------- | -------- | ----------- |
| `tables` | string[] | no       | Logical names of up to 20 tables. Adds `auditing.tables`. |

With `tables`, `auditing` also holds:

```json
"tables": [
  { "table": "account", "enabled": true, "columnsNotAudited": ["creditlimit"], "columnsNotAuditedCount": 1 }
],
"tablesNotFound": ["new_missing"]
```

Dataverse records a change only when auditing is on for the org, the table **and**
the column. `columnsNotAudited` lists updatable columns only, 50 at most.
`tables: null` with `tablesNote` means the settings could not be read, not that
auditing is off.

## Example call

```json
{}
```

## Example output

```json
{
  "organization": "Contoso Production",
  "url": "https://contoso.crm4.dynamics.com",
  "pluginTraceLog": {
    "setting": "all",
    "hint": "Plug-in trace logging is set to All: every execution is captured — full visibility, but trace storage counts against org capacity; consider Exception for steady state."
  },
  "auditing": {
    "enabled": true,
    "retentionDays": 30,
    "readAuditEnabled": true,
    "userAccessAuditEnabled": true
  },
  "flowRunHistory": { "enabled": true, "retentionDays": 28 },
  "hints": [
    "Plug-in trace logging is set to All: every execution is captured — full visibility, but trace storage counts against org capacity; consider Exception for steady state."
  ]
}
```

`pluginTraceLog.setting` is `"off"` (0), `"exception"` (1) or `"all"` (2);
unknown values are returned as their numeric string. When the setting is
`"off"` the entry carries a `docsUrl` and an enable hint:

```json
{
  "organization": "Contoso Dev",
  "url": "https://contoso-dev.crm4.dynamics.com",
  "pluginTraceLog": {
    "setting": "off",
    "hint": "Plug-in trace logging is off: get_plugin_traces, explain_trace and analyze_plugin_performance will return nothing. Enable it under Settings > Administration > System Settings > Customization > \"Enable logging to plug-in trace log\" (or set plugintracelogsetting to 1/Exception or 2/All).",
    "docsUrl": "https://learn.microsoft.com/power-apps/developer/data-platform/logging-tracing"
  },
  "auditing": {
    "enabled": false,
    "hint": "Auditing is disabled: field-change history is unavailable (who changed what, and when)."
  },
  "hints": [
    "Plug-in trace logging is off: ...",
    "Auditing is disabled: field-change history is unavailable (who changed what, and when)."
  ]
}
```

`flowRunHistory` comes from `flowruntimetoliveinseconds`. A value of 0 means run
history is off: `enabled` is `false`, with a hint and `docsUrl`, and the flow-run
tools find no new runs.

`hints` aggregates every actionable hint in one place. Optional columns that an
older org does not return (`auditretentionperiodv2`, `isreadauditenabled`,
`isuseraccessauditenabled`, even `plugintracelogsetting`) are simply omitted
from the output rather than reported as errors.

## Common errors

**403 — missing privilege**

Almost every security role, including the basic user role, can read the
Organization table, so a 403 usually means the connecting principal has no
security role at all in the environment:

```json
{
  "error": "Principal user (...) is missing prvReadOrganization privilege",
  "hint": "Reading org settings requires read privilege on the Organization table. Almost every security role (including the basic user role) grants it — check that the connecting principal has at least a basic user role in this environment.",
  "docsUrl": "https://learn.microsoft.com/power-platform/admin/security-roles-privileges"
}
```

**Empty result — organization row not readable**

```json
{
  "error": "Organization record not readable",
  "hint": "The organizations query returned no rows. The connecting principal may lack read access to the Organization table — verify it has a security role in this environment.",
  "docsUrl": "https://learn.microsoft.com/power-platform/admin/security-roles-privileges"
}
```
