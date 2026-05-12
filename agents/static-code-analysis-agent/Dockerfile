# Stage 1 — build
FROM node:20-alpine AS builder
WORKDIR /workspace

COPY agents/static-code-analysis-agent/package.json ./agents/static-code-analysis-agent/package.json
RUN cd agents/static-code-analysis-agent && npm install --no-package-lock

COPY shared/ ./shared/
COPY agents/static-code-analysis-agent/src/ ./agents/static-code-analysis-agent/src/
COPY agents/static-code-analysis-agent/tsconfig.json ./agents/static-code-analysis-agent/tsconfig.json
RUN cd agents/static-code-analysis-agent && npm run build

# Stage 2 — runtime
FROM node:20-alpine
WORKDIR /app

RUN apk add --no-cache git

COPY agents/static-code-analysis-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY --from=builder /workspace/agents/static-code-analysis-agent/dist ./dist
COPY --from=builder /workspace/agents/static-code-analysis-agent/dist/shared ./dist/agents/shared

EXPOSE 4202
CMD ["node", "dist/agents/static-code-analysis-agent/src/index.js"]