# Stage 1 — build
FROM node:20-alpine AS builder
WORKDIR /workspace

COPY agents/business-semantics-agent/package.json ./agents/business-semantics-agent/package.json
RUN cd agents/business-semantics-agent && npm install --no-package-lock

COPY shared/ ./shared/
COPY agents/business-semantics-agent/src/ ./agents/business-semantics-agent/src/
COPY agents/business-semantics-agent/tsconfig.json ./agents/business-semantics-agent/tsconfig.json
RUN cd agents/business-semantics-agent && npm run build

# Stage 2 — runtime
FROM node:20-alpine
WORKDIR /app

RUN apk add --no-cache git

COPY agents/business-semantics-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY --from=builder /workspace/agents/business-semantics-agent/dist ./dist
COPY --from=builder /workspace/agents/business-semantics-agent/dist/shared ./dist/agents/shared

EXPOSE 4204
CMD ["node", "dist/agents/business-semantics-agent/src/index.js"]
