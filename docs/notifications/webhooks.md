# Webhooks

Send import summaries to any HTTP endpoint — Slack, Discord, or a generic JSON consumer.

```json
"notifications": {
  "enabled": true,
  "webhook": {
    "url": "https://hooks.slack.com/services/T.../B.../...",
    "format": "slack"
  }
}
```

| Format | Target | Payload shape |
|--------|--------|---------------|
| `slack` | Slack Incoming Webhook | `{ "text": "✅ *Import Summary*..." }` |
| `discord` | Discord Webhook | `{ "content": "✅ **Import Summary**...", "allowed_mentions": { "parse": [] } }` |
| `plain` | Any HTTP endpoint | `{ "event": "import_complete", "totalTransactions": 5, ... }` |

Webhooks can run **alongside** the Telegram bot — both channels fire independently.

## Bank text cannot ping or hide a link

Bank names, errors, payees and transaction descriptions come from outside the
importer, so the `slack` and `discord` formats never let them ping anyone or
disguise a link:

- Messages show the same text Telegram shows, without its formatting.
- Slack: `&`, `<` and `>` are sent as `&amp;`, `&lt;` and `&gt;`, so text such as
  `<!channel>` or `<https://example.com|Bank>` cannot ping a channel or hide a link.
- Discord: inline markdown, mention and link characters are escaped with a
  backslash, so text such as `[Bank](https://example.com)` cannot hide a link, and
  every payload sets `allowed_mentions` so no message pings anyone.
- Formatting that cannot ping or link may still show, such as Slack `*bold*` or
  `>` quotes and Discord `#` headings or `-` lists.
- `plain` sends the text unchanged (`message` events carry Telegram HTML); escape it
  in your consumer if it renders markup.

## Slack

Create an Incoming Webhook in your Slack workspace:

1. Slack → **Apps** → **Incoming WebHooks** → **Add to Slack**.
2. Pick a channel → copy the webhook URL.
3. Drop it into `config.json`:

```json
"webhook": {
  "url": "https://hooks.slack.com/services/T.../B.../...",
  "format": "slack"
}
```

## Discord

Create a webhook in your Discord channel:

1. Channel → **Edit Channel** → **Integrations** → **Webhooks** → **New Webhook**.
2. Copy the URL.
3. Drop it into `config.json`:

```json
"webhook": {
  "url": "https://discord.com/api/webhooks/.../...",
  "format": "discord"
}
```

## Generic (`plain`)

For ingestion by Loki, Grafana On-Call, n8n, Zapier, Make, your own service…

```json
"webhook": {
  "url": "https://example.com/hooks/import",
  "format": "plain"
}
```

Payload schema:

```json
{
  "event": "import_complete",
  "timestamp": "2026-05-27T14:23:14.000Z",
  "totalTransactions": 47,
  "totalDuplicates": 12,
  "totalDurationMs": 38200,
  "banks": [
    {
      "key": "discount",
      "status": "ok",
      "transactions": 18,
      "durationMs": 12300,
      "reconciled": true
    }
  ],
  "failures": []
}
```

## Disable

Remove the `webhook` block or set `notifications.enabled: false`.
