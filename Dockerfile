FROM node:26.13.1-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8000 \
    DB_PATH=/data/data.db

WORKDIR /app

# git is used by the one-off containers that launcher.js starts from this same
# image: to create a repository, to merge and show a ticket's branch, and to
# push it to GitHub. The push goes over HTTPS, and git checks the server's
# certificate against the system's list, which the slim image does not have.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*

# Dependencies first, so this layer is reused until package*.json change.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

# The database lives in a volume owned by the unprivileged node user.
RUN mkdir -p /data && chown node:node /data
VOLUME /data

USER node
EXPOSE 8000

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "server.js"]
