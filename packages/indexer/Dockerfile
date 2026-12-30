# Build from the repository root with -f packages/indexer/Dockerfile.
FROM node:26-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY LICENSE ./
COPY packages/ packages/
COPY src/ src/
RUN npm run build:indexer:binary

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir /data && chown 10001:10001 /data
COPY --from=build /build/packages/indexer/dist/xray-indexer /usr/local/bin/xray-indexer
COPY --from=build /build/packages/indexer/dist/LICENSE /usr/share/doc/xray-indexer/LICENSE
WORKDIR /data
USER 10001:10001
RUN xray-indexer --help
EXPOSE 7447
ENTRYPOINT ["xray-indexer", "--host", "0.0.0.0"]
