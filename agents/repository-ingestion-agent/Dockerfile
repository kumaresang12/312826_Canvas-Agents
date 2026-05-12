# Stage 1 — build
FROM node:20-alpine AS builder
WORKDIR /workspace

COPY agents/repository-ingestion-agent/package.json ./agents/repository-ingestion-agent/package.json
RUN cd agents/repository-ingestion-agent && npm install --no-package-lock

COPY shared/ ./shared/
COPY agents/repository-ingestion-agent/src/ ./agents/repository-ingestion-agent/src/
COPY agents/repository-ingestion-agent/tsconfig.json ./agents/repository-ingestion-agent/tsconfig.json
RUN cd agents/repository-ingestion-agent && npm run build

# Stage 2 — runtime
FROM node:20-alpine
WORKDIR /app

RUN apk add --no-cache git

COPY agents/repository-ingestion-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY --from=builder /workspace/agents/repository-ingestion-agent/dist ./dist
COPY --from=builder /workspace/agents/repository-ingestion-agent/dist/shared ./dist/agents/shared

EXPOSE 4201
CMD ["node", "dist/agents/repository-ingestion-agent/src/index.js"]