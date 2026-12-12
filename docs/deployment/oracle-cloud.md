# Oracle Cloud (free tier)

Oracle Cloud's "Always Free" ARM Ampere VMs work great for the importer. This guide covers the VM, Docker and the delay between banks.

## Provision the VM

- Ampere A1 (ARM): `2 OCPU / 12 GB RAM` free tier is plenty.
- Ubuntu 22.04 or 24.04 LTS.
- Open the inbound port for Actual Budget UI (e.g. 5006) only to your IP — or skip it and reverse-proxy via Cloudflare Tunnel.

## Install Docker

```bash
sudo apt update
sudo apt install -y docker.io docker-compose-plugin
sudo usermod -aG docker $USER
exit && ssh ...   # reconnect for group membership
```

## Rate limiting

Increase the inter-bank delay to give the IP some quiet time between scrapes — Oracle Cloud public IPs sometimes look bot-ish to Israeli bank WAFs:

```json
"delayBetweenBanks": 5000
```

## Resources

The image is multi-arch, so it runs natively on ARM Ampere, and the importer needs no browser. Every 8 hours is a comfortable `SCHEDULE` cadence.

## See also

- [Bank options — timeouts and retries](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/banks.md#timeouts-and-retries)
- [Rate limiting](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/rate-limiting.md)
- [Troubleshooting](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/troubleshooting.md)
