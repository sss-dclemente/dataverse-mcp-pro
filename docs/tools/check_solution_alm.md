# check_solution_alm

Checks whether the solutions in an environment are set up for safe deployment.
Solutions from Microsoft publishers are left out.

| Field | What it reports |
| ----- | --------------- |
| `environmentType` | `production`, `sandbox`, `developer`, `default`, `trial`... from `RetrieveCurrentOrganization`. Another value is returned as Dataverse gives it. |
| `unmanagedSolutions` | Unmanaged solutions, with publisher and `patchOf`. A note appears when the environment is production. |
| `circularDependencies` | Groups of solutions that depend on each other, with the number of dependencies per link and up to 3 examples. [Neither solution can be uninstalled](https://learn.microsoft.com/troubleshoot/power-platform/dataverse/working-with-solutions/circular-dependencies-between-solutions). |
| `sharedComponents` | Components held by more than one unmanaged solution. A patch counts as its parent. Microsoft [advises against this](https://learn.microsoft.com/power-platform/alm/organize-solutions). |
| `componentsOnlyInDefaultSolution` | Number of components in the Common Data Services Default Solution and in no other unmanaged solution. `null` when the components were not all read. |
| `pendingUpgrades` | `<name>_Upgrade` solutions still next to `<name>`. They [block the next upgrade](https://learn.microsoft.com/troubleshoot/power-platform/dataverse/working-with-solutions/upgrade-fails-pending-upgrade). |
| `environmentVariablesWithoutValue` | Names of variables with neither a default nor a current value. Values are never read. |

What it cannot tell you:

- **Unmanaged changes over managed components.** Use `get_solution_layers` on the component.
- **Every cycle between unmanaged solutions.** Dataverse records them all under one
  layer, so the solution is inferred from membership. A component held by several
  solutions is skipped.
- Whether a shared component is a mistake. Two solutions may each hold a different
  part of one table on purpose.

Lists stop at 50 items; `total` holds the full number. The scan stops at 60 seconds or
50000 rows per read, and `notes` says which lists are then lower bounds.
A section that could not be read is `null`, with the reason in `notes`.

Read-only: every request is a `GET`.

## Inputs

None.

## Example call

```json
{ "name": "check_solution_alm", "arguments": {} }
```

## Example output

```json
{
  "environmentType": "production",
  "counts": { "managedSolutions": 4, "unmanagedSolutions": 1, "microsoftSolutions": 120 },
  "unmanagedSolutions": [
    { "uniqueName": "Hotfix", "name": "Hotfix", "version": "1.0.0.0", "publisher": "Contoso" }
  ],
  "circularDependencies": [
    {
      "solutions": ["Base", "Sales"],
      "links": [
        {
          "from": "Base",
          "dependsOn": "Sales",
          "count": 1,
          "examples": [
            {
              "dependentType": "table",
              "dependentId": "00000000-0000-0000-0000-000000000012",
              "requiredType": "web resource",
              "requiredId": "00000000-0000-0000-0000-000000000014"
            }
          ]
        }
      ]
    }
  ],
  "sharedComponents": { "total": 0, "items": [] },
  "componentsOnlyInDefaultSolution": 3,
  "pendingUpgrades": ["Base_Upgrade"],
  "environmentVariablesWithoutValue": { "total": 1, "items": ["new_ApiUrl"] },
  "notes": ["This is a production environment with unmanaged solutions. ..."]
}
```

## Common errors

| Situation | Response |
| --------- | -------- |
| One section cannot be read | That section is `null` and `notes` says why. The others are returned. |
| HTTP 403 on solutions | Error envelope with the Dataverse message and the privileges needed. |
