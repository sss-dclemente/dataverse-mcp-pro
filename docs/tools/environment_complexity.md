# environment_complexity

Counts how big and how customized an environment is, for scoping and estimates.
**Counts only.** There is no combined score, because any weighting would be invented.

- `schema`: custom tables, custom columns, calculated and rollup columns.
- `automation`: plug-in assemblies and active steps, and activated processes by type.
- `apps`: model-driven apps, canvas apps, JavaScript web resources, active main forms.
- `hotspots`: the `top` tables of each metric. `topFor` says which metrics a table leads.

What to know before quoting it:

- Tables, columns, apps and scripts with a known Microsoft prefix (`msdyn_`, `mspp_`...) are
  left out, as are `Microsoft.*` plug-ins. Solutions from other vendors are counted.
- Forms and processes are counted whoever made them.
- Cloud flows are counted for the environment. Use `what_runs_on_table` for one table.
- Canvas apps outside solutions may be missing.
- More than 100 rollup columns adds a note:
  [Microsoft warns](https://learn.microsoft.com/power-apps/maker/data-platform/define-rollup-fields#rollup-column-considerations)
  of degraded performance above that.

A count that could not be read is `null`, with the reason in `notes`, and is left out of
`hotspots`. The scan stops at 60 seconds or 20000 rows per read.

Read-only: every request is a `GET`.

## Inputs

| Name  | Type    | Required | Default | Description                                      |
| ----- | ------- | -------- | ------- | ------------------------------------------------ |
| `top` | integer | no       | `5`     | Tables to take from the top of each metric, 1–25. |

## Example call

```json
{ "name": "environment_complexity", "arguments": { "top": 5 } }
```

## Example output

```json
{
  "schema": { "customTables": 42, "customColumns": 910, "calculatedColumns": 12, "rollupColumns": 8 },
  "automation": {
    "pluginAssemblies": 3,
    "pluginSteps": 57,
    "classicWorkflows": 14,
    "dialogs": 0,
    "businessRules": 33,
    "customActions": 6,
    "businessProcessFlows": 4,
    "cloudFlows": 71
  },
  "apps": { "modelDrivenApps": 5, "canvasApps": 9, "javascriptWebResources": 38, "mainForms": 120 },
  "hotspots": [
    {
      "table": "account",
      "topFor": ["customColumns", "pluginSteps"],
      "customColumns": 140,
      "rollupColumns": 3,
      "mainForms": 4,
      "pluginSteps": 11,
      "businessRules": 6,
      "classicWorkflows": 2
    }
  ],
  "notes": ["Counts show size, not quality. ..."]
}
```

## Common errors

| Situation | Response |
| --------- | -------- |
| One count cannot be read | That count is `null` and `notes` says why. |
| Nothing can be read | Error envelope with the first failure and what to check. |
