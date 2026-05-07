#!/bin/bash
set -e

ECR_REGISTRY="952787156724.dkr.ecr.us-east-1.amazonaws.com"
REGION="us-east-1"
NAMESPACE="ih-agent"

declare -A AGENTS=(
  ["business-semantics-agent"]=4204
  ["diagram-generation-agent"]=4206
  ["documentation-synthesis-agent"]=4205
  ["repository-ingestion-agent"]=4201
  ["runtime-behavior-inference-agent"]=4203
  ["static-code-analysis-agent"]=4202
)

echo "============================================"
echo " ECR Login"
echo "============================================"
aws ecr get-login-password --region $REGION \
  | docker login --username AWS --password-stdin $ECR_REGISTRY

echo ""

for AGENT in "${!AGENTS[@]}"; do
  PORT=${AGENTS[$AGENT]}

  echo "============================================"
  echo " Building: $AGENT (port $PORT)"
  echo "============================================"

  # Build locally first
  echo ">>> [1/3] Building locally..."
  cd agents/$AGENT
  npm install
  npm run build || true
  cd ../..

  # Docker build
  echo ">>> [2/3] Docker build..."
  docker build \
    -f agents/$AGENT/Dockerfile \
    -t $ECR_REGISTRY/$NAMESPACE/$AGENT:latest \
    .

  # Push
  echo ">>> [3/3] Pushing to ECR..."
  docker push $ECR_REGISTRY/$NAMESPACE/$AGENT:latest

  echo ">>> Done: $AGENT"
  echo ""
done

echo "============================================"
echo " All agents built and pushed to ECR!"
echo "============================================"
