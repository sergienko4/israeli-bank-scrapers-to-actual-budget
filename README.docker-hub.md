# Israeli Bank Importer

[![Docker Pulls](https://img.shields.io/docker/pulls/sergienko4/israeli-bank-importer)](https://hub.docker.com/r/sergienko4/israeli-bank-importer)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Release](https://img.shields.io/github/v/release/sergienko4/israeli-bank-scrapers-to-actual-budget)](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/releases)

**Automatically import transactions from 17 Israeli banks and credit cards into [Actual Budget](https://actualbudget.org/).**

---

## Quick Start

### Docker Compose (recommended)

```bash
git clone https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget.git
cd israeli-bank-scrapers-to-actual-budget
cp config.json.example config.json   # edit with your credentials
docker compose up -d actual-server   # first-time: open http://localhost:5006
docker compose up -d                 # start the importer
docker compose logs -f
```

### Docker run (single container)

[//]: # (x-release-please-start-version)

```bash
docker pull sergienko4/israeli-bank-importer:v1.46.10

docker run --rm --cap-drop ALL --security-opt no-new-privileges:true \
  -v $(pwd)/config.json:/app/config.json:ro \
  -v $(pwd)/data:/app/data \
  -v $(pwd)/cache:/app/cache \
  -v $(pwd)/logs:/app/logs \
  -e TZ=Asia/Jerusalem \
  -e SCHEDULE="0 */8 * * *" \
  sergienko4/israeli-bank-importer:v1.46.10
```

[//]: # (x-release-please-end)

The container entrypoint is `node dist/Index.js`.

> **Tip:** Images are also published to GitHub Container Registry at
> `ghcr.io/sergienko4/israeli-bank-importer`. GHCR is the primary release
> target and is always in sync; this Docker Hub repository is a best-effort
> mirror that may occasionally lag behind during registry incidents.

---

## Supported Tags

| Tag | Description |
|-----|-------------|
| `v1.x.x` | One tag per release (linux/amd64, linux/arm64); see [Releases](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/releases). There is no `latest` tag and no floating major or minor tag. |

Each tagged release ships with a Software Bill of Materials (SBOM) attached to the GitHub release.

---

## Stay up to date

This Docker Hub repository is a **best-effort mirror** of the canonical GHCR release at `ghcr.io/sergienko4/israeli-bank-importer`. When a Docker Hub mirror push fails (registry incidents, edge-proxy rejects), a tag may temporarily be missing here even though the release has shipped to GHCR and GitHub.

To never miss a release, subscribe to the signals that are **independent of any Docker registry**:

- **GitHub Releases** — [Watch → Custom → Releases](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget) (email + UI notifications on every release).
- **RSS feed** — [`https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/releases.atom`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/releases.atom).
- **Auto-updaters** — watch `ghcr.io/sergienko4/israeli-bank-importer` for new tags (Diun can); Docker Hub backfills on the next successful mirror publish. Each release is published only as a new version tag, so an updater that re-pulls the tag you already run, as Watchtower does, never finds an update.

When the GitHub release exists but `docker pull sergienko4/israeli-bank-importer:<tag>` returns `manifest unknown`, pull the same tag from GHCR:

```bash
docker pull ghcr.io/sergienko4/israeli-bank-importer:<tag>
```

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `TZ` | _(none)_ | Container timezone, e.g. `Asia/Jerusalem` |
| `SCHEDULE` | _(none)_ | Cron expression; omit to run once and exit |
| `CREDENTIALS_ENCRYPTION_PASSWORD` | _(none)_ | Decryption password for encrypted `config.json` / `credentials.json` |
| `DRY_RUN` | `false` | When `true`, scrape banks but skip Actual Budget writes |

---

## Volumes

| Mount | Purpose | Notes |
|-------|---------|-------|
| `/app/config.json` | Bank credentials + Actual Budget connection | Required. Mount read-only (`:ro`) |
| `/app/data` | Actual Budget local sync data | Required for the Actual Budget API client |
| `/app/cache` | Scraper run cache | Recommended for faster re-runs |
| `/app/logs` | Rotating log files (10 MB max, 3-day retention) | Required for the `/logs` Telegram command |

---

## Security

- Runs with no extra Linux capabilities (`--cap-drop ALL`).
- Container runs as the non-root `node` user (UID 1000).

---

## What You Get

- 17 institutions (major Israeli banks + credit cards)
- Telegram bot (`/scan`, `/preview`, `/status`, `/logs`, `/import_receipt` OCR)
- Webhook delivery (Slack, Discord, generic JSON)
- Auto-categorization (`history` or Hebrew → English `translate`)
- Spending watch with payee-filtered thresholds
- Encrypted config (AES-256-GCM + PBKDF2)
- OTP auto-forward guide for Android (MacroDroid); the guide's iPhone (Shortcuts) setup is not automatic

---

## Links

- 📖 **Full documentation:** <https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/>
- 🐙 **GitHub source:** <https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget>
- 🗺️ **Roadmap:** <https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/ROADMAP.md>
- 🔐 **Security policy:** <https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/SECURITY.md>
- 🐛 **Issues:** <https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/issues>

---

## License

[MIT](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/LICENSE) © Israeli Bank Importer Contributors

Maintained by [@sergienko4](https://github.com/sergienko4).
