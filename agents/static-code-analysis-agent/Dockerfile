FROM node:20-alpine
WORKDIR /app

# Install git
RUN apk add --no-cache git

COPY agents/static-code-analysis-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY agents/static-code-analysis-agent/dist ./dist
COPY agents/static-code-analysis-agent/dist/shared ./dist/agents/shared

EXPOSE 4202
CMD ["node", "dist/agents/static-code-analysis-agent/src/index.js"]