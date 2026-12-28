# syntax=docker/dockerfile:1
# CI can export the exact filtered build context without npm/apt changing it.
FROM scratch AS context-audit
COPY . /

FROM node:24-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates python3 python3-venv tini \
    && rm -rf /var/lib/apt/lists/*
# Separate install trees: Bambu's required postinstall patches must not change
# the generic backend's copy of bambu-node. Preserve upstream install scripts.
RUN npm install --global --prefix /opt/printers/bambu bambu-printer-mcp@1.1.42 \
    && npm install --global --prefix /opt/printers/generic mcp-3d-printer-server@1.2.20 \
    && npm cache clean --force
WORKDIR /app
COPY packages/contracts packages/contracts
COPY packages/CounterpartKit/Sources/CounterpartKit/Resources/Starters packages/CounterpartKit/Sources/CounterpartKit/Resources/Starters
COPY services/project services/project
COPY services/printer-handoff services/printer-handoff
COPY services/companion services/companion
COPY tools/capture-mesh-convert tools/capture-mesh-convert
COPY tools/capture-pipeline tools/capture-pipeline
COPY tools/capture-fit-eval tools/capture-fit-eval
RUN for package in packages/contracts services/project services/printer-handoff services/companion; do npm ci --prefix "$package"; done \
    && npm run build --prefix services/companion \
    && for package in packages/contracts services/project services/printer-handoff services/companion; do npm prune --omit=dev --prefix "$package"; done \
    && npm cache clean --force
RUN python3 -m venv /opt/python \
    && /opt/python/bin/pip install --no-cache-dir \
       -r tools/capture-mesh-convert/requirements.txt -r services/companion/python/requirements.txt
ENV PATH="/opt/python/bin:/opt/printers/bambu/bin:/opt/printers/generic/bin:${PATH}" \
    NODE_ENV=production HOME=/data/home
RUN mkdir -p /data/home && chown -R node:node /data
COPY deploy/companion deploy/companion
USER node
# No auth or printer configuration is baked in. Compose enables capture after init.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["node", "/app/deploy/companion/healthcheck.mjs"]
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/app/deploy/companion/entrypoint.sh"]
CMD ["node", "/app/services/companion/dist/server-cli.js"]
