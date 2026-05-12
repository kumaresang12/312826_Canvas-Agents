# Stage 1 — build
FROM node:20-alpine AS builder
WORKDIR /workspace

COPY agents/runtime-behavior-inference-agent/package.json ./agents/runtime-behavior-inference-agent/package.json
RUN cd agents/runtime-behavior-inference-agent && npm install --no-package-lock

COPY shared/ ./shared/
COPY agents/runtime-behavior-inference-agent/src/ ./agents/runtime-behavior-inference-agent/src/
COPY agents/runtime-behavior-inference-agent/tsconfig.json ./agents/runtime-behavior-inference-agent/tsconfig.json
RUN cd agents/runtime-behavior-inference-agent && npm run build

# Stage 2 — runtime
FROM node:20-alpine
WORKDIR /app

RUN apk add --no-cache git

COPY agents/runtime-behavior-inference-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY --from=builder /workspace/agents/runtime-behavior-inference-agent/dist ./dist
COPY --from=builder /workspace/agents/runtime-behavior-inference-agent/dist/shared ./dist/agents/shared

EXPOSE 4203
CMD ["node", "dist/agents/runtime-behavior-inference-agent/src/index.js"]
