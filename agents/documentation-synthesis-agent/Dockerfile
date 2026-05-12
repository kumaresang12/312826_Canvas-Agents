# Stage 1 — build
FROM node:20-alpine AS builder
WORKDIR /workspace

COPY agents/documentation-synthesis-agent/package.json ./agents/documentation-synthesis-agent/package.json
RUN cd agents/documentation-synthesis-agent && npm install --no-package-lock

COPY shared/ ./shared/
COPY agents/documentation-synthesis-agent/src/ ./agents/documentation-synthesis-agent/src/
COPY agents/documentation-synthesis-agent/tsconfig.json ./agents/documentation-synthesis-agent/tsconfig.json
RUN cd agents/documentation-synthesis-agent && npm run build

# Stage 2 — runtime
FROM node:20-alpine
WORKDIR /app

RUN apk add --no-cache git

COPY agents/documentation-synthesis-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY --from=builder /workspace/agents/documentation-synthesis-agent/dist ./dist
COPY --from=builder /workspace/agents/documentation-synthesis-agent/dist/shared ./dist/agents/shared

EXPOSE 4205
CMD ["node", "dist/agents/documentation-synthesis-agent/src/index.js"]