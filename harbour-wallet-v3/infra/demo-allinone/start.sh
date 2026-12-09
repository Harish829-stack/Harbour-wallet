#!/usr/bin/env bash
# Harbour DEMO all-in-one launcher (infra/demo-allinone). NOT for production.
#
# Runs the whole backend in ONE container so it fits a single Railway Free service:
#   Postgres 16, Redis (persistent), Redis (cache), NATS JetStream, Centrifugo,
#   migrate (once at boot + daily), rpc-gateway, api, indexer, webhook-ingest,
#   price-poller, tx-tracker, notifier, realtime-bridge, and nginx in front.
#
# The service binaries and their configs are the production ones, unchanged. Only the wiring differs:
#   - every component listens on 127.0.0.1; only nginx listens on $PORT (public)
#   - nginx routes /connection/* -> Centrifugo, /webhooks/* -> webhook-ingest, everything else -> api
#   - internal-only secrets (DB, Redis, NATS, gateway token, Centrifugo API key) are generated fresh at every boot
#   - each Go service still gets ONLY its own variables (env -i), its own Postgres login and its own NATS login
#
# Required variable : ADDRESS_LINK_ENCRYPTION_KEY (64 hex chars; `openssl rand -hex 32`). It encrypts data at rest,
#                     so it must stay the same across restarts.
# Optional          : every provider key the production services read (ALCHEMY_API_KEY, INFURA_API_KEY, ...),
#                     CENTRIFUGO_TOKEN_HMAC_SECRET (else generated per boot), REALTIME_PUBLIC_URL, WEBHOOK_PUBLIC_URL,
#                     TRUSTED_PROXY_CIDRS, DEMO_DISABLE (comma list of services to skip, e.g. "price-poller,notifier"),
#                     DEMO_GOMEMLIMIT (per Go service, default 64MiB).
# Data              : $RAILWAY_VOLUME_MOUNT_PATH (attach a Railway volume at /data), else /data inside the container.
set -euo pipefail

DATA="${RAILWAY_VOLUME_MOUNT_PATH:-${DEMO_DATA_DIR:-/data}}"
PORT="${PORT:-9000}"
RUN=/run/demo
BIN=/app/bin
CFG=/app/config
DEMO=/app/demo
GOMEM="${DEMO_GOMEMLIMIT:-64MiB}"

log() { printf '%s [demo] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "FATAL: $*"; exit 1; }
gen() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
enabled() { [[ ",${DEMO_DISABLE:-}," != *",$1,"* ]]; }

case "$PORT" in
  14222|15432|16379|16380|18000|18080|18081|18082|18083) die "PORT=$PORT collides with an internal port (all internal ports are 1xxxx); use e.g. 9000" ;;
esac
[[ "${ADDRESS_LINK_ENCRYPTION_KEY:-}" =~ ^[0-9a-fA-F]{64}$ ]] \
  || die "set ADDRESS_LINK_ENCRYPTION_KEY to 64 hex characters (openssl rand -hex 32) and keep it stable: it encrypts stored data"

rm -rf "$RUN" && mkdir -p "$RUN" "$DATA" /tmp/nginx
[ -n "${RAILWAY_VOLUME_MOUNT_PATH:-}" ] || log "WARNING: no Railway volume attached; the database is lost on every redeploy (attach one at /data)"

# ---- internal secrets: fresh every boot, never leave the container ---------------------------------------------------
PG_OWNER_PW=$(gen); PG_APP_PW=$(gen)
PG_PW_API=$(gen); PG_PW_INDEXER=$(gen); PG_PW_WEBHOOK=$(gen); PG_PW_PRICES=$(gen); PG_PW_TXTRACK=$(gen); PG_PW_NOTIFIER=$(gen)
REDIS_PW=$(gen); REDIS_CACHE_PW=$(gen)
# NATS parses an env-var value as config syntax: a hex string such as "9e1234567" reads as a number and nats-server refuses
# to start. A leading letter always makes it a string.
genn() { printf 'n%s' "$(gen)"; }
NATS_PASSWORD=$(genn); NATS_PW_API=$(genn); NATS_PW_INDEXER=$(genn); NATS_PW_WEBHOOK=$(genn); NATS_PW_PRICES=$(genn)
NATS_PW_TXTRACK=$(genn); NATS_PW_REALTIME=$(genn); NATS_PW_NOTIFIER=$(genn)
GATEWAY_TOKEN=$(gen); CENTRIFUGO_API_KEY=$(gen)
if [ -z "${CENTRIFUGO_TOKEN_HMAC_SECRET:-}" ]; then
  CENTRIFUGO_TOKEN_HMAC_SECRET=$(gen)
  log "CENTRIFUGO_TOKEN_HMAC_SECRET not set: generated one for this boot (clients get new realtime tokens after a restart)"
fi

# Public URLs: default to this Railway service's own domain.
if [ -n "${RAILWAY_PUBLIC_DOMAIN:-}" ]; then
  REALTIME_PUBLIC_URL="${REALTIME_PUBLIC_URL:-wss://${RAILWAY_PUBLIC_DOMAIN}/connection/websocket}"
  WEBHOOK_PUBLIC_URL="${WEBHOOK_PUBLIC_URL:-https://${RAILWAY_PUBLIC_DOMAIN}}"
else
  REALTIME_PUBLIC_URL="${REALTIME_PUBLIC_URL:-ws://localhost:${PORT}/connection/websocket}"
  WEBHOOK_PUBLIC_URL="${WEBHOOK_PUBLIC_URL:-}"
fi
# nginx (127.0.0.1) appends the Railway edge address to X-Forwarded-For; the api reads the chain right to left,
# skipping these trusted hops, so a client cannot pick its own address.
TRUSTED_PROXY_CIDRS="${TRUSTED_PROXY_CIDRS:-127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,fd00::/8}"

PGHOST_URL="127.0.0.1:15432/harbour?sslmode=disable"   # loopback only: the store's TLS rule allows it (HW-2026-007)

# ---- supervision ---------------------------------------------------------------------------------------------------
# supervise NAME USER CMD... : run CMD as USER, restart it 3 s after it exits, until shutdown. PID in $RUN/NAME.sv.
supervise() {
  local name=$1 user=$2; shift 2
  (
    set +e
    while :; do
      [ -f "$RUN/stopping" ] && exit 0
      su-exec "$user" "$@" &
      echo $! >"$RUN/$name.sv"
      wait $!; code=$?
      [ -f "$RUN/stopping" ] && exit 0
      log "$name exited (code $code); restarting in 3s"
      sleep 3
    done
  ) &
}

# stop_group SIGNAL NAME... : signal the named processes, wait up to 15 s, then SIGKILL what is left.
stop_group() {
  local sig=$1 n p alive; shift
  local pids=()
  for n in "$@"; do
    [ -f "$RUN/$n.sv" ] || continue
    p=$(cat "$RUN/$n.sv")
    kill "-$sig" "$p" 2>/dev/null && pids+=("$p")
  done
  [ ${#pids[@]} -eq 0 ] && return 0
  for _ in $(seq 1 30); do
    alive=0
    for p in "${pids[@]}"; do kill -0 "$p" 2>/dev/null && alive=1; done
    [ $alive -eq 0 ] && return 0
    sleep 0.5
  done
  for p in "${pids[@]}"; do kill -KILL "$p" 2>/dev/null || true; done
}

shutdown() {
  set +e
  trap - TERM INT
  touch "$RUN/stopping"
  log "shutting down"
  [ -f "$RUN/maintain.sv" ] && kill "$(cat "$RUN/maintain.sv")" 2>/dev/null || true
  stop_group TERM nginx api webhook-ingest indexer price-poller tx-tracker notifier realtime-bridge rpc-gateway
  stop_group TERM centrifugo nats redis redis-cache
  stop_group INT postgres            # fast shutdown: clean checkpoint, no waiting for clients
  log "stopped"
  exit 0
}
trap shutdown TERM INT

wait_port() { # name port seconds
  local _
  for _ in $(seq 1 "$3"); do
    (exec 3<>"/dev/tcp/127.0.0.1/$2") 2>/dev/null && return 0
    sleep 1
  done
  die "$1 did not open 127.0.0.1:$2 within $3s"
}

# E holds the environment of the service being started; pass VAR... copies set variables into it.
base_env() {
  E=(PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp TZ=UTC GOMEMLIMIT="$GOMEM"
     APP_ENV="${APP_ENV:-development}" LOG_LEVEL="${LOG_LEVEL:-info}" ENABLED_CHAINS="${ENABLED_CHAINS:-}")
}
pass() { local v; for v in "$@"; do [ -n "${!v:-}" ] && E+=("$v=${!v}"); done; return 0; }
go_svc() { # NAME CMD... (uses the current E)
  local name=$1; shift
  if enabled "$name"; then supervise "$name" harbour env -i "${E[@]}" "$@"; else log "$name disabled (DEMO_DISABLE)"; fi
}

# ---- 1. Postgres ---------------------------------------------------------------------------------------------------
PGDATA="$DATA/postgres"
export PGPORT=15432   # psql / pg_isready / createdb over the socket use this port too
install -d -o postgres -g postgres -m 700 "$PGDATA"
install -d -o postgres -g postgres -m 775 /var/run/postgresql
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  log "initialising Postgres in $PGDATA"
  su-exec postgres initdb -D "$PGDATA" -U postgres -E UTF8 --auth-local=peer --auth-host=scram-sha-256 >/dev/null
fi
# Only the postgres OS user may use the socket; everything else logs in with a password over loopback.
cat >"$PGDATA/pg_hba.conf" <<'EOF'
local all postgres                peer
host  all all      127.0.0.1/32   scram-sha-256
host  all all      ::1/128        scram-sha-256
EOF
chown postgres:postgres "$PGDATA/pg_hba.conf" && chmod 600 "$PGDATA/pg_hba.conf"
supervise postgres postgres postgres -D "$PGDATA" \
  -c listen_addresses=127.0.0.1 -c port=15432 -c unix_socket_directories=/var/run/postgresql \
  -c max_connections=40 -c shared_buffers=24MB -c work_mem=2MB -c maintenance_work_mem=16MB \
  -c effective_cache_size=64MB -c max_wal_size=128MB -c min_wal_size=32MB -c log_min_messages=warning
for _ in $(seq 1 60); do su-exec postgres pg_isready -q -h /var/run/postgresql && break; sleep 1; done
su-exec postgres pg_isready -q -h /var/run/postgresql || die "Postgres did not start"
# Owner login (runs migrations only). New random password every boot; hex is safe inside the SQL literal.
su-exec postgres psql -X -q -v ON_ERROR_STOP=1 -h /var/run/postgresql -U postgres -d postgres <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'harbour') THEN CREATE ROLE harbour LOGIN SUPERUSER; END IF;
END \$\$;
ALTER ROLE harbour PASSWORD '${PG_OWNER_PW}';
SQL
if [ "$(su-exec postgres psql -X -tA -h /var/run/postgresql -U postgres -d postgres \
      -c "SELECT 1 FROM pg_database WHERE datname = 'harbour'")" != 1 ]; then
  su-exec postgres createdb -h /var/run/postgresql -U postgres -O harbour harbour
fi
log "Postgres ready"

# ---- 2. Redis x2, NATS, Centrifugo -----------------------------------------------------------------------------------
install -d -o harbour -g harbour "$DATA/redis" "$DATA/nats"
chown harbour:harbour "$RUN" /tmp/nginx
# Persistent Redis: nonces, quotas, idempotency records. noeviction, so nothing is silently dropped.
supervise redis harbour redis-server --bind 127.0.0.1 --port 16379 --requirepass "$REDIS_PW" --dir "$DATA/redis" \
  --appendonly yes --save '' --maxmemory 48mb --maxmemory-policy noeviction
# Disposable response cache: no persistence, LRU.
supervise redis-cache harbour redis-server --bind 127.0.0.1 --port 16380 --requirepass "$REDIS_CACHE_PW" \
  --save '' --appendonly no --maxmemory 32mb --maxmemory-policy allkeys-lru

# Production nats.conf (per-service logins and permissions), with the store moved onto the volume and capped.
sed "s|jetstream { store_dir: \"/data\" }|jetstream { store_dir: \"$DATA/nats\", max_memory_store: 33554432, max_file_store: 134217728 }|" \
  "$DEMO/nats.conf" >"$RUN/nats.conf"
grep -q "store_dir: \"$DATA/nats\"" "$RUN/nats.conf" || die "nats.conf: jetstream line not found (did deploy/nats/nats.conf change?)"
supervise nats harbour env -i PATH=/usr/local/bin:/usr/bin:/bin NATS_PASSWORD="$NATS_PASSWORD" NATS_PW_API="$NATS_PW_API" \
  NATS_PW_INDEXER="$NATS_PW_INDEXER" NATS_PW_WEBHOOK="$NATS_PW_WEBHOOK" NATS_PW_PRICES="$NATS_PW_PRICES" \
  NATS_PW_TXTRACK="$NATS_PW_TXTRACK" NATS_PW_REALTIME="$NATS_PW_REALTIME" NATS_PW_NOTIFIER="$NATS_PW_NOTIFIER" \
  nats-server -c "$RUN/nats.conf" -a 127.0.0.1 -p 14222

supervise centrifugo harbour env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp \
  CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY="$CENTRIFUGO_TOKEN_HMAC_SECRET" CENTRIFUGO_HTTP_API_KEY="$CENTRIFUGO_API_KEY" \
  CENTRIFUGO_ENGINE_TYPE=memory CENTRIFUGO_HTTP_SERVER_ADDRESS=127.0.0.1 CENTRIFUGO_HTTP_SERVER_PORT=18000 \
  centrifugo --config "$DEMO/centrifugo.json"

wait_port redis 16379 30; wait_port redis-cache 16380 30; wait_port nats 14222 30; wait_port centrifugo 18000 30
log "Redis, NATS and Centrifugo ready"

# ---- 3. migrate (once now, then daily: Railway Free has no cron) ---------------------------------------------------
SERVICE_USERS="harbour_api:$PG_PW_API,harbour_indexer:$PG_PW_INDEXER,harbour_webhook:$PG_PW_WEBHOOK,harbour_prices:$PG_PW_PRICES,harbour_txtrack:$PG_PW_TXTRACK,harbour_notifier:$PG_PW_NOTIFIER"
run_migrate() {
  su-exec harbour env -i PATH=/usr/bin:/bin HOME=/tmp TZ=UTC LOG_LEVEL="${LOG_LEVEL:-info}" \
    POSTGRES_URL="postgres://harbour:${PG_OWNER_PW}@${PGHOST_URL}" \
    POSTGRES_APP_USER=harbour_svc POSTGRES_APP_PASSWORD="$PG_APP_PW" POSTGRES_SERVICE_USERS="$SERVICE_USERS" \
    "$BIN/migrate" -maintain
}
run_migrate || die "migrate failed"
log "migrations applied"
( while sleep 86400; do run_migrate || log "daily migrate -maintain failed"; done ) &
echo $! >"$RUN/maintain.sv"

pg() { echo "postgres://$1:$2@${PGHOST_URL}&pool_max_conns=$3"; }

# ---- 4. Go services (same variables as deploy/docker-compose.yml, each only its own) --------------------------------
base_env
E+=(GATEWAY_ADDR=127.0.0.1:18081 GATEWAY_INTERNAL_TOKEN="$GATEWAY_TOKEN")
pass ALCHEMY_API_KEY ALCHEMY_API_KEY_2 INFURA_API_KEY INFURA_API_SECRET INFURA_API_KEY_2 \
  QUICKNODE_ETH_URL QUICKNODE_BASE_URL CHAINSTACK_ETH_URL CHAINSTACK_BASE_URL
go_svc rpc-gateway "$BIN/rpc-gateway" -config "$CFG"
if enabled rpc-gateway; then wait_port rpc-gateway 18081 60; fi

base_env
E+=(API_ADDR=127.0.0.1:18080 POSTGRES_URL="$(pg harbour_api "$PG_PW_API" 5)"
    REDIS_URL="redis://:${REDIS_PW}@127.0.0.1:16379/0" REDIS_CACHE_URL="redis://:${REDIS_CACHE_PW}@127.0.0.1:16380/0"
    RPC_GATEWAY_URL=http://127.0.0.1:18081 NATS_URL="nats://api:${NATS_PW_API}@127.0.0.1:14222"
    GATEWAY_INTERNAL_TOKEN="$GATEWAY_TOKEN" ADDRESS_LINK_ENCRYPTION_KEY="$ADDRESS_LINK_ENCRYPTION_KEY"
    CENTRIFUGO_TOKEN_HMAC_SECRET="$CENTRIFUGO_TOKEN_HMAC_SECRET" REALTIME_PUBLIC_URL="$REALTIME_PUBLIC_URL"
    TRUST_PROXY_HEADERS=1 TRUSTED_PROXY_CIDRS="$TRUSTED_PROXY_CIDRS")
pass VAPID_PUBLIC_KEY POW_DIFFICULTY ALCHEMY_API_KEY LIFI_API_KEY UNISWAP_API_KEY JUP_API_KEY RELAY_API_KEY \
  SWAP_DISABLED_PROVIDERS EARN_DISABLED_PROVIDERS EARN_AAVE_CHAINS PIMLICO_API_KEY PIMLICO_SPONSORSHIP_POLICY_ID \
  ONRAMPER_API_KEY ONRAMPER_SIGNING_KEY ONRAMPER_ENV RAMPS_RETURN_URL RAMPS_MAX_ORDERS_PER_HOUR RAMPS_TEST_COUNTRY \
  COINGECKO_API_KEY HELIUS_API_KEY ETHERSCAN_API_KEY TRONGRID_API_KEY TONCENTER_API_KEY CONFIG_JSON CONFIG_SIG
E+=(COINGECKO_PLAN="${COINGECKO_PLAN:-demo}")
go_svc api "$BIN/api" -config "$CFG"

# nginx (the only public listener) and the api come up before the indexer: the indexer probes its own public URL
# (WEBHOOK_PUBLIC_URL/healthz) at start, and an api that is not listening yet made it fall back to polling every address.
sed "s/__PORT__/$PORT/g" "$DEMO/nginx.conf.template" >"$RUN/nginx.conf"
supervise nginx harbour nginx -e stderr -c "$RUN/nginx.conf" -g 'daemon off;'
if enabled api; then wait_port api 18080 90; fi
wait_port nginx "$PORT" 30

base_env
E+=(INDEXER_ADDR=127.0.0.1:18083 POSTGRES_URL="$(pg harbour_indexer "$PG_PW_INDEXER" 4)"
    RPC_GATEWAY_URL=http://127.0.0.1:18081 NATS_URL="nats://indexer:${NATS_PW_INDEXER}@127.0.0.1:14222"
    GATEWAY_INTERNAL_TOKEN="$GATEWAY_TOKEN" ADDRESS_LINK_ENCRYPTION_KEY="$ADDRESS_LINK_ENCRYPTION_KEY")
pass ALCHEMY_API_KEY ALCHEMY_NOTIFY_TOKEN ALCHEMY_WEBHOOK_SIGNING_KEYS ONRAMPER_WEBHOOK_SECRET WEBHOOK_PUBLIC_URL
go_svc indexer "$BIN/indexer" -config "$CFG"

base_env
E+=(WEBHOOK_ADDR=127.0.0.1:18082 POSTGRES_URL="$(pg harbour_webhook "$PG_PW_WEBHOOK" 2)"
    RPC_GATEWAY_URL=http://127.0.0.1:18081
    NATS_URL="nats://webhook:${NATS_PW_WEBHOOK}@127.0.0.1:14222" ADDRESS_LINK_ENCRYPTION_KEY="$ADDRESS_LINK_ENCRYPTION_KEY")
pass ALCHEMY_API_KEY ALCHEMY_WEBHOOK_SIGNING_KEYS ONRAMPER_WEBHOOK_SECRET
go_svc webhook-ingest "$BIN/webhook-ingest" -config "$CFG"

base_env
E+=(POSTGRES_URL="$(pg harbour_prices "$PG_PW_PRICES" 2)" REDIS_URL="redis://:${REDIS_PW}@127.0.0.1:16379/0"
    NATS_URL="nats://prices:${NATS_PW_PRICES}@127.0.0.1:14222" COINGECKO_PLAN="${COINGECKO_PLAN:-demo}")
pass COINGECKO_API_KEY ALCHEMY_API_KEY
go_svc price-poller "$BIN/price-poller" -config "$CFG"

base_env
E+=(POSTGRES_URL="$(pg harbour_txtrack "$PG_PW_TXTRACK" 2)" RPC_GATEWAY_URL=http://127.0.0.1:18081
    NATS_URL="nats://txtrack:${NATS_PW_TXTRACK}@127.0.0.1:14222" GATEWAY_INTERNAL_TOKEN="$GATEWAY_TOKEN")
go_svc tx-tracker "$BIN/tx-tracker" -config "$CFG"

base_env
E+=(NATS_URL="nats://realtime:${NATS_PW_REALTIME}@127.0.0.1:14222" CENTRIFUGO_API_URL=http://127.0.0.1:18000/api
    CENTRIFUGO_API_KEY="$CENTRIFUGO_API_KEY")
go_svc realtime-bridge "$BIN/realtime-bridge"

base_env
E+=(POSTGRES_URL="$(pg harbour_notifier "$PG_PW_NOTIFIER" 2)" REDIS_URL="redis://:${REDIS_PW}@127.0.0.1:16379/0"
    NATS_URL="nats://notifier:${NATS_PW_NOTIFIER}@127.0.0.1:14222" ADDRESS_LINK_ENCRYPTION_KEY="$ADDRESS_LINK_ENCRYPTION_KEY")
pass VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY VAPID_SUBJECT FCM_CREDENTIALS_FILE
go_svc notifier "$BIN/notifier" -config "$CFG"

log "ready on :$PORT  (api /v1, realtime ${REALTIME_PUBLIC_URL}, webhooks ${WEBHOOK_PUBLIC_URL:-<not set>}/webhooks/...)"

# Keep PID 1's child alive; the TERM trap runs shutdown().
while :; do sleep 3600 & wait $!; done
