# Bank Options

Each entry under `banks` in `config.json` is keyed by a [bank's config key](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/index.md) (e.g. `discount`, `hapoalim`, `oneZero`). The value is an object with credentials, date-range, targets, and optional tuning.

## Credentials

Every bank has its own login fields — see [the per-bank pages](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/index.md) for the exact list.

Common keys: `id`, `username`, `password`, `num`, `card6Digits`, `userCode`, `email`, `phoneNumber`.

Phone-based providers require an Israeli number. The importer accepts canonical
`972XXXXXXXXX`, `+972`-prefixed, dashed, spaced, and local `0XXXXXXXXX` forms,
then normalises the value before login. Other country codes fail configuration
validation without being written to logs.

## Date range — pick one

Choose **either** `daysBack` (relative) or `startDate` (absolute). You cannot use both on the same bank.

```json
"daysBack": 14
```

Recalculated on each run. Range: `1`–`30`.

```json
"startDate": "YYYY-MM-DD"
```

A fixed date in `YYYY-MM-DD` form, at most one year back and not in the future.

Some API-direct scrapers can verify whether they reached the requested start
date. If a provider reports an incomplete or unproven window, the importer logs
one aggregate warning for that bank and still imports the available
transactions. The warning contains coverage-state counts only, never account
numbers or transaction data.

## Targets — map bank accounts to Actual Budget accounts

`targets` is **required**.

```json
"targets": [
  {
    "actualAccountId": "uuid-from-actual",
    "accountName": "Savings",
    "reconcile": true,
    "accounts": "all"
  }
]
```

| Field | Required | Default | Description |
|-------|----------|---------|-------------|
| `actualAccountId` | Yes | — | UUID copied from the Actual Budget account URL |
| `accountName` | No | bank account number | Friendly label used in logs and Telegram |
| `reconcile` | No | `false` | `true` = auto-create reconciliation transaction to match bank balance |
| `accounts` | Yes | — | `"all"` or a list of bank account numbers, e.g. `["8538", "7697"]`; an entry cannot be blank |

**Tip:** run with `"accounts": "all"` first, check the logs to see which account numbers your bank exposes, then configure specific accounts.

## Multiple cards into separate Actual accounts

```json
"visaCal": {
  "username": "myusername",
  "password": "mypassword",
  "daysBack": 14,
  "targets": [
    { "actualAccountId": "card-1-uuid", "reconcile": true, "accounts": ["8538"] },
    { "actualAccountId": "card-2-uuid", "reconcile": true, "accounts": ["7697"] }
  ]
}
```

## Timeouts and retries

A bank has no scrape timeout or retry setting. The importer gives each scrape attempt up to 10 minutes, and [Error / retry state machine](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/architecture.md#error--retry-state-machine) explains when it retries a failed scrape.

## 2FA / OTP

Any bank that shows an SMS verification screen supports `twoFactorAuth`. The importer prompts for the OTP code in Telegram, or in the [mobile app](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/OTP-AUTOFORWARD.md#alternative-native-app-otp-no-telegram) when the OTP delivery channel is `app`.

```json
"beinleumi": {
  "username": "...",
  "password": "...",
  "twoFactorAuth": true,
  "twoFactorTimeout": 300,
  "targets": [...]
}
```

| Option | Default | Description |
|--------|---------|-------------|
| `twoFactorAuth` | `false` | Enable 2FA flow for this bank: `true` or `false`, without quotes |
| `twoFactorTimeout` | `300` | Seconds to wait for the OTP reply before failing. Range: `1`–`600` whole seconds, because each scrape attempt stops after 10 minutes |
| `otpLongTermToken` | — | Optional (OneZero, PayBox, Hapoalim, Yahav, Visa Cal, Isracard and Amex; Pepper, Beinleumi, Massad, Otsar Hahayal and Pagi ignore it and warn). The importer saves and reuses the long-term token by itself; set this only to bring one from another install. See [Long-term token](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/banks.md#long-term-token) |

For automated handling, see [OTP auto-forward](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/OTP-AUTOFORWARD.md).

### Long-term token

OneZero, PayBox, Hapoalim, Yahav, Visa Cal, Isracard and Amex return a
long-term token or session bundle after login. The importer saves it and sends
it on later logins (skipping SMS for OneZero, PayBox and Hapoalim, skipping
device re-registration for Yahav, and resuming key/biometric login for
Visa Cal, Isracard and Amex). You do not need to set anything.

For Hapoalim the saved value is a carry bundle holding the session and a
device seed. The first run after scraper 10.1.0 refuses the older cookie
token, enrolls the device again with two SMS codes (login and device step-up),
and replaces it. Any login without a usable bundle draws a new seed, so the
bank sees a new device and can ask for both codes. When the bank refuses a
bundle the run sent, the run falls back to a login that reuses its seed, so
the bank usually asks for one code. See [Hapoalim](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/hapoalim.md#known-gotchas).

Pepper and the FIBI family (Beinleumi, Massad, Otsar Hahayal and Pagi) keep
their login another way: the importer saves a bound-device or device-memory
state in the same file, under `<bank id>-device:<entry name>` (for example
`pepper-device:<entry name>` or `beinleumi-device:<entry name>`), and never
sends `otpLongTermToken`. See
[Pepper](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/pepper.md#2fa--otp).

- **Where it is saved:** `bank-tokens.json` on the data volume (`/app/data`,
  or the absolute path in `BANK_TOKENS_PATH`). The volume must be writable.
  Only the importer's user can read the file.
- **Which token a login sends:** the token saved for this `banks` entry. If
  none is saved yet, or the saved one was retired, the entry's
  `otpLongTermToken`. Otherwise none, and the bank asks for an SMS; the token
  from that login is saved and used from then on. While
  `bank-tokens.refused.json` can be read and still holds it, a retired token
  is not sent, by this entry or any other.
- **Each token belongs to one login.** The importer records which login
  created each token, such as the email for OneZero, the phone number for
  PayBox or the user code for Hapoalim. A PayBox token logs in by itself, so
  sending it for another login would import another account. A token is never
  sent for a login other than its own:
    - after you change an entry's login, such as its email, phone number or
      user code, the next run logs in with SMS and saves a token for the new
      login;
    - an `otpLongTermToken` that the file saved for another login is not sent;
    - an `otpLongTermToken` that any entry retired is not sent, while
      `bank-tokens.refused.json` holds it. Retiring a saved token removes its
      record, so that list is what still stops another entry from sending it.
- **Renaming a `banks` entry** also costs one SMS login. Tokens are saved per
  entry, under `<bank id>:<entry name>`, such as `onezero:oneZero`.
- **Keep `twoFactorAuth: true` for SMS-OTP banks.** For OneZero and PayBox
  (and for Hapoalim or Yahav accounts that prompt for SMS), each SMS login
  creates a new token and the bank stops accepting the one before it; when a
  token is refused on OneZero or PayBox with `twoFactorAuth: false`, the run
  cannot ask for a code and fails with `TWO_FACTOR_RETRIEVER_MISSING`, logging
  how to re-enable `twoFactorAuth` for one SMS login. When a saved token is
  refused or missing for Yahav (without SMS), the scraper automatically
  re-registers the device and saves a new device bundle; for Visa Cal, Isracard
  and Amex, the scraper falls back to its key/biometric login flow and saves
  the refreshed token.
- **A saved value longer than the scraper accepts is removed.** The scraper
  rejects an `otpLongTermToken` over 16,384 characters or a device state over
  32,768 before any bank request. The importer removes such a saved value and
  logs in cold instead. An oversized configured `otpLongTermToken` is skipped
  with a warning until you remove or replace it.
- **If the file is damaged or cannot be read**, the configured
  `otpLongTermToken` is not sent, because the file cannot say whose it is.
  Tokens the importer can still read from a damaged file keep working;
  otherwise the run warns and logs in with an SMS. A damaged file is set aside
  before the next token is saved.
- **A token is retired when the bank refuses its warm session.** A token the
  bank rejects at login is not retired: the same run falls back to a fresh
  login, and a successful one saves the token that replaces it. PayBox,
  though, can let a token log in warm and then refuse the session at its
  first data call (`getKey missing key material`), and the same token would
  fail that way on every later run. So the importer records it as not
  accepted, removes its stored copy when `bank-tokens.json` still holds it
  (including the envelope the failed login re-wrapped that session into), and
  skips it from then on. The next run may still send `otpLongTermToken`, if it
  holds a different token that passes the checks above; otherwise it logs in
  with one SMS, or shows the real error. See
  [PayBox `getKey missing key material`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/troubleshooting.md#paybox-fails-with-getkey-missing-key-material).
    - The record is `bank-tokens.refused.json`, beside the token file. It holds
      a one-way digest of each retired token, never the token, and keeps the
      last 8 per entry.
    - Deleting it lets retired tokens be sent again, by any entry. A run that
      cannot read it in full warns, and does not send an `otpLongTermToken`
      that `bank-tokens.json` has not saved for the entry's login; a saved token
      may still be sent again. Back it up and restore it together with
      `bank-tokens.json`.
- **With a config password** (`CREDENTIALS_ENCRYPTION_PASSWORD`, or the
  legacy `CONFIG_PASSWORD`), each token the importer saves is sealed under it,
  so a copy of the file gives no token away. Turning the password on or off,
  or changing it, makes the saved tokens unreadable: each account logs in once
  with SMS, then uses its new token. An encrypted config needs its own password
  first, or the run stops at startup.
  When you turn it on, delete `bank-tokens.json`: its plain-text tokens can no
  longer be used, and the importer sets the file aside, as
  `bank-tokens.json.quarantined-*`, only when it next saves a token. See
  [Encrypted config](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/encrypted-config.md).
- **How long a token lasts:** upstream measured one OneZero token valid for
  ten years. That is one observation, not a promise, and PayBox publishes
  none. The bank can refuse a token at any time.
- **Setting `otpLongTermToken` by hand** is only for bringing a token from
  another install. Until the importer has saved a token, it cannot tell whose
  it is, so it trusts a configured token to belong to the entry's own login.
  Paste only a token that the same login created.
- The logs never show the token: log lines and alerts mask it. The file holds
  live login tokens, in plain text unless a config password is set. Do not
  paste its contents into issues or chats.

To see what a run did with the token, look for these log lines (`<key>` is
the `<bank id>:<entry name>` above):

| Log line | Meaning |
|---|---|
| `Using the stored long-term token for <key>` | The saved token was sent. |
| `Using the configured long-term token for <key>` | `otpLongTermToken` was sent, because nothing is saved for the entry yet, or the saved token was retired. |
| `Stored the long-term token for <key>` | A new token was saved. |
| `The stored long-term token for <key> belongs to another login` | The login changed, such as the email, phone number or user code; the run logs in with SMS. |
| `The configured long-term token for <key> belongs to another login` | `otpLongTermToken` was not sent. |
| `The long-term token for <key> was not accepted, so this run logs in with an SMS code` | The token was sent and refused, most often because a newer SMS login replaced it. The run logs in once with SMS and saves the new token. |
| `The long-term token for <key> was not accepted, and this run cannot ask for an SMS code` | As above, but `twoFactorAuth` is off, so the run fails. Turn it on for one SMS login. |
| `The token file is damaged, so the configured long-term token for <key> is not sent` | Nothing usable is saved for the entry, and the damaged file cannot say whose `otpLongTermToken` is, so it was not sent. A saved token the importer can still read from a damaged file is sent as usual, without this warning. A config password turned on, off or changed reads as damage too, once. |
| `The token file is damaged and holds no usable long-term token for <key>` | No `otpLongTermToken` is configured and nothing usable is saved for the entry, so no token was sent and the run logs in with an SMS. A config password turned on, off or changed reads as damage too, once. |
| `Could not read the long-term token for <key>` | The file could not be read, so no token was sent; the warning names the cause. |
| `No usable long-term token for <key>, and this run cannot ask for an SMS code` | Turn on `twoFactorAuth` for one SMS login, or restore the token file. |
| `Could not store the long-term token for <key>` | The next run needs an SMS login; check that `/app/data` is writable. |
| `The stored long-term token for <key> was not accepted; it is retired, so the next run logs in without it` | The run sent the saved token, and the bank refused the warm session at the first data call (`getKey missing key material`). The token was recorded as retired, and its saved copy removed unless a warning before this one says otherwise; later runs skip it. The next run may still send `otpLongTermToken`, if it holds a different usable token; otherwise it asks for one SMS code, or shows the real error. |
| `The configured long-term token for <key> was not accepted; it is retired, so the next run logs in without it` | As above, for `otpLongTermToken`. Later runs skip it, so remove or replace it. |
| `The <stored or configured> long-term token for <key> was not accepted and could not be retired, so the next run may repeat this — remove otpLongTermToken` | The run could not record the token as retired; a warning before it names the cause. Check that `/app/data` is writable, and remove `otpLongTermToken`. |
| `Could not record the refused long-term token for <key>` / `Could not remove the long-term token for <key>` | A step of retiring a token failed; the warning names the cause. The `was not accepted` warning that follows says whether the token is retired. A token that is retired but could not be removed stays in the file and is skipped. |
| `The stored long-term token for <key> was not accepted before, so it is not sent` | The saved token was retired earlier, but it is still in the file, for example after `bank-tokens.json` was restored from a backup. The run tries `otpLongTermToken` instead, or logs in with an SMS. |
| `The configured long-term token for <key> was not accepted before, so it is not sent — remove or replace otpLongTermToken` | `otpLongTermToken` was retired earlier. The run logs in with an SMS and saves a new token, which later runs send instead. |
| `Could not read which long-term tokens for <key> were not accepted before, so none is skipped` | `bank-tokens.refused.json` could not be read, so a retired token saved for this login may be sent again; the warning names the cause. An `otpLongTermToken` not saved for this login is not sent. |
| `The list of long-term tokens that were not accepted is damaged, so only the ones it still holds are skipped` | `bank-tokens.refused.json` is damaged. It is set aside the next time a token is retired. An `otpLongTermToken` not saved for this login is not sent. |
| `The configured long-term token for <key> is not saved for this login, and the list of tokens that were not accepted could not be fully read, so it is not sent` | Follows one of the two lines above. `otpLongTermToken` may be a token another entry retired, and only that list could tell, so the run logs in with an SMS and saves a token for this login. |
| `Removed <n> abandoned staged files beside the token store` / `… beside the refused-token store` | A run was stopped, or could not clean up, while saving `bank-tokens.json` or `bank-tokens.refused.json`, and left a staged copy. Each run deletes those over an hour old. |
| `Could not sweep staged token files` / `Could not sweep staged refused-token files` | The folder holding that file could not be listed, so its staged copies were not checked; the warning names the cause. The run goes on. Check that `/app/data` is readable and writable. |

The [token store design](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/architecture/bank-token-store.md)
covers the file layout and its protections.

## Global options

These live at the **top level** of `config.json`, not per bank:

| Option | Default | Description |
|--------|---------|-------------|
| `delayBetweenBanks` | `0` | Milliseconds to wait between bank imports — see [Rate limiting](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/rate-limiting.md) |
