# impact_of_change

Answers "what breaks if I change or delete this column?".

- `trackedDependencies`: components Dataverse records as dependent, from
  `RetrieveDependentComponents` and `RetrieveDependenciesForDelete`. `blocksDeletion`
  marks those that stop a delete. This is the same data as
  [Show dependencies](https://learn.microsoft.com/power-apps/maker/data-platform/view-component-dependencies).
- `textMatches` (only with `column`): places found by searching for the column name.
  - `pluginSteps`: steps on the table with the column in their filtering attributes.
    `allTables: true` marks a step registered for every table.
  - `cloudFlows`: solution-aware flows whose definition names the column.
  - `javascript`: web resources whose code names the column. Microsoft's are skipped.

What to know before relying on it:

- **An empty result is not proof.** Code inside plug-in assemblies and PCF controls, canvas apps, reports
  and systems outside Dataverse are not checked.
- `cloudFlows` and `javascript` match text. Another table may have a column with the same
  name, and a name built at run time is missed.
- For the automation on a whole table, use `what_runs_on_table`.

The scan stops at 60 seconds, 500 flows or 1000 scripts, and `notes` says so. A section
that could not be read is `null`.

Read-only: every request is a `GET`.

## Inputs

| Name     | Type   | Required | Default | Description                                             |
| -------- | ------ | -------- | ------- | ------------------------------------------------------- |
| `table`  | string | yes      |         | Logical name of the table.                              |
| `column` | string | no       |         | Logical name of the column. Leave out for the whole table. |

## Example call

```json
{ "name": "impact_of_change", "arguments": { "table": "account", "column": "new_code" } }
```

## Example output

```json
{
  "component": {
    "table": "account",
    "column": "new_code",
    "id": "00000000-0000-0000-0000-0000000000c1"
  },
  "trackedDependencies": {
    "total": 1,
    "blockDeletion": 1,
    "byType": { "form": 1 },
    "items": [
      {
        "type": "form",
        "id": "00000000-0000-0000-0000-0000000000a1",
        "name": "Account main",
        "blocksDeletion": true
      }
    ]
  },
  "textMatches": {
    "pluginSteps": [],
    "cloudFlows": [{ "id": "00000000-0000-0000-0000-0000000000f1", "name": "Sync code" }],
    "javascript": [{ "id": "00000000-0000-0000-0000-0000000000e1", "name": "new_/form.js" }]
  },
  "notes": ["Not checked: code inside plug-in assemblies, ..."]
}
```

## Common errors

| Situation | Response |
| --------- | -------- |
| Table or column does not exist | Error envelope with a hint about logical names. |
| One section cannot be read | That section is `null` and `notes` says why. |
