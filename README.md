# Israeli Bank Importer

<!-- meta:badges:start -->
[![PR Pipeline](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/actions/workflows/pr.yml/badge.svg)](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/actions/workflows/pr.yml)
[![Release](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/actions/workflows/release.yml/badge.svg)](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Docker Pulls](https://img.shields.io/docker/pulls/sergienko4/israeli-bank-importer)](https://hub.docker.com/r/sergienko4/israeli-bank-importer)
[![Node.js](https://img.shields.io/badge/node-24.11%2B-brightgreen)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-blue)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/endpoint?url=https%3A%2F%2Fgist.githubusercontent.com%2Fsergienko4%2F2860e2ffec3d5919e4b658fed5ce4e5e%2Fraw%2Factual-budget-importer-test-count.json)](#contributing)
[![E2E](https://img.shields.io/endpoint?url=https%3A%2F%2Fgist.githubusercontent.com%2Fsergienko4%2F2860e2ffec3d5919e4b658fed5ce4e5e%2Fraw%2Factual-budget-importer-e2e-count.json)](#contributing)
<!-- meta:badges:end -->

**Automatically import transactions from 17 Israeli banks and credit cards into [Actual Budget](https://actualbudget.org/).**

Powered by [**@sergienko4/israeli-bank-scrapers**](https://github.com/sergienko4/israeli-bank-scrapers) (fork of [eshaham/israeli-bank-scrapers](https://github.com/eshaham/israeli-bank-scrapers) with direct HTTP scrapers across all 17 institutions).

📖 **Full documentation:** <https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/>

---

## TL;DR Quick Start

```bash
git clone https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget.git
cd israeli-bank-scrapers-to-actual-budget
cp config.json.example config.json
# edit config.json with your bank credentials + actualAccountId
docker compose up -d actual-server   # first-time: open http://localhost:5006
docker compose up -d                 # start the importer
docker compose logs -f
```

**Windows:** replace `$(pwd)` with `"C:\path\to\config.json"` in `docker run` examples.

See [Quick Start guide](https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/getting-started/quick-start/) for the full walk-through.

---

## Supported Banks

<!-- meta:supported-banks:start -->
| # | Institution | Config key | Login fields |
|---|-------------|-----------|--------------|
| 1 | Bank Hapoalim | `hapoalim` | userCode, password |
| 2 | Bank Leumi | `leumi` | username, password |
| 3 | Discount Bank | `discount` | id, password, num |
| 4 | Mizrahi Tefahot | `mizrahi` | username, password |
| 5 | Mercantile | `mercantile` | id, password, num |
| 6 | Otsar Hahayal | `otsarHahayal` | username, password |
| 7 | Beinleumi | `beinleumi` | username, password |
| 8 | Massad | `massad` | username, password |
| 9 | Yahav | `yahav` | username, nationalID, password |
| 10 | Pagi | `pagi` | username, password |
| 11 | One Zero | `oneZero` | email, password, phoneNumber |
| 12 | Visa Cal | `visaCal` | username, password |
| 13 | Max (Leumi Card) | `max` | username, password, id |
| 14 | Isracard | `isracard` | id, card6Digits, password |
| 15 | Amex | `amex` | id, card6Digits, password |
| 16 | PayBox (by Discount Bank) | `paybox` | phoneNumber |
| 17 | Pepper (by Bank Leumi) | `pepper` | phoneNumber, password |
<!-- meta:supported-banks:end -->

See per-bank pages: [Banks index](https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/banks/) · [docs/banks/](docs/banks/).

> **Scraper 8.7.1 compatibility.** Phone-based bank configs now reject
> non-Israeli numbers before login. API-direct scrapers also report when they
> cannot prove the full requested date window; the importer warns once per bank
> and continues with the available transactions. Pepper skips unsupported
> products, principally non-ILS accounts, instead of failing the entire scrape.

<!-- MD028: separates two independent upgrade notes -->

> **Upgrade note — credit-card signs (scraper 8.6.7).** Card issuers (Visa Cal,
> Max, Isracard, Amex) now emit charges as negative amounts at the source, so
> this importer no longer flips them. Card charges keep landing as outflows and
> existing rows are untouched, because the `imported_id` hash is unchanged.
>
> One exception: Visa Cal refunds were previously recorded with the wrong sign
> (as spend instead of income). They are now correct, but the corrected row has
> a different `imported_id`, so it imports alongside the old wrong row. After
> your first import on 8.6.7, run the cleanup command to list and remove them:
>
> [//]: # (x-release-please-start-version)
>
> ```bash
> # Report only — lists suspected stale rows, changes nothing
> docker run --rm --cap-drop ALL --security-opt no-new-privileges:true \
>   -v "$PWD/config.json:/app/config.json:ro" \
>   ghcr.io/sergienko4/israeli-bank-importer:v1.46.10 --cleanup-card-refunds
>
> # Delete them once you have reviewed the list
> docker run --rm --cap-drop ALL --security-opt no-new-privileges:true \
>   -v "$PWD/config.json:/app/config.json:ro" \
>   ghcr.io/sergienko4/israeli-bank-importer:v1.46.10 --cleanup-card-refunds --confirm
> ```
>
> [//]: # (x-release-please-end)
>
> The command only inspects credit-card accounts, and only ever deletes the
> wrongly-signed row of a matched pair. A genuine same-day, same-merchant
> purchase and refund of equal value is indistinguishable from a stale pair,
> so review the report before passing `--confirm`. Accounts shared with a
> non-card bank are skipped, because a pair found there cannot be attributed
> to a card issuer.

<!-- MD028: separates two independent upgrade notes -->

> **Upgrade note — Hapoalim signs (scraper 8.6.10).** Bank Hapoalim reports the
> direction of a transaction in a separate field that earlier scraper versions
> did not read, so **every Hapoalim charge was imported as income**. Charges now
> import as outflows, and new imports are correct from the first run on this
> version.
>
> Rows already in your budget are not rewritten, and they are wrong in two
> different ways: recent ones gain a corrected duplicate alongside the original,
> while older ones are matched on the bank's reference number and silently keep
> the wrong amount with no duplicate to notice. Spending alerts will also start
> counting Hapoalim spending they previously ignored.
>
> `--cleanup-card-refunds` does **not** apply here — it assumes the opposite
> polarity and would delete the corrected row. See
> [docs/UPGRADING.md](docs/UPGRADING.md) for how to fix the affected rows.


---

## Features

- 🏦 17 banks and credit cards (major Israeli institutions + cards)
- 🤖 Telegram bot: `/scan`, `/preview`, `/status`, `/logs`, `/import_receipt` (OCR)
- 📥 Webhook delivery (Slack, Discord, generic JSON)
- 🏷️ Auto-categorization (`history` / `translate` Hebrew → English)
- 🚨 Spending watch with payee filters and threshold alerts
- 🔐 Encrypted config (AES-256-GCM + PBKDF2 derivation)
- 🖥️ Optional web config portal (mobile + desktop; password/Google/both auth)
- 📱 Companion [mobile app](https://github.com/sergienko4/israeli-bank-importer-app) — edit config and approve bank OTP codes from your phone
- 📤 OTP delivery via the mobile app (no Telegram) or SMS auto-forward (Android MacroDroid)
- ⏰ Cron-based scheduling (Docker, VM, Synology, Oracle Cloud, Kubernetes)
- ⚡ Direct HTTP scraping across all institutions (no headless browser overhead)
- 🛡️ Read-only config mounts, non-root container, zero telemetry

---

## Config clients: web portal & mobile app

Manage your importer without hand-editing `config.json`:

- **Web config portal** — a browser UI the importer serves when `portal.enabled` is set (password / Google / both auth), for editing config, banks, and targets on desktop or mobile. See the [Config portal docs](https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/configuration/portal/).
- **Mobile app** ([`israeli-bank-importer-app`](https://github.com/sergienko4/israeli-bank-importer-app)) — a native iOS/Android client that talks to your importer's portal API over a private network (Tailscale/VPN). It edits the same config **and can receive bank OTP codes directly**, so you can retire the Telegram OTP relay. Switch the OTP channel to **App** from the app itself; see [OTP delivery](docs/OTP-AUTOFORWARD.md#alternative-native-app-otp-no-telegram).

---

<details>
<summary><b>Minimal config example</b></summary>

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

Full reference: [Configuration docs](https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/getting-started/configuration/).

</details>

<details>
<summary><b>Telegram bot setup (3 steps)</b></summary>

1. Chat with [@BotFather](https://t.me/BotFather) → `/newbot` → copy the token.
2. Add the bot to a group or chat with [@userinfobot](https://t.me/userinfobot) for your chat ID. In a group, list the user IDs of everyone who may control the bot in `allowedUserIds`.
3. Add the credentials to `config.json`:

```json
"notifications": {
  "enabled": true,
  "telegram": {
    "botToken": "123456789:ABCDefGHijKlMnOpQrStUvWxYz",
    "chatId": "-1001234567890",
    "allowedUserIds": [],
    "messageFormat": "compact",
    "showTransactions": "new",
    "listenForCommands": true,
    "enableReceiptImport": false
  }
}
```

Full bot setup, commands, and OCR receipt import: [Telegram docs](https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/notifications/telegram/).

</details>

<details>
<summary><b>Docker run (single container)</b></summary>

[//]: # (x-release-please-start-version)

```bash
docker pull ghcr.io/sergienko4/israeli-bank-importer:v1.46.10
# or
docker pull sergienko4/israeli-bank-importer:v1.46.10

docker run --rm --cap-drop ALL --security-opt no-new-privileges:true \
  -v $(pwd)/config.json:/app/config.json:ro \
  -v $(pwd)/data:/app/data \
  -v $(pwd)/cache:/app/cache \
  -v $(pwd)/logs:/app/logs \
  -e TZ=Asia/Jerusalem \
  -e SCHEDULE="0 */8 * * *" \
  ghcr.io/sergienko4/israeli-bank-importer:v1.46.10
```

[//]: # (x-release-please-end)

The container entrypoint is `node dist/Index.js`. Full Docker options: [Docker run guide](https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/deployment/docker-run/).

</details>

<details>
<summary><b>Tech stack</b></summary>

<!-- meta:tech-stack:start -->
- **Node.js** >=24.11.0 (Docker base: `node:26-slim`)
- **TypeScript** ^6.0.3 (strict mode, ES2022)
- **Vitest** ^5.0.0 (v8 coverage)
- **Scraper** [`@sergienko4/israeli-bank-scrapers`](https://github.com/sergienko4/israeli-bank-scrapers) ^10.1.3
- **Actual Budget API** `@actual-app/api` ^26.10.0
<!-- meta:tech-stack:end -->

</details>

<details>
<summary><b>Docker image</b></summary>

<!-- meta:docker-image:start -->
Images are published to two registries (multi-arch: `linux/amd64`, `linux/arm64`), tagged only with the release version (`vX.Y.Z`). No `latest` or floating `vX` / `vX.Y` tag is published.

**GHCR (primary, always available):**

```bash
docker pull ghcr.io/sergienko4/israeli-bank-importer:v1.x.x
```

**Docker Hub (mirror, best-effort):**

```bash
docker pull sergienko4/israeli-bank-importer:v1.x.x
```

Replace `v1.x.x` with a release tag from [GHCR](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/pkgs/container/israeli-bank-importer) or [Docker Hub](https://hub.docker.com/r/sergienko4/israeli-bank-importer/tags).
<!-- meta:docker-image:end -->

Multi-arch images (`linux/amd64`, `linux/arm64`) are published per release.
GHCR is the canonical publish target and is always in sync with releases; Docker Hub is a best-effort mirror that may lag during registry incidents.

To never miss a release, subscribe to signals that are independent of any Docker registry:

- **GitHub Releases** — [Watch → Custom → Releases](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget) for email + UI notifications.
- **RSS feed** — [`releases.atom`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/releases.atom).
- **Auto-updaters** — watch `ghcr.io/sergienko4/israeli-bank-importer` for new tags (Diun can). Each release is published only as a new version tag, so an updater that re-pulls the tag you already run, as Watchtower does, never finds an update.

</details>

<details>
<summary><b>Local development</b></summary>

```bash
nvm use                 # Node 26 (.nvmrc included; engines floor is 24.11)
npm ci
npm run build
npm test                # unit tests + coverage (config/vitest.config.ts)
npm run test:unit       # explicit unit run
npm run test:e2e:mock   # Dockerized mocked E2E (no real banks)
npm run camoufox:install # install the pinned Camoufox browser; rerun when config/camoufox-pin.json changes (required before portal E2E)
npm run test:e2e:portal # real-browser portal E2E suite (Camoufox)
npm run docs:serve      # http://127.0.0.1:8000 — MkDocs Material preview
```

Local verification is split across two git hooks. **Pre-commit** runs 6 gates on what you are committing (incremental type-check on `src/`, ESLint and Biome on staged files, config-structure, allowScripts pins, PII scan) — roughly 9s with warm caches. **Pre-push** runs 7 whole-repo gates (`type-check:test`, `type-check:e2e`, TypeDoc validation, uncached ESLint, markdownlint, circular-dep, coupling regression) — roughly 45s, once per push instead of once per commit. The build, `npm audit`, unit-test, Docker image build, Trivy, Semgrep, link-check, ESLint-canary, manifest, mocked + Telegram E2E, and CodeQL gates run in CI only. Plan PRs accordingly. The decoupling baseline is captured at `tests/coupling-baseline.json` and regenerated via `npm run coupling:report`; CI fails on any new file scoring >= 8 (see `scripts/coupling-scanner.cjs`).

</details>

---

## Upgrade notes

Most releases need nothing beyond pulling the new version tag. Releases that require you to change your configuration first are listed in [docs/UPGRADING.md](docs/UPGRADING.md). Currently:

- **1.46.0** — the config portal does not start while `portal.sessionSecret` is still the example value. Upgrade the importer and the portal together. After the upgrade every browser signs in to the portal once, and each phone must tap **Disconnect** and sign in again in the app before it gets push notifications. A Telegram group where you send the bot commands or answer 2FA prompts needs `allowedUserIds`. A data or log path that contains `..` or lies outside `ACTUAL_DATA_DIR` or `LOG_DIR` is not used: with a warning, the importer keeps its copy of the budget in `ACTUAL_DATA_DIR` and writes logs only to the container output. Other pages can no longer show the portal in a frame.
- **1.42.12** — `PORTAL_TRUST_PROXY` no longer accepts a proxy hop count. Deployments running the config portal behind a reverse proxy with `PORTAL_TRUST_PROXY=1` (the value previously recommended for `tailscale serve`) must name the proxy's address instead, e.g. `loopback`. Left unchanged the portal still runs, but it credits every request to the proxy, so all callers share one rate-limit bucket and one busy device can lock everyone out of login.

---

## Documentation

| Topic | Link |
|-------|------|
| Quick start | <https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/getting-started/quick-start/> |
| Per-bank options | <https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/banks/> |
| Configuration reference | <https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/getting-started/configuration/> |
| Config portal | <https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/configuration/portal/> |
| Mobile app (config + OTP) | <https://github.com/sergienko4/israeli-bank-importer-app> |
| OTP delivery (app or Telegram) | [docs/OTP-AUTOFORWARD.md](docs/OTP-AUTOFORWARD.md) |
| Telegram & webhooks | <https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/notifications/telegram/> |
| Deployment guides | <https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/deployment/docker-compose/> |
| Architecture | <https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/architecture/> |
| Release &amp; deployment | [docs/architecture/release-pipeline.md](docs/architecture/release-pipeline.md) |
| Troubleshooting | <https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/troubleshooting/> |
| Upgrade notes (breaking changes) | [docs/UPGRADING.md](docs/UPGRADING.md) |
| Security | [docs/SECURITY.md](docs/SECURITY.md) |
| Contributing | [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) |
| Code guidelines | [docs/GUIDELINES.md](docs/GUIDELINES.md) |
| Roadmap | [docs/ROADMAP.md](docs/ROADMAP.md) |
| API (TypeDoc) | <https://sergienko4.github.io/israeli-bank-scrapers-to-actual-budget/api/> |

---

## Contributing

Contributions welcome! See [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) and the [Code Guidelines](docs/GUIDELINES.md). All contributors agree to the [Code of Conduct](docs/CODE_OF_CONDUCT.md).

---

## License

[MIT](LICENSE) © Israeli Bank Importer Contributors.

## Support

- 🐛 [Open an issue](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/issues)
- 💬 [Issue tracker](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/issues)
- 📦 [Releases](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/releases)
