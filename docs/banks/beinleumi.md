# Beinleumi

| Property | Value |
|----------|-------|
| Config key | `beinleumi` |
| Login fields | username, password |
| 2FA / OTP | optional |

## Login fields

| Field | Description |
|-------|-------------|
| `username` | Your internet-banking username. |
| `password` | Your internet-banking password. |

## Sample config

```json
{
  "beinleumi": {
    "username": "your_username",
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
  "beinleumi": {
    "username": "your_username",
    "password": "your_password",
    "twoFactorAuth": true,
    "twoFactorTimeout": 300,
    "daysBack": 14,
    "targets": [...]
  }
}
```

The importer prompts for the code when the bank asks for one: in Telegram, or in the [mobile app](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/OTP-AUTOFORWARD.md#alternative-native-app-otp-no-telegram) when the OTP delivery channel is `app`. After a login that enrolls this device, the importer saves the device id the bank remembers and sends it on later runs, so they can skip the code; see [Long-term token](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/banks.md#long-term-token). For automated handling, see [OTP auto-forward](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/OTP-AUTOFORWARD.md).

## Known gotchas

SMS-based 2FA is common. Set `twoFactorAuth: true` and answer the OTP prompt in Telegram, or in the [mobile app](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/OTP-AUTOFORWARD.md#alternative-native-app-otp-no-telegram) when the OTP delivery channel is `app`.

## See also

- [Bank options](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/banks.md) - full schema reference
- [Banks index](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/index.md) - all 17 banks
- [Troubleshooting](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/troubleshooting.md)
