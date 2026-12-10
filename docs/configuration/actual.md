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
| `actual.init.dataDir` | No | `ACTUAL_DATA_DIR` (`./data` when unset) | Local directory where the Actual Budget API client keeps its copy of the budget. It must lie inside `ACTUAL_DATA_DIR`; a path outside it is not used (see below). Mount it as a volume. |
| `actual.budget.syncId` | Yes | — | Sync ID from **Settings → Show Advanced Settings → Sync ID**. |
| `actual.budget.password` | No | `null` | Budget encryption password (only if you enabled end-to-end encryption on the budget). |

## Data-directory allow-list

`actual.init.dataDir` must lie inside the directory named by the
`ACTUAL_DATA_DIR` environment variable (default: `./data`, which is
`/app/data` in the image). The importer resolves symlinks before it opens
the Actual API. It does not use a path that contains `..`, leads outside
that directory, or is a dangling link. Instead it logs the warning
`actual.init.dataDir is outside ACTUAL_DATA_DIR; using ACTUAL_DATA_DIR instead`
and keeps its copy of the budget in `ACTUAL_DATA_DIR` itself. The import
still runs, because the importer downloads the budget from the server.

To keep that copy somewhere other than `./data`, set `ACTUAL_DATA_DIR` on
the importer to that directory or to a parent of it. For example, for an
existing `/srv/actual-cache` directory:

```yaml
environment:
  ACTUAL_DATA_DIR: /srv/actual-cache
```

Then either leave `dataDir` out, so the importer uses `ACTUAL_DATA_DIR`
itself, or keep the matching config value:

```json
{ "actual": { "init": { "dataDir": "/srv/actual-cache" } } }
```

File logs follow a similar rule with `LOG_DIR` (default: `./logs`): a log
directory outside it is not used, and the log goes only to the container
output.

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
