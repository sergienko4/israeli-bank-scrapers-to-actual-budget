# Actual Budget Connection

Configure how the importer talks to your Actual Budget server.

```json
"actual": {
  "init": {
    "serverURL": "http://actual-server:5006",
    "password": "your_server_password",
    "dataDir": "./data"
  },
  "budget": {
    "syncId": "uuid-from-settings",
    "password": null
  }
}
```

| Option | Required | Default | Description |
|--------|----------|---------|-------------|
| `actual.init.serverURL` | Yes | — | Actual Budget server URL. Inside docker-compose: `http://actual-server:5006`. From outside the compose network: `http://localhost:5006` or your remote URL. |
| `actual.init.password` | Yes | — | Server password (the one you set when you first opened Actual Budget). |
| `actual.init.dataDir` | No | `./data` | Local directory used by the Actual Budget API client for sync state. Must stay under `ACTUAL_DATA_DIR` (default `./data`); mount it as a volume. |
| `actual.budget.syncId` | Yes | — | Sync ID from **Settings → Show Advanced Settings → Sync ID**. |
| `actual.budget.password` | No | `null` | Budget encryption password (only if you enabled end-to-end encryption on the budget). |

## Data-directory allow-list

`actual.init.dataDir` must stay inside the directory named by the
`ACTUAL_DATA_DIR` environment variable (default: `./data`). The importer
resolves symlinks and rejects `..`, absolute escapes, and dangling links
before it contacts the Actual API.

If sync state lives somewhere other than `./data`, set the same base in
**both** the importer and portal processes. For example, for an existing
`/srv/actual-cache` directory:

```yaml
environment:
  ACTUAL_DATA_DIR: /srv/actual-cache
```

Keep the matching config value:

```json
{ "actual": { "init": { "dataDir": "/srv/actual-cache" } } }
```

Without the matching `ACTUAL_DATA_DIR`, an upgrade rejects the path rather
than reading outside the configured base. File logs follow the same rule with
`LOG_DIR` (default: `./logs`).

## Where to find values

| Field | Where |
|-------|-------|
| `serverURL` | Your Actual Budget server's address |
| `password` | Server password (set during first run) |
| `syncId` | Actual Budget → Settings → Show Advanced Settings → Sync ID |
| `actualAccountId` | Open an account in Actual Budget → copy the UUID from the URL |

## First-time setup

If you don't have an Actual Budget instance yet, the bundled `docker-compose.yml` brings one up:

```bash
docker compose up -d actual-server
# Open http://localhost:5006
# Sign in or create your account
# Create a budget
# Settings → Show Advanced Settings → Sync ID → copy
# Settings → Show Advanced Settings → Reset sync (if needed)
```

Use the copied Sync ID as `actual.budget.syncId`.
