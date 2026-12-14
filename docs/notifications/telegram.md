# Telegram Bot

Get import summaries and error alerts via Telegram after each run. Optionally control the importer with commands (`/scan`, `/preview`, `/status`, `/logs`, `/import_receipt` OCR).

## Step 1 — Create a Telegram bot (2 minutes)

1. Open Telegram → search for [**@BotFather**](https://t.me/BotFather) → start a chat.
2. Send `/newbot`.
3. Choose a name and username (must end in `bot`).
4. Copy the **bot token**, e.g. `123456789:ABCDefGHijKlMnOpQrStUvWxYz`.

## Step 2 — Get your chat ID (1 minute)

- **Personal chat:** message [**@userinfobot**](https://t.me/userinfobot) — it replies with your ID, which is also your chat ID.
- **Group:** add the bot to the group, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and look for `"chat":{"id":-100...}`. Also collect the user ID of everyone who should control the bot — see [Who can control the bot](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/notifications/telegram.md#who-can-control-the-bot).

## Step 3 — Add to `config.json`

```json
"notifications": {
  "enabled": true,
  "maxTransactions": 5,
  "telegram": {
    "botToken": "YOUR_BOT_TOKEN",
    "chatId": "YOUR_CHAT_ID",
    "allowedUserIds": [],
    "messageFormat": "compact",
    "showTransactions": "new",
    "listenForCommands": true,
    "enableReceiptImport": false
  }
}
```

| Option | Values | Default | Description |
|--------|--------|---------|-------------|
| `maxTransactions` | `1`–`25` | `5` | Max transactions per account in notifications (set at `notifications` level, not inside `telegram`) |
| `messageFormat` | `summary`, `compact`, `ledger`, `emoji` | `summary` | See [Message formats](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/notifications/message-formats.md) |
| `showTransactions` | `new`, `all`, `none` | `new` | Transaction detail level |
| `listenForCommands` | `true` or `false`, without quotes | `false` | Enable bot commands (long-polling) |
| `enableReceiptImport` | `true` or `false`, without quotes | `false` | Enable `/import_receipt` for OCR receipt import |
| `allowedUserIds` | numeric Telegram user IDs | none | Who may control the bot in a group chat. See [Who can control the bot](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/notifications/telegram.md#who-can-control-the-bot) |

## Bot commands

When `listenForCommands` is `true`:

| Command | Action |
|---------|--------|
| `/scan` | Run bank import now |
| `/scan bankName` | Import a single bank, e.g. `/scan discount` |
| `/retry` | Re-import only banks that failed in the last run |
| `/preview` | Dry-run: scrape banks and show what would be imported (no writes) |
| `/status` | Show last 5 imports with transaction counts and duration |
| `/check_config` | Validate config (offline + online checks) |
| `/watch` | Show current spending-watch totals |
| `/logs` | Show recent log entries (default: 50, requires `logConfig.logDir`) |
| `/logs N` | Show last N entries (max 150) |
| `/import_receipt` | Start a receipt-photo OCR import flow (requires `enableReceiptImport: true`) |
| `/help` | List all commands |

The bot listens **alongside** the cron scheduler. If an import is already running, an incoming `/scan` waits instead of starting a duplicate. Error messages include actionable advice (e.g. "Bank requires password change — update password on bank website"). Banks that fail 3+ times in a row get escalated warnings.

If handling a message or button press fails, the bot tries it again after 5 seconds and then after another 10. If the third try also fails, it skips that request and tries to reply "⚠️ That request could not be completed. Send it again if you still need it." Later commands are still answered, even if that reply cannot be sent. An import is not retried this way: it reports its own result.

## Who can control the bot

The bot acts only on messages from people allowed to use it: commands, inline-button presses, receipt photos and replies to a 2FA prompt. It ignores everyone else without replying.

- **Personal chat:** you, the chat's own user, are always allowed. Nothing to configure.
- **Group:** only the users listed in `allowedUserIds`. List yourself too.

```json
"telegram": {
  "chatId": "-1001234567890",
  "allowedUserIds": [123456789, 987654321]
}
```

Each person gets their numeric ID from [@userinfobot](https://t.me/userinfobot). A username such as `@name` is not an ID, and config validation rejects it.

Edits to `allowedUserIds`, in the portal or in `config.json`, apply without a restart. Commands use the new list from the next message. A 2FA prompt uses the list that was current when its import started.

Messages sent anonymously on behalf of the group, by a channel, or by any bot are always ignored, so send commands and 2FA codes as yourself. When `chatId` is a group and `allowedUserIds` lists no numeric user ID while commands are on or a bank uses `twoFactorAuth`, the importer logs a warning at startup.

## Receipt Import (OCR)

Import transactions directly from receipt photos.

**Flow:**

1. Send `/import_receipt` to the bot.
2. Take a photo of your receipt and send it.
3. The bot extracts date, amount, and merchant using OCR.
4. **Smart match:** if a previous transaction has the same payee, the bot suggests the same account + category.
5. Select account and category via inline buttons.
6. Transaction is imported into Actual Budget.

**Enable in `config.json`:**

```json
"telegram": {
  "listenForCommands": true,
  "enableReceiptImport": true
}
```

**OCR details:**

- Engine: [tesseract.js](https://github.com/naptha/tesseract.js) (Hebrew + English).
- Preprocessing: [sharp](https://sharp.pixelplumbing.com/) (resize 1500 px, greyscale, threshold).
- Accuracy: ~81 % confidence on Hebrew receipts after preprocessing.
- Priority extraction: `לתשלום` (total) > `סה"כ` (subtotal) > `₪` prefix > largest formatted number.
- No temp files: photo processed as in-memory `Buffer`. OCR language data cached in `./data/tesseract/`.
- The first receipt downloads the language data (about 6 MB) into that folder; later receipts read it from there. If the folder cannot be created, OCR still works but downloads the data for every receipt, and the log warns `OCR cache directory unavailable` with the cause. Check that the data folder (`/app/data` in Docker) is writable.
- 2-minute timeout auto-cancels abandoned flows.
- A photo that fails to download, or whose menu fails to send, is tried again, as any failed message is: the flow keeps waiting for the photo until its menu is sent. The waits before those tries count toward the 2-minute timeout: if the flow times out first, the bot stops waiting for that photo, and you need to send `/import_receipt` and the photo again.

## Disable the bot

Set `"enabled": false` or remove the `notifications` section entirely.

## See also

- [Message formats](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/notifications/message-formats.md) — every layout illustrated
- [Webhooks](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/notifications/webhooks.md) — Slack / Discord / generic JSON
- [OTP auto-forward](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/OTP-AUTOFORWARD.md) — automate 2FA from your phone
