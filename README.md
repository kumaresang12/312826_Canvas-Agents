# A2A Understanding Pipeline

Production-ready starter implementation for an understanding-first Node.js + TypeScript multi-agent system for source-code understanding and functional documentation generation.

## Included Architecture

- `orchestrator` service with `POST /run`
- Seven specialist agents with A2A-style endpoints:
  - `GET /health`
  - `GET /agent-card`
  - `POST /tasks`
  - `GET /tasks/:id`

### Agent Ports

- `4201` repository-ingestion-agent
- `4202` static-code-analysis-agent
- `4203` runtime-behavior-inference-agent
- `4204` business-semantics-agent
- `4205` documentation-synthesis-agent
- `4206` diagram-generation-agent
- `4207` verification-critic-agent
- `4100` orchestrator

## Folder Layout

```text
a2a-understanding-pipeline/
  package.json
  README.md
  shared/
    contracts.ts
    base-agent.ts
    repo-utils.ts
  orchestrator/
    package.json
    tsconfig.json
    src/index.ts
  agents/
    repository-ingestion-agent/
      package.json
      tsconfig.json
      src/index.ts
    static-code-analysis-agent/
      package.json
      tsconfig.json
      src/index.ts
    runtime-behavior-inference-agent/
      package.json
      tsconfig.json
      src/index.ts
    business-semantics-agent/
      package.json
      tsconfig.json
      src/index.ts
    documentation-synthesis-agent/
      package.json
      tsconfig.json
      src/index.ts
    diagram-generation-agent/
      package.json
      tsconfig.json
      src/index.ts
    verification-critic-agent/
      package.json
      tsconfig.json
      src/index.ts
```

## Install Dependencies

Install once per service.

```bash
cd a2a-understanding-pipeline/orchestrator && npm install
cd ../agents/repository-ingestion-agent && npm install
cd ../static-code-analysis-agent && npm install
cd ../runtime-behavior-inference-agent && npm install
cd ../business-semantics-agent && npm install
cd ../documentation-synthesis-agent && npm install
cd ../diagram-generation-agent && npm install
cd ../verification-critic-agent && npm install
```

## Run Services

Use separate terminals.

```bash
cd a2a-understanding-pipeline/agents/repository-ingestion-agent && PORT=4201 npm run dev
cd a2a-understanding-pipeline/agents/static-code-analysis-agent && PORT=4202 npm run dev
cd a2a-understanding-pipeline/agents/runtime-behavior-inference-agent && PORT=4203 npm run dev
cd a2a-understanding-pipeline/agents/business-semantics-agent && PORT=4204 npm run dev
cd a2a-understanding-pipeline/agents/documentation-synthesis-agent && PORT=4205 npm run dev
cd a2a-understanding-pipeline/agents/diagram-generation-agent && PORT=4206 npm run dev
cd a2a-understanding-pipeline/agents/verification-critic-agent && PORT=4207 npm run dev
cd a2a-understanding-pipeline/orchestrator && ORCHESTRATOR_PORT=4100 npm run dev
```

## Execute Orchestrator

### Async mode (existing behavior)

```bash
curl -X POST http://localhost:4100/run \
  -H "content-type: application/json" \
  -d '{
    "repoUrl": "https://github.com/owner/repo.git",
    "branch": "main",
    "userIntent": "Generate functional documentation for this repository"
  }'
```

### Single-call mode (no polling required)

Use `waitForCompletion=true` to start and wait in the same request.

```bash
curl -X POST http://localhost:4100/run \
  -H "content-type: application/json" \
  -d '{
    "repoUrl": "https://github.com/owner/repo.git",
    "branch": "main",
    "userIntent": "Generate functional documentation for this repository",
    "waitForCompletion": true,
    "waitTimeoutMs": 900000
  }'
```

If timeout is reached first, the API returns `202` with:
- `waitTimedOut: true`
- `pollUrl` (use `GET /runs/:runId`)
- `streamUrl` (use `GET /runs/:runId/stream`)

## Run Status APIs

- `GET /runs/:runId` — get latest run state/result
- `GET /runs/:runId/stream` — SSE stream for live progress and completion events

Optional auth:

```json
{
  "repoUrl": "https://github.com/owner/private-repo.git",
  "branch": "main",
  "token": "ghp_xxx"
}
```

## Troubleshooting: wrong agent on a port

If a step fails with **`Unsupported task: …`** and the JSON `meta.agent` does **not** match the step (for example `synthesize_documentation` but `meta.agent` is `verification-critic-agent`), the process listening on that port is the **wrong** service. Each agent must match the port table above.

Verify what is actually running:

```bash
for p in 4201 4202 4203 4204 4205 4206 4207; do
  echo -n "$p: "
  curl -s "http://127.0.0.1:$p/agent-card" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d['name'], d.get('supportedTasks'))" 2>/dev/null || echo "(down or not JSON)"
done
```

Expected: `4205` → `documentation-synthesis-agent` (`synthesize_documentation`), `4206` → `diagram-generation-agent` (`generate_diagrams`), `4207` → `verification-critic-agent` (`verify_outputs`).

## Notes

- Static/runtime/business inference are heuristic-based starter implementations designed for future AST and semantic upgrades.
- The system is intentionally understanding-first and documentation-focused.
- No code-generation, planner, or test-generation agents are included.
