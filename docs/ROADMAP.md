# Roadmap

What's coming next for Israeli Bank Importer.

Want to suggest a feature? [Open an issue](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/issues).

---

## Setup & Onboarding

Make it easy to go from "I installed Docker" to "my transactions are flowing."

| Feature | Description | Status |
|---------|-------------|--------|
| **Account discovery** | `/discover` bot command. Scrapes all banks and outputs a clean table of account numbers and balances, with ready-to-paste `targets` config snippets. | Planned |

## Daily Use

Turn the Telegram bot from a notification pipe into a proactive financial assistant.

| Feature | Description | Status |
|---------|-------------|--------|
| **On-demand /watch** | Run spending watch rules on-demand via Telegram without triggering a full import. | Planned |
| **Spending summary** | `/summary` bot command. Monthly income/expenses/net, top 5 categories, account balances. Also `/summary week` and `/summary last` for different time ranges. | Planned |
| **Balance alerts** | Per-account balance thresholds. Get notified when checking account drops below 5,000 ILS or credit card exceeds -10,000 ILS. | Planned |

## Data Quality

Cleaner, more accurate imports.

| Feature | Description | Status |
|---------|-------------|--------|
| **Payee normalization** | Rules to clean up messy bank descriptions before import. `"שופרסל דיל-סניף 123-תל אביב"` becomes `"Shufersal"`. Extends existing translate rules. Original payee preserved. | Planned |
| **Transfer detection** | Detect matching debit/credit pairs between own accounts and mark as transfers. Prevents double-counting in spending reports. Configurable date window and minimum amount. | Planned |

## Reliability

Better errors, monitoring, and recovery.

| Feature | Description | Status |
|---------|-------------|--------|
| **Health check endpoint** | HTTP `/health` endpoint for Docker health checks, Uptime Kuma, Kubernetes probes. Returns last run time, next scheduled run, configured banks. | Planned |

---

## Recently Shipped

| Feature | Version |
|---------|---------|
| Actionable error messages, failure-streak warnings, `/retry` (failed banks only) | v1.34.0 |
| Selective bank import (`/scan <bank>`, bank menu) | v1.28.0 |
| Dry run (`DRY_RUN=true`, `/preview`) | v1.25.0 |
| Config validation (`--validate`, `/check_config`) | v1.24.0 |
| Spending watch (configurable rules) | v1.13.0 |
| Auto-register Telegram bot commands | v1.13.0 |
| Simplified CI/CD pipeline | v1.12.3 |
| Dynamic test count badge | v1.12.0 |
| Split config (credentials + settings) | v1.11.0 |
| Encrypted config (AES-256-GCM) | v1.10.0 |
| Auto-categorize transactions (history + translate) | v1.9.0 |
| Telegram HTML parsing fix | v1.9.0 |
| Rate limiting between bank imports | v1.8.x |
| Webhook notifications (Slack, Discord, plain) | v1.8.x |
| Import audit log + /status history | v1.8.x |
| Structured logging (words/json/table/phone) | v1.7.x |
| Telegram bot commands (/scan, /status, /logs, /help) | v1.6.x |
| 2FA via Telegram (OneZero) | v1.5.x |

---

## Not Planned (but considered)

These were evaluated and deprioritized:

| Feature | Reason |
|---------|--------|
| GUI / Web dashboard | Out of scope — this is a Docker CLI tool. Use Actual Budget's UI. |
| Google Sheets export | Adds OAuth2 dependency. Consider [Moneyman](https://github.com/daniel-hauser/moneyman) instead. |
| YNAB export | This project targets Actual Budget. Consider [Caspion](https://github.com/brafdlog/caspion) for YNAB. |
| LLM categorization | Consider [actual-ai](https://github.com/sakowicz/actual-ai) as a companion Docker service. |
| GitHub Actions deployment | Security concern with bank credentials in GitHub Secrets. |

---

*Last updated: 2026-12-15*
