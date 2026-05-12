# Stage 1 — build
FROM node:20-alpine AS builder
WORKDIR /workspace

COPY agents/verification-critic-agent/package.json ./agents/verification-critic-agent/package.json
RUN cd agents/verification-critic-agent && npm install --no-package-lock

COPY shared/ ./shared/
COPY agents/verification-critic-agent/src/ ./agents/verification-critic-agent/src/
COPY agents/verification-critic-agent/tsconfig.json ./agents/verification-critic-agent/tsconfig.json
RUN cd agents/verification-critic-agent && npm run build

# Stage 2 — runtime
FROM node:20-alpine
WORKDIR /app

RUN apk add --no-cache git

COPY agents/verification-critic-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY --from=builder /workspace/agents/verification-critic-agent/dist ./dist
COPY --from=builder /workspace/agents/verification-critic-agent/dist/shared ./dist/agents/shared

EXPOSE 4207
CMD ["node", "dist/agents/verification-critic-agent/src/index.js"]