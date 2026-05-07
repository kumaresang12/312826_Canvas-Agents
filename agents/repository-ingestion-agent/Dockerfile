FROM node:20-alpine
WORKDIR /app

# Install git
RUN apk add --no-cache git

COPY agents/repository-ingestion-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY agents/repository-ingestion-agent/dist ./dist
COPY agents/repository-ingestion-agent/dist/shared ./dist/agents/shared

EXPOSE 4201
CMD ["node", "dist/agents/repository-ingestion-agent/src/index.js"]