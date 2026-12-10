FROM mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5

USER root
RUN apt-get -o Dir::Etc::sourcelist=sources.list.d/ubuntu.sources -o Dir::Etc::sourceparts=- update \
    && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/orbit
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=build_ca \
    if [ -s /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force
COPY server/ ./server/
RUN chmod 0755 /opt/orbit /opt/orbit/server \
    && chmod 0644 package.json package-lock.json server/*.js

ENV NODE_ENV=production \
    ORBIT_HOST=0.0.0.0
USER pwuser
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.ORBIT_PORT || process.env.PORT || 3001) + '/api/health').then(r => { if (!r.ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })"]
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "server/index.js", "--production"]
