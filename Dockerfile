FROM node:20-alpine

WORKDIR /app

# Install deps from lockfile only (reproducible, no dev deps).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY lib ./lib
COPY public ./public

# Trip data (POIs, objectives, notes, brief cache) lives here.
# Mount a host directory or named volume so it survives container rebuilds:
#   docker run -v japan-data:/app/data ...
VOLUME /app/data

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
