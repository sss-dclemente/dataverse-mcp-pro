# list_agents

Lists the Copilot Studio agents stored in the environment: who can talk to each
one, what it can reach, and on whose connection.

It reads the `bot` and `botcomponent` tables, and connection references and
owners for names. Tools, HTTP calls and knowledge come from the saved definition
of each component, which can be ahead of the published version.

| Flag | Severity | Meaning |
| ---- | -------- | ------- |
| `no-authentication` | high | Users are not asked to sign in. |
| `maker-connection` | medium, high without sign-in | A tool runs on the maker's connection, so every user gets the maker's access through it. |
| `multitenant` | medium | Users from other tenants can use the agent. |
| `http-request` | medium | The agent calls HTTP endpoints directly. |
| `owner-disabled` | medium | The owner is a disabled user. |
| `autonomous` | low | An external trigger starts it without a user. |

Every flag is `low` on an agent that was never published. Severities do not know
what data the agent reaches.

**Not covered:** channels, who an agent is shared with, shared component
collections, and Microsoft 365 agents stored outside Dataverse. Only agents the
connecting user can read are listed.

Read-only: every request is a `GET`. Query strings are removed from URLs, because
they can carry keys.

## Inputs

| Name        | Type    | Required | Default | Description                                               |
| ----------- | ------- | -------- | ------- | --------------------------------------------------------- |
| `maxAgents` | integer | no       | `200`   | Most agents to read, 1–500. `truncated` when there are more. |

## Example call

```json
{ "name": "list_agents", "arguments": {} }
```

## Example output

```json
{
  "count": 1,
  "summary": {
    "published": 1, "noAuthentication": 1, "makerConnection": 1, "httpRequest": 1,
    "autonomous": 0, "ownerDisabled": 0, "notAssessed": 0
  },
  "agents": [
    {
      "id": "00000001-0000-4000-8000-000000000000",
      "name": "Support",
      "schemaName": "new_support",
      "active": true,
      "managed": false,
      "publishedOn": "2026-11-01T10:00:00Z",
      "owner": { "id": "00000091-0000-4000-8000-000000000000", "name": "Ana" },
      "authentication": "none",
      "access": "any",
      "orchestration": "generative",
      "usesModelKnowledge": false,
      "capabilities": {
        "components": 3,
        "tools": [
          {
            "name": "Send mail",
            "action": "InvokeConnectorTaskAction",
            "operationId": "SendEmailV2",
            "connector": "shared_office365",
            "connectionReference": "new_mail",
            "runsAs": "maker"
          }
        ],
        "toolCount": 1,
        "makerConnectionTools": 1,
        "httpRequests": 1,
        "httpHosts": ["api.contoso.com"],
        "knowledge": [
          { "name": "Handbook", "kind": "SharePointSearchSource", "site": "https://contoso.sharepoint.com/sites/HR" }
        ],
        "knowledgeCount": 1,
        "files": 0,
        "triggers": [],
        "triggerCount": 0
      },
      "flags": [
        { "severity": "high", "flag": "no-authentication", "evidence": "Users are not asked to sign in." }
      ]
    }
  ],
  "notes": ["Only agents the connecting user can read are listed. ..."]
}
```

`runsAs: null` means the definition does not say, not that it is safe. Lists hold
at most 50 entries; the counts beside them are complete. `unreadableComponents`
counts definitions whose format was not recognised.

## Common errors

| Situation | Response |
| --------- | -------- |
| No agent readable | `count: 0` with a hint about read access. Not an error. |
| Components not readable, too many, or out of time | The agents affected have `capabilities: null`, with the reason in `notes`. |
| Owners or connection references not readable | Names come back `null`, with the reason in `notes`. |
| HTTP 403 on agents | Error envelope with the privileges needed. |
| HTTP 404 on agents | Error envelope: Copilot Studio is not installed here. |
