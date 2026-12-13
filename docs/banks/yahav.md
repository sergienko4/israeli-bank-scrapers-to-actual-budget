# Yahav

| Property | Value |
|----------|-------|
| Config key | `yahav` |
| Login fields | username, nationalID, password |
| 2FA / OTP | optional |

## Login fields

| Field | Description |
|-------|-------------|
| `username` | Your internet-banking username. |
| `nationalID` | Your 9-digit Israeli ID number - distinct from `username`. |
| `password` | Your internet-banking password. |

## Sample config

```json
{
  "yahav": {
    "username": "your_username",
    "nationalID": "your_nationalID",
    "password": "your_password",
    "daysBack": 14,
    "targets": [
      {
        "actualAccountId": "uuid-from-actual",
        "reconcile": true,
        "accounts": "all"
      }
    ]
  }
}
```

## 2FA / OTP

2FA is **optional** - enable it only if your bank prompts for an SMS code:

```json
{
  "yahav": {
    "username": "your_username",
    "nationalID": "your_nationalID",
    "password": "your_password",
    "twoFactorAuth": true,
    "twoFactorTimeout": 300,
    "daysBack": 14,
    "targets": [...]
  }
}
```

The importer prompts for a code when Yahav requests one: in Telegram, or in the [mobile app](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/OTP-AUTOFORWARD.md#alternative-native-app-otp-no-telegram) when the OTP delivery channel is `app`. For automated handling, see [OTP auto-forward](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/OTP-AUTOFORWARD.md).

## Known gotchas

`nationalID` is your full 9-digit Israeli ID - separate from `username` (or `num`). The importer automatically saves Yahav's device bundle in `bank-tokens.json` after the first login so later runs reuse the enrolled device instead of registering a new device on every run.

## See also

- [Bank options](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/banks.md) - full schema reference
- [Banks index](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/index.md) - all 17 banks
- [Troubleshooting](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/troubleshooting.md)
