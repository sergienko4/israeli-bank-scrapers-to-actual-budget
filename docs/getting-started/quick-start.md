# Quick Start

Install [Actual Budget](https://actualbudget.org/) first (a server URL, a budget password, and a sync ID are required). Then:

## 1. Install Docker

- **Windows / macOS:** [Docker Desktop](https://www.docker.com/products/docker-desktop/)
- **Linux:** `sudo apt install docker.io docker-compose`

## 2. Create your config

You don't need to clone the repo — the importer runs from a published Docker image. Create a deploy folder with a `config/` subdirectory (the bundled compose mounts `./config` as a directory, so `config.json` lives **inside** it):

```bash
mkdir -p my-importer/config && cd my-importer
curl -o docker-compose.yml https://raw.githubusercontent.com/sergienko4/israeli-bank-scrapers-to-actual-budget/main/docker-compose.yml
curl -o config/config.json https://raw.githubusercontent.com/sergienko4/israeli-bank-scrapers-to-actual-budget/main/config.json.example
```

Edit `config/config.json`:

```json
{
  "actual": {
    "init": {
      "serverURL": "http://actual-server:5006",
      "password": "your_actual_password",
      "dataDir": "./data"
    },
    "budget": {
      "syncId": "your_sync_id_uuid",
      "password": null
    }
  },
  "delayBetweenBanks": 0,
  "banks": {
    "discount": {
      "id": "123456789",
      "password": "bank_password",
      "num": "ABC123",
      "daysBack": 14,
      "targets": [{
        "actualAccountId": "uuid-from-actual",
        "reconcile": true,
        "accounts": "all"
      }]
    }
  }
}
```

**Where to find values:**

| Field | Where |
|-------|-------|
| `serverURL` | Your Actual Budget server URL — inside docker-compose use `http://actual-server:5006` |
| `password` | Actual Budget server password |
| `syncId` | Actual Budget → Settings → Show Advanced Settings → Sync ID |
| `actualAccountId` | Open an account in Actual Budget → copy the UUID from the URL |
| Bank credentials | Same as you use on the bank's website |

## 3. Run with Docker Compose (recommended)

```bash
docker compose up -d actual-server   # first run: open http://localhost:5006
docker compose up -d                 # start everything
docker compose logs -f               # tail logs
docker compose pull && docker compose up -d   # update after setting the new tag
docker compose down                  # stop
```

The bundled `docker-compose.yml` starts **both** Actual Budget and the importer. Inside the compose network, use `http://actual-server:5006`.

The importer's image is pinned to a release tag. Images are tagged only by version, with no `latest` tag, so to update, set the importer's `image:`, and the portal's if you run it, to the new release's tag, then pull and start.

## 4. Or with a single container

[//]: # (x-release-please-start-version)

=== "Linux / macOS"

    ```bash
    docker run --rm --cap-drop ALL --security-opt no-new-privileges:true \
      -v $(pwd)/config:/app/config:ro \
      -e CONFIG_PATH=/app/config/config.json \
      -v $(pwd)/data:/app/data \
      -v $(pwd)/cache:/app/cache \
      -v $(pwd)/logs:/app/logs \
      -e TZ=Asia/Jerusalem \
      -e SCHEDULE="0 */8 * * *" \
      sergienko4/israeli-bank-importer:v1.46.10
    ```

=== "Windows (PowerShell)"

    ```powershell
    docker run --rm --cap-drop ALL --security-opt no-new-privileges:true `
      -v "${PWD}\config:/app/config:ro" `
      -e CONFIG_PATH=/app/config/config.json `
      -v "${PWD}\data:/app/data" `
      -v "${PWD}\cache:/app/cache" `
      -v "${PWD}\logs:/app/logs" `
      -e TZ=Asia/Jerusalem `
      -e SCHEDULE="0 */8 * * *" `
      sergienko4/israeli-bank-importer:v1.46.10
    ```

[//]: # (x-release-please-end)

The image entrypoint is `node dist/Index.js`. See [Docker run options](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/deployment/docker-run.md) for the full reference.

## 5. Verify

- Open Actual Budget → confirm transactions appear.
- Tail `docker compose logs -f` (or `docker logs israeli-bank-importer`) — you should see one block per configured bank ending with `Bank ✅` or an actionable error.
- If notifications are enabled, the Telegram bot will reply to `/status`.

## Next steps

- [Add more banks](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/index.md)
- [Set the schedule](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/scheduling.md)
- [Set up the Telegram bot](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/notifications/telegram.md)
- [Auto-forward OTP codes](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/OTP-AUTOFORWARD.md)
- [Encrypt your config](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/encrypted-config.md)
