# Roman Image Explorer: a dependency-free Node server plus the static site.
FROM docker.io/library/node:24-alpine

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data

WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public

# /data holds the catalogue and the downloaded images (a volume in K3S).
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080

# Liveness and readiness are probed by K3S (deploy/k3s/deployment.yaml).
CMD ["node", "server/server.js"]
