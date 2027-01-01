# Synology (Container Manager)

Synology's **Container Manager** package (formerly Docker) runs the importer image directly. This guide walks through the UI workflow — no SSH required.

## Prerequisites

- DSM 7.2+ with **Container Manager** installed.
- A Synology user with admin rights.
- A folder on the volume (e.g. `/volume1/docker/actual-importer/`) for config + persistent state.

## Step 1 — Prepare folders

In **File Station**, create:

```text
/volume1/docker/actual-importer/
├── config.json
├── data/
├── cache/
└── logs/
```

Edit `config.json` with your bank credentials. See [Quick Start](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/getting-started/quick-start.md) for the schema.

## Step 2 — Pull the image

[//]: # (x-release-please-start-version)

In **Container Manager** → **Registry** → search `sergienko4/israeli-bank-importer` → **Download** → choose the newest version tag, for example `v1.46.10`. Images are tagged only by version; there is no `latest` tag.

[//]: # (x-release-please-end)

## Step 3 — Create the project

Container Manager's single-container wizard cannot block privilege escalation, so create a **Project** instead: it runs a Compose file, which can.

**Container Manager** → **Project** → **Create**:

- **Project name:** `actual-importer`
- **Path:** `/volume1/docker/actual-importer`
- **Source:** **Create docker-compose.yml**, then paste:

```yaml
services:
  importer:
    image: sergienko4/israeli-bank-importer:v1.46.10  # x-release-please-version
    container_name: israeli-bank-importer
    restart: unless-stopped
    cap_drop:
      - ALL                     # no Linux capability: the importer needs none
    security_opt:
      - no-new-privileges:true  # block setuid privilege escalation
    environment:
      - TZ=Asia/Jerusalem
      - SCHEDULE=0 */8 * * *    # or your chosen cron
    volumes:
      - /volume1/docker/actual-importer/config.json:/app/config.json:ro
      - /volume1/docker/actual-importer/data:/app/data
      - /volume1/docker/actual-importer/cache:/app/cache
      - /volume1/docker/actual-importer/logs:/app/logs
```

Keep `cap_drop` and `security_opt`: the importer runs as a non-root user, so they cost nothing and limit what a compromised process can do.

If Actual Budget runs on the same NAS, add its service to this project, as the [Docker Compose](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/deployment/docker-compose.md) guide does, so the importer reaches it by service name.

## Step 4 — Start

Finish the wizard and choose to start the project. The container should show **Running**.

Tail logs via **Container** → select → **Details** → **Log**.

## Update

Images are tagged only by version, so an update means moving the project to the new release's tag:

1. **Project** → select `actual-importer` → **Stop**.
2. In the project's YAML, set `image:` to the new release's tag.
3. **Build** to download the new image and re-create the container, then **Start**.

## See also

- [Docker run reference](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/deployment/docker-run.md)
- [Scheduling](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/scheduling.md)
- [Logging](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/logging.md)
