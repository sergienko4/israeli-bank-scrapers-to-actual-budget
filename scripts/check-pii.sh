#!/usr/bin/env bash
# scripts/check-pii.sh
# Fails when TypeScript source interpolates a PII-bearing variable into a
# thrown error or a log line. Three pattern families:
#   1. ${password|token|otp|secret|digits|creditCard} on a throw/Error/fail( line
#   2. ${...proxy...} on a logger/.info/.warn/.error line
#   3. getLogger().info(...) interpolating merchant/amount/payee/customer names
# Statements are scanned whole, so wrapping a call across lines cannot hide a
# leak. Static field names ("password is missing") are not matched.
#
# Run via: npm run lint:pii   (or: bash scripts/check-pii.sh [root])
# Root defaults to src/. Exits 0 when clean, 1 on a hit, 2 on a bad root.

set -euo pipefail

ROOT="${1:-src}"

if [ ! -d "$ROOT" ]; then
  echo "PII scan root not found: $ROOT"
  exit 2
fi

HITS=$(find "$ROOT" -type f -name "*.ts" -exec awk '
function leak(s, low) {
  low = tolower(s)
  if (low ~ /(throw|error|fail[[:space:]]*\()/ && s ~ /\$\{(password|token|otp|otpLongTermToken|botToken|secret|digits|creditCard)\}/) return 1
  if (low ~ /(logger|\.info[[:space:]]*\(|\.warn[[:space:]]*\(|\.error[[:space:]]*\()/ && low ~ /\$\{[^}]*proxy[^}]*\}/) return 1
  if (low ~ /getlogger\(\)\.info/ && low ~ /\$\{[^}]*(\.merchant|\.amount|\.payee|customername|payeename)/) return 1
  if (low ~ /(throw|error|fail[[:space:]]*\(|pass[[:space:]]*\(|warn[[:space:]]*\(|logger|\.info[[:space:]]*\(|\.warn[[:space:]]*\(|\.error[[:space:]]*\()/ && s ~ /\$\{[^}]*(password|token|otp|otpLongTermToken|botToken|secret|digits|creditCard|\.url|\.server|card6Digits|email|userCode|nationalID)/) return 1
  return 0
}
function flush() {
  if (stmt != "" && leak(stmt)) print file ":" start ":" first
  stmt = ""
}
FNR == 1 { flush(); file = FILENAME }
{
  if ($0 ~ /^[[:space:]]*(\/\/|\/\*|\*|\*\/)/) next
  if (stmt == "") { start = FNR; first = $0 }
  stmt = stmt "\n" $0
  if ($0 ~ /;/ || $0 ~ /^[[:space:]]*[})][[:space:]]*$/) flush()
}
END { flush() }
' {} +)

if [ -n "$HITS" ]; then
  echo "PII variable interpolation detected:"
  echo "$HITS"
  exit 1
fi
echo "No PII detected in error messages or info logs"
