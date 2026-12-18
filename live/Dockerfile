# Build from the repo root so the shared root config.json is included:
#   docker build -f live/Dockerfile -t catalyst-2026-live .
#   docker run -p 3000:3000 -v catalyst-live-data:/data --env-file live/.env catalyst-2026-live
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data \
    CATALYST_CONFIG=/app/config.json \
    TEAM_SEED_FILE=/app/teams.json \
    TEAM_SEED_URL=https://catalyst-2026-320.netlify.app/teams.json

WORKDIR /app

COPY config.json /app/config.json
COPY site/teams.json /app/teams.json
COPY live/package.json /app/package.json
COPY live/server.mjs /app/server.mjs
COPY live/src /app/src
COPY live/public /app/public

RUN mkdir -p /data && chown -R node:node /data /app
USER node

VOLUME ["/data"]
EXPOSE 3000

CMD ["node", "server.mjs"]
