# check_user_access

Answers "why can / can't this user do that?" for one user and one table, or one
record. Evaluates Create, Read, Write, Delete, Append, AppendTo, Assign and
Share.

- **Verdict** (`rights[].allowed`) — the platform's own answer:
  `RetrievePrincipalAccess` with a `recordId`,
  `RetrieveUserPrivilegeByPrivilegeName` without one. `source` is `platform`, or
  `computed` when that call failed and the explanation had to stand in (a note
  says so).
- **Explanation** (`rights[].why`, `paths`) — worked out from direct and team
  roles, privilege depth, business unit position, ownership and shares. When it
  disagrees with the platform, `explanationDisagrees: true` is set. Trust the
  platform.
- **`record.accessOrigin`** — the sentence `RetrieveAccessOrigin` returns.
- **Column security** — secured columns and whether a direct or team profile
  allows read, create and update.
- **Hierarchy security** — a note when the user is above the owner in the
  manager chain. Position hierarchy is flagged, not evaluated.

A share only takes effect when a role grants the privilege at some depth; the
tool says when a share is there but does nothing. Privilege names come from
table metadata, so activities (`prvReadActivity`) and notes (`prvReadNote`)
resolve correctly.

Local and Deep depth from a team role are measured from the team's business unit.

Read-only: every request is a `GET`.

## Inputs

| Name       | Type   | Required | Default | Description                                                              |
| ---------- | ------ | -------- | ------- | ------------------------------------------------------------------------ |
| `user`     | string | yes      | —       | `systemuserid`, primary email or user name (UPN). Exact match.           |
| `table`    | string | yes      | —       | Table logical name (e.g. `account`).                                     |
| `recordId` | GUID   | no       | —       | Record to check. Omit it for the user's privilege depth on the table.    |

## Example call

```json
{
  "name": "check_user_access",
  "arguments": {
    "user": "ana@contoso.com",
    "table": "account",
    "recordId": "000000f2-0000-0000-0000-000000000000"
  }
}
```

## Example output

Trimmed to two rights:

```json
{
  "user": {
    "id": "000000a1-0000-0000-0000-000000000000",
    "name": "Ana Silva",
    "userName": "ana@contoso.com",
    "isDisabled": false,
    "businessUnit": "Sales",
    "isSystemAdministrator": false
  },
  "table": { "logicalName": "account", "ownershipType": "UserOwned" },
  "level": "record",
  "rights": [
    {
      "right": "Read",
      "allowed": false,
      "source": "platform",
      "depth": "Deep",
      "why": "Sales Person (direct): Deep depth is measured from Sales; record is in Root",
      "paths": [
        {
          "role": "Sales Person",
          "via": "direct",
          "depth": "Deep",
          "reachesRecord": false,
          "reason": "Deep depth is measured from Sales; record is in Root"
        }
      ]
    },
    {
      "right": "Delete",
      "allowed": false,
      "source": "platform",
      "why": "shared (with team Sales EU), but no role grants the privilege, so the share has no effect",
      "paths": []
    }
  ],
  "roles": [
    { "name": "Sales Person", "via": "direct" },
    { "name": "Team Assigner", "via": "team Sales EU", "teamPrivilegesOnly": true }
  ],
  "record": {
    "id": "000000f2-0000-0000-0000-000000000000",
    "ownedBy": "user 000000a3-0000-0000-0000-000000000000",
    "businessUnit": "Root",
    "accessOrigin": "PrincipalId is member of team (000000c1-0000-0000-0000-000000000000) who has poa access to object (000000f2-0000-0000-0000-000000000000)",
    "sharedPrincipals": 2,
    "sharesReachingUser": [{ "via": "with team Sales EU", "rights": ["Write", "Delete"] }]
  },
  "columnSecurity": {
    "securedColumns": 2,
    "readable": 1,
    "columns": [
      { "column": "sss_margin", "read": true, "create": false, "update": false, "profiles": ["Margin Readers"] }
    ]
  },
  "notes": [],
  "summary": "**Ana Silva** on **account** record 000000f2-...\n- Allowed: Write\n- Denied: Create, Read, ..."
}
```

At most 5 `paths` per right and 100 secured columns (`columnsTruncated`) are listed.

## Common errors

| Situation | Response |
| --------- | -------- |
| User not found | `{ "error": "User not found: \"...\"", "hint": "Pass the systemuserid, primary email or user name (UPN)..." }` |
| Several users match | Error envelope whose hint lists the matching ids and marks the disabled ones. |
| Table or record not found (HTTP 404) | Error envelope naming which one. |
| Table with no privileges of its own | Error envelope: check the parent table instead. |
| HTTP 403 on users, roles, teams or business units | Error envelope with the Dataverse message and the privileges needed. |
| A platform verdict, shares, hierarchy or column security cannot be read | The rest is still returned, with the reason in `notes`. |
