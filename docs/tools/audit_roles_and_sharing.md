# audit_roles_and_sharing

Org-wide, read-only sweep of who has too much access. Four independent sections:

- **`systemAdministrators`** — everyone holding System Administrator, directly or
  through a team. Matched by role template, so renamed and localized roles and
  per-business-unit copies are found.
- **`broadRoles`** — roles with organization-level **Delete** on a sensitive
  table, or organization-level **Read** on one **together with** Export to Excel.
  Organization-level Read alone is common and is not a finding. System
  Administrator is left out here. Copies per business unit count as one role.
- **`disabledUsersWithAccess`** — disabled users still holding roles, or in teams
  other than a business unit's default team.
- **`directShares`** — records shared directly (`accessrightsmask` other than 0 in
  `principalobjectaccess`), by table and by principal. Access inherited through
  cascading is left out. `rights` counts Write, Delete, Share and Assign.

A section that fails is `null` with the reason in `notes`; the others are still
returned.

**Caps.** Requests stop 60 seconds in. Shares stop at `maxShareRows`; roles, users
and teams at 5000 rows per query; lists at 100 entries (`listTruncated`), the top
20 for shares and for users per role. A section with `truncated: true` is
**partial and its counts are lower bounds**. Shares are read unsorted, so a
truncated share summary is whatever rows came first, not the largest ones.

Users come back as id and display name. User names (UPNs) are not read, because
tool results reach the model vendor.

Read-only: every request is a `GET`.

## Inputs

| Name           | Type     | Required | Default                                              | Description                                                    |
| -------------- | -------- | -------- | ---------------------------------------------------- | -------------------------------------------------------------- |
| `tables`       | string[] | no       | `account`, `contact`, `lead`, `opportunity`, `incident` | Sensitive tables that decide "overly broad", 1–20. Missing ones are skipped with a note. |
| `maxShareRows` | integer  | no       | `20000`                                              | Most `principalobjectaccess` rows to read, 1000–100000.        |

## Example call

```json
{
  "name": "audit_roles_and_sharing",
  "arguments": { "tables": ["account", "contact"] }
}
```

## Example output

Lists trimmed to one entry each:

```json
{
  "systemAdministrators": {
    "count": 4,
    "items": [
      {
        "id": "000000a1-0000-0000-0000-000000000000",
        "name": "Ana",
        "isDisabled": false,
        "via": ["direct", "team Admins"]
      }
    ],
    "enabledCount": 3
  },
  "broadRoles": {
    "count": 2,
    "items": [
      {
        "id": "000000d3-0000-0000-0000-000000000000",
        "name": "Exporter",
        "globalDelete": [],
        "globalRead": ["account"],
        "exportToExcel": true,
        "enabledUsers": 2,
        "disabledUsers": 0,
        "users": [{ "id": "000000a1-0000-0000-0000-000000000000", "name": "Ana", "via": ["team Sales"] }]
      }
    ]
  },
  "disabledUsersWithAccess": {
    "disabledUsersRead": 3,
    "count": 2,
    "items": [
      {
        "id": "000000a3-0000-0000-0000-000000000000",
        "name": "Old",
        "roles": ["System Administrator", "Purger"],
        "teams": []
      }
    ]
  },
  "directShares": {
    "directSharesRead": 4,
    "principals": 2,
    "byTable": [{ "table": "account", "shares": 3, "principals": 2, "rights": { "Write": 1, "Delete": 1 } }],
    "topPrincipals": [
      {
        "id": "000000c2-0000-0000-0000-000000000000",
        "type": "access team",
        "name": "Sales",
        "shares": 2,
        "rights": { "Write": 1, "Delete": 1 }
      }
    ]
  },
  "notes": [],
  "summary": "**Role and sharing sweep**\n- System Administrators: 4 (3 enabled)\n..."
}
```

## Common errors

| Situation | Response |
| --------- | -------- |
| `principalobjectaccess` cannot be read, or times out on its first page | `directShares: null`, reason in `notes`, other sections intact. |
| Row cap or 60s budget hit | `truncated: true` on the section and a note. Lower `tables` or raise `maxShareRows`. |
| No section can be read | Error envelope; for HTTP 403 the hint names the privileges needed. |
