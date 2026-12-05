# Debian rather than Alpine: Storyteller's align package and its dependencies
# ship glibc-only native modules.
FROM node:24-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY src ./src

ENV NODE_ENV=production \
    PORT=8090 \
    DATA_DIR=/data
# jobs.json and scratch space live in /data; the CTC model (~70 MB) is
# downloaded once into the models volume
VOLUME ["/data", "/root/.local/share/ghost-story"]
EXPOSE 8090

# the server by default; `docker run ... node src/cli.mjs --epub ... --audio ...`
# builds one book from files instead
CMD ["node", "src/server.mjs"]
