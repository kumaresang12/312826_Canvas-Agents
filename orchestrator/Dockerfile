FROM node:20-alpine
WORKDIR /app

RUN apk add --no-cache git

# configure git identity so commits work
RUN git config --global user.email "orchestrator@ih-agent" && \
    git config --global user.name "IH Agent Orchestrator"

COPY orchestrator/package.json ./
RUN npm install --omit=dev --no-package-lock

COPY orchestrator/dist ./dist
COPY orchestrator/dist/shared ./dist/shared

EXPOSE 4100
CMD ["node", "dist/orchestrator/src/index.js"]