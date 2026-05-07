FROM node:20-alpine
WORKDIR /app

# Install git
RUN apk add --no-cache git

COPY agents/diagram-generation-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY agents/diagram-generation-agent/dist ./dist
COPY agents/diagram-generation-agent/dist/shared ./dist/agents/shared

EXPOSE 4206
CMD ["node", "dist/agents/diagram-generation-agent/src/index.js"]
