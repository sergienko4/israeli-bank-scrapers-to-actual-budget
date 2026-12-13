# Supported Banks

Seventeen Israeli financial institutions are supported — major banks and credit cards.

| # | Institution | Config key | Login fields | 2FA / OTP |
|---|-------------|-----------|--------------|-----------|
| 1 | Bank Hapoalim | [`hapoalim`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/hapoalim.md) | userCode, password | optional |
| 2 | Bank Leumi | [`leumi`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/leumi.md) | username, password | optional |
| 3 | Discount Bank | [`discount`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/discount.md) | id, password, num | optional |
| 4 | Mizrahi Tefahot | [`mizrahi`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/mizrahi.md) | username, password | optional |
| 5 | Mercantile | [`mercantile`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/mercantile.md) | id, password, num | optional |
| 6 | Otsar Hahayal | [`otsarHahayal`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/otsarHahayal.md) | username, password | optional |
| 7 | Beinleumi | [`beinleumi`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/beinleumi.md) | username, password | optional |
| 8 | Massad | [`massad`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/massad.md) | username, password | optional |
| 9 | Yahav | [`yahav`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/yahav.md) | username, nationalID, password | optional |
| 10 | Pagi | [`pagi`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/pagi.md) | username, password | optional |
| 11 | One Zero | [`oneZero`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/oneZero.md) | email, password, phoneNumber | **required** |
| 12 | Visa Cal | [`visaCal`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/visaCal.md) | username, password | optional |
| 13 | Max (Leumi Card) | [`max`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/max.md) | username, password, id | optional |
| 14 | Isracard | [`isracard`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/isracard.md) | id, card6Digits, password | optional |
| 15 | Amex | [`amex`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/amex.md) | id, card6Digits, password | optional |
| 16 | PayBox (by Discount Bank) | [`paybox`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/paybox.md) | phoneNumber | **required** |
| 17 | Pepper (by Bank Leumi) | [`pepper`](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/pepper.md) | phoneNumber, password | **required** |

Use the **Config key** as the bank name in your `config.json`.

## Common fields (any bank)

Every bank entry shares the same shape on top of its credentials:

```json
"<bankKey>": {
  "<...credentials...>": "...",
  "daysBack": 14,                  // or "startDate": "2026-02-01"
  "targets": [
    { "actualAccountId": "uuid", "reconcile": true, "accounts": "all" }
  ],
  "twoFactorAuth": false,          // optional
  "twoFactorTimeout": 300          // optional, seconds
}
```

Full reference: [Bank options](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/banks.md).

## 2FA / OTP

Any bank with an SMS verification screen supports `twoFactorAuth: true`. The importer prompts for the code in Telegram, or in the [mobile app](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/OTP-AUTOFORWARD.md#alternative-native-app-otp-no-telegram) when the OTP delivery channel is `app`. For automated handling, see [OTP auto-forward](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/OTP-AUTOFORWARD.md).

**OneZero, PayBox, and Pepper need 2FA on every login**, but after the first SMS login the importer saves what keeps the login and sends it on later logins, so they skip the SMS: a long-term token for OneZero and PayBox, and the enrolled device's state for Pepper. Keep `twoFactorAuth: true`; see [Long-term token](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/banks.md#long-term-token) and [Pepper](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/banks/pepper.md#2fa--otp). For the FIBI banks (Beinleumi, Massad, Otsar Hahayal and Pagi), the importer keeps the device the bank remembers the same way, so when the bank asks for a code, later runs can skip it.

## Security tips

- Mount `config.json` read-only in Docker (`:ro`).
- `chmod 600 config.json` outside the container.
- [Encrypt your config](https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/encrypted-config.md) when storing it on disk.
- Use the split `credentials.json` + `config.json` pattern so settings stay shareable.
