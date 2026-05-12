# Stage 1 — build
FROM node:20-alpine AS builder
WORKDIR /workspace

COPY agents/diagram-generation-agent/package.json ./agents/diagram-generation-agent/package.json
RUN cd agents/diagram-generation-agent && npm install --no-package-lock

COPY shared/ ./shared/
COPY agents/diagram-generation-agent/src/ ./agents/diagram-generation-agent/src/
COPY agents/diagram-generation-agent/tsconfig.json ./agents/diagram-generation-agent/tsconfig.json
RUN cd agents/diagram-generation-agent && npm run build

# Stage 2 — runtime
FROM node:20-alpine
WORKDIR /app

RUN apk add --no-cache git

COPY agents/diagram-generation-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY --from=builder /workspace/agents/diagram-generation-agent/dist ./dist
COPY --from=builder /workspace/agents/diagram-generation-agent/dist/shared ./dist/agents/shared

EXPOSE 4206
CMD ["node", "dist/agents/diagram-generation-agent/src/index.js"]
