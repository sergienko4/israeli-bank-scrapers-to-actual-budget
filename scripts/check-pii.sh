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
function scan_line(line,    i, c, n, nextc, code, sq) {
  sq = sprintf("%c", 39)
  n = length(line); code = ""
  for (i = 1; i <= n; i++) {
    c = substr(line, i, 1)
    nextc = (i < n) ? substr(line, i+1, 1) : ""
    if (in_block) {
      if (c == "*" && nextc == "/") { in_block = 0; i++ }
      continue
    }
    if (in_single) {
      code = code c
      if (c == "\\") { i++; if (i <= n) code = code substr(line, i, 1); continue }
      if (c == sq) in_single = 0
      continue
    }
    if (in_double) {
      code = code c
      if (c == "\\") { i++; if (i <= n) code = code substr(line, i, 1); continue }
      if (c == "\"") in_double = 0
      continue
    }
    if (in_template) {
      code = code c
      if (c == "\\") { i++; if (i <= n) code = code substr(line, i, 1); continue }
      if (c == "`") in_template = 0
      continue
    }
    if (c == "/" && nextc == "/") break
    if (c == "/" && nextc == "*") { in_block = 1; i++; continue }
    code = code c
    if (c == sq) in_single = 1
    else if (c == "\"") in_double = 1
    else if (c == "`") in_template = 1
    else if (c == ";") boundary = 1
  }
  return code
}
function flush() {
  if (stmt != "" && leak(stmt)) print file ":" start ":" first
  stmt = ""
}
FNR == 1 {
  flush(); file = FILENAME
  in_block = 0; in_single = 0; in_double = 0; in_template = 0
}
{
  boundary = 0
  code = scan_line($0)
  if (code ~ /^[[:space:]]*$/) next
  if (stmt == "") { start = FNR; first = $0 }
  stmt = stmt "\n" code
  if (boundary || code ~ /^[[:space:]]*[})][[:space:]]*$/) flush()
}
END { flush() }
' {} +)

if [ -n "$HITS" ]; then
  echo "PII variable interpolation detected:"
  echo "$HITS"
  exit 1
fi
echo "No PII detected in error messages or info logs"
