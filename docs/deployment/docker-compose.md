# Docker Compose

The recommended way to run the importer. The repo ships a `docker-compose.yml` that starts **both** Actual Budget and the importer as a single stack.

## Files in the repo

```text
docker-compose.yml          # Actual Budget + importer
config.json.example         # template — copy to config/config.json
```

## First-time setup

```bash
# 1. Start Actual Budget only
docker compose up -d actual-server

# 2. Open http://localhost:5006
#    - Sign in or create your account
#    - Create a budget
#    - Settings → Show Advanced Settings → Sync ID → copy

# 3. Put config.json in ./config/ and edit it (config/config.json):
#      "serverURL": "http://actual-server:5006"   ← internal service name
#      "syncId": "<your Sync ID>"

# 4. Start the importer
docker compose up -d importer
```

## Daily operations

```bash
docker compose up -d                            # start everything
docker compose logs -f                          # tail logs
docker compose pull && docker compose up -d     # update after setting the new tag
docker compose down                             # stop everything
```

The importer's image is pinned to a release tag. Images are tagged only by version, with no `latest` tag, so to update, first set the importer's `image:`, and the portal's if you run it, to the new release's tag. The same pull also updates Actual Budget, whose compose entry tracks its newest release.

## `serverURL` inside compose vs outside

- **Inside docker-compose:** `http://actual-server:5006` (internal Docker network DNS).
- **From a browser / standalone `docker run`:** `http://localhost:5006`.

## Customize schedule and timezone

Edit `docker-compose.yml`:

```yaml
services:
  importer:
    environment:
      - TZ=Asia/Jerusalem
      - SCHEDULE=0 */8 * * *    # Every 8 hours
```

## Persistence

Named volumes are used by default — data survives container recreation. To use host bind mounts instead, edit the `volumes:` block in `docker-compose.yml`:

```yaml
volumes:
  - ./config:/app/config:ro     # config DIRECTORY (config.json + optional credentials.json) — importer is read-only
  - ./data:/app/data
  - ./cache:/app/cache
```

`:ro` is correct for the **importer** — it never writes its config. If you enable the optional config portal (see `docs/configuration/portal.md`), the portal service must mount the **same `./config` directory read-write** (`./config:/app/config:rw`): the portal saves atomically (write a temp file, then rename), which a read-only — or single-file — mount breaks. Always bind-mount the **directory**, never a single `config.json` file. The portal must also mount the importer's data directory at the same `/app/data` path (`./data:/app/data` here): the two services pass OTP codes, device tokens and the import history through it. Keep it on a local disk or a Docker volume, since it needs hard links, which an SMB/CIFS share does not have.

## Memory limits

The importer ships with a **2 GB memory ceiling** in `docker-compose.yml`:

```yaml
services:
  importer:
    mem_limit: 2g
    memswap_limit: 2g       # no swap growth beyond the ceiling
    deploy:
      resources:
        limits:
          memory: 2g
```

Both forms are set on purpose — `deploy.resources` is ignored by Compose v1, `mem_limit` is ignored by Swarm.

**Do not remove them.** Without a ceiling, a memory leak lets the container keep allocating host RAM until the machine stops scheduling processes and becomes unreachable. With the ceiling, only the import process is killed and the host is unaffected.

The 2 GB figure was measured before 1.45.0, when the image still shipped a browser for bank scrapes:

| Component | Measured before 1.45.0 |
| --- | --- |
| Node baseline | ~200 MB |
| One bank browser (worst case, heavy SPA) — not started since 1.45.0 | ~1 GB |
| Receipt OCR (tesseract + sharp) | ~300 MB |
| Headroom | remainder |

Since 1.45.0 the importer scrapes banks without a browser, so the same ceiling leaves more headroom. Raise it only after the host's kernel log shows that the container reached its own limit: `OOMKilled: true` can also mean the whole host ran out of memory, and then a higher limit will not help. [Troubleshooting → Container is OOM-killed](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/troubleshooting.md#container-is-oom-killed-or-the-host-becomes-unresponsive) shows the check.

> `--max-old-space-size` is **not** a substitute. It caps only the JS heap, not native memory such as the image buffers and WebAssembly memory that receipt OCR uses. The cgroup limit is what actually protects the host.

## Health

```bash
docker compose ps        # both services up?
docker compose top       # process tree per container
docker compose stats     # CPU / mem / IO
```

For long-term operations, see [VM deployment](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/deployment/vm.md).
