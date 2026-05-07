FROM node:20-alpine
WORKDIR /app

# Install git
RUN apk add --no-cache git

COPY agents/verification-critic-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY agents/verification-critic-agent/dist ./dist
COPY agents/verification-critic-agent/dist/shared ./dist/agents/shared

EXPOSE 4207
CMD ["node", "dist/agents/verification-critic-agent/src/index.js"]