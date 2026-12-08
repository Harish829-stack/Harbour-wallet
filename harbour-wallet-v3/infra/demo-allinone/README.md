# Demo all-in-one deploy (Railway Free) — NOT for production

Runs the **whole Harbour backend in one container** so it fits one Railway Free service.
No service code is merged or changed: the same Go binaries, `config/`, `nats.conf` and Centrifugo config as production
run side by side as separate processes, started and restarted by `start.sh`.

**For production, delete this folder** and deploy each service on its own with `infra/railway/*.toml`
(see `documentation/deployment-railway.md`). Nothing else in the repo depends on this folder.

## What runs inside

```
                    Railway public domain (https / wss)
                                 │  $PORT (any, e.g. 9000 or Railway's default)
                              nginx  ──────────────── only public listener
        ┌────────────────────────┼──────────────────────────┐
   /connection/*            /webhooks/*                everything else
   Centrifugo :18000     webhook-ingest :18082        api :18080
                                                         │
   rpc-gateway :18081  indexer :18083  price-poller   tx-tracker   notifier   realtime-bridge
                                                         │
          Postgres 16 :15432    Redis :16379 (persistent)    Redis :16380 (cache)    NATS JetStream :14222
                                  all on 127.0.0.1, data on the volume at /data
```

`migrate -maintain` runs once at every boot and then every 24 h (Railway Free has no cron jobs).

## Deploy on Railway

1. Commit and push this folder (Railway builds from your Git branch).
2. New service → **Deploy from GitHub repo** → your REA repo.
3. Service **Settings**:
   - Root Directory: `harbour-wallet-v3`
   - Config as code → file path: `/harbour-wallet-v3/infra/demo-allinone/railway.toml`
4. Right-click the service → **Attach volume** → mount path `/data` (Free plan: 1 volume, 0.5 GB). Without it the
   database is wiped on every redeploy.
5. **Variables**:

   | Variable | Required | Value |
   |---|---|---|
   | `ADDRESS_LINK_ENCRYPTION_KEY` | yes | `openssl rand -hex 32` — keep it forever: it encrypts stored data |
   | `PORT` | no | `9000` recommended; any port works (internal ports are all 1xxxx) |
   | `CENTRIFUGO_TOKEN_HMAC_SECRET` | recommended | `openssl rand -hex 32` (else a new one each boot) |
   | `ALCHEMY_API_KEY`, `INFURA_API_KEY`, `COINGECKO_API_KEY`, `ONRAMPER_*`, … | as needed | same names as `apps/backend/.env.example` |
   | `DEMO_DISABLE` | no | e.g. `price-poller,notifier` to skip services and save RAM/credit |

   Everything internal (Postgres, Redis, NATS passwords, gateway token, Centrifugo API key) is generated at each boot and
   never leaves the container. Do **not** paste those.
6. **Networking → Generate domain** (target port = your `PORT`).
7. Build the extension with `VITE_HB_API_URL=https://<your-domain>`.
   Realtime (`wss://<domain>/connection/websocket`) and webhooks (`https://<domain>/webhooks/...`) default to the same
   domain; override with `REALTIME_PUBLIC_URL` / `WEBHOOK_PUBLIC_URL` if needed.

## Try it locally first

```bash
cd harbour-wallet-v3
docker build -f infra/demo-allinone/Dockerfile -t harbour-demo .
docker run --rm -p 9000:9000 -v harbour-demo-data:/data \
  -e ADDRESS_LINK_ENCRYPTION_KEY=$(openssl rand -hex 32) \
  -e ALCHEMY_API_KEY=... harbour-demo
curl localhost:9000/healthz
```

(Locally, keep the same `ADDRESS_LINK_ENCRYPTION_KEY` between runs if you keep the volume.)

## Limits (why this is demo-only)

- **0.5 GB RAM** for everything on Railway Free. Each Go service has `GOMEMLIMIT=64MiB` (`DEMO_GOMEMLIMIT`), Postgres
  `shared_buffers=24MB`, Redis 48 MB + 32 MB, NATS JetStream 32 MB memory / 128 MB disk, rpc-gateway cache 32 MB.
  If Railway reports out-of-memory, disable services with `DEMO_DISABLE`.
- **$1 credit/month on Railway Free.** The indexer and price poller keep calling providers, so the service never sleeps
  and the credit runs out within days. The 30-day trial ($5 once) lasts longer.
- **No isolation between services**: one container, one memory limit, one crash domain. Logins are still separate
  (own Postgres user, own NATS user, own variables per service), but a compromised process shares the machine.
- **0.5 GB disk** shared by Postgres, NATS and Redis. No backups.
- Redis comes from Alpine (8.x) instead of the production 7.4 image.
- Single replica only.

## Differences from production config

| | Production (`infra/railway`) | This demo |
|---|---|---|
| Services | 14 Railway services | 1 container, 14 processes (+ migrate) |
| Postgres TLS | `verify-full` (or `require` + `HB_ALLOW_INSECURE_DB` on Railway) | loopback only, no TLS needed (allowed by the store's TLS rule) |
| Internal secrets | set once in Railway variables | generated fresh each boot |
| rpc-gateway cache | 256 MiB | 32 MiB (`cache_max_bytes` added to a demo copy of `providers.yaml`) |
| Daily `migrate -maintain` | Railway cron | loop inside the container |

## Files

- `Dockerfile` — builds the Go binaries exactly like `apps/backend/Dockerfile`, adds Postgres/Redis/NATS/Centrifugo/nginx
- `Dockerfile.dockerignore` — keeps `.env`, certs and everything but `apps/backend` out of the build
- `start.sh` — starts everything in order, restarts crashed processes, stops cleanly on SIGTERM
- `nginx.conf.template` — path routing on `$PORT`
- `railway.toml` — Railway config as code
