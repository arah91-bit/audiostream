FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json shared/tsconfig.json ./shared/
COPY server/package.json server/tsconfig.json ./server/
COPY web/package.json web/tsconfig.json ./web/

RUN npm ci

COPY shared ./shared
COPY server ./server
COPY web ./web

RUN npm run build

FROM node:22-alpine
LABEL org.opencontainers.image.source="https://github.com/arah91-bit/audiostream"
WORKDIR /app

RUN apk add --no-cache coreutils ffmpeg

ENV NODE_ENV=production
ENV PORT=5058
ENV DB_PATH=/app/data/audiostream.db

COPY package.json package-lock.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY web/package.json ./web/

RUN npm ci --omit=dev --workspace=shared --workspace=server

COPY --from=builder /app/shared/dist ./shared/dist
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

EXPOSE 5058
CMD ["node", "server/dist/index.js"]
