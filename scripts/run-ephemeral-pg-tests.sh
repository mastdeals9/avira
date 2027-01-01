#!/usr/bin/env bash
set -euo pipefail

# Dedicated disposable PostgreSQL cluster for the 6 ephemeral integration suites.
# Strictly local Unix socket (/tmp/.s.PGSQL.54329) with no TCP listener.
PGDATA="${PGDATA_54329:-/tmp/avira_qa_pg54329}"
PGLOG="${PGLOG_54329:-/tmp/avira_pg_54329.log}"
INITLOG="/tmp/avira_pg_init_54329.log"

cleanup() {
  pg_ctl -D "$PGDATA" stop -m fast >/dev/null 2>&1 || true
  rm -rf "$PGDATA" "$PGLOG" "$INITLOG"
}
trap cleanup EXIT

rm -rf "$PGDATA" "$PGLOG" "$INITLOG"
initdb -D "$PGDATA" -U "$USER" --auth=trust --encoding=UTF8 >"$INITLOG" 2>&1
pg_ctl -D "$PGDATA" -l "$PGLOG" -o "-k /tmp -p 54329 -h ''" start >/dev/null
sleep 1

node --test --test-concurrency=1 \
  tests/credit-note-complete-accounting-integration.test.mjs \
  tests/receipt-voucher-posting-and-gl-integration.test.mjs \
  tests/sales-profitability-performance-optimization.test.mjs \
  tests/sales-profitability-unallocated-expenses-hotfix.test.mjs \
  tests/supplier-advance-and-multi-document-bank-reconciliation.test.mjs \
  tests/unified-party-settlement-and-vouchers.test.mjs
