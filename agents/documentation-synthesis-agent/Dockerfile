FROM node:20-alpine
WORKDIR /app

# Install git
RUN apk add --no-cache git

COPY agents/documentation-synthesis-agent/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY agents/documentation-synthesis-agent/dist ./dist
COPY agents/documentation-synthesis-agent/dist/shared ./dist/agents/shared

EXPOSE 4205
CMD ["node", "dist/agents/documentation-synthesis-agent/src/index.js"]