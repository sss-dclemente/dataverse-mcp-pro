# find_unused_d365_apps

Finds model-driven apps that were installed and probably never used.

1. Takes every model-driven app in a **managed** solution. Apps built in the org
   (unmanaged) are out of scope.
2. Groups apps with the solutions installed in the same run
   (`msdyn_solutionhistories`: correlation id, or package name when filled in).
3. Finds the custom tables **only that group** contains. A table two groups share
   could hold either one's data, so it does not count.
4. Counts rows with `RetrieveTotalRecordCount`, a snapshot up to 24 hours old.
   Every 0 is confirmed with a one-row read.

| Verdict | Meaning |
| ------- | ------- |
| `probably-unused` | Every own table is empty. |
| `light` | The largest own table has at most `lightMaxRows` rows: seed data? |
| `inconclusive` | Own tables look empty, but something is missing: a table could not be counted, there is no install history, or shared business tables such as `opportunity` have rows. |
| `no-signal` | No table belongs to this group alone, or none could be counted. |
| `in-use` | An own table has data. Hidden unless `includeInUse`. |
| `platform` | Installed by the platform; it cannot be removed or comes back. Hidden unless `includeInUse`. |

**Row counts are the only evidence.** The Web API exposes no usage telemetry, so
`probably-unused` is a lead to confirm with the business. Uninstalling a managed
solution deletes its data. Packages without a model-driven app do not appear.

The scan stops at 60 seconds. Tables not counted by then leave their app
`inconclusive` or `no-signal`, never `probably-unused`.

Read-only: every request is a `GET`. It does not use the Power Platform admin API
and does not install or uninstall anything.

## Inputs

| Name           | Type    | Required | Default | Description                                                       |
| -------------- | ------- | -------- | ------- | ----------------------------------------------------------------- |
| `lightMaxRows` | integer | no       | `10`    | Largest own table at or below this is `light`, 0–1000.            |
| `includeInUse` | boolean | no       | `false` | Also list `in-use` and `platform` groups.                         |

## Example call

```json
{ "name": "find_unused_d365_apps", "arguments": {} }
```

## Example output

```json
{
  "appsScanned": 6,
  "totals": {
    "probably-unused": 1,
    "light": 1,
    "inconclusive": 1,
    "no-signal": 1,
    "in-use": 0,
    "platform": 1
  },
  "groups": [
    {
      "verdict": "probably-unused",
      "reason": "all 2 own tables are empty",
      "apps": [
        { "name": "Field Service", "uniqueName": "FieldService", "sharedWithRoles": 1 },
        { "name": "Field Service Mobile", "uniqueName": "FieldServiceMobile", "sharedWithRoles": 1 }
      ],
      "solutions": ["FieldServiceApp", "FieldServiceCore", "SharedBase"],
      "ownTableCount": 2,
      "ownTables": [
        { "table": "msdyn_agreement", "rows": 0 },
        { "table": "msdyn_workorder", "rows": 0 }
      ],
      "sharedTableCount": 1
    }
  ],
  "notes": ["Row counts are the only evidence: ..."],
  "summary": "**6 managed model-driven apps in 5 install groups**\n- probably-unused: Field Service, Field Service Mobile (all 2 own tables are empty)\n..."
}
```

`rows: null` means the table could not be counted. `atLeast: true` means `rows` is
a lower bound: the snapshot missed it, the one-row read found it. The 15 largest
own tables are listed (`ownTablesTruncated`).

## Common errors

| Situation | Response |
| --------- | -------- |
| No model-driven app in a managed solution | `appsScanned: 0` with a hint. Not an error. |
| Solution history cannot be read | Groups come back without `probably-unused` or `light`; the reason is in `notes`. |
| Solutions, apps or components read only in part | Error envelope: a partial inventory could call a used app unused. |
| HTTP 403 | Error envelope with the Dataverse message and the privileges needed. |
