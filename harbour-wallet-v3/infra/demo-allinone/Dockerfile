# syntax=docker/dockerfile:1
#
# Harbour DEMO all-in-one image (infra/demo-allinone). NOT for production: see README.md in this folder.
# Build context = harbour-wallet-v3/ (the folder that holds apps/ and infra/):
#   docker build -f infra/demo-allinone/Dockerfile -t harbour-demo .
#
# Same Go build as apps/backend/Dockerfile (same toolchain, -mod=readonly), plus Postgres 16, Redis, NATS 2.10,
# Centrifugo v6 and nginx in one image. No service code is changed or merged.

FROM golang:1.26.10-alpine AS build
WORKDIR /src
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
COPY apps/backend/go.mod apps/backend/go.sum ./
RUN go mod download
COPY apps/backend/ ./
ARG ALLOW_TIDY=0
RUN if [ "$ALLOW_TIDY" = "1" ]; then go mod tidy; fi \
 && go build -mod=readonly -trimpath -ldflags="-s -w" -o /out/ ./cmd/...
# Demo copy of the config: the only change is a 32 MiB cap on rpc-gateway's in-process cache (default 256 MiB),
# because the whole container has 0.5 GB of RAM on Railway Free.
RUN mkdir -p /demo-config && cp config/*.yaml /demo-config/ \
 && if ! grep -q 'cache_max_bytes' /demo-config/providers.yaml; then \
      awk '{print} /^gateway:[[:space:]]*$/{print "  cache_max_bytes: 33554432   # demo only (default 256 MiB)"}' \
        config/providers.yaml >/demo-config/providers.yaml; \
    fi \
 && grep -q 'cache_max_bytes' /demo-config/providers.yaml

# Same versions as production: deploy/nats/Dockerfile and deploy/centrifugo/Dockerfile.
FROM nats:2.10-alpine AS nats
FROM centrifugo/centrifugo:v6 AS centrifugo

# Postgres 16 like production (deploy/postgres). Alpine 3.24 is supported until 2028; 3.21 ended Nov 2026.
FROM postgres:16-alpine3.24
RUN apk add --no-cache bash tini su-exec nginx redis ca-certificates tzdata \
 && addgroup -S -g 10001 harbour && adduser -S -D -H -u 10001 -G harbour harbour
COPY --from=nats /usr/local/bin/nats-server /usr/local/bin/nats-server
COPY --from=centrifugo /usr/local/bin/centrifugo /usr/local/bin/centrifugo
COPY --from=build /out/ /app/bin/
COPY --from=build /demo-config/ /app/config/
COPY apps/backend/deploy/nats/nats.conf /app/demo/nats.conf
COPY apps/backend/deploy/centrifugo/config.json /app/demo/centrifugo.json
COPY infra/demo-allinone/start.sh infra/demo-allinone/nginx.conf.template /app/demo/
RUN chmod 0755 /app/demo/start.sh && chmod -R a+rX /app

ENV PORT=9000
EXPOSE 9000
# The postgres base image uses SIGINT and its own entrypoint; start.sh handles SIGTERM and stops everything in order.
STOPSIGNAL SIGTERM
ENTRYPOINT ["/sbin/tini", "--", "/app/demo/start.sh"]
CMD []
