#!/usr/bin/env bash
set -euo pipefail
# Never use an existing database. Private PG16 socket cluster in isolated CI or
# approved disposable machine only. No remote services, live tokens or passwords.
[[ $# == 2 ]] || { echo 'usage: bash scripts/run-operator-session-proof.sh /trusted/pg16/bin /trusted/node22' >&2; exit 1; }
[[ "$(id -u)" != 0 ]] || { echo 'non-root disposable runner required' >&2; exit 1; }
PG_BIN="$(realpath "$1")"; NODE="$(realpath "$2")"
[[ "$("$PG_BIN/postgres" --version)" =~ 'PostgreSQL) 16.' ]]
[[ "$("$NODE" --version)" =~ ^v22\. ]]
ROOT_PATH="$(cd -- "$(dirname -- "$0")/.." && pwd)"
umask 077
D="$(mktemp -d /tmp/aion-operator-session.XXXXXXXX)"; mkdir -m700 "$D/socket"
export LD_LIBRARY_PATH="$(dirname "$PG_BIN")/lib"
STARTED=0
finish(){ if [[ "$STARTED" == 1 ]]; then "$PG_BIN/pg_ctl" -D "$D/db" -m immediate -w stop >/dev/null; fi; rm -rf -- "$D"; }
trap finish EXIT
"$PG_BIN/initdb" -D "$D/db" -U fixture_admin --auth-local=trust --auth-host=reject --no-locale >/dev/null
"$PG_BIN/pg_ctl" -D "$D/db" -l "$D/postgres.log" -o "-c listen_addresses= -k $D/socket -p 5432 -c unix_socket_permissions=0700 -c log_statement=none -c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0" -w start >/dev/null || { echo 'private fixture PostgreSQL could not start; no fallback' >&2; exit 1; }
STARTED=1
env -i PATH=/usr/bin:/bin AION_OPERATOR_SESSION_FIXTURE_ROOT="$D" AION_OPERATOR_SESSION_FIXTURE_ONLY=1 "$NODE" --test "$ROOT_PATH/scripts/test-operator-session-postgres.mjs"
