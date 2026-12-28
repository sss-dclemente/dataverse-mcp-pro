# what_changed

Answers "what changed since it last worked?".

- `solutionOperations`: imports, uninstalls and publish-all from the
  [solution history](https://learn.microsoft.com/power-apps/maker/data-platform/solution-history),
  which Dataverse keeps for 180 days. Exports are left out.
- `directChanges`: components changed outside those imports and uninstalls, newest
  first, with who changed them. In production these are usually hand edits.
- `changesDuringSolutionOperations`: how many component changes fell inside an import or
  uninstall. They are attributed by time, so a hand edit made while an import was
  running is counted here. One without an end time claims nothing: a note says so.

Covered: classic workflows, dialogs, business rules, custom actions, business process
flows, cloud, desktop and AI flows, plug-in steps and assemblies, web resources, views, security roles,
model-driven apps, environment variables and their values, connection references, tables
and columns.

What it cannot show:

- Anything but the **last** change of each component.
- Deleted components, and what the old value was.
- Forms, canvas apps and role assignments.

Values of environment variables are never read. Names of the people who made the changes
are returned, so they reach the model vendor.

Read-only: every request is a `GET`. The scan stops at 60 seconds.

## Inputs

| Name        | Type    | Required | Default | Description                          |
| ----------- | ------- | -------- | ------- | ------------------------------------ |
| `hoursBack` | integer | no       | `24`    | How far back to look, 1–4320 hours.  |
| `top`       | integer | no       | `100`   | Maximum direct changes listed, 1–500. |

## Example call

```json
{ "name": "what_changed", "arguments": { "hoursBack": 48 } }
```

## Example output

```json
{
  "since": "2026-12-26T12:00:00.000Z",
  "solutionOperations": {
    "total": 1,
    "items": [
      {
        "when": "2026-12-27T10:00:00Z",
        "operation": "import",
        "kind": "upgrade",
        "solution": "Sales",
        "version": "1.2.0.0",
        "managed": true,
        "result": "succeeded"
      }
    ]
  },
  "directChanges": {
    "total": 1,
    "byType": { "cloud flow": 1 },
    "items": [
      {
        "when": "2026-12-27T11:30:00Z",
        "type": "cloud flow",
        "name": "Notify",
        "id": "ffff0000-0000-0000-0000-000000000001",
        "action": "modified",
        "by": "Ana"
      }
    ]
  },
  "changesDuringSolutionOperations": 34,
  "notes": ["Components show their last change only: ..."]
}
```

## Common errors

| Situation | Response |
| --------- | -------- |
| Nothing changed | Empty lists with a hint. Not an error. No hint when part of the scan failed: read the notes. |
| Solution history cannot be read | `solutionOperations` is `null`, with a note. Changes made by an import are then listed as direct. |
| One component type cannot be read | A note names it. The others are returned. |
| Nothing can be read | Error envelope with the first failure. |
