# Upgrading

`CHANGELOG.md` lists every change. This page lists only the ones where an
**existing deployment stops behaving the way it used to** unless you change your
configuration — the changes that need a human before or after `docker pull`.

If a version is not listed here, upgrading to it needs no action beyond pulling
the new image.

---

## 1.46.1 — Removed settings and stricter setting checks

**Affects:** configs that set `proxy` or the `PROXY_SERVER` environment
variable; configs that set a bank's `twoFactorTimeout` or `twoFactorAuth`;
configs that set `notifications.enabled`, `listenForCommands`,
`enableReceiptImport`, `portal.enabled`, `portal.secureCookies` or
`portal.app.enabled` to something other than `true` or `false`; configs whose
`banks` is a list; setups whose `config.json` or `credentials.json` is not an
object; configs that set `portal.host`, `portal.sessionSecret`,
`portal.passwordHash` or `portal.google.allowedEmails` to the wrong type of
value; and configs whose bank target lists a blank account number. Setups that
run `--validate` or the portal's **Validate** see more problems reported. Each
section below names who it affects.

### Settings that have no effect are removed

**Affects:** configs that set `proxy` or the `PROXY_SERVER` environment
variable. The other removed settings need no change.

The importer has not applied a proxy since 1.33.0: bank traffic goes out
directly, as 1.46.0 warned at startup. 1.46.1 removes the setting and that
warning, so a leftover `proxy` block or `PROXY_SERVER` is now ignored silently.

**What to do:** if bank traffic must leave through a proxy or VPN, route the
whole container instead, as
[Troubleshooting](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/troubleshooting.md#routing-bank-traffic-through-a-vpn)
describes. Then delete `proxy` and `PROXY_SERVER`.

These settings had no effect either and are removed. A config that still sets
them loads unchanged, so deleting them is optional: the per-bank
`clearSession`, `navigationRetryCount`, `failureScreenshotPath` and `timeout`,
and `logConfig.maxBufferSize`. The per-bank `timeout` has had no effect since
1.45.0. The deployment examples also stopped granting the
container an extra Linux capability, because the importer no longer runs a
browser; you can remove the one your own compose file or run command adds.

**Rollback:** an earlier release loads the same config but checks `proxy` and
`PROXY_SERVER` again, so keep them valid or delete them; 1.46.0 also warns
about them again.

### `twoFactorTimeout` is checked

**Affects:** configs that set a bank's `twoFactorTimeout` to anything other
than a whole number from 1 to 600. Leaving it out, or setting it to `null`,
means 300 seconds.

Any value used to be accepted. `0`, a negative number or text that is not a
number ended the 2FA wait at once, and a wait over 600 seconds was cut off,
because each scrape attempt stops after 10 minutes. A number in quotes, such
as `"300"`, or with a fraction, such as `120.5`, worked. Now any value that is
not a whole number from 1 to 600, including a quoted number or a fraction,
stops the importer from starting, fails `--validate`, and cannot be saved in
the portal. The message names the bank and shows the number you set, or only
the type of anything else.

**What to do:** write the timeout as a whole number of seconds from 1 to 600,
without quotes, or delete the line to wait 300 seconds.

**Rollback:** 1.46.0 accepts any value. A whole number from 1 to 600 works
there unchanged, but `null` ends a Telegram 2FA wait at once, so delete the
line instead.

### `twoFactorAuth` must be `true` or `false`

**Affects:** configs that set a bank's `twoFactorAuth` to anything other than
`true` or `false`, such as `"false"` in quotes. Leaving it out, or setting it
to `null`, means off.

Any value used to be accepted, and the importer read it two ways. The 2FA
prompt and the retry rule treated values such as `"false"`, `"no"` or `1` as
on, so `"false"` turned 2FA on: the run asked for the bank's code and did not
retry a failed attempt. The startup warning about a group chat with no
`allowedUserIds`, where the bot ignores every 2FA reply, treated anything but
`true` as off, so it could stay silent while the run waited for a reply. Now
any value other than `true`, `false` or `null` stops the importer from
starting, fails `--validate`, and cannot be saved in the portal. The message
names the bank and shows only the type of the value.

**What to do:** write `true` or `false` without quotes, or delete the line to
turn 2FA off. In the portal, the **Two-factor auth** box writes `true` or
`false` only when you click it, so click it, set it the way you want, and
save.

**Rollback:** 1.46.0 accepts any value. `true` and `false` work there
unchanged.

### On/off settings must be `true` or `false`

**Affects:** configs that set one of these to anything other than `true` or
`false`, such as `"false"` in quotes: `notifications.enabled`,
`notifications.telegram.listenForCommands`,
`notifications.telegram.enableReceiptImport`, `portal.enabled`,
`portal.secureCookies` and `portal.app.enabled`. Leaving one out, or setting it
to `null`, means off.

Any value used to be accepted, and some were read the wrong way:

- `notifications.enabled`: `"false"` turned notifications on.
- `listenForCommands`: `"false"` made the bot listen for commands.
- `enableReceiptImport`: `"false"` listed `/import_receipt` in the bot's
  command menu, but the command stayed off.
- `portal.enabled`: `"true"` left the portal off.
- `portal.secureCookies`: `"true"` left the session cookies without the
  `Secure` mark, so a browser could send them over plain HTTP.
- `portal.app.enabled`: `"true"` left sign-in from the mobile app off.

Now any value other than `true`, `false` or `null` is refused. The message
names the setting and shows only the type of the value.

- The three notification settings stop the importer from starting, fail
  `--validate`, and cannot be saved in the portal. They are checked even when
  `notifications.enabled` is `false`.
- The three portal settings stop the portal from starting, fail `--validate`,
  and cannot be saved in the portal. They never stop an import. They are
  refused even when `PORTAL_ENABLED`, `PORTAL_SECURE_COOKIES` or
  `PORTAL_APP_ENABLED` is set, so a portal that ran because one of these
  overrode a quoted value now logs `Portal: cannot start:` with the message,
  and exits.

**What to do:** write `true` or `false` without quotes, or delete the line to
turn the setting off. Fix a portal setting in `config.json` itself, because
the portal will not start until you do. A notification setting can also be
fixed in the portal: under **Alerts**, the **Enabled**, **Listen for
commands** and **Receipt import** boxes show `"false"` as ticked and write
`true` or `false` only when you click them, so click each one, set it the way
you want, and save.

**Rollback:** 1.46.0 accepts any value. `true` and `false` work there
unchanged.

### `banks` must be an object keyed by bank name

**Affects:** configs whose `banks` is a list, `[ … ]`, instead of an object
keyed by bank name, `{ "discount": { … } }`.

A list used to pass the startup check, but the importer finds each bank by its
key, and the keys of a list are `0`, `1` and so on, so none of its banks could
be imported. Now a list stops the importer from starting, fails `--validate`,
and cannot be saved in the portal. The message shows only the type of the
value.

**What to do:** turn the list into an object and put each bank under its name,
as `config.json.example` shows.

**Rollback:** 1.46.0 starts with a list but cannot import from it. An object
keyed by bank name works there unchanged.

### `config.json` and `credentials.json` must each hold an object

**Affects:** setups whose `credentials.json` holds something other than a JSON
object, such as a list, `[ … ]`, and setups whose `config.json` does, even
when the `credentials.json` beside it holds every setting.

Such a `credentials.json` used to be skipped without a word, so none of its
secrets were used; one holding `null` was reported as a `config.json` parse
error. A `config.json` holding `null` was reported as a parse error too. Any
other `config.json` that is not an object crashed the importer and
`--validate` when it stood alone; beside a `credentials.json` it was set
aside, so a `credentials.json` that held every setting ran without it. Now
either file stops the importer and the portal from starting and fails
`--validate`, and the message names the file and the type of its value.

**What to do:** make the file an object, `{ … }`. A `credentials.json` takes
the same keys `config.json` uses; a `config.json` whose settings all sit in
`credentials.json` can be `{}`. Or delete a `credentials.json` that holds
nothing.

**Rollback:** 1.46.0 treats such files as described above. An object works
there unchanged.

### Portal text settings must be text

**Affects:** configs that set `portal.host`, `portal.sessionSecret` or
`portal.passwordHash` to something other than text, such as a number, or
`portal.google.allowedEmails` to something other than a list of text, such as
one address without the brackets. Leaving one out, or setting it to `null`, is
still allowed.

Before, the portal could not start with a `host` or `sessionSecret` that is
not text: it logged a JavaScript error, such as
`Portal failed to start: configHost?.trim is not a function`. These cases went
unnoticed, so a portal that runs with one of them today stops starting after
the upgrade:

- `portal.host` that is not text, when `PORTAL_HOST` is set;
- `portal.passwordHash` that is not text, when `portal.authMode` is `google`;
- `allowedEmails` written as one address without the brackets, when
  `portal.authMode` is `password` or not set.

Now any such value stops the portal from starting, and cannot be saved in the
portal. `--validate` reports it even when the portal is off. It never stops an
import. The message names the setting and shows only the type of the value.

**What to do:** write `host`, `sessionSecret` and `passwordHash` as text, in
quotes, and `allowedEmails` as a list, such as `["you@example.com"]`. A
setting the portal does not use, such as `passwordHash` when `authMode` is
`google`, can be deleted instead. Fix it in `config.json` or
`credentials.json` itself, because the portal will not start until you do.

**Rollback:** 1.46.0 accepts any value, with the results described above.
Text, and a list of text for `allowedEmails`, work there unchanged.

### Bank targets cannot list a blank account number

**Affects:** configs whose target `accounts` list holds an empty or blank
entry, such as `["1234", ""]`, and setups without a `config.json` whose
`DISCOUNT_ACCOUNTS`, `LEUMI_ACCOUNTS` or `HAPOALIM_ACCOUNTS` environment
variable has an empty item, such as the trailing comma in `1234,`.

An entry matches an account only when it equals the account number, so a blank
entry matched no account: `["1234", ""]` imported only account 1234, and a list
of blank entries imported nothing for that target. The importer started with
such a list, while `--validate` refused it. Now a blank entry also stops the
importer from starting, with the message
`Invalid accounts for <bank> target <n>. Must be "all" or a list of account numbers.`

`--validate` and the portal's **Validate** now also report the other bank
problems that stop the importer, with the same message: a `reconcile` that is
not `true` or `false`, a missing login field, and a malformed `email`,
`phoneNumber` or `card6Digits`. A refused `actualAccountId` is no longer shown.
A target may now leave `reconcile` out, or set it to `null`, to turn
reconciliation off; the importer used to refuse to start.

**What to do:** delete the blank entries, or the trailing comma. Write
`"accounts": "all"` to import every account.

**Rollback:** 1.46.0 starts with the same lists. It refuses a target without
`reconcile`, or with `null`, so add `"reconcile": false` to such a target first.

### `--validate` checks the Actual and notification settings as startup does

**Affects:** setups that run `--validate` or the portal's **Validate**. No
config needs a change.

`--validate` and **Validate** passed a Telegram `messageFormat` or
`showTransactions`, or a webhook `format`, that is not one of its listed
values, although the importer refuses to start with it. They now report it.
They also report a missing Actual `password` or `syncId`, a malformed
`syncId`, a missing Telegram `chatId`, and a missing or malformed `botToken`
with the importer's message instead of their own. No message shows a refused
`syncId`, `messageFormat`, `showTransactions` or webhook `format` any more.

**What to do:** nothing for a config the importer starts with. A setting that
`--validate` now reports already stops the importer from starting; fix it as
the message says.

**Rollback:** 1.46.0 starts with the same configs.

---

## 1.46.0 — Portal sign-ins, push devices, data paths and Telegram groups

**Affects:** deployments that run the config portal, send push notifications
to the mobile app, set their own data or log directory, or use a Telegram
group chat. Each section below names who it affects.

### Telegram group chats need `allowedUserIds`

**Affects:** deployments whose Telegram `chatId` is a group (it starts with
`-`) and that send the bot commands or answer 2FA prompts there. A personal
chat needs no change.

The bot used to act on any message in its chat, so in a group every member
could run imports, read the logs and answer a bank's 2FA prompt. It now acts
only on messages from the users listed in `notifications.telegram.allowedUserIds`.
Until you list them, it ignores every command, button press, receipt photo
and 2FA reply in the group, and logs a warning at startup.

**What to do:** ask each person who should control the bot to message
[@userinfobot](https://t.me/userinfobot) and send you the numeric ID it shows.
List those IDs, yours included:

```json
"telegram": {
  "chatId": "-1001234567890",
  "allowedUserIds": [123456789, 987654321]
}
```

A username such as `@name` is not an ID, and config validation rejects it.
Messages sent anonymously on behalf of the group, by a channel, or by any bot
are ignored, so send commands and codes as yourself. A 2FA code posted
through the Bot API never reached the bot, because bots cannot see other
bots' messages, so no working setup loses its code.

**Rollback:** an earlier release ignores `allowedUserIds`, so any group
member can control the bot again.

### The portal refuses the example session secret

**Affects:** deployments that run the portal with `portal.sessionSecret` in
`credentials.json` still set to `long_random_string_for_cookie_signing`, the
value in `credentials.json.example`.

The example value is public, so 1.46.0 treats it as a weak secret. The portal
does not start and logs
`Portal: set a strong portal.sessionSecret (>=16 chars) in credentials.json`.
The importer still starts.

**What to do:** when you upgrade, set `portal.sessionSecret` to a new random
value, for example the output of `openssl rand -hex 32`. Changing it signs
every browser and every phone out, so each phone must sign in again in the
app.

**Rollback:** an earlier release accepts the new value too, so keep it.

### Every browser signs in to the portal again

**Affects:** deployments that run the portal.

Signing out of the portal now ends the session on the server, so a copy of
the cookie stops working too. At its first start, 1.46.0 signs out every
browser session that an earlier release issued, so each browser shows the
sign-in page once. Phones stay signed in to the app unless you change
`portal.sessionSecret`; for push notifications, see the next section.

The portal keeps this state in two new files, `session-epoch.json` and
`session-revocations.json`, in `/app/data` unless `SESSION_EPOCH_PATH` or
`SESSION_REVOCATIONS_PATH` names another absolute path. The portal does not
start if it cannot create or read them. In Docker they sit on the data
volume with the other state files.

If `session-epoch.json` is lost while `session-revocations.json` remains,
the portal does not start and logs
`Portal cannot start: Session epoch store is missing after deployment`.
Recover in one of two ways:

- Restore `session-epoch.json` from a copy that you know is current, and
  keep the current `session-revocations.json`. Browsers and phones stay
  signed in. A copy is out of date if anyone signed out of the portal after
  it was taken, or if the portal failed to read `session-revocations.json`
  since then. An out-of-date copy can let a signed-out browser session back
  in, so if you are not sure, use the second way.
- Stop the portal, delete both files, change `portal.sessionSecret`, and
  start the portal. Every browser and every phone must then sign in again.
  Without the new secret, a signed-out cookie can work again if the clock
  was ever set back.

**What to do:** sign in once in each browser. A portal that runs outside
Docker needs a writable `/app/data`, or both variables set to absolute
paths, before it starts on 1.46.0; see
[Enable](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md#enable).

**Rollback:** an earlier release ignores both files, so sign-outs made under
1.46.0 stop counting. A copy of a cookie signed out under 1.46.0 works again
until it expires, 12 hours after its sign-in. A phone signed out of the app
under 1.46.0 stays signed out, but an access token issued to it before the
sign-out works until it expires, 15 minutes by default. If you ended a
sign-in because a device was lost or a cookie or token leaked, change
`portal.sessionSecret` to a new random value of at least 16 characters before
you start the earlier release; every browser and every phone must then sign
in again. After you upgrade back, a browser that signed in under the earlier
release signs in once more.

### Phones register for push notifications again

**Affects:** deployments that send push notifications to the mobile app.

A push device now records the sign-in that registered it, and the portal
drops the device when that sign-in ends (see
[When a device is dropped](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md#when-a-device-is-dropped)).
A device that an earlier release registered records no sign-in, so the first
portal start after the upgrade drops all of them and logs
`Dropped <n> push device(s) whose sign-in ended`. Until a phone registers
again, it gets no push notification, OTP requests included. The app
registers when it signs in, not when it opens. If the portal cannot change
`devices.json`, it logs `Could not drop the push devices of ended sign-ins`
with the reason and keeps every device, so the importer still notifies
them. Fix what the log names, such as the permissions of the file or its
directory, and the portal drops them at its next check.

**What to do:** upgrade the importer and the portal together, because an
earlier importer cannot read the device list that 1.46.0 writes and sends
no push. Then, on each phone, tap **Disconnect** in the app and sign in
again. The phone then shows under **Push devices** in the portal's
**Portal** section.

**Rollback:** an earlier release cannot read the devices that 1.46.0 saved,
so a phone gets no push until you tap **Disconnect** and sign in again on
it. The first time that release saves the device list, it moves the 1.46.0
file aside as `devices.json.quarantined-<time>-<id>`. After you upgrade
back, 1.46.0 drops the devices that the earlier release registered, so tap
**Disconnect** and sign in again on each phone once more.

### Data and log paths must stay inside their base directories

**Affects:** deployments whose `actual.init.dataDir` is not inside
`ACTUAL_DATA_DIR`, or whose `logConfig.logDir` (default `./logs`) is not
inside `LOG_DIR`, or where either path contains `..`. The bases default to
`./data` and `./logs` (`/app/data` and `/app/logs` in the image), and the
shipped examples stay inside them.

An earlier release used any path. 1.46.0 resolves each path, symlinks
included, and does not use one that contains `..` or leads outside its base:

- The importer replaces a refused data path with `ACTUAL_DATA_DIR` itself
  and logs the warning
  `actual.init.dataDir is outside ACTUAL_DATA_DIR; using ACTUAL_DATA_DIR instead`.
  The import still runs, because the importer downloads the budget from the
  server into that directory.
- A refused log path sends the log only to the container output, with the
  warning `Log files unavailable, using stdout only`. The Telegram `/logs`
  command then answers that file logs are unavailable.

**What to do:** nothing is required. To keep using your own directories,
move them under their bases, or set `ACTUAL_DATA_DIR` or `LOG_DIR` on the
importer to the directory that `dataDir` or `logDir` names, or to a parent
of it. Write `dataDir` and `logDir` without `..`, for example as absolute
paths. See
[Data-directory allow-list](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/actual.md#data-directory-allow-list).

**Rollback:** an earlier release accepts any path again.

### Other pages can no longer show the portal in a frame

**Affects:** deployments that show the portal inside another page, such as
a dashboard `iframe`.

Portal pages and answers now carry `X-Frame-Options: DENY` and the policy
`frame-ancestors 'none'`, so a browser refuses to show the portal in a
frame. This stops another page from steering a click onto the signed-in
portal (clickjacking).

**What to do:** open the portal in its own tab, or link to it instead of
framing it. A reverse proxy may add its own `Content-Security-Policy`, but
it must keep the portal's.

**Rollback:** an earlier release can be shown in a frame again.

---

## 1.45.3 — Hapoalim re-enrolls its app device (scraper 10.1.0)

**Affects:** deployments with a Hapoalim entry in `banks`. No other bank is
affected, and no configuration change is required.

Scraper 10.1.0 signs in to Hapoalim through the bank's app edge. The token
saved by the previous release is a cookie session, not the new carry bundle
that holds the session and a device seed, so the first Hapoalim run after
the upgrade refuses it and enrolls this host again. That run asks for **two
SMS codes**: the login code first, then the device step-up code.

**What to do:** keep `twoFactorAuth: true` on the Hapoalim entry and answer
both prompts. Leave `bank-tokens.json` in place; the importer replaces the
old token automatically after enrollment. Do not copy an old
`otpLongTermToken` into the new release. After a password change, expect one
cold login while a new token is published.

**Rollback:** an earlier scraper cannot use the new carry bundle. A rollback
keeps the file, logs in cold, and saves a token in the older format, so
expect another enrollment with its SMS prompts.

---

## 1.44.2 — Node.js 24.11 and a new Camoufox build outside Docker

**Affects:** deployments that run the importer with Node.js directly instead of
the Docker image. The image runs Node 26 and ships its own browser, so it needs
no action.

The scraper now requires Node.js 24.11 or later, so `package.json` accepts
24.11 and later instead of 22.14. On an older Node, `npm ci` warns
`EBADENGINE`, or fails when `engine-strict` is set.

The pinned Camoufox browser moves from `152.0.4-beta.31` to
`156.0.1-beta.36`, which keeps its fonts in groups that `fonts/groups.json`
lists. `npm ci` does not replace the browser an earlier release installed. On
Linux, the startup font check then stops the importer with
`Camoufox font check failed` and asks for a reinstall.

**Migration:**

- Install Node.js 24.11 or later, for example `nvm install 24`, before you
  pull the release.
- After `npm ci`, run `npm run camoufox:install`. It replaces the installed
  browser with the pinned build.
- OneZero only: its login needs the TLS profile of its Android app, which
  OpenSSL 3.5 or later can send. Node 24.11 and later bundle it. A Node built
  against an older system OpenSSL logs
  `[tls] runtime OpenSSL cannot emit this TLS profile` and OneZero may block
  the run. `node -p process.versions.openssl` prints the version Node uses.

**Rollback:** an earlier release runs on the newer Node unchanged. Its startup
font check expects the earlier browser's font layout, so run
`npm run camoufox:install` from the earlier checkout to reinstall its pinned
build.

---

## 1.43.3 — Pepper enrolls the importer as a device

**Affects:** deployments with a Pepper entry in `banks`.

Pepper now keeps its login as an enrolled device instead of a long-term token.
The first Pepper run after the upgrade asks for one SMS code and enrolls the
importer. Later runs need no code, including when Pepper renews the device's
access, instead of one each time its short-lived token expires. The importer
saves the device state in `bank-tokens.json`, under
`pepper-device:<entry name>`, and no longer sends Pepper a long-term token:
neither the one an earlier release saved nor a configured `otpLongTermToken`.

**Migration:**

- Keep `twoFactorAuth: true` on the Pepper entry, and answer one SMS code on
  the first run. With it off, the run cannot enroll: it warns
  `No Pepper device state for <key>, and this run cannot ask for an SMS code`
  and fails until you turn it on.
- Remove `otpLongTermToken` from the Pepper entry. It is not sent, and every
  run warns `The configured long-term token for pepper:<entry name> is not sent`
  until you remove it.
- Keep `/app/data` writable. A device state that cannot be saved now fails
  the Pepper run, and the previous state is kept.

**Rollback:** an earlier release leaves the device state in the file, unused,
and logs in with the long-term token it saved before, which may cost one SMS.
Upgrading again sends the saved device state. If Pepper no longer accepts it,
that run fails and removes it, and the next run enrolls with one SMS. See
[Pepper](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/pepper.md#2fa--otp).

## 1.43.2 — Actual Budget API 26.10: do not roll back below this release

**Affects:** deployments that run 1.43.2 and then roll back to 1.43.1 or
earlier on the same data directory.

This release moves the Actual Budget API from 26.9 to 26.10. The first run
converts the budget copy in the data directory to the newer format, and an
earlier release cannot open it.

**Symptom if you roll back:** starting the importer and downloading the budget
report no error, then the import fails with `No budget file is open`. The
container log shows `Database is out of sync with migrations` and
`out-of-sync-migrations`.

**Migration:** none for the upgrade. Do not roll back; if you must, follow
[the troubleshooting entry](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/troubleshooting.md#out-of-sync-migrations-from-actual-budget).
It deletes the one budget folder, never the whole data directory. If the
budget on your server was uploaded by an Actual Budget 26.10 client, a release
before 1.43.2 cannot open it even after that.

## 1.43.0 — Portal files, config reads and the encryption password

**Affects:** deployments that run the [config portal](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md),
deployments that set `CREDENTIALS_ENCRYPTION_PASSWORD` to an empty value beside
`CONFIG_PASSWORD`, and deployments whose config file is not plain UTF-8. Each
section below names who it affects.

### Upgrade the importer and the portal together

**Affects:** deployments that run the portal.

The import history, `devices.json` and the portal's app sign-ins
(`app-tokens.json`) are now saved as a JSON object instead of a bare list. This
release reads the old lists, so the upgrade loses nothing. A rollback does: an
earlier release reads the new files as empty, so every phone is signed out of
the app, and an older portal that registers a device rewrites `devices.json`
with only that device.

**Migration:** pull the same release for both services, and do not roll back.
See
[Upgrade both services together](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md#upgrade-both-services-together).

### The portal shares the data volume, which needs hard links

**Affects:** deployments that run the portal, and deployments that use the app
OTP channel.

The importer and the portal pass OTP codes, the OTP channel, push device tokens
and the import history through the data volume, so the portal must mount it at
`/app/data`. The least-privilege compose example before this release did not.

App OTP requests now live in one file per request, and each file is published
with a hard link, so two writers never replace each other's file. Local disks
and Docker volumes have hard links; an SMB/CIFS share such as Azure Files does
not. There a bank login that asks for an app code fails with a storage error
(it does not fall back to Telegram), and the portal answers a submitted code
with 500. A request pending during the upgrade is not carried over: the bank
login waiting for it times out, and the next import asks again.

**Migration:** add the importer's data volume to the portal service, at the same
path (`importer-data:/app/data` in `docker-compose.yml`), and keep it off
SMB/CIFS. See
[Least privilege](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md#least-privilege-importer-reads-portal-writes).

### An empty `CREDENTIALS_ENCRYPTION_PASSWORD` no longer hides `CONFIG_PASSWORD`

**Affects:** deployments that set `CREDENTIALS_ENCRYPTION_PASSWORD` to an empty
string and `CONFIG_PASSWORD` to a password. `CREDENTIALS_ENCRYPTION_PASSWORD=`
in an env file does this, and so does `${CREDENTIALS_ENCRYPTION_PASSWORD}` in a
compose file on a host without that variable.

Up to 1.42.25 the empty value won, so nothing was encrypted. It now counts as
unset, and `CONFIG_PASSWORD` is used. For such a deployment encryption turns on:
the next portal save encrypts `credentials.json`, and the long-term bank tokens
this release saves are sealed under the password.

**Migration:** none if you want encryption; keep the password safe, because the
files cannot be read without it. To stay unencrypted, remove `CONFIG_PASSWORD`.

### A config file that cannot be read stops the start

**Affects:** deployments whose `config.json` or `credentials.json` is not a
regular UTF-8 file of at most 8 MiB, or is a symlink whose target is missing.

Up to 1.42.25 a file in another encoding loaded with its unreadable characters
replaced, which could silently change a stored password. The importer and the
portal now refuse it and name the file. A symlink whose target was missing
counted as no file, so the importer ran from environment variables, or without
`credentials.json`. It now stops the start with
`<path> is a symlink to a missing file`. Only a `config.json` with nothing at
its path still means "run from environment variables".

**Migration:** save the file as UTF-8, and point a broken symlink at its file
or remove it. The other errors are listed in
[Troubleshooting](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/troubleshooting.md#the-importer-or-portal-stops-at-startup-on-a-config-read-error).

---

## 1.42.19 — Hapoalim charges import as outflows (scraper 8.6.10)

**Affects:** deployments that import **Bank Hapoalim**. No other institution is
affected, and no configuration change is required.

### What changed

Hapoalim reports an amount as an unsigned magnitude and puts the direction in a
separate numeric field (`eventActivityTypeCode`: 1 = money in, 2 = money out).
Up to scraper 8.6.9 that field was not read, so **every Hapoalim charge was
imported as a positive amount** — spending appeared in Actual Budget as income.
Scraper 8.6.10 reads the direction, so charges now import as outflows.

New imports are correct from the first run on this version. The rows already in
your budget are not rewritten, so some history needs a look.

### Symptom if you skip the migration

Only already-imported Hapoalim rows are wrong, and they go wrong in **two
different ways** depending on when they were written:

- **Recently imported rows** are matched on a fingerprint that includes the
  amount. The corrected charge no longer matches, so it arrives as a **new
  row** and you end up with a pair for the same purchase — one positive, one
  negative — which double-counts in reports until the positive one is removed.
- **Older rows** are matched on the bank's own reference number, which does not
  contain the amount. The corrected charge matches the row that is already
  there, so it is treated as an existing transaction and **the amount is not
  updated**. There is no duplicate to notice: the original positive row simply
  stays wrong.

Because the second case leaves a single row rather than a pair, looking only for
duplicate pairs will miss it.

Two side effects are worth knowing about:

- **Spending alerts change.** Alerts only ever considered outflows, so Hapoalim
  spending was invisible to them while it was stored as income. It now counts,
  and thresholds that were never reached may start firing. This is the intended
  behaviour, not a regression.
- **Reconciliation balances shift** for Hapoalim accounts, since the sum of the
  transactions changes.

### Migration

Filter the Hapoalim account in Actual Budget to the period you have been
importing and sort by amount:

- Where a purchase appears **twice** with the same date and merchant — once
  positive, once negative — delete the **positive** row.
- Where a purchase appears **once** as a positive amount, correct its sign in
  place.

Do this before relying on Hapoalim figures in reports or spending alerts.

Do **not** use `--cleanup-card-refunds` for this. That command exists for a
different, credit-card-only defect and assumes the *negative* row of a pair is
the wrong one — the opposite of this case, so it would delete the corrected row
and keep the wrong one. It only reads accounts used exclusively by card
issuers, and from 1.42.19 it explicitly skips any account shared with a
non-card bank and says so in its output.

---

## 1.42.12 — `PORTAL_TRUST_PROXY` no longer accepts a proxy hop count

**Affects:** deployments that run the [config portal](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md)
behind a reverse proxy **and** set `PORTAL_TRUST_PROXY` (or `portal.trustProxy`)
to a **number**. The most common case is `PORTAL_TRUST_PROXY=1` behind
`tailscale serve` — the value this documentation recommended before 1.42.12.

Deployments that never set `PORTAL_TRUST_PROXY`, or that already set it to an
address such as `loopback`, need no action.

### What changed

Fastify 5.12.1 removed the numeric "trust N proxy hops" form of `trustProxy`.
The form was withdrawn because it trusted `X-Forwarded-*` headers on **every**
connection rather than only on connections coming from the proxy, which let any
caller that could reach the port claim any source address
([GHSA-3m5p-2c4r-xxw2][fastify-proxy-advisory]).

The importer follows upstream rather than working around it: a numeric value is
refused, and the portal trusts no forwarded header until you name the address
the proxy connects **from**.

### Symptom if you skip the migration

The portal still starts and still serves requests — this fails safe, not loud.
What you lose is per-caller attribution: every request is credited to the proxy's
own address instead of the device that made it, so the per-IP rate limits
collapse into a single shared bucket. One busy device can then exhaust the login
limiter for **everyone**.

The portal says so at boot:

```text
⚠️  PORTAL_TRUST_PROXY is set to a proxy hop count, a form Fastify removed in
5.12.1 because it trusted X-Forwarded-For on every connection regardless of who
opened it (GHSA-3m5p-2c4r-xxw2). The portal is therefore trusting no forwarded
header, so every caller now shares one rate-limit bucket. Name the proxy's own
address instead: `loopback` behind `tailscale serve`, or an IP/CIDR such as
10.0.0.0/8.
```

A value that is neither a number nor a parseable address logs the companion
`PORTAL_TRUST_PROXY was set to a value the portal could not parse` warning and
behaves the same way.

### Migration

Replace the hop count with the address the proxy connects from:

| Your topology | Before | After |
| --- | --- | --- |
| Proxy on the same host (`tailscale serve`, host-network sidecar) | `PORTAL_TRUST_PROXY=1` | `PORTAL_TRUST_PROXY=loopback` |
| Proxy in another container on the Docker network | `PORTAL_TRUST_PROXY=1` | `PORTAL_TRUST_PROXY=172.18.0.0/16` (that network's subnet), or the proxy's fixed container address (tighter) |
| Proxy on another machine | `PORTAL_TRUST_PROXY=1` | `PORTAL_TRUST_PROXY=10.0.0.5` (its address) |
| Two chained proxies | `PORTAL_TRUST_PROXY=2` | `PORTAL_TRUST_PROXY=loopback,10.0.0.5` (one entry per hop) |
| No reverse proxy | unset or `false` | leave as is |

Accepted entries are the named subnets `loopback`, `linklocal` and
`uniquelocal`, a plain IPv4/IPv6 address, or a CIDR block — singly or as a
comma-separated list.

Trust only what actually fronts the portal. `PORTAL_TRUST_PROXY=0.0.0.0/0`
technically parses, but it hands the forwarded header back to every caller and
reintroduces exactly the spoofing this change removed.

### Verifying the fix

1. Restart the container and confirm neither `PORTAL_TRUST_PROXY` warning
   appears in the boot log.
2. Fail a portal login from two different devices. Each should get its own
   remaining-attempts count; if one device's failures consume the other's
   budget, the forwarded address is still not being trusted.

[fastify-proxy-advisory]: https://github.com/fastify/fastify/security/advisories/GHSA-3m5p-2c4r-xxw2
