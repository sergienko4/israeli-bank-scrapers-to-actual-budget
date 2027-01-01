# Config Portal

An optional, opt-in web portal to view/edit/add/remove your importer
configuration from a phone, tablet, or desktop — **without ever editing
`config.json` by hand or shelling into the container**. Disabled by default.

## Why use it

Normally you configure the importer by editing `config.json` (and the optional
`credentials.json`) on disk and re-deploying. On a server or in Docker that
means SSH-ing in, finding the mounted volume, hand-editing JSON, and getting the
secret split + encryption right. The portal replaces that with a safe, guided UI
you can reach over the network: it validates every change, masks and preserves
secrets, and writes the files back for you (settings to `config.json`, secrets
to `credentials.json`). The importer/scheduler reloads config on its next run,
so no restart is needed. (Changing the portal's **own** auth settings —
`authMode`, `passwordHash`, or `sessionSecret` — is the exception: the portal
reads those once at startup, so restart the portal for those to take effect.)

## Manifest-driven UI

The portal renders entirely from the project's [config manifest](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/getting-started/configuration.md#config-manifest-single-source-of-truth),
served at `GET /api/manifest`. Every section, field, bank option, and enum you
see is generated from that single source — so when a new config option is added
to the manifest it appears in the portal automatically, with no UI changes and
nothing to maintain in two places.

## Manage your banks

The **Banks** section is a searchable master–detail, so a long list of banks
never turns into an endless page scroll:

- **Search + pick from the left.** A bounded, scrollable list shows the full
  catalog of supported banks. Type in the search box to filter it.
- **✓ marks the banks you already configured.** Configured banks are flagged
  with a checkmark (matched case-insensitively, so a `oneZero`-style key still
  lines up with its `onezero` catalog entry — no accidental duplicates). Click a
  configured bank to review or edit it.
- **Click an unconfigured bank to add it.** Selecting a bank you have not set up
  yet templates its required fields and one empty target, then opens it for
  editing.
- **Edit on the right.** The detail pane shows only the selected bank's
  credentials, optional fields, and Actual targets, plus a Remove button. The
  first configured bank opens automatically when you enter the section.

## Enable

Add a `portal` block to `config.json` (or set `PORTAL_ENABLED=true`):

```json
"portal": {
  "enabled": true,
  "host": "127.0.0.1",
  "port": 8080,
  "authMode": "password"
}
```

Then start the portal entry point: `node dist/Portal.js`. Open
`http://localhost:8080`.

| Setting / env | Default | Purpose |
| --- | --- | --- |
| `enabled` / `PORTAL_ENABLED` | `false` | Opt-in switch; one of them must be set to start. In `config.json`: `true` or `false`, without quotes. |
| `host` / `PORTAL_HOST` | `127.0.0.1` | Bind address. `0.0.0.0` exposes it on the network over plain HTTP — see [Expose over HTTPS](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md#expose-over-https). |
| `port` / `PORTAL_PORT` | `8080` | Listen port. |
| `authMode` | `password` | `password`, `google`, or `both`. |
| `secureCookies` / `PORTAL_SECURE_COOKIES` | `false` | Mark cookies `Secure` (enable behind HTTPS). In `config.json`: `true` or `false`, without quotes. |
| `PORTAL_TRUST_PROXY` | `false` | Address the reverse proxy connects from, allowed to set `X-Forwarded-For`; `loopback` behind `tailscale serve`, or the proxy container's IP/network CIDR when the proxy runs in Docker, so rate limits count the caller. A hop count such as `1` was accepted before 1.42.12 and is now refused — see [Upgrading](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/UPGRADING.md). |

> **Boot requirement:** the snippet above is not enough to start. Every mode
> needs a strong `sessionSecret` (≥16 characters), and `password`/`both` mode
> also needs a `passwordHash` — both in `credentials.json`. The portal **refuses
> to boot** without them (it will not start an un-loginable or forgeable portal).
> See **Authentication** below to set them; after the first boot the UI hashes
> new passwords for you.

For a native (non-Docker) run, the default session-state files live under
`/app/data`, which may not exist. Create the directory, then point both at
writable files before starting; the portal refuses to start if it cannot
initialize them:

```bash
mkdir -p data
export SESSION_EPOCH_PATH="$PWD/data/session-epoch.json"
export SESSION_REVOCATIONS_PATH="$PWD/data/session-revocations.json"
```

Keep both files across restarts; they carry the durable logout state. Once the
revocation file exists, losing the epoch file is treated as damage: the portal
refuses to start rather than recreate a lower cutoff that could revive
logged-out cookies. To reset every session, stop the portal, delete both files
together, **rotate `portal.sessionSecret` in `credentials.json`**, and start
it again; every browser and every phone must then sign in again. Deleting
the files alone is not enough after a clock rollback: a cookie issued and
revoked before the reset can carry an `iat` newer than the recreated epoch, and
the empty list cannot prove it was revoked. Rotating the secret makes every
existing signature invalid.

## Run in Docker

The portal turns the importer's Docker deployment into a web-managed one: instead
of SSHing to the host and hand-editing JSON on the volume, you browse to the
portal and edit config there. Edits propagate to the importer on its next
scheduled run — no restart, no manual file surgery.

### Mount a config DIRECTORY, not single files

Both the importer and the portal read config from a **directory** mounted at
`/app/config` (holding `config.json` and the optional `credentials.json`), not
from individual single-file bind mounts. This is required, not cosmetic:

- The portal saves **atomically** — it writes the new file under a random name,
  created exclusively and owner-only, then renames it over the target. A rename
  swaps the file's *inode*.
- With a **single-file** bind mount, the importer container is pinned to the
  original inode, so it would **never see the portal's edits**, and the portal's
  rename can fail with `EBUSY` (you cannot rename over a mountpoint).
- With a **directory** mount, the rename happens normally inside the shared
  directory and every reader re-resolves the path on its next run, so edits
  propagate correctly.

Point the importer at the directory and tell it where the file lives:

```yaml
importer:
  environment:
    - CONFIG_PATH=/app/config/config.json   # default is /app/config.json
  volumes:
    - ./config:/app/config:ro               # READ-ONLY — the importer never writes
```

### Least privilege: importer reads, portal writes

Run the portal as a **separate service** that mounts the **same** directory
**read-write**, while the importer keeps it **read-only**. Each container gets
exactly the permission it needs — only the portal can ever modify your config:

```yaml
portal:
  image: sergienko4/israeli-bank-importer:v1.46.10  # x-release-please-version
  container_name: israeli-bank-portal
  restart: unless-stopped
  cap_drop:
    - ALL                                    # no Linux capability
  security_opt:
    - no-new-privileges:true                 # block setuid escalation
  command: ["node", "dist/Portal.js"]
  ports:
    - "8080:8080"
  environment:
    - PORTAL_ENABLED=true
    - PORTAL_HOST=0.0.0.0                    # listen on all interfaces inside the container
    - PORTAL_CONFIG_PATH=/app/config/config.json
    # - CREDENTIALS_ENCRYPTION_PASSWORD=your_encryption_password
  volumes:
    - ./config:/app/config:rw                # READ-WRITE — the portal is the only writer
    - importer-data:/app/data                # the importer's data volume, shared
```

- `credentials.json` rides along inside the same directory — no separate mount.
- `importer-data` is the importer's data volume. The two services pass OTP
  codes, the OTP channel, push device tokens and the import history through
  it, so the portal must mount it at the same `/app/data` path. Keep it a
  Docker volume or a local disk: it needs hard links, which an SMB/CIFS share
  does not have.
- `PORTAL_HOST=0.0.0.0` lets the container accept connections; the published
  port (`8080:8080`) is what you reach from your LAN at
  `http://<docker-host>:8080`. That address is **plain HTTP**: your portal
  password, the session cookie and any secret you type cross the network
  unencrypted. To use the portal from another machine, put HTTPS in front of
  it — see
  [Expose over HTTPS](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md#expose-over-https).
- Always require auth (set a password or Google) before exposing the port — the
  portal can edit secrets.

> **Migrating from single-file mounts?** If you previously mounted
> `./config.json:/app/config.json`, create a `./config/` directory, move
> `config.json` (and `credentials.json`) into it, then switch to the directory
> mounts above plus `CONFIG_PATH`/`PORTAL_CONFIG_PATH`. The code still defaults
> to `/app/config.json`, so an existing single-file importer-only deployment
> keeps working — but the portal's saves only propagate with a directory mount.

### If a save fails or is interrupted

A save writes `credentials.json` first, then `config.json`, and gives both the
same `saveId`. A failed save answers `Failed to persist configuration`, and the
portal log names the cause:

- If `credentials.json` is a symlink, a directory or a FIFO, the save stops
  before either file is replaced. Put a regular file there.
- If `config.json` cannot be replaced, the portal puts the previous
  credentials back, so the two files still belong together. If even that
  fails, the log says where the previous credentials remain.

A portal killed between the two renames leaves the new `credentials.json`
beside the previous `config.json`. Both the importer and the portal then refuse
to start with:

```text
config.json and credentials.json come from different saves (a save was
interrupted). Check both files, then remove `saveId` from both to accept them.
```

The previous credentials are still beside them, in an owner-only
`credentials.json.<random>.tmp` file (encrypted if your credentials are). The
portal removes such files only when it starts, so this one survives. Either:

- **Go back to the previous save:** move that file over `credentials.json`. If
  there is no such file, the save was the first to split out the secrets:
  delete the new `credentials.json`, since the previous `config.json` still
  holds them.
- **Keep the new credentials:** remove `saveId` from both files, then delete
  the `.tmp` file. Decrypt an encrypted `credentials.json` first (see
  [Encrypted config](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/encrypted-config.md)).

## Expose over HTTPS

Editing secrets over plain HTTP is only safe on `localhost`. To reach the portal
from elsewhere, **terminate TLS at a reverse proxy** and keep the portal itself
behind it. The portal speaks HTTP; the proxy adds HTTPS.

Two common patterns:

- **Local-only:** leave `host: 127.0.0.1` (the default) and browse from the same
  machine, or tunnel to it (for example `ssh -L 8080:127.0.0.1:8080 user@host`).
  No ports are published; this is the safest default.
- **Network + HTTPS:** put a TLS reverse proxy (Caddy, Traefik, nginx) in front
  and set `PORTAL_SECURE_COOKIES=true` so session cookies are only sent over
  HTTPS.

A complete Caddy example for the common Docker Compose topology. Caddy and the
portal share a **dedicated network**, Caddy gets a **fixed address**, and the
portal is never published directly:

```text
# Caddyfile
portal.example.com {
    reverse_proxy portal:8080
}
```

```yaml
services:
  portal:
    # ... the rest of the portal service from Run in Docker ...
    # No `ports:` mapping: Caddy is the only way in.
    environment:
      - PORTAL_ENABLED=true
      - PORTAL_HOST=0.0.0.0                  # accept Caddy's connections in the container
      - PORTAL_CONFIG_PATH=/app/config/config.json
      - PORTAL_SECURE_COOKIES=true           # the browser speaks HTTPS to Caddy
      - PORTAL_TRUST_PROXY=172.28.0.10       # Caddy's fixed address, set below
    networks:
      - portal-net

  caddy:
    image: caddy:2
    restart: unless-stopped
    ports:
      - "443:443"
      - "80:80"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
    networks:
      portal-net:
        ipv4_address: 172.28.0.10
    depends_on:
      - portal

# Merge these into your existing top-level sections.
networks:
  portal-net:
    ipam:
      config:
        - subnet: 172.28.0.0/24

volumes:
  caddy-data:
```

Inside Docker the portal does not see the browser's address; it sees the address
of the container that opened the socket — Caddy. `PORTAL_TRUST_PROXY` must name
**that** address, so the portal believes `X-Forwarded-For` only from Caddy and
the per-IP rate limits count the real caller. Pin it, as above: that trusts
exactly one container.

If you cannot pin the address, trusting the dedicated subnet (for example
`PORTAL_TRUST_PROXY=172.28.0.0/24`) is the fallback, but it is weaker. Every
container on that network is trusted — and so is a process on the Docker host
that reaches the portal through the network's bridge address, which is also
inside the subnet. Such a process could set `X-Forwarded-For` itself and bypass
the per-IP limits. Keep the network limited to the proxy and the portal, and
prefer the fixed address wherever you can. Pick a subnet that does not overlap
your LAN or another Docker network.

> A hop count is not an option. `PORTAL_TRUST_PROXY=1` is refused since 1.42.12
> because Fastify removed that form ([GHSA-3m5p-2c4r-xxw2][fastify-proxy-advisory]).
> The portal logs a warning at boot and trusts nothing until it is given an
> address.

With this in place:

- Keep the portal **unpublished** (no `ports:` on the portal service) so Caddy
  is the only route in. A published port would let LAN clients bypass TLS and
  the rate-limit attribution.
- Set `PORTAL_SECURE_COOKIES=true` on the `portal` service (TLS is terminated by
  Caddy, so cookies must be marked `Secure`).
- Browse to `https://portal.example.com`.
- The portal still logs its "bound to non-loopback host" boot warning, because
  it must listen on `0.0.0.0` inside the container for Caddy to reach it. That
  warning is expected here: the port is reachable only on the Docker network.

> Set `secureCookies`/`PORTAL_SECURE_COOKIES=true` **only** when the browser
> reaches the portal over HTTPS. Over plain HTTP the browser drops `Secure`
> cookies and you will not stay logged in.

## Reach it from your phone with Tailscale

A reverse proxy on a public hostname means opening a port, renewing a
certificate, and accepting that anyone on the internet can knock on the login
page. If the portal only ever needs to be reachable by *you*, Tailscale is the
smaller answer: your devices join a private network, and `tailscale serve`
fronts the portal with HTTPS on a name only that network can resolve.

Run this on the host where the portal already listens on `127.0.0.1:8080`:

```bash
tailscale serve --bg 8080
```

Tailscale prints the resulting URL, of the form
`https://<node>.<tailnet>.ts.net/`. It terminates TLS with a certificate it
provisions for you, so the portal keeps speaking plain HTTP on loopback and
nothing is published to the internet.

Two settings must change, because the portal is now behind a proxy:

```bash
PORTAL_SECURE_COOKIES=true    # the browser is on HTTPS; cookies must say Secure
PORTAL_TRUST_PROXY=loopback   # tailscale serve forwards from the local machine
```

`PORTAL_TRUST_PROXY` is what makes the per-IP rate limits count the phone that
made the request rather than the proxy that forwarded it. Without it every
caller shares one bucket, so one device retrying a login can lock out the rest.

Set it to the **address the proxy connects from**, so `X-Forwarded-For` is
believed only on connections that genuinely came through it. `tailscale serve`
runs on the same machine, so `loopback` is the right value; a proxy on another
host takes its IP or a CIDR range such as `10.0.0.0/8`, and several may be
listed comma-separated. A proxy in another container takes its container address
or that dedicated network's subnet — see the Caddy example under *Expose over
HTTPS* above. Leave it unset when nothing is in front, because trusting
`X-Forwarded-For` with no proxy to rewrite it lets any caller invent an address
and walk past the limits entirely.

> **Changed with Fastify 5.12.1:** this used to be a count of proxy hops (`1`).
> Fastify removed that form because it trusted the header on every connection,
> letting anyone who could reach the portal directly forge their own address
> ([GHSA-3m5p-2c4r-xxw2][fastify-proxy-advisory]). A leftover number is now
> ignored — the portal logs a warning at boot and trusts nothing until you name
> the address.

[fastify-proxy-advisory]: https://github.com/fastify/fastify/security/advisories/GHSA-3m5p-2c4r-xxw2

| Setting / env | Value behind `tailscale serve` | Why |
| --- | --- | --- |
| `host` / `PORTAL_HOST` | `127.0.0.1` | The proxy connects over loopback; nothing else should. |
| `PORTAL_SECURE_COOKIES` | `true` | The browser speaks HTTPS, so cookies must be `Secure`. |
| `PORTAL_TRUST_PROXY` | `loopback` | Believe the proxy's forwarded address, so limits count the real caller. |

> Use `tailscale serve`, not `tailscale funnel`. Funnel publishes the same URL
> to the whole internet, which gives back every exposure the reverse-proxy
> section was trying to avoid.

### Register the Tailscale URL with Google

If `authMode` is `google` or `both`, Google must be told to accept the new
callback. In the Google Cloud console, under the OAuth client's **Authorized
redirect URIs**, add:

```text
https://<node>.<tailnet>.ts.net/auth/google/callback
```

Then set the same value as `portal.google.redirectUri` in your config, because
Google compares it byte for byte against what the portal sends.

Google will accept this URI: it is HTTPS, it is a hostname rather than a raw IP
address, and `ts.net` is on the public suffix list. A bare LAN address such as
`https://192.168.1.20:8080/...` is rejected for exactly those reasons, which is
part of why Tailscale is the easier route for Google sign-in.

## Authentication

`authMode` is one of:

- **password** — a single shared password (default; fully offline).
- **google** — Google sign-in restricted to an allow-list of emails.
- **both** — Google first, then the password (two factors).

### Password

Generate a hash (the plaintext is read from `PORTAL_PASSWORD` or piped stdin —
never from a command-line argument, so it can't leak via shell history or the
process list):

```bash
PORTAL_PASSWORD='your-password' node scripts/hash-portal-password.js
# or, to keep it out of the environment as well:
printf '%s' 'your-password' | node scripts/hash-portal-password.js
```

Put the printed `scrypt$…` value in `credentials.json` under
`portal.passwordHash`, and set a random `portal.sessionSecret` (16+ characters).

> **Tip:** This manual hash only bootstraps the **first** password. Once the
> portal is running, setting or changing the password in the UI hashes it for
> you automatically on save — you never paste a hash again.

### Google

Google mode lets a chosen set of Google accounts sign in. You create an OAuth
client once in Google Cloud, then point the portal at it.

#### 1. Create a Google OAuth client

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and select
   or create a project.
2. Go to **APIs & Services → OAuth consent screen**. Choose **External**, give
   the app a name and your support email, and add yourself under **Test users**
   (External apps stay in "testing" until verified — test users can still sign
   in). The portal only requests the `openid` and `email` scopes.
3. Go to **APIs & Services → Credentials → Create credentials → OAuth client ID**.
4. Choose **Web application**.
5. Under **Authorized redirect URIs**, add the portal callback URL exactly as
   users will reach it:
    - Local: `http://localhost:8080/auth/google/callback`
    - Behind HTTPS: `https://portal.example.com/auth/google/callback`
6. Click **Create** and copy the **Client ID** and **Client secret**.

#### 2. Configure the portal

Put the non-secret parts in `config.json`:

```json
"portal": {
  "enabled": true,
  "authMode": "google",
  "google": {
    "clientId": "1234567890-abc.apps.googleusercontent.com",
    "redirectUri": "https://portal.example.com/auth/google/callback",
    "allowedEmails": ["you@gmail.com", "spouse@gmail.com"]
  }
}
```

Put the **secret** in `credentials.json`:

```json
"portal": {
  "google": { "clientSecret": "GOCSPX-your-client-secret" }
}
```

- `redirectUri` **must** match one of the Authorized redirect URIs above,
  character for character (scheme, host, port, path).
- Only emails in `allowedEmails` may sign in; everyone else is rejected after
  Google verifies them. The list **must not be empty** for `google`/`both` mode:
  the portal treats an empty allow-list as un-loginable and **refuses to boot**,
  rather than starting a portal nobody can sign into.
- Use `authMode: "both"` to require Google **and** the portal password.

#### Advanced: override the Google endpoints

The portal talks to Google's public endpoints by default. Two env vars let you
point it at a different OpenID-Connect-style provider or a local stub:

| Env var | Default |
| --- | --- |
| `GOOGLE_AUTH_BASE` | `https://accounts.google.com/o/oauth2/v2/auth` |
| `GOOGLE_TOKEN_URL` | `https://oauth2.googleapis.com/token` |

This seam is what the automated end-to-end tests use: CI starts a local
fake-Google server and drives the **entire** browser flow (click *Continue with
Google* → consent → callback → email allow-list → app), so the Google path is
validated on every pull request with no real Google account or network access.
The same flow works unchanged against real Google once the client above is set.

#### Validate a real Google client in CI (optional secrets)

The fake-Google flow proves the *portal code* works. To additionally prove that
**your real OAuth client** is configured correctly (client id/secret valid and
the redirect URI registered), the E2E pipeline runs a secret-gated smoke,
`scripts/google-oauth-smoke.mjs`. It never opens a browser — it asks Google's
token endpoint to exchange a deliberately invalid code with your real
credentials and asserts Google's reply:

- `invalid_grant` → **pass** (credentials + redirect URI are recognised; only
  the throwaway code was rejected),
- `invalid_client` → fail (client id/secret wrong),
- `redirect_uri_mismatch` → fail (redirect URI not registered).

Add these repository secrets (**Settings → Secrets and variables → Actions**) to
turn it on; when any is missing the smoke self-skips so forks stay green:

| Secret | Value |
| --- | --- |
| `GOOGLE_CLIENT_ID` | Your OAuth client id (`…apps.googleusercontent.com`). |
| `GOOGLE_CLIENT_SECRET` | The matching client secret (`GOCSPX-…`). |
| `GOOGLE_REDIRECT_URI` | A redirect URI registered on the client, e.g. `http://127.0.0.1:8088/auth/google/callback`. |

The client secret is read only from the environment and is never printed. Run it
locally the same way: `GOOGLE_CLIENT_ID=… GOOGLE_CLIENT_SECRET=… GOOGLE_REDIRECT_URI=… npm run smoke:google-config`.

## API access for apps and scripts (bearer tokens)

The portal's REST API (`/api/*`) powers the web UI, but it is also a stable
surface for **native apps and scripts** — including the companion mobile config
app. Browsers authenticate with a session **cookie**; a non-browser client
authenticates with a **bearer token** instead. The `/api` guard accepts either.

### Get a token

`POST /auth/token` with the portal password returns a signed token:

```bash
curl -sX POST http://127.0.0.1:8080/auth/token \
  -H 'content-type: application/json' \
  -d '{"password":"your-portal-password"}'
# → {"token":"<opaque-token>"}
```

A wrong, empty, or non-string password returns `401`, and the route is
rate-limited exactly like `/auth/login`.

In `authMode: "both"` this route returns `409` instead of a token. A password
alone can never satisfy `both`, so a token minted from one would be rejected by
every `/api` call that followed — the route says so up front rather than handing
back a credential that only looks valid. A client that needs `both` signs in
through `/auth/app/authorize`, where the second factor can actually be
collected.

### The app sign-in asks before it hands over a code

`/auth/app/authorize` does not mint a code the moment an authorized browser
reaches it. It answers with a page naming the device that is asking, and only
the Approve button on that page produces the code.

The step exists because the redirect target is a custom scheme
(`bankimporter://auth`). Any app on the phone can register that scheme, and PKCE
does not help when the person who wrote the link also chose the challenge — they
hold the verifier. Without the approval, opening a crafted link in a browser
that is already signed in to the portal would mint a code and hand it to
whichever app answers the scheme.

The approval is signed by the portal, tied to that exact request, and expires
after five minutes, so a link cannot carry one that was issued for something
else. This narrows the window rather than closing it: a person who approves
anyway has approved. Closing it entirely needs a verified HTTPS redirect target,
which is not available when the address belongs to the operator.

### A lost refresh reply does not sign the phone out

Each `/auth/app/refresh` spends the refresh token it is given and returns a new
one. Presenting a spent token again normally means a copy exists, so the portal
revokes every token of that sign-in and the phone has to sign in again.

A phone whose refresh reply never arrived holds only the spent token, so for
two minutes after a rotation that token is still accepted, even when it would
have expired sooner: each time, it replaces the successor nobody has used with
a new one. A spent token whose successor has already been presented, one
presented more than two minutes after its rotation, one presented at a time
the portal's clock puts before its rotation (as after the clock is set back),
or one from a sign-in that was revoked still revokes everything. That holds
after the token's own lifetime too, because a refresh token names the sign-in it
belongs to: once both those two minutes and its own lifetime have passed,
presenting a spent token to `/auth/app/refresh` or `/auth/app/revoke` still
revokes that sign-in while any of it is live. If that sign-in has already
ended, the token is simply unknown.
If someone else redeemed the spent token in those two minutes, the phone's own
token is the one replaced, and its next refresh revokes the sign-in for both.

The portal accepts a spent token again only if the spent token names its
successor, which releases before 1.43.2 did not record: a token one of them
spent names none, so a reply lost in the two minutes around an upgrade from
such a release still signs that phone out. A refresh token issued before 1.46.0
does not name its sign-in, so once such a token is spent and both those two
minutes and its own lifetime have passed, `/auth/app/refresh` refuses it as
unknown without revoking the sign-in, as earlier releases did. Every token
issued from 1.46.0 on names its sign-in.

Rolling back to a release from 1.43.0 on keeps every phone signed in, as such a
release accepts tokens that name their sign-in. A release from 1.43.2 on keeps
the spent tokens too, but once both those two minutes and a spent token's own
lifetime have passed, its `/auth/app/refresh` refuses that token as unknown
rather than revoking the sign-in; 1.43.0 and 1.43.1 discard the spent tokens,
so presenting one is refused as unknown.

If the portal cannot save its session state, `/auth/app/refresh` answers `503`
and leaves the refresh token unspent, so the phone can retry with the same
token once storage recovers. A replayed spent token still revokes the sign-in
during such an outage.

### Use the token

Send it as an `Authorization: Bearer` header on any `/api/*` request:

```bash
TOKEN=...   # the value returned by /auth/token
curl -s http://127.0.0.1:8080/api/config -H "authorization: Bearer $TOKEN"
```

`GET /auth/status` accepts the same header, so a client can check whether its
token is still valid before making a call.

### Read import status

`GET /api/status` returns the recent import runs (per-bank outcome, transaction
count, duration, and timestamp) from the importer's audit log:

```bash
curl -s http://127.0.0.1:8080/api/status -H "authorization: Bearer $TOKEN"
# → {"runs":[{"timestamp":"…","banks":[{"name":"leumi","status":"success","txns":3}]}]}
```

The importer writes the audit log and the portal reads it, so both must agree on
the file. It defaults to `/app/data/audit-log.json`, on the data volume both
services mount at `/app/data` (see
[Least privilege](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md#least-privilege-importer-reads-portal-writes)). If you set
**`AUDIT_LOG_PATH`**, set the same path on both services, on a volume the
importer can write; `/app/config` does not work, because the importer mounts it
read-only. The payload is a redacted summary — no
account numbers, transaction details, or credentials. A stored run or bank row
whose fields do not match this response, such as one a hand edit left, is left
out of the list; the file itself is not changed.

### Register for push notifications

`POST /api/devices` with `{ "token": "ExponentPushToken[…]" }` registers the
mobile app for push; `DELETE /api/devices` with the same body unregisters it.
The importer then sends each registered device a push via Expo Push. A push
holds only fixed words, so no bank name, account, amount, count or error text
passes through Expo or shows on a lock screen; the app reads the details from
the portal:

| Event | Title | Text |
| --- | --- | --- |
| Import finished | `Bank import complete`, or `Bank import finished with issues` when a bank failed | `Open the app for details.` |
| Import error | `Bank import error` | `Check the importer for details.` |
| Any other message | `Israeli Bank Importer` | `You have a new notification.` |
| OTP needed | `OTP required` | `A bank needs a one-time code. Open the app to enter it.` |

An OTP push's data holds only `"type": "otp"` and the request id, never the
bank; the app reads the pending request, bank included, from the portal.

The portal writes the device list and the importer reads it, at
**`DEVICE_TOKENS_PATH`** (default `/app/data/devices.json`, on the shared data
volume). If you set it, set the same path on both services. Keep
`notifications.enabled: true`.

#### List and remove push devices

`GET /api/devices` lists the registered devices in the order they registered,
oldest first:

```bash
curl -s http://127.0.0.1:8080/api/devices -H "authorization: Bearer $TOKEN"
# → [{"id":"3f9a0c51b2d4","familyId":"…","registeredAt":1767312000000}]
```

- `id` is the first 12 hex digits of the SHA-256 of the device's push token.
  The list never shows the token itself.
- `familyId` names the app sign-in that registered the device. It is `null`
  when no app sign-in did, as for a browser session or a `/auth/token` bearer.
- `registeredAt` is when the device registered, by the host clock, in epoch
  milliseconds. It is `0` for a device that a release before 1.46.0
  registered, which the portal drops at its next check. A device that
  registers again gets a new time and moves to the end of the list. The list
  keeps registration order even if the clock was set back between
  registrations, so the times may not ascend.

`DELETE /api/devices/<id>` removes the device with that id. It answers `200`
with `{"ok":true}`, `404` when no device has that id, and `400` when the id is
not 12 lowercase hex digits. The web UI shows the same list under
**Push devices** in the **Portal** section, with a **Remove** button on each
device.

Both routes answer `500` when the device file cannot be read or is damaged
(for example, not valid JSON, a symlink, or a `tokens` entry that is not a
list), instead of an empty list or a `404`. The portal log names the cause.

A removed phone gets no notifications until the app registers it again. To
stop a phone for good, sign it out of the app: ending its app sign-in removes
its devices at once, or at the next check when the device file cannot be
changed then (see
[When a device is dropped](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md#when-a-device-is-dropped)).

#### When a device is dropped

The portal drops a device on its own:

- **At once** when the app sign-in that registered it ends: the phone signs
  out, or the sign-in is revoked, as after a refresh-token replay. If the
  device file cannot be changed then, the sign-in still ends, and the device
  is dropped at the next check instead.
- **At the first check after an upgrade from a release before 1.46.0**, for
  every device that release registered: it records no sign-in, so the portal
  cannot tell whether that sign-in still holds. The first check runs at
  startup, so on each phone, tap **Disconnect** in the app and sign in again
  to register it; see
  [Upgrading](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/UPGRADING.md#phones-register-for-push-notifications-again).
- **At the next check** when the portal's sign-in settings changed after the
  device registered (the password, the Google allow-list, the auth mode, or
  `portal.sessionSecret`, which applies only at a restart), or when the app
  sign-in that registered it expired. The portal checks at startup, after
  each config save through the portal, and before an authorized API request
  when the last check started 15 minutes ago or more, or when no check has
  completed under the current sign-in settings.

Until that check runs, imports still notify the phone, so with no API traffic
it is notified until the portal restarts or saves its config. Sign-in settings changed by hand in the config files take effect only
when the portal restarts, and a device registered under the old settings is
dropped at that start.

### Upgrade both services together

Run the same release on the importer and the portal, and do not roll back.
The import history and `devices.json` are now saved as a JSON object (for
example `{"entries": […]}`) instead of a bare list. This release reads the old
lists and converts each file on its next write, but an earlier release reads
the new files as empty. An older portal that registers a device would then
rewrite `devices.json` with only that device.

App OTP requests now live in one file per request beside `otp-requests.json`,
and an earlier release does not see them. A request pending during the upgrade
is not carried over: the bank login waiting for it times out, and the next
import asks again. The old `otp-requests.json` is removed an hour after its
last write.

These files are owner-only (`0600`), so both services must run as the same
user. The shipped image runs both as `node`.

The portal's app sign-ins (`app-tokens.json`) are saved as `{"tokens": […]}`
too, and are owner-only. This release reads the old list, so the upgrade signs
no phone out. A rollback to a release before 1.43.0 signs every phone out: it
reads the new file as holding no sign-ins, and each phone must sign in again.

Run one portal process per `app-tokens.json` and per session-state volume. Two
portals writing the same files can undo each other's latest change: a phone can
be signed out, a sign-in you revoked can come back, or a completed session
epoch bump can be rolled back.

### Token lifetime and security

- **Short-lived by design.** A bearer token is the portal's stateless,
  HMAC-signed session token, and it expires 15 minutes after it is issued. The
  browser cookie is a separate, longer-lived token; neither is accepted in the
  other's place. Both lifetimes run on the server clock, so setting it back
  never lengthens a token issued afterwards.
- **Rotation evicts tokens.** The token embeds a fingerprint of the credentials
  in force when it was issued, so changing the portal password (or the Google
  allow-list) immediately invalidates every outstanding token — the client must
  request a new one.
- **Revoking a sign-in kills its access tokens.** Signing a device out, or a
  refresh-token replay, revokes that sign-in's refresh family; access tokens
  minted from it are refused at once instead of working until they expire.
- **`password` mode is the right fit for scripts.** In `both` mode this route
  refuses (`409`), because a header-only client has no way to satisfy the Google
  factor. Use `authMode: "password"` for scripts, or the app sign-in flow at
  `/auth/app/authorize` for anything that can open a browser.
- Store the token in the platform secret store (Keychain / Keystore), never in
  plain text.

### Reaching a self-hosted portal from a phone

The API can edit bank secrets, so **never publish its port to the internet**.
Reach your own importer over a **private tunnel** instead:

- **Tailscale (recommended):** install it on the importer host and on your phone,
  then front the portal with `tailscale serve --bg 8080` and connect to the
  `https://<node>.<tailnet>.ts.net/` URL it prints. Traffic is encrypted
  end-to-end with no publicly exposed ports. See *Reach it from your phone with
  Tailscale* above for the `PORTAL_SECURE_COOKIES` and `PORTAL_TRUST_PROXY`
  settings it needs.
- **TLS reverse proxy:** if you must expose it, front it with HTTPS (see *Expose
  over HTTPS* above) and set `PORTAL_SECURE_COOKIES=true`.

## Security

- Binds `127.0.0.1` by default; set `host`/`PORTAL_HOST=0.0.0.0` to expose, and
  only do so behind auth + HTTPS. The portal itself speaks plain HTTP; HTTPS
  comes from a TLS reverse proxy in front of it — see
  [Expose over HTTPS](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md#expose-over-https).
- Secrets are masked in the UI and preserved on save unless you change them.
- Saves are split into `config.json` (settings) + `credentials.json` (secrets);
  credentials are re-encrypted when `CREDENTIALS_ENCRYPTION_PASSWORD` (or the
  legacy `CONFIG_PASSWORD`) is set.
- The runtime files the portal shares with the importer (the import history,
  device tokens and OTP files) are owner-only (`0600`) and replaced atomically;
  see *Upgrade both services together* above.
- `app-tokens.json` keeps only a SHA-256 hash of each app refresh token. If the
  portal cannot read it, an app sign-in or refresh fails with a server error
  instead of treating the file as empty and signing every phone out.
- A refresh token begins with the id of its sign-in, which is no secret: access
  tokens, `GET /api/devices`, `app-tokens.json` and `devices.json` carry it too.
  Knowing it is enough to sign that phone out, never to sign in.
- A server error never carries its cause: it answers a fixed message such as
  `Internal server error` or `Failed to persist configuration`, and the cause
  (a file path, an error code) goes to the portal log.
- No other page can show the portal in a frame: every page and route answer
  carries `X-Frame-Options: DENY` and the policy `frame-ancestors 'none'`, so a
  page cannot load the signed-in portal out of sight and steer a click onto
  *Save changes* or *Approve* (clickjacking). That includes a page on another
  port of the same host, which the browser sends the session cookie to. A
  reverse proxy may add its own `Content-Security-Policy`, but it must keep
  the portal's.
- Session cookies are HMAC-signed with `sessionSecret`; the portal refuses to
  start on a missing/weak secret (under 16 chars or a known placeholder).
- Sessions are bound to the credentials in force when you signed in: changing the
  portal password or the Google `allowedEmails` list immediately invalidates every
  existing session, so a rotated password or a revoked account cannot keep using an
  already-issued cookie (users must sign in again).
- Signing out revokes the session on the server, even when the server clock has
  run past the cookie's expiry, so a copy of the cookie taken before sign-out is
  refused afterwards. If the revocation cannot be saved, the portal moves the
  session cutoff past that cookie and every cookie already signed out, so those
  sign-outs hold even if their revocation entries are lost. Every session
  issued before the cutoff is signed out too, including ones issued after that
  cookie but before a later signed-out one. Sessions issued after the cutoff
  stay signed in while the revocation file stays readable; an unreadable one
  signs out every session. If neither can be saved, sign-out answers `503`,
  still clears the browser cookie, and the page reports the failure. A copy of
  the cookie can then stay usable, and signing out again cannot end it because
  the browser no longer holds it: rotate `portal.sessionSecret` in
  `credentials.json` and restart the portal to end every session.
- A new sign-in never revives a dead session: a factor proven by a cookie that
  was signed out, issued before the cutoff, or issued by a release before
  durable sessions is not carried into the next sign-in step.
- If the portal cannot save its session state, password sign-in, the Google
  sign-in, `/auth/token` and the app sign-in answer `503` instead of issuing a
  session that a later sign-out could not tell apart from others.
- The `/api` also accepts **bearer tokens** (`POST /auth/token`) for native apps
  and scripts — see *API access for apps and scripts* above. Expose that surface
  only over a private tunnel (Tailscale) or a TLS proxy; never publish it to the
  internet.
