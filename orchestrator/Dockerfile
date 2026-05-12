# Stage 1 — build
FROM node:20-alpine AS builder
WORKDIR /workspace

COPY orchestrator/package.json ./orchestrator/package.json
RUN cd orchestrator && npm install --no-package-lock

COPY shared/ ./shared/
COPY orchestrator/src/ ./orchestrator/src/
COPY orchestrator/tsconfig.json ./orchestrator/tsconfig.json
RUN cd orchestrator && npm run build

# Stage 2 — runtime
FROM node:20-alpine
WORKDIR /app

RUN apk add --no-cache git

# configure git identity so commits work
RUN git config --global user.email "orchestrator@ih-agent" && \
    git config --global user.name "IH Agent Orchestrator"

COPY orchestrator/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY --from=builder /workspace/orchestrator/dist ./dist

EXPOSE 4100
CMD ["node", "dist/orchestrator/src/index.js"]