import dotenv from "dotenv";
import express, { Request, Response } from "express";
import fs from "fs";
import path from "path";
import { RepositoryIngestionArtifacts, RepoInput, TaskResponse } from "../../shared/contracts";
import { pushOutputDocsToRepo, PushDocsResult } from "../../shared/repo-utils";
import { invokeA2AModel, parseJsonFromLLM } from "../../shared/bedrock";

const envPaths = [
  path.resolve(__dirname, "../../../../.env"),
  path.resolve(__dirname, "../../../.env"),
  path.resolve(__dirname, "../../.env"),
];
for (const p of envPaths) { const r = dotenv.config({ path: p }); if (!r.error) break; }

console.log("[orchestrator] Loading configuration...");

const app = express();
app.use(express.json({ limit: "2mb" }));

const orchestratorPort = Number(process.env.ORCHESTRATOR_PORT || 4100);

// Log environment and configuration
console.log("[orchestrator] Port:", orchestratorPort);
console.log("[orchestrator] Agent URLs:");
console.log("  - Repository Ingestion:", process.env.REPOSITORY_INGESTION_URL || "http://localhost:4201");
console.log("  - Static Code Analysis:", process.env.STATIC_CODE_ANALYSIS_URL || "http://localhost:4202");
console.log("  - Runtime Behavior Inference:", process.env.RUNTIME_BEHAVIOR_INFERENCE_URL || "http://localhost:4203");
console.log("  - Business Semantics:", process.env.BUSINESS_SEMANTICS_URL || "http://localhost:4204");
console.log("  - Documentation Synthesis:", process.env.DOCUMENTATION_SYNTHESIS_URL || "http://localhost:4205");
console.log("  - Diagram Generation:", process.env.DIAGRAM_GENERATION_URL || "http://localhost:4206");
console.log("  - Verification Critic:", process.env.VERIFICATION_CRITIC_URL || "http://localhost:4207");

type NormalizedIntent =
  | "full-analysis"
  | "functional-doc"
  | "business-capabilities"
  | "architecture-diagrams"
  | "runtime-flows"
  | "technical-summary"
  | "repo-profile";

type RunOptions = {
  includeDiagrams?: boolean;
  includeCriticReview?: boolean;
  includeTechnicalAppendix?: boolean;
  includeFullArtifacts?: boolean;
};

type RepoSource =
  | { type: "github"; repoUrl: string; branch?: string; patToken?: string }
  | { type: "gitlab"; repoUrl: string; branch?: string; patToken?: string; projectId?: number };

type OrchestratorRunRequest = {
  /** "reverse" runs the existing RE pipeline; "forward" runs the new forward-engineering pipeline. */
  mode?: "reverse" | "forward";
  repoUrl: string;
  branch?: string;
  token?: string;
  /** Structured source descriptor. When provided, repoUrl/branch/token are derived from it. */
  source?: RepoSource;
  /**
   * Multi-repo mode: provide two or more repos with declared roles.
   * When present, repoUrl/branch/token are ignored.
   * Example: [{ url: "https://github.com/org/ui", role: "frontend" },
   *           { url: "https://github.com/org/api", role: "backend" }]
   */
  repos?: RepoInput[];
  userIntent: string;
  requestedOutputs?: string[];
  options?: RunOptions;
  // ── Forward-engineering fields (only used when mode === "forward") ──────────
  /** Target tech stack, e.g. "react + node" or "angular + spring". */
  targetStack?: string;
  /** Architectural style hint, e.g. "starter-enterprise". */
  targetStyle?: string;
  /**
   * Pre-built reverse-engineering bundle (artifacts from a previous RE run).
   * Required when mode === "forward".
   */
  reverseEngineeringBundle?: Record<string, unknown>;
  /**
   * If true, /run blocks until the run reaches a terminal status
   * (completed | partial | failed), then returns the same payload shape as /runs/:runId.
   */
  waitForCompletion?: boolean;
  /** Optional max wait duration in milliseconds for waitForCompletion mode. */
  waitTimeoutMs?: number;
  /**
   * If true, push all generated markdown files to output_docs/{runId}/ in the source repo.
   * Requires a token with write (push) access to the repository.
   */
  pushOutputDocs?: boolean;
  /**
   * Branch to push docs to. Defaults to the same branch supplied in the `branch` field.
   * For multi-repo runs, docs are pushed to the first repo in the repos[] array.
   */
  outputDocsBranch?: string;
};

type ArtifactStore = {
  ingestion?: Record<string, unknown>;
  staticAnalysis?: Record<string, unknown>;
  runtimeInference?: Record<string, unknown>;
  businessSemantics?: Record<string, unknown>;
  documentation?: Record<string, unknown>;
  diagrams?: Record<string, unknown>;
  critic?: Record<string, unknown>;
};

type PlanStepId =
  | "repository-ingestion-agent"
  | "static-code-analysis-agent"
  | "runtime-behavior-inference-agent"
  | "business-semantics-agent"
  | "documentation-synthesis-agent"
  | "diagram-generation-agent"
  | "verification-critic-agent";

type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped";

type RunStep = {
  /** Step ID — string so it accommodates both reverse and forward step IDs. */
  step: string;
  status: StepStatus;
  startedAt?: string;
  completedAt?: string;
  error?: string;
};

type RunError = {
  step: string;
  agent: string;
  message: string;
  at: string;
};

type ForwardPlanStepId =
  | "canonical-rebuild-spec-agent"
  | "architecture-planner-agent"
  | "domain-model-generator-agent"
  | "api-contract-generator-agent"
  | "ui-structure-generator-agent"
  | "code-generation-agent"
  | "forward-critic-agent";

const FORWARD_UI_QUALITY_MIN_SCORE = Number(process.env.FORWARD_UI_QUALITY_MIN_SCORE ?? "0.55");

type ForwardArtifactStore = {
  spec?: Record<string, unknown>;
  architecture?: Record<string, unknown>;
  domainModel?: Record<string, unknown>;
  apiContract?: Record<string, unknown>;
  uiStructure?: Record<string, unknown>;
  generatedCodebase?: Record<string, unknown>;
  forwardCritic?: Record<string, unknown>;
};

type RunRecord = {
  runId: string;
  status: "running" | "completed" | "partial" | "failed";
  /** Defaults to "reverse" for backward compatibility. */
  mode: "reverse" | "forward";
  intent: NormalizedIntent;
  repoUrl: string;
  source?: RepoSource;
  startedAt: string;
  completedAt?: string;
  executionPlan: string[];
  steps: RunStep[];
  result: Record<string, unknown> | null;
  artifacts: ArtifactStore;
  forwardArtifacts?: ForwardArtifactStore;
  critic?: Record<string, unknown>;
  errors: RunError[];
  outputDir?: string;
  markdownFiles: Array<{ fileName: string; filePath: string; step?: string }>;
  pushedToRepo?: PushDocsResult;
};

type RepoProfile = {
  repositoryType: "frontend-heavy" | "backend-heavy" | "library-style" | "mixed" | "unknown";
  hasApiRoutes: boolean;
  hasFrontendSignals: boolean;
};

type ExecutionContext = {
  request: OrchestratorRunRequest;
  intent: NormalizedIntent;
  options: RunOptions;
  artifacts: ArtifactStore;
  errors: RunError[];
  executionHints: {
    repoProfile?: RepoProfile;
  };
};

const runStore = new Map<string, RunRecord>();
const sseClients = new Map<string, Set<Response>>();

/**
 * Strips known token prefixes (e.g. "rawtoken:") injected by upstream UIs
 * and treats placeholder values like "public" as no-auth (returns undefined).
 */
const normalizeToken = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined;
  // Strip "rawtoken:" prefix
  const stripped = raw.replace(/^rawtoken:/i, "").trim();
  // Treat placeholder/public values as no-auth
  if (!stripped || /^public$/i.test(stripped)) return undefined;
  return stripped;
};

/**
 * Derives a structured RepoSource descriptor from an incoming run request.
 * Detects gitlab vs github from the URL; falls back to github for unknown hosts.
 * The patToken in the source reflects the normalized token (strips "rawtoken:" prefix).
 */
const buildSource = (input: OrchestratorRunRequest): RepoSource | undefined => {
  // If a structured source was already provided, use it as-is (normalizing the token)
  if (input.source) {
    const pat = normalizeToken(input.source.patToken);
    if (input.source.type === "gitlab") {
      return { type: "gitlab", repoUrl: input.source.repoUrl, branch: input.source.branch, patToken: pat, projectId: input.source.projectId };
    }
    return { type: "github", repoUrl: input.source.repoUrl, branch: input.source.branch, patToken: pat };
  }

  const url = input.repoUrl;
  if (!url) return undefined;
  const pat = normalizeToken(input.token);

  if (/gitlab\.com/i.test(url)) {
    return { type: "gitlab", repoUrl: url, branch: input.branch, patToken: pat };
  }
  return { type: "github", repoUrl: url, branch: input.branch, patToken: pat };
};

const RUN_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const RUN_CLEANUP_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const WAIT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_WAIT_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_WAIT_TIMEOUT_MS = 60 * 60 * 1000;

setInterval(() => {
  const cutoff = new Date(Date.now() - RUN_TTL_MS).toISOString();
  for (const [runId, record] of runStore) {
    if (record.status === "running") continue;
    const finishedAt = record.completedAt ?? record.startedAt;
    if (finishedAt < cutoff) {
      runStore.delete(runId);
    }
  }
}, RUN_CLEANUP_INTERVAL_MS).unref();

const broadcastToRun = (runId: string, event: string, payload: unknown): void => {
  const clients = sseClients.get(runId);
  if (!clients || clients.size === 0) return;

  const line = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of clients) {
    client.write(line);
  }
};

const closeRunClients = (runId: string): void => {
  const clients = sseClients.get(runId);
  if (!clients) return;

  for (const client of clients) {
    client.end();
  }
  sseClients.delete(runId);
};

const slugifyStepName = (value: string): string =>
  value
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .replace(/[^a-zA-Z0-9-_]/g, "-")
    .toLowerCase();

const runsOutputRoot = path.resolve(process.cwd(), "output", "runs");

const toLabel = (value: string): string =>
  value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^./, (c) => c.toUpperCase());

const formatPrimitive = (value: unknown): string => {
  if (value === null || value === undefined) return "_Not provided_";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const renderReadableSection = (value: unknown, depth = 2): string => {
  const heading = "#".repeat(Math.min(depth, 6));

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "_No entries found._\n";
    }

    const allPrimitive = value.every(
      (item) => item === null || ["string", "number", "boolean"].includes(typeof item)
    );

    if (allPrimitive) {
      return value.map((item) => `- ${formatPrimitive(item)}`).join("\n") + "\n";
    }

    return value
      .map((item, index) => {
        if (isPlainObject(item) || Array.isArray(item)) {
          return `${heading} Item ${index + 1}\n\n${renderReadableSection(item, depth + 1)}`;
        }
        return `- ${formatPrimitive(item)}`;
      })
      .join("\n\n") + "\n";
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return "_No fields available._\n";
    }

    const lines: string[] = [];
    for (const [key, item] of entries) {
      const label = toLabel(key);
      if (isPlainObject(item) || Array.isArray(item)) {
        lines.push(`${heading} ${label}`);
        lines.push("");
        lines.push(renderReadableSection(item, depth + 1).trimEnd());
      } else {
        lines.push(`- **${label}:** ${formatPrimitive(item)}`);
      }
      lines.push("");
    }

    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  }

  return `${formatPrimitive(value)}\n`;
};

const toMarkdownFromObject = (title: string, data: unknown): string => {
  const body = typeof data === "string" ? `${data}\n` : renderReadableSection(data, 2);
  return `# ${title}\n\nGenerated at: ${new Date().toISOString()}\n\n${body}`;
};

/** Produce a filename-safe slug from a repo name + optional role, e.g. "community-api-backend" */
const slugifyRepo = (repoName: string, role?: string): string => {
  const base = repoName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return role ? `${base}-${role}` : base;
};

// ── Forward-engineering bundle generators ──────────────────────────────────

const generateSystemOverview = (
  ingestionData: Record<string, unknown> | undefined,
  businessData: Record<string, unknown> | undefined,
  repoEntries: Array<Record<string, unknown>>,
  isMultiRepo: boolean
): string => {
  const systemPurpose = String(businessData?.["systemPurpose"] ?? "Not determined.");
  const primaryDomain = String(
    businessData?.["primaryDomain"] ?? ingestionData?.["primaryDomain"] ?? "Unknown"
  );
  const crossRepoInsights = ingestionData?.["crossRepoInsights"] as Record<string, unknown> | undefined;
  const e2eFlow = String(crossRepoInsights?.["e2eFlowSummary"] ?? ingestionData?.["systemOverview"] ?? "");
  const llmCapabilities = (businessData?.["llmRefinedCapabilities"] as string[] | undefined) ?? [];
  const llmArchSummary = String(businessData?.["llmArchitectureSummary"] ?? "");

  const lines: string[] = [
    "# System Overview",
    "",
    "> **Forward Engineering Entry Point** — Read this file first.",
    "> It describes what the system does, the tech stack per repo, and the end-to-end architecture.",
    "",
    "## System Purpose",
    "",
    systemPurpose,
    "",
    `**Primary Domain:** ${primaryDomain}`,
    "",
  ];

  if (isMultiRepo && repoEntries.length > 0) {
    lines.push("## Technology Stack — Per Repository", "");
    for (const r of repoEntries) {
      const name = String(r["repoName"] ?? "unknown");
      const role = String(r["role"] ?? "unknown");
      const ts = r["techStackProfile"] as Record<string, unknown> | undefined;
      const langs = (ts?.["languages"] as string[] | undefined)?.join(", ") ?? "unknown";
      // frameworks may be stored as string[] ("Angular (high)") or object[]
      const rawFws = ts?.["frameworks"];
      const fws = Array.isArray(rawFws)
        ? rawFws
          .map((f) => (typeof f === "string" ? f : `${(f as Record<string, string>)["name"] ?? "?"} (${(f as Record<string, string>)["confidence"] ?? "?"})`))
          .join(", ")
        : "unknown";
      const overview = String(r["systemOverview"] ?? "");
      const entryPts = (r["entryPoints"] as Array<{ path?: string }> | undefined)
        ?.map((e) => e.path)
        .filter(Boolean)
        .slice(0, 3)
        .join(", ") ?? "unknown";
      lines.push(
        `### ${name} — ${role}`,
        `- **Languages:** ${langs}`,
        `- **Frameworks:** ${fws}`,
        `- **Entry Points:** ${entryPts}`,
        overview ? `- **Overview:** ${overview}` : "",
        ""
      );
    }
  }

  if (e2eFlow) {
    lines.push("## End-to-End Architecture Flow", "", e2eFlow, "");
  }

  if (llmArchSummary) {
    lines.push("## Architecture Summary", "", llmArchSummary, "");
  }

  if (llmCapabilities.length > 0) {
    lines.push("## Core Capabilities (LLM-verified)", "");
    for (const c of llmCapabilities) lines.push(`- ${c}`);
    lines.push("");
  }

  lines.push(
    "## How to Use This Output for Forward Engineering",
    "",
    "1. **Read `02-api-catalog.md`** to understand existing API surface before adding new endpoints.",
    "2. **Read `03-business-capabilities.md`** to understand user needs, actors, and processes.",
    "3. **Read `04-data-models.md`** to understand existing entity vocabulary.",
    "4. **Read `05-quality-gaps.md`** before generating — avoid repeating known gaps.",
    "5. **Match new feature APIs** against the existing catalog to prevent duplication.",
    ""
  );

  return lines.filter((l) => l !== undefined).join("\n");
};

const generateApiCatalog = (
  staticData: Record<string, unknown> | undefined,
  ingestionData: Record<string, unknown> | undefined
): string => {
  const perRepoAnalysis = Array.isArray(staticData?.["perRepoAnalysis"])
    ? (staticData["perRepoAnalysis"] as Array<Record<string, unknown>>)
    : null;
  const crossApiMatches = Array.isArray(staticData?.["crossRepoApiMatches"])
    ? (staticData["crossRepoApiMatches"] as Array<Record<string, unknown>>)
    : [];
  const fallbackCatalog = Array.isArray(staticData?.["apiCatalog"])
    ? (staticData["apiCatalog"] as Array<{ method: string; path: string; source: string }>)
    : [];

  const lines: string[] = [
    "# API Catalog",
    "",
    "> All backend API endpoints discovered by static analysis.",
    "> Use this as the source of truth when generating new API routes to avoid duplication.",
    "",
  ];

  const backendRepos = perRepoAnalysis?.filter(
    (r) => r["role"] === "backend" || r["role"] === "service"
  ) ?? [];

  if (backendRepos.length > 0) {
    for (const repo of backendRepos) {
      const repoName = String(repo["repoName"] ?? "backend");
      const role = String(repo["role"] ?? "backend");
      const catalog = (repo["apiCatalog"] as Array<{ method: string; path: string; source: string }> | undefined) ?? [];
      lines.push(`## ${repoName} (${role})`, "", `**${catalog.length} endpoints discovered**`, "");
      if (catalog.length > 0) {
        lines.push("| Method | Path | Source |", "|--------|------|--------|");
        for (const api of catalog) {
          lines.push(`| \`${api.method}\` | \`${api.path}\` | \`${api.source}\` |`);
        }
      } else {
        lines.push("_No endpoints discovered for this repo._");
      }
      lines.push("");
    }
  } else if (fallbackCatalog.length > 0) {
    lines.push("## API Endpoints", "", `**${fallbackCatalog.length} endpoints discovered**`, "");
    lines.push("| Method | Path | Source |", "|--------|------|--------|");
    for (const api of fallbackCatalog) {
      lines.push(`| \`${api.method}\` | \`${api.path}\` | \`${api.source}\` |`);
    }
    lines.push("");
  }

  const frontendRepos = perRepoAnalysis?.filter((r) => r["role"] === "frontend") ?? [];
  if (frontendRepos.length > 0) {
    lines.push("## Frontend API Calls (discovered in UI services)", "");
    for (const repo of frontendRepos) {
      const repoName = String(repo["repoName"] ?? "frontend");
      lines.push(`### ${repoName}`, "");
      // We don't have serviceHttpSummary here but we have apiCatalog which contains frontend calls too
      const catalog = (repo["apiCatalog"] as Array<{ method: string; path: string; source: string }> | undefined) ?? [];
      if (catalog.length > 0) {
        lines.push("| Method | Path Detected | Source |", "|--------|---------------|--------|");
        for (const api of catalog) {
          lines.push(`| \`${api.method}\` | \`${api.path}\` | \`${api.source}\` |`);
        }
      } else {
        lines.push("_No explicit endpoint URLs detected in frontend services. Services likely use environment-based base URLs._");
      }
      lines.push("");
    }
  }

  if (crossApiMatches.length > 0) {
    lines.push(
      "## Frontend ↔ Backend API Matches",
      "",
      "> These endpoints were matched across the UI and API repos, confirming the integration contract.",
      "",
      "| Frontend Service | Resolved Path | Backend Route | Confidence |",
      "|-----------------|---------------|---------------|------------|"
    );
    for (const m of crossApiMatches) {
      lines.push(
        `| \`${String(m["frontendCall"] ?? "")}\` | \`${String(m["matchedPath"] ?? "")}\` | \`${String(m["backendRoute"] ?? "")}\` | ${String(m["confidence"] ?? "")} |`
      );
    }
    lines.push("");
  } else {
    lines.push(
      "## Frontend ↔ Backend API Matches",
      "",
      "> No automatic path matches were found. This may be because the frontend uses environment-based",
      "> base URLs (e.g. `environment.apiBaseUrl`) that resolve at runtime.",
      "> Cross-reference the backend endpoints above with the frontend service files manually.",
      ""
    );
  }

  return lines.join("\n");
};

const generateBusinessCapabilities = (
  businessData: Record<string, unknown> | undefined,
  runtimeData: Record<string, unknown> | undefined
): string => {
  const systemPurpose = String(businessData?.["systemPurpose"] ?? "");
  const byDomain = (businessData?.["businessCapabilitiesByDomain"] as Array<Record<string, unknown>> | undefined) ?? [];
  const actors = (businessData?.["actorMapping"] as Array<Record<string, unknown>> | undefined) ?? [];
  const processes = (businessData?.["processCandidates"] as string[] | undefined) ?? [];
  const llmCapabilities = (businessData?.["llmRefinedCapabilities"] as string[] | undefined) ?? [];
  const primaryDomain = String(businessData?.["primaryDomain"] ?? "");
  const businessRules = (businessData?.["businessRuleInterpretations"] as string[] | undefined) ?? [];
  const missingAreas = (businessData?.["missingOrWeakAreas"] as Array<Record<string, unknown>> | undefined) ?? [];

  const lines: string[] = [
    "# Business Capabilities",
    "",
    "> What the system does from a user/business perspective.",
    "> Use this to scope forward engineering: new features must align with these capabilities or extend them deliberately.",
    "",
  ];

  if (systemPurpose) {
    lines.push("## System Purpose", "", systemPurpose, "");
  }
  if (primaryDomain) {
    lines.push(`**Primary Domain:** ${primaryDomain}`, "");
  }

  if (llmCapabilities.length > 0) {
    lines.push("## Core Capabilities (LLM-Verified)", "");
    for (const c of llmCapabilities) lines.push(`- ${c}`);
    lines.push("");
  }

  if (byDomain.length > 0) {
    lines.push("## Capabilities by Business Domain", "");
    for (const domain of byDomain) {
      const domainName = String(domain["domain"] ?? "Unknown");
      const caps = (domain["capabilities"] as string[] | undefined) ?? [];
      lines.push(`### ${domainName}`, "");
      for (const cap of caps) lines.push(`- ${cap}`);
      lines.push("");
    }
  }

  if (actors.length > 0) {
    lines.push("## User Actors & Their Capabilities", "");
    for (const actor of actors) {
      const actorName = String(actor["actor"] ?? "Unknown");
      const caps = (actor["capabilities"] as string[] | undefined) ?? [];
      const confidence = String(actor["confidence"] ?? "");
      lines.push(`### ${actorName}${confidence ? ` _(confidence: ${confidence})_` : ""}`, "");
      for (const cap of caps) lines.push(`- ${cap}`);
      lines.push("");
    }
  }

  if (processes.length > 0) {
    lines.push("## Business Processes", "");
    for (const p of processes) lines.push(`- ${p}`);
    lines.push("");
  }

  if (businessRules.length > 0) {
    lines.push("## Business Rules Detected", "");
    for (const r of businessRules) lines.push(`- ${r}`);
    lines.push("");
  }

  if (missingAreas.length > 0) {
    lines.push("## Gaps in Business Coverage", "", "> These areas have weak evidence — forward engineering should clarify them.", "");
    for (const area of missingAreas) {
      lines.push(`- **${String(area["issue"] ?? "")}** — ${String(area["suggestedNextRefinement"] ?? "")}`);
    }
    lines.push("");
  }

  return lines.join("\n");
};

const generateDataModels = (
  staticData: Record<string, unknown> | undefined,
  ingestionData: Record<string, unknown> | undefined,
  repoEntries: Array<Record<string, unknown>>
): string => {
  const globalEntities = (staticData?.["entityCandidates"] as string[] | undefined) ?? [];
  const crossRepoInsights = ingestionData?.["crossRepoInsights"] as Record<string, unknown> | undefined;
  const sharedConcepts = (crossRepoInsights?.["sharedDomainConcepts"] as string[] | undefined) ?? [];
  const dataContractCandidates = (crossRepoInsights?.["dataContractCandidates"] as string[] | undefined) ?? [];

  const lines: string[] = [
    "# Data Models & Entities",
    "",
    "> Domain entities discovered by static analysis.",
    "> When generating new features, reuse these entities to maintain naming consistency.",
    "",
  ];

  if (globalEntities.length > 0) {
    lines.push("## Entity Candidates (across all repos)", "");
    lines.push(globalEntities.map((e) => `- \`${e}\``).join("\n"), "");
  }

  // Per-repo domain groups from ingestion
  if (repoEntries.length > 0) {
    lines.push("## Domain Groups (from ingestion analysis)", "");
    for (const r of repoEntries) {
      const name = String(r["repoName"] ?? "repo");
      const role = String(r["role"] ?? "");
      const groups = (r["inferredDomainGroups"] as Array<Record<string, unknown>> | undefined) ?? [];
      if (groups.length > 0) {
        lines.push(`### ${name} (${role})`, "");
        for (const g of groups) {
          const domain = String(g["domain"] ?? "");
          const modules = (g["modules"] as string[] | undefined) ?? [];
          lines.push(`**${domain}:** ${modules.join(", ")}`);
        }
        lines.push("");
      }
    }
  }

  if (sharedConcepts.filter((c) => c !== "src").length > 0) {
    lines.push("## Shared Domain Concepts (cross-repo)", "");
    for (const c of sharedConcepts.filter((c) => c !== "src")) lines.push(`- ${c}`);
    lines.push("");
  }

  if (dataContractCandidates.length > 0) {
    lines.push("## Data Contract Candidates (UI ↔ API)", "");
    for (const c of dataContractCandidates) lines.push(`- ${c}`);
    lines.push("");
  }

  lines.push(
    "## Naming Conventions to Follow",
    "",
    "> Inferred from discovered entity names — keep new entities consistent with this vocabulary.",
    ""
  );
  const categories: Record<string, string[]> = {};
  for (const e of globalEntities) {
    const lower = e.toLowerCase();
    const cat =
      /user|auth|profile|account/.test(lower) ? "User & Identity" :
        /blog|post|article|content/.test(lower) ? "Content" :
          /question|answer|qa/.test(lower) ? "Q&A" :
            /notification|alert/.test(lower) ? "Notifications" :
              /tag|topic|category/.test(lower) ? "Taxonomy" :
                /comment|reply/.test(lower) ? "Engagement" :
                  /analytics|report|stat/.test(lower) ? "Analytics" :
                    "Other";
    (categories[cat] = categories[cat] ?? []).push(e);
  }
  for (const [cat, items] of Object.entries(categories)) {
    lines.push(`**${cat}:** ${items.join(", ")}`);
  }
  lines.push("");

  return lines.join("\n");
};

const generateQualityGaps = (
  criticData: Record<string, unknown> | undefined,
  businessData: Record<string, unknown> | undefined,
  staticData: Record<string, unknown> | undefined
): string => {
  const issues = (criticData?.["issues"] as string[] | undefined) ?? [];
  const unsupportedClaims = (criticData?.["unsupportedClaims"] as string[] | undefined) ?? [];
  const contradictions = (criticData?.["contradictions"] as string[] | undefined) ?? [];
  const missingCoverage = (criticData?.["missingCoverage"] as string[] | undefined) ?? [];
  const llmSemanticIssues = (criticData?.["llmSemanticIssues"] as string[] | undefined) ?? [];
  const llmOverallAssessment = String(criticData?.["llmOverallAssessment"] ?? "");
  const confidenceScore = criticData?.["confidenceScore"];

  const lines: string[] = [
    "# Quality Gaps & Forward Engineering Constraints",
    "",
    "> **Critical reading before generating code.**",
    "> The critic agent found the following issues in the reverse-engineered output.",
    "> Forward engineering must NOT repeat these gaps — it must explicitly address them.",
    "",
  ];

  if (confidenceScore !== undefined) {
    const score = Number(confidenceScore);
    const label = score >= 80 ? "HIGH" : score >= 60 ? "MEDIUM" : "LOW";
    lines.push(
      `## Confidence Score: ${score}/100 (${label})`,
      "",
      "> A low score means the reverse-engineered documentation may be incomplete.",
      "> Use the gaps below as a checklist for what forward engineering must define explicitly.",
      ""
    );
  }

  if (llmOverallAssessment) {
    lines.push("## Overall Assessment", "", llmOverallAssessment, "");
  }

  if (llmSemanticIssues.length > 0) {
    lines.push(
      "## Semantic Inconsistencies (LLM-detected)",
      "",
      "> These claims in the documentation are NOT supported by API evidence.",
      "> Forward engineering must add the missing endpoints or correct the capability descriptions.",
      ""
    );
    for (const issue of llmSemanticIssues) lines.push(`- ⚠️  ${issue}`);
    lines.push("");
  }

  if (issues.length > 0) {
    lines.push("## Evidence Gaps", "");
    for (const issue of issues) lines.push(`- ${issue}`);
    lines.push("");
  }

  if (unsupportedClaims.length > 0) {
    lines.push("## Unsupported Claims in Documentation", "");
    for (const claim of unsupportedClaims) lines.push(`- ${claim}`);
    lines.push("");
  }

  if (contradictions.length > 0) {
    lines.push("## Contradictions Found", "");
    for (const c of contradictions) lines.push(`- ${c}`);
    lines.push("");
  }

  if (missingCoverage.length > 0) {
    lines.push("## Missing Coverage (artifacts not generated)", "");
    for (const m of missingCoverage) lines.push(`- ${m}`);
    lines.push("");
  }

  lines.push(
    "## Forward Engineering Checklist",
    "",
    "> Use this as a go/no-go gate before finalising generated code.",
    "",
    "- [ ] All claimed capabilities have a corresponding API endpoint",
    "- [ ] All API endpoints have a corresponding UI service call",
    "- [ ] Entity names in new code match discovered vocabulary in `04-data-models.md`",
    "- [ ] New routes do not duplicate existing routes in `02-api-catalog.md`",
    "- [ ] New features align with actor permissions defined in `03-business-capabilities.md`",
    "- [ ] Missing API endpoints identified by the critic have been generated",
    ""
  );

  return lines.join("\n");
};

const generateManifest = (
  runId: string,
  intent: string,
  isMultiRepo: boolean,
  repoEntries: Array<Record<string, unknown>>,
  businessData: Record<string, unknown> | undefined,
  ingestionData: Record<string, unknown> | undefined,
  savedFiles: Array<{ fileName: string; filePath: string; step?: string }>,
  generatedAt: string
): string => {
  const primaryDomain = String(
    businessData?.["primaryDomain"] ?? ingestionData?.["primaryDomain"] ?? "Unknown"
  );
  const systemPurpose = String(businessData?.["systemPurpose"] ?? "");

  const manifest = {
    runId,
    generatedAt,
    mode: isMultiRepo ? "multi-repo" : "single-repo",
    intent,
    primaryDomain,
    systemPurpose: systemPurpose.slice(0, 300),
    repos: repoEntries.map((r) => ({
      name: String(r["repoName"] ?? "unknown"),
      role: String(r["role"] ?? "unknown"),
      techStack: (() => {
        const ts = r["techStackProfile"] as Record<string, unknown> | undefined;
        return {
          languages: (ts?.["languages"] as string[] | undefined) ?? [],
          frameworks: ((ts?.["frameworks"] as Array<{ name?: string }> | undefined) ?? []).map((f) => f.name ?? ""),
        };
      })(),
    })),
    files: savedFiles.map((f) => {
      const isForwardEng = f.fileName.startsWith("forward-engineering/");
      const isCrossRepo = f.fileName.startsWith("cross-repo/");
      const isRepoSpecific = f.fileName.startsWith("repos/");
      const isPipeline = f.fileName.startsWith("pipeline/");
      const purpose =
        f.fileName === "forward-engineering/01-system-overview.md"
          ? "PRIMARY ENTRY POINT — system purpose, tech stacks, E2E architecture flow"
          : f.fileName === "forward-engineering/02-api-catalog.md"
            ? "All backend API endpoints + frontend↔backend matches"
            : f.fileName === "forward-engineering/03-business-capabilities.md"
              ? "User actors, capabilities by domain, business processes and rules"
              : f.fileName === "forward-engineering/04-data-models.md"
                ? "Entity vocabulary, domain groups, cross-repo data contracts"
                : f.fileName === "forward-engineering/05-quality-gaps.md"
                  ? "Critic findings — must read before generating code"
                  : isCrossRepo
                    ? "Cross-repository correlation and integration insights"
                    : isRepoSpecific
                      ? "Per-repository raw analysis artifact"
                      : isPipeline
                        ? "Pipeline-level combined analysis"
                        : "Run metadata and summary";
      return {
        path: f.fileName,
        step: f.step ?? null,
        readFirst: isForwardEng,
        purpose,
      };
    }),
    readingOrder: [
      "forward-engineering/01-system-overview.md",
      "forward-engineering/02-api-catalog.md",
      "forward-engineering/03-business-capabilities.md",
      "forward-engineering/04-data-models.md",
      "forward-engineering/05-quality-gaps.md",
      "cross-repo/ingestion-insights.md",
    ].filter((f) => savedFiles.some((sf) => sf.fileName === f)),
  };

  return JSON.stringify(manifest, null, 2);
};

const persistRunMarkdownArtifacts = (
  runId: string,
  request: OrchestratorRunRequest,
  intent: NormalizedIntent,
  result: Record<string, unknown> | null,
  artifacts: ArtifactStore,
  errors: RunError[]
): RunRecord["markdownFiles"] => {
  const runDir = path.join(runsOutputRoot, runId);
  fs.mkdirSync(runDir, { recursive: true });

  const savedFiles: RunRecord["markdownFiles"] = [];

  /**
   * Write one file and register it.
   * relPath is relative to runDir (may include subdirectories).
   */
  const saveFile = (relPath: string, content: string, step?: string): void => {
    const filePath = path.join(runDir, relPath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
    savedFiles.push({ fileName: relPath, filePath, step });
  };

  // Detect multi-repo: ingestion artifact contains a repositories[] with >1 entry
  const ingestionData = artifacts.ingestion;
  const repoEntries = Array.isArray(ingestionData?.["repositories"])
    ? (ingestionData["repositories"] as Array<Record<string, unknown>>)
    : null;
  const isMultiRepo = repoEntries !== null && repoEntries.length > 1;

  // ── 00-run-summary.md ──────────────────────────────────────────────────────
  let summaryMarkdown: string;
  if (isMultiRepo) {
    const repoLines = repoEntries!
      .map((r) => `- **${String(r["repoName"] ?? "unknown")}** — Role: ${String(r["role"] ?? "unknown")}`)
      .join("\n");
    const folderLines = repoEntries!
      .map((r) => {
        const slug = slugifyRepo(String(r["repoName"] ?? "repo"), String(r["role"] ?? ""));
        return `│   ├── ${slug}/\n│   │   ├── 02-ingestion.md\n│   │   └── 03-static-analysis.md`;
      })
      .join("\n");
    summaryMarkdown =
      `# Run Summary\n\n` +
      `Run ID: ${runId}\n` +
      `Mode: multi-repo\n` +
      `Intent: ${intent}\n` +
      `Generated at: ${new Date().toISOString()}\n\n` +
      `## Repositories Analyzed\n\n${repoLines}\n\n` +
      `## Output Folder Structure\n\n` +
      `\`\`\`\n` +
      `${runId}/\n` +
      `├── 00-run-summary.md\n` +
      `├── 01-selected-result.md\n` +
      `├── repos/\n` +
      `${folderLines}\n` +
      `├── cross-repo/\n` +
      `│   ├── ingestion-insights.md\n` +
      `│   └── static-analysis-api-matches.md\n` +
      `├── pipeline/\n` +
      `│   ├── runtime-inference.md\n` +
      `│   ├── business-semantics.md\n` +
      `│   ├── documentation.md\n` +
      `│   └── critic.md\n` +
      `├── forward-engineering/\n` +
      `│   ├── 01-system-overview.md   ← START HERE\n` +
      `│   ├── 02-api-catalog.md\n` +
      `│   ├── 03-business-capabilities.md\n` +
      `│   ├── 04-data-models.md\n` +
      `│   └── 05-quality-gaps.md\n` +
      `└── manifest.json               ← machine-readable index\n` +
      `\`\`\`\n`;
  } else {
    summaryMarkdown =
      `# Run Summary\n\n` +
      `Run ID: ${runId}\n` +
      `Repo URL: ${request.repoUrl}\n` +
      `Branch: ${request.branch || "main"}\n` +
      `Intent: ${intent}\n` +
      `Generated at: ${new Date().toISOString()}\n`;
  }
  saveFile("00-run-summary.md", summaryMarkdown);

  // ── 01-selected-result.md ─────────────────────────────────────────────────
  saveFile("01-selected-result.md", toMarkdownFromObject("Selected Result", result), "result");

  // ── Single-repo: flat file layout (unchanged behaviour) ───────────────────
  if (!isMultiRepo) {
    const orderedArtifacts: Array<{ key: keyof ArtifactStore; label: string }> = [
      { key: "ingestion", label: "Repository Ingestion" },
      { key: "staticAnalysis", label: "Static Code Analysis" },
      { key: "runtimeInference", label: "Runtime Behavior Inference" },
      { key: "businessSemantics", label: "Business Semantics" },
      { key: "documentation", label: "Documentation Synthesis" },
      { key: "diagrams", label: "Diagram Generation" },
      { key: "critic", label: "Verification Critic" },
    ];

    let artifactIndex = 2;
    for (const item of orderedArtifacts) {
      const data = artifacts[item.key];
      if (!data) continue;

      const fileName = `${String(artifactIndex).padStart(2, "0")}-${slugifyStepName(String(item.key))}.md`;
      const dataObj = data as Record<string, unknown>;
      const markdown =
        item.key === "documentation" && typeof dataObj?.documentationMarkdown === "string"
          ? String(dataObj.documentationMarkdown)
          : toMarkdownFromObject(item.label, data);

      saveFile(fileName, markdown, String(item.key));
      artifactIndex += 1;
    }

    if (errors.length > 0) {
      saveFile(
        `${String(artifactIndex).padStart(2, "0")}-errors.md`,
        toMarkdownFromObject("Run Errors", errors),
        "errors"
      );
    }

    return savedFiles;
  }

  // ── Multi-repo: folder layout ─────────────────────────────────────────────

  // repos/{slug}/02-ingestion.md — one per repo
  for (const repo of repoEntries!) {
    const repoName = String(repo["repoName"] ?? "repo");
    const role = String(repo["role"] ?? "");
    const slug = slugifyRepo(repoName, role);
    saveFile(
      `repos/${slug}/02-ingestion.md`,
      toMarkdownFromObject(`Repository Ingestion — ${repoName} (${role || "unknown"})`, repo),
      "ingestion"
    );
  }

  // repos/{slug}/03-static-analysis.md — one per repo
  const staticData = artifacts.staticAnalysis;
  const perRepoAnalysis = Array.isArray(staticData?.["perRepoAnalysis"])
    ? (staticData["perRepoAnalysis"] as Array<Record<string, unknown>>)
    : null;
  if (perRepoAnalysis) {
    for (const perRepo of perRepoAnalysis) {
      const repoName = String(perRepo["repoName"] ?? "repo");
      const role = String(perRepo["role"] ?? "");
      const slug = slugifyRepo(repoName, role);
      saveFile(
        `repos/${slug}/03-static-analysis.md`,
        toMarkdownFromObject(`Static Code Analysis — ${repoName} (${role || "unknown"})`, perRepo),
        "staticAnalysis"
      );
    }
  }

  // cross-repo/ingestion-insights.md
  const crossRepoInsights = ingestionData?.["crossRepoInsights"];
  if (crossRepoInsights) {
    saveFile(
      "cross-repo/ingestion-insights.md",
      toMarkdownFromObject("Cross-Repository Insights", crossRepoInsights),
      "ingestion"
    );
  }

  // cross-repo/static-analysis-api-matches.md
  const crossApiMatches = staticData?.["crossRepoApiMatches"];
  if (Array.isArray(crossApiMatches) && crossApiMatches.length > 0) {
    saveFile(
      "cross-repo/static-analysis-api-matches.md",
      toMarkdownFromObject("Cross-Repository API Matches — Frontend ↔ Backend", crossApiMatches),
      "staticAnalysis"
    );
  }

  // pipeline/ — combined outputs with fixed descriptive names (no sequential numbers that gap on skipped steps)
  const pipelineArtifacts: Array<{ key: keyof ArtifactStore; fileName: string; label: string }> = [
    { key: "runtimeInference", fileName: "runtime-inference.md", label: "Runtime Behavior Inference" },
    { key: "businessSemantics", fileName: "business-semantics.md", label: "Business Semantics" },
    { key: "documentation", fileName: "documentation.md", label: "Documentation Synthesis" },
    { key: "diagrams", fileName: "diagram-generation.md", label: "Diagram Generation" },
    { key: "critic", fileName: "critic.md", label: "Verification Critic" },
  ];

  for (const item of pipelineArtifacts) {
    const data = artifacts[item.key];
    if (!data) continue;
    const dataObj = data as Record<string, unknown>;
    const markdown =
      item.key === "documentation" && typeof dataObj?.documentationMarkdown === "string"
        ? String(dataObj.documentationMarkdown)
        : toMarkdownFromObject(item.label, data);
    saveFile(`pipeline/${item.fileName}`, markdown, String(item.key));
  }

  if (errors.length > 0) {
    saveFile("pipeline/errors.md", toMarkdownFromObject("Run Errors", errors), "errors");
  }

  // ── Forward-engineering bundle ─────────────────────────────────────────────
  const businessData = artifacts.businessSemantics;
  const criticData = artifacts.critic;
  const runtimeData = artifacts.runtimeInference;
  // staticData already declared above (const staticData = artifacts.staticAnalysis)

  saveFile(
    "forward-engineering/01-system-overview.md",
    generateSystemOverview(ingestionData, businessData, repoEntries ?? [], isMultiRepo),
    "forwardEngineering"
  );
  saveFile(
    "forward-engineering/02-api-catalog.md",
    generateApiCatalog(staticData, ingestionData),
    "forwardEngineering"
  );
  saveFile(
    "forward-engineering/03-business-capabilities.md",
    generateBusinessCapabilities(businessData, runtimeData),
    "forwardEngineering"
  );
  saveFile(
    "forward-engineering/04-data-models.md",
    generateDataModels(staticData, ingestionData, repoEntries ?? []),
    "forwardEngineering"
  );
  saveFile(
    "forward-engineering/05-quality-gaps.md",
    generateQualityGaps(criticData, businessData, staticData),
    "forwardEngineering"
  );

  // ── manifest.json ──────────────────────────────────────────────────────────
  const generatedAt = new Date().toISOString();
  const manifestPath = path.join(runDir, "manifest.json");
  fs.writeFileSync(
    manifestPath,
    generateManifest(runId, String(intent), isMultiRepo, repoEntries ?? [], businessData, ingestionData, savedFiles, generatedAt),
    "utf8"
  );
  // manifest is not a markdown file — register separately so download works but it doesn't pollute the MD list
  savedFiles.push({ fileName: "manifest.json", filePath: manifestPath, step: "manifest" });

  return savedFiles;
};

const agentConfig: Record<PlanStepId, { url: string; taskName: string }> = {
  "repository-ingestion-agent": {
    url: process.env.REPOSITORY_INGESTION_URL || "http://localhost:4201",
    taskName: "ingest_repository",
  },
  "static-code-analysis-agent": {
    url: process.env.STATIC_CODE_ANALYSIS_URL || "http://localhost:4202",
    taskName: "analyze_static_code",
  },
  "runtime-behavior-inference-agent": {
    url: process.env.RUNTIME_BEHAVIOR_INFERENCE_URL || "http://localhost:4203",
    taskName: "infer_runtime_behavior",
  },
  "business-semantics-agent": {
    url: process.env.BUSINESS_SEMANTICS_URL || "http://localhost:4204",
    taskName: "infer_business_semantics",
  },
  "documentation-synthesis-agent": {
    url: process.env.DOCUMENTATION_SYNTHESIS_URL || "http://localhost:4205",
    taskName: "synthesize_documentation",
  },
  "diagram-generation-agent": {
    url: process.env.DIAGRAM_GENERATION_URL || "http://localhost:4206",
    taskName: "generate_diagrams",
  },
  "verification-critic-agent": {
    url: process.env.VERIFICATION_CRITIC_URL || "http://localhost:4207",
    taskName: "verify_outputs",
  },
};

// ── Forward-engineering agent configuration ───────────────────────────────────

const forwardAgentConfig: Record<ForwardPlanStepId, { url: string; taskName: string }> = {
  "canonical-rebuild-spec-agent": {
    url: process.env.CANONICAL_REBUILD_SPEC_URL || process.env.SPEC_NORMALIZER_URL || "http://localhost:4301",
    taskName: "build_canonical_rebuild_spec",
  },
  "architecture-planner-agent": {
    url: process.env.ARCHITECTURE_PLANNER_URL || "http://localhost:4302",
    taskName: "plan_architecture",
  },
  "domain-model-generator-agent": {
    url: process.env.DOMAIN_MODEL_GENERATOR_URL || "http://localhost:4303",
    taskName: "generate_domain_model",
  },
  "api-contract-generator-agent": {
    url: process.env.API_CONTRACT_GENERATOR_URL || "http://localhost:4304",
    taskName: "generate_api_contract",
  },
  "ui-structure-generator-agent": {
    url: process.env.UI_STRUCTURE_GENERATOR_URL || "http://localhost:4305",
    taskName: "generate_ui_structure",
  },
  "code-generation-agent": {
    url: process.env.CODE_GENERATION_URL || "http://localhost:4306",
    taskName: "generate_code",
  },
  "forward-critic-agent": {
    url: process.env.FORWARD_CRITIC_URL || "http://localhost:4307",
    taskName: "critique_forward_artifacts",
  },
};

type CanonicalRebuildModel = {
  domainEntities: string[];
  uiScreens: string[];
  apiResources: Array<{ controller: string; resource: string }>;
  businessCapabilities: string[];
  workflows: Array<{ name: string; actor: string; steps: string[] }>;
  capabilityMappings: Array<{ capability: string; screen?: string; entity?: string; api?: string }>;
  actors: Array<{ name: string; capabilities?: string[] }>;
  businessRules: string[];
};

const canonicalModelToLegacySpec = (
  model: CanonicalRebuildModel | undefined,
  fallback?: Record<string, unknown>
): Record<string, unknown> => {
  const systemPurpose = String(fallback?.["systemPurpose"] ?? "Generated system");
  const primaryDomain = String(fallback?.["primaryDomain"] ?? "General");
  const entities = (model?.domainEntities ?? []).map((name) => ({
    name,
    category: "core",
    attributes: [],
    relationships: [],
  }));
  const screens = (model?.uiScreens ?? []).map((name) => ({
    name,
    route: `/${name.replace(/page$/i, "").replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`).replace(/^-/, "")}`,
    actor: model?.actors?.[0]?.name ?? "User",
    capabilities: model?.businessCapabilities?.slice(0, 2) ?? [],
  }));
  const apiCatalog = (model?.apiResources ?? []).map((r) => ({ method: "GET", path: r.resource }));

  return {
    systemPurpose,
    primaryDomain,
    actors: (model?.actors ?? []).map((a) => ({
      name: a.name,
      capabilities: a.capabilities ?? model?.businessCapabilities ?? [],
      permissions: [],
    })),
    capabilities: model?.businessCapabilities ?? [],
    workflows: (model?.workflows ?? []).map((w) => ({
      name: w.name,
      actor: w.actor,
      steps: w.steps ?? [],
      relatedEntities: entities.slice(0, 3).map((e) => e.name),
    })),
    businessRules: model?.businessRules ?? [],
    entities,
    screens,
    integrations: [],
    constraints: [],
    existingApiCatalog: apiCatalog,
    confidence: "medium",
  };
};

const sleep = async (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const FETCH_TIMEOUT_MS = 30_000;
const SUBMIT_TASK_RETRIES = 3;
const SUBMIT_TASK_RETRY_DELAY_MS = 750;

const submitTask = async (url: string, taskName: string, input: Record<string, unknown>, runId?: string): Promise<string> => {
  const runTag = runId ? `[${runId.slice(0, 8)}]` : "";
  console.log(`[orchestrator]${runTag} submitTask → POST ${url}/tasks  task=${taskName}`);
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= SUBMIT_TASK_RETRIES; attempt += 1) {
    try {
      console.log(`[orchestrator]${runTag} submitTask attempt ${attempt}/${SUBMIT_TASK_RETRIES} → ${url}`);
      const response = await fetch(`${url}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: taskName, input: { ...input, _runId: runId } }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      if (!response.ok) {
        const body = await response.text();
        console.error(`[orchestrator]${runTag} submitTask FAILED ${url} → HTTP ${response.status}: ${body.slice(0, 500)}`);
        throw new Error(`Task submission failed for ${url}: ${response.status} ${body}`);
      }

      const task = (await response.json()) as TaskResponse;
      console.log(`[orchestrator]${runTag} submitTask OK → taskId=${task.taskId} url=${url}`);
      return task.taskId;
    } catch (error) {
      lastError = error;
      const errMsg = error instanceof Error ? error.message : String(error);
      console.warn(`[orchestrator]${runTag} submitTask attempt ${attempt} error → ${url}: ${errMsg}`);
      if (attempt < SUBMIT_TASK_RETRIES) {
        await sleep(SUBMIT_TASK_RETRY_DELAY_MS * attempt);
        continue;
      }
    }
  }

  const message =
    lastError instanceof Error ? lastError.message : String(lastError ?? "unknown submission failure");
  throw new Error(`Task submission failed for ${url}: ${message}`);
};

const pollTask = async (url: string, taskId: string): Promise<TaskResponse> => {
  const maxAttempts = 180;
  const minDelayMs = 2_000;
  const maxDelayMs = 15_000;

  console.log(`[orchestrator] pollTask start → taskId=${taskId} url=${url} maxAttempts=${maxAttempts}`);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const response = await fetch(`${url}/tasks/${taskId}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      const body = await response.text();
      console.error(`[orchestrator] pollTask FAILED → taskId=${taskId} url=${url} HTTP ${response.status}: ${body.slice(0, 500)}`);
      throw new Error(`Task polling failed for ${url}: ${response.status} ${body}`);
    }

    const task = (await response.json()) as TaskResponse;
    if (task.status === "completed") {
      console.log(`[orchestrator] pollTask COMPLETED → taskId=${taskId} url=${url} after ${attempt + 1} polls`);
      return task;
    }
    if (task.status === "failed") {
      console.error(`[orchestrator] pollTask agent FAILED → taskId=${taskId} url=${url} error: ${task.error || "(no error message)"}`);
      throw new Error(task.error || `Task ${taskId} failed on ${url}`);
    }

    // Exponential backoff: 2s, 4s, 8s, ... capped at 15s
    const delay = Math.min(minDelayMs * 2 ** attempt, maxDelayMs);
    if (attempt % 10 === 0) {
      console.log(`[orchestrator] pollTask waiting → taskId=${taskId} url=${url} attempt=${attempt + 1}/${maxAttempts} status=${task.status} nextDelay=${delay}ms`);
    }
    await sleep(delay);
  }

  console.error(`[orchestrator] pollTask TIMED OUT → taskId=${taskId} url=${url} after ${maxAttempts} attempts`);
  throw new Error(`Task ${taskId} timed out on ${url} after ${maxAttempts} attempts`);
};

const buildAgentInput = (step: PlanStepId, context: ExecutionContext): Record<string, unknown> => {
  const { request, artifacts, intent, options, executionHints } = context;

  switch (step) {
    case "repository-ingestion-agent":
      // Multi-repo mode: pass the full repos array so the agent can clone and profile all of them.
      // Single-repo mode: wrap in a one-element array for a uniform interface.
      return request.repos && request.repos.length > 0
        ? { repos: request.repos }
        : {
          repos: [{ url: request.repoUrl, branch: request.branch, token: request.token, role: "unknown" }],
        };

    case "static-code-analysis-agent": {
      // Multi-repo: pass all per-repo paths; single-repo: pass the single repoPath.
      const ingestion = artifacts.ingestion as Partial<RepositoryIngestionArtifacts> | undefined;
      const repoPaths = ingestion?.repositories?.map((r) => ({ repoPath: r.repoPath, repoName: r.repoName, role: r.role }))
        ?? [{ repoPath: ingestion?.repoPath, repoName: undefined, role: undefined }];
      return {
        repoPath: ingestion?.repoPath,
        repoPaths,
        repoUrl: request.repoUrl,
        branch: request.branch,
        token: request.token,
        repositoryIngestion: artifacts.ingestion,
      };
    }

    case "runtime-behavior-inference-agent": {
      const ingestion = artifacts.ingestion as Partial<RepositoryIngestionArtifacts> | undefined;
      return {
        repoPath: ingestion?.repoPath,
        repoPaths: ingestion?.repositories?.map((r) => ({ repoPath: r.repoPath, repoName: r.repoName, role: r.role })),
        repoUrl: request.repoUrl,
        branch: request.branch,
        token: request.token,
        staticCodeAnalysis: artifacts.staticAnalysis,
      };
    }

    case "business-semantics-agent":
      return {
        staticCodeAnalysis: artifacts.staticAnalysis,
        runtimeBehaviorInference: artifacts.runtimeInference,
      };

    case "documentation-synthesis-agent":
      return {
        repositoryIngestion: artifacts.ingestion,
        staticCodeAnalysis: artifacts.staticAnalysis,
        runtimeBehaviorInference: artifacts.runtimeInference,
        businessSemantics: artifacts.businessSemantics,
        intentHints: {
          normalizedIntent: intent,
          includeTechnicalAppendix: options.includeTechnicalAppendix === true,
          repositoryType: executionHints.repoProfile?.repositoryType || "unknown",
        },
      };

    case "diagram-generation-agent":
      return {
        staticCodeAnalysis: artifacts.staticAnalysis,
        runtimeBehaviorInference: artifacts.runtimeInference,
        businessSemantics: artifacts.businessSemantics,
      };

    case "verification-critic-agent":
      return {
        repositoryIngestion: artifacts.ingestion,
        staticCodeAnalysis: artifacts.staticAnalysis,
        runtimeBehaviorInference: artifacts.runtimeInference,
        businessSemantics: artifacts.businessSemantics,
        documentationSynthesis: artifacts.documentation,
        diagramGeneration: artifacts.diagrams,
      };

    default:
      return {};
  }
};

const executePlanStep = async (step: PlanStepId, context: ExecutionContext, runId: string): Promise<Record<string, unknown>> => {
  const config = agentConfig[step];
  const runTag = `[${runId.slice(0, 8)}]`;
  console.log(`[orchestrator]${runTag} ▶ executePlanStep START → step=${step} url=${config.url} task=${config.taskName}`);
  const payload = buildAgentInput(step, context);
  console.log(`[orchestrator]${runTag}   payload keys: [${Object.keys(payload).join(", ")}]`);
  const taskId = await submitTask(config.url, config.taskName, payload, runId);
  const taskResult = await pollTask(config.url, taskId);
  const artifacts = (taskResult.artifacts || {}) as Record<string, unknown>;
  console.log(`[orchestrator]${runTag} ✓ executePlanStep DONE → step=${step} artifact keys: [${Object.keys(artifacts).join(", ")}]`);
  return artifacts;
};

const mapStepToArtifactKey = (step: PlanStepId): keyof ArtifactStore => {
  switch (step) {
    case "repository-ingestion-agent":
      return "ingestion";
    case "static-code-analysis-agent":
      return "staticAnalysis";
    case "runtime-behavior-inference-agent":
      return "runtimeInference";
    case "business-semantics-agent":
      return "businessSemantics";
    case "documentation-synthesis-agent":
      return "documentation";
    case "diagram-generation-agent":
      return "diagrams";
    case "verification-critic-agent":
      return "critic";
    default:
      return "ingestion";
  }
};

const normalizeOutputHint = (value: string): string => value.toLowerCase().replace(/[_\s]+/g, "-").trim();

export const normalizeIntent = (userIntent: string, requestedOutputs?: string[]): NormalizedIntent => {
  const allHints = [userIntent || "", ...((requestedOutputs || []).map(normalizeOutputHint))]
    .join(" ")
    .toLowerCase();

  if (/repo\s*profile|tech\s*stack|repository\s*structure|module\s*map/.test(allHints)) {
    return "repo-profile";
  }

  if (/technical\s*summary|engineering\s*summary|technical\s*overview/.test(allHints)) {
    return "technical-summary";
  }

  if (/runtime|workflow|execution\s*flow|sequence\s*flow/.test(allHints)) {
    return "runtime-flows";
  }

  if (/diagram|architecture\s*diagram|sequence\s*diagram|er\s*diagram/.test(allHints)) {
    return "architecture-diagrams";
  }

  if (/business\s*capabilit|business\s*semantics|what\s*does\s*this\s*system\s*do/.test(allHints)) {
    return "business-capabilities";
  }

  if (/functional\s*documentation|functional\s*spec|brd|documentation|functional-doc/.test(allHints)) {
    return "functional-doc";
  }

  return "full-analysis";
};

// Generated by GitHub Copilot
/**
 * Classifies user intent using the LLM, then validates the result against
 * the known NormalizedIntent values. Falls back to regex-based normalizeIntent
 * on any error or unrecognised output so the pipeline never stalls.
 *
 * @param userIntent - Free-text intent from the API request body
 * @param requestedOutputs - Optional list of output-type hints from the request
 * @returns Resolved NormalizedIntent value
 */
export const normalizeIntentWithLLM = async (
  userIntent: string,
  requestedOutputs?: string[]
): Promise<NormalizedIntent> => {
  const validIntents: NormalizedIntent[] = [
    "full-analysis",
    "functional-doc",
    "business-capabilities",
    "architecture-diagrams",
    "runtime-flows",
    "technical-summary",
    "repo-profile",
  ];

  const outputHints = (requestedOutputs ?? []).join(", ");

  const systemPrompt = `You are an intent classifier for a code reverse-engineering pipeline.
Given a user query, you must select EXACTLY ONE intent from this list:
- full-analysis         (comprehensive analysis: code, docs, diagrams, business logic, quality review)
- functional-doc        (generate functional/BRD documentation from the codebase)
- business-capabilities (extract business capabilities, domain entities, actor-goal mapping)
- architecture-diagrams (produce architecture, ER, and sequence diagrams)
- runtime-flows         (trace runtime execution paths, workflows, middleware)
- technical-summary     (high-level engineering overview of the codebase)
- repo-profile          (quick repository profile: tech stack, module map, file structure)

Rules:
1. Return ONLY a JSON object: { "intent": "<chosen-intent>", "reason": "<one sentence>" }
2. No markdown fences, no extra text.
3. When in doubt, prefer "full-analysis".`;

  const userPrompt = `User query: "${userIntent}"${outputHints ? `\nRequested outputs: ${outputHints}` : ""}

Which intent best matches this request?`;

  try {
    // 150 tokens is sufficient for tiny JSON { intent, reason }; temperature 0.2 keeps classification deterministic
    const raw = await invokeA2AModel(systemPrompt, userPrompt, 150, 0.2);
    const parsed = parseJsonFromLLM<{ intent: string; reason: string }>(raw);
    const chosen = (parsed?.intent ?? "").trim() as NormalizedIntent;

    if (validIntents.includes(chosen)) {
      console.log(`[orchestrator] LLM intent: "${chosen}" — ${parsed?.reason ?? ""}`);
      return chosen;
    }

    console.warn(`[orchestrator] LLM returned unrecognised intent "${chosen}", falling back to regex`);
  } catch (err) {
    console.warn(`[orchestrator] LLM intent classification failed (${(err as Error).message}), falling back to regex`);
  }

  // Regex fallback — always deterministic
  const fallbackIntent = normalizeIntent(userIntent, requestedOutputs);
  console.log(`[orchestrator] Regex fallback intent: "${fallbackIntent}"`);
  return fallbackIntent;
};

export const buildExecutionPlan = (intent: NormalizedIntent, options?: RunOptions): string[] => {
  const opts = (options || {}) as RunOptions;

  const baseByIntent: Record<NormalizedIntent, PlanStepId[]> = {
    "full-analysis": [
      "repository-ingestion-agent",
      "static-code-analysis-agent",
      "runtime-behavior-inference-agent",
      "business-semantics-agent",
      "documentation-synthesis-agent",
      "diagram-generation-agent",
      "verification-critic-agent",
    ],
    "functional-doc": [
      "repository-ingestion-agent",
      "static-code-analysis-agent",
      "runtime-behavior-inference-agent",
      "business-semantics-agent",
      "documentation-synthesis-agent",
      "diagram-generation-agent",
      "verification-critic-agent",
    ],
    "business-capabilities": [
      "repository-ingestion-agent",
      "static-code-analysis-agent",
      "runtime-behavior-inference-agent",
      "business-semantics-agent",
      "diagram-generation-agent",
      "verification-critic-agent",
    ],
    "architecture-diagrams": [
      "repository-ingestion-agent",
      "static-code-analysis-agent",
      "runtime-behavior-inference-agent",
      "diagram-generation-agent",
      "verification-critic-agent",
    ],
    "runtime-flows": [
      "repository-ingestion-agent",
      "static-code-analysis-agent",
      "runtime-behavior-inference-agent",
      "verification-critic-agent",
    ],
    "technical-summary": [
      "repository-ingestion-agent",
      "static-code-analysis-agent",
      "verification-critic-agent",
    ],
    "repo-profile": ["repository-ingestion-agent"],
  };

  const plan = [...baseByIntent[intent]];

  if (opts.includeDiagrams === false) {
    const idx = plan.indexOf("diagram-generation-agent");
    if (idx >= 0) plan.splice(idx, 1);
  }

  if (opts.includeCriticReview === false) {
    const idx = plan.indexOf("verification-critic-agent");
    if (idx >= 0) plan.splice(idx, 1);
  } else if (opts.includeCriticReview === true && !plan.includes("verification-critic-agent") && intent !== "repo-profile") {
    plan.push("verification-critic-agent");
  }

  if (opts.includeTechnicalAppendix === true && !plan.includes("static-code-analysis-agent")) {
    const insertAfter = plan.indexOf("repository-ingestion-agent");
    if (insertAfter >= 0) plan.splice(insertAfter + 1, 0, "static-code-analysis-agent");
  }

  return Array.from(new Set(plan));
};

// Generated by GitHub Copilot
/**
 * Infer repo profile from ingestion artifacts for plan adaptation.
 * Expanded to detect Python/Java/Go/.NET/Ruby/PHP frameworks.
 */
const inferRepoProfile = (ingestionArtifacts: Partial<RepositoryIngestionArtifacts> | null | undefined): RepoProfile => {
  const frameworks = (ingestionArtifacts?.techStackProfile?.frameworks ?? []).map((f) => String(f).toLowerCase());
  const files = (ingestionArtifacts?.moduleMap ?? []).map((m) => String(m.path || "").toLowerCase());

  const hasFrontendSignals =
    frameworks.some((f) => /react|angular|vue|svelte|next|nuxt|gatsby|remix/.test(f)) ||
    files.some((p) => /component|pages|views|frontend|ui|\.tsx|\.jsx|\.vue|\.svelte/.test(p));

  const hasBackendSignals =
    frameworks.some((f) => /express|nestjs|fastify|koa|spring|django|flask|fastapi|gin|echo|chi|asp\.?net|rails|laravel|phoenix/.test(f)) ||
    files.some((p) => /api|controller|routes|server|backend|views\.py|handler|endpoint/.test(p));

  const hasApiRoutes = files.some((p) => /routes|controller|api|urls\.py|endpoints/.test(p));

  let repositoryType: RepoProfile["repositoryType"] = "unknown";
  if (hasFrontendSignals && !hasBackendSignals) repositoryType = "frontend-heavy";
  else if (!hasFrontendSignals && hasBackendSignals) repositoryType = "backend-heavy";
  else if (hasFrontendSignals && hasBackendSignals) repositoryType = "mixed";
  else if (frameworks.length === 0 && files.some((p) => /lib|packages|sdk/.test(p))) repositoryType = "library-style";

  return {
    repositoryType,
    hasApiRoutes,
    hasFrontendSignals,
  };
};

export const adaptPlanWithRepoProfile = (plan: string[], ingestionArtifacts: Partial<RepositoryIngestionArtifacts> | null | undefined, intent: NormalizedIntent): string[] => {
  const profile = inferRepoProfile(ingestionArtifacts);
  const adapted = [...plan] as PlanStepId[];

  if (intent === "functional-doc" && profile.repositoryType === "library-style") {
    const idx = adapted.indexOf("business-semantics-agent");
    if (idx >= 0) {
      adapted.splice(idx, 1);
    }
  }

  if (intent === "repo-profile") {
    return ["repository-ingestion-agent"];
  }

  return Array.from(new Set(adapted));
};

export const selectFinalResponse = (intent: NormalizedIntent, artifacts: ArtifactStore, options?: RunOptions): Record<string, unknown> => {
  const opts = options ?? {};

  const withAppendix = (base: Record<string, unknown>): Record<string, unknown> => {
    if (!opts.includeTechnicalAppendix) return base;
    return {
      ...base,
      technicalAppendix: {
        staticAnalysis: artifacts.staticAnalysis || null,
        runtimeInference: artifacts.runtimeInference || null,
      },
    };
  };

  switch (intent) {
    case "functional-doc":
      return withAppendix({
        documentation: artifacts.documentation || null,
      });

    case "business-capabilities":
      return withAppendix({
        businessSemantics: artifacts.businessSemantics || null,
      });

    case "architecture-diagrams":
      return withAppendix({
        diagrams: artifacts.diagrams || null,
      });

    case "runtime-flows":
      return withAppendix({
        runtimeInference: artifacts.runtimeInference || null,
      });

    case "technical-summary":
      return {
        repositoryProfile: artifacts.ingestion || null,
        staticAnalysis: artifacts.staticAnalysis || null,
      };

    case "repo-profile":
      return {
        repositoryProfile: artifacts.ingestion || null,
      };

    case "full-analysis":
    default:
      return {
        ingestion: artifacts.ingestion || null,
        staticAnalysis: artifacts.staticAnalysis || null,
        runtimeInference: artifacts.runtimeInference || null,
        businessSemantics: artifacts.businessSemantics || null,
        documentation: artifacts.documentation || null,
        diagrams: artifacts.diagrams || null,
        critic: artifacts.critic || null,
      };
  }
};

const toPublicResponse = (record: RunRecord): Record<string, unknown> => {
  const includeArtifacts = record.intent === "full-analysis";

  return {
    status: record.status,
    intent: record.intent,
    executionPlan: record.executionPlan,
    ...(record.source !== undefined ? { source: record.source } : {}),
    result: record.result,
    ...(includeArtifacts ? { artifacts: record.artifacts } : {}),
    ...(record.critic ? { critic: record.critic } : {}),
    ...(record.pushedToRepo !== undefined ? { pushedToRepo: record.pushedToRepo } : {}),
    errors: record.errors,
  };
};

const toRunDetailsResponse = (record: RunRecord): Record<string, unknown> => ({
  runId: record.runId,
  status: record.status,
  mode: record.mode,
  intent: record.intent,
  repoUrl: record.repoUrl,
  ...(record.source !== undefined ? { source: record.source } : {}),
  startedAt: record.startedAt,
  completedAt: record.completedAt,
  executionPlan: record.executionPlan,
  steps: record.steps,
  outputDir: record.outputDir,
  markdownFiles: record.markdownFiles.map((file) => ({
    fileName: file.fileName,
    step: file.step,
    downloadUrl: `/runs/${record.runId}/download/${encodeURIComponent(file.fileName)}`,
  })),
  ...(record.pushedToRepo !== undefined ? { pushedToRepo: record.pushedToRepo } : {}),
  ...toPublicResponse(record),
  meta: { service: "orchestrator", version: "2.0.0" },
});

const waitForRunTerminalState = async (runId: string, timeoutMs: number): Promise<RunRecord | null> => {
  const started = Date.now();

  while (Date.now() - started < timeoutMs) {
    const record = runStore.get(runId);
    if (!record) return null;
    if (record.status !== "running") return record;
    await sleep(WAIT_POLL_INTERVAL_MS);
  }

  return runStore.get(runId) ?? null;
};

const runPipeline = async (runId: string, request: OrchestratorRunRequest): Promise<void> => {
  const record = runStore.get(runId);
  if (!record) return;

  const intent = record.intent;
  const options = request.options || {};

  const context: ExecutionContext = {
    request,
    intent,
    options,
    artifacts: {},
    errors: [],
    executionHints: {},
  };

  const markStep = (stepId: string, patch: Partial<RunStep>): void => {
    const step = record.steps.find((s) => s.step === stepId);
    if (!step) return;
    Object.assign(step, patch);
  };

  // runPipeline handles the reverse pipeline exclusively — the plan is always valid PlanStepIds.
  let activePlan = [...record.executionPlan] as PlanStepId[];
  let ingestionCompleted = false;
  let failedStep: PlanStepId | null = null;

  for (const stepId of activePlan) {
    const runTag = `[${runId.slice(0, 8)}]`;
    console.log(`[orchestrator]${runTag} ━━━ PIPELINE STEP: ${stepId} ━━━ (plan: [${activePlan.join(" → ")}])`);
    markStep(stepId, { status: "running", startedAt: new Date().toISOString() });
    broadcastToRun(runId, "step:start", { step: stepId, status: "running" });

    try {
      const stepStartTime = Date.now();
      const output = await executePlanStep(stepId, context, runId);
      const stepDurationMs = Date.now() - stepStartTime;
      const key = mapStepToArtifactKey(stepId);
      context.artifacts[key] = output;

      console.log(`[orchestrator]${runTag} ✓ STEP COMPLETED: ${stepId} → artifact="${key}" duration=${stepDurationMs}ms`);
      markStep(stepId, { status: "completed", completedAt: new Date().toISOString() });
      broadcastToRun(runId, "step:done", { step: stepId, status: "completed" });

      if (stepId === "repository-ingestion-agent") {
        ingestionCompleted = true;
        const ingestion = context.artifacts.ingestion as Partial<RepositoryIngestionArtifacts> | undefined;
        context.executionHints.repoProfile = inferRepoProfile(ingestion);
        console.log(`[orchestrator]${runTag} Repo profile: type=${context.executionHints.repoProfile.repositoryType} hasApi=${context.executionHints.repoProfile.hasApiRoutes} hasFrontend=${context.executionHints.repoProfile.hasFrontendSignals}`);

        const remaining = activePlan.filter((s) => s !== "repository-ingestion-agent");
        const adaptedRemaining = adaptPlanWithRepoProfile(remaining, ingestion, intent) as PlanStepId[];
        const adaptedFull = ["repository-ingestion-agent", ...adaptedRemaining] as PlanStepId[];

        if (JSON.stringify(activePlan) !== JSON.stringify(adaptedFull)) {
          console.log(`[orchestrator]${runTag} Plan ADAPTED after ingestion:`);
          console.log(`[orchestrator]${runTag}   before: [${activePlan.join(" → ")}]`);
          console.log(`[orchestrator]${runTag}   after:  [${adaptedFull.join(" → ")}]`);
        }

        for (const oldStep of activePlan) {
          if (!adaptedFull.includes(oldStep)) {
            markStep(oldStep, {
              status: "skipped",
              completedAt: new Date().toISOString(),
              error: "Skipped by repo-profile-aware plan adaptation",
            });
            console.log(`[orchestrator]${runTag} Step SKIPPED by plan adaptation: ${oldStep}`);
          }
        }

        activePlan = adaptedFull;
        record.executionPlan = adaptedFull;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Step failed";
      failedStep = stepId;

      console.error(`[orchestrator]${runTag} ✗ STEP FAILED: ${stepId} → ${message}`);

      markStep(stepId, {
        status: "failed",
        completedAt: new Date().toISOString(),
        error: message,
      });

      const runError: RunError = {
        step: stepId,
        agent: stepId,
        message,
        at: new Date().toISOString(),
      };
      context.errors.push(runError);
      record.errors.push(runError);

      broadcastToRun(runId, "step:error", {
        step: stepId,
        status: "failed",
        error: message,
      });

      break;
    }
  }

  const criticPlanned = activePlan.includes("verification-critic-agent");
  const criticDone = !!context.artifacts.critic;
  const canTryCriticAfterFailure = criticPlanned && !criticDone && request.options?.includeCriticReview !== false;

  if (failedStep && canTryCriticAfterFailure) {
    try {
      markStep("verification-critic-agent", {
        status: "running",
        startedAt: new Date().toISOString(),
      });

      const criticOutput = await executePlanStep("verification-critic-agent", context, runId);
      context.artifacts.critic = criticOutput;

      markStep("verification-critic-agent", {
        status: "completed",
        completedAt: new Date().toISOString(),
      });
    } catch (criticErr) {
      const criticMessage = criticErr instanceof Error ? criticErr.message : "Critic step failed";
      markStep("verification-critic-agent", {
        status: "failed",
        completedAt: new Date().toISOString(),
        error: criticMessage,
      });
      const runError: RunError = {
        step: "verification-critic-agent",
        agent: "verification-critic-agent",
        message: criticMessage,
        at: new Date().toISOString(),
      };
      context.errors.push(runError);
      record.errors.push(runError);
    }
  }

  const result = selectFinalResponse(intent, context.artifacts, options);

  record.result = result;
  record.artifacts = context.artifacts;
  record.critic = context.artifacts.critic;
  record.completedAt = new Date().toISOString();
  record.errors = context.errors;

  if (!failedStep) {
    record.status = "completed";
  } else if (Object.keys(context.artifacts).length > 0 || ingestionCompleted) {
    record.status = "partial";
  } else {
    record.status = "failed";
  }

  // Pipeline summary log
  const completedSteps = record.steps.filter((s) => s.status === "completed").map((s) => s.step);
  const failedSteps = record.steps.filter((s) => s.status === "failed").map((s) => s.step);
  const skippedSteps = record.steps.filter((s) => s.status === "skipped").map((s) => s.step);
  console.log(`[orchestrator][${runId.slice(0, 8)}] ━━━ PIPELINE ${record.status.toUpperCase()} ━━━`);
  console.log(`[orchestrator][${runId.slice(0, 8)}]   completed: [${completedSteps.join(", ")}]`);
  if (failedSteps.length > 0) console.log(`[orchestrator][${runId.slice(0, 8)}]   failed:    [${failedSteps.join(", ")}]`);
  if (skippedSteps.length > 0) console.log(`[orchestrator][${runId.slice(0, 8)}]   skipped:   [${skippedSteps.join(", ")}]`);
  console.log(`[orchestrator][${runId.slice(0, 8)}]   artifacts: [${Object.keys(context.artifacts).join(", ")}]`);
  if (context.errors.length > 0) console.log(`[orchestrator][${runId.slice(0, 8)}]   errors:    ${context.errors.map((e) => `${e.step}: ${e.message}`).join(" | ")}`);

  record.outputDir = path.join(runsOutputRoot, runId);
  record.markdownFiles = persistRunMarkdownArtifacts(
    runId,
    request,
    intent,
    record.result,
    record.artifacts,
    record.errors
  );

  // ── Push docs to source repo ─────────────────────────────────────────────
  if (record.outputDir) {
    const hasMultiRepoReq = Array.isArray(request.repos) && request.repos.length > 0;
    const pushRepoUrl = hasMultiRepoReq ? request.repos![0].url : (request.repoUrl ?? "");
    const rawToken = hasMultiRepoReq ? (request.repos![0].token ?? request.token) : request.token;
    const pushToken = normalizeToken(rawToken);
    const pushBranch = request.outputDocsBranch ?? request.branch;
    console.log(`[orchestrator][${runId.slice(0, 8)}] push-docs — repo: ${pushRepoUrl}, branch: ${pushBranch ?? "HEAD"}, rawToken: ${rawToken ? `"${rawToken.slice(0, 12)}..."` : "none"}, normalizedToken: ${pushToken ? "present" : "absent (public/no-auth)"}`);
    record.pushedToRepo = await pushOutputDocsToRepo(
      pushRepoUrl,
      pushBranch,
      pushToken,
      record.outputDir,
      runId
    );
    // Write push status to output dir so result is visible without polling the API
    const pushStatusLines = [
      `# Push Status`,
      ``,
      `- **Success:** ${record.pushedToRepo.success ? "Yes" : "No"}`,
      `- **Message:** ${record.pushedToRepo.message}`,
      ...(record.pushedToRepo.branch ? [`- **Branch:** ${record.pushedToRepo.branch}`] : []),
      ...(record.pushedToRepo.commitSha ? [`- **Commit SHA:** ${record.pushedToRepo.commitSha}`] : []),
      `- **Generated at:** ${new Date().toISOString()}`,
    ];
    fs.writeFileSync(path.join(record.outputDir, "push-status.md"), pushStatusLines.join("\n"), "utf8");
    console.log(`[orchestrator][${runId.slice(0, 8)}] push-docs result — success: ${record.pushedToRepo.success}, message: ${record.pushedToRepo.message}${record.pushedToRepo.commitSha ? `, sha: ${record.pushedToRepo.commitSha}` : ""}`);

    // Clean up local run output after successful push to repo
    if (record.pushedToRepo.success) {
      try {
        fs.rmSync(record.outputDir, { recursive: true, force: true });
        console.log(`[orchestrator][${runId.slice(0, 8)}] Cleaned up local output dir after successful push`);
      } catch (cleanupErr) {
        console.warn(`[orchestrator][${runId.slice(0, 8)}] Failed to clean up output dir: ${cleanupErr}`);
      }
    }
  }

  const payload = {
    runId,
    ...toPublicResponse(record),
    completedAt: record.completedAt,
  };

  broadcastToRun(runId, `run:${record.status}`, payload);
  closeRunClients(runId);
};

app.get("/health", (_req: Request, res: Response) => {
  res.json({ status: "ok", service: "orchestrator", timestamp: new Date().toISOString() });
});

// ── Forward pipeline helpers ──────────────────────────────────────────────────

const buildForwardAgentInput = (
  step: ForwardPlanStepId,
  request: OrchestratorRunRequest,
  forwardArtifacts: ForwardArtifactStore
): Record<string, unknown> => {
  const bundle = request.reverseEngineeringBundle ?? {};
  const targetStack = request.targetStack ?? "react + node";
  const targetStyle = request.targetStyle ?? "starter-enterprise";

  switch (step) {
    case "canonical-rebuild-spec-agent":
      return {
        staticAnalysis: bundle["staticAnalysis"],
        runtimeInference: bundle["runtimeInference"],
        businessSemantics: bundle["businessSemantics"],
        documentation: bundle["documentation"],
        targetStack,
      };

    case "architecture-planner-agent":
      return {
        canonicalSpec: canonicalModelToLegacySpec(
          forwardArtifacts.spec as CanonicalRebuildModel | undefined,
          bundle["businessSemantics"] as Record<string, unknown> | undefined
        ),
        targetStack,
        targetStyle,
      };

    case "domain-model-generator-agent":
      return {
        canonicalSpec: canonicalModelToLegacySpec(
          forwardArtifacts.spec as CanonicalRebuildModel | undefined,
          bundle["businessSemantics"] as Record<string, unknown> | undefined
        ),
        architecturePlan: forwardArtifacts.architecture,
      };

    case "api-contract-generator-agent":
      return {
        canonicalSpec: canonicalModelToLegacySpec(
          forwardArtifacts.spec as CanonicalRebuildModel | undefined,
          bundle["businessSemantics"] as Record<string, unknown> | undefined
        ),
        architecturePlan: forwardArtifacts.architecture,
        domainModel: forwardArtifacts.domainModel,
      };

    case "ui-structure-generator-agent":
      return {
        canonicalSpec: canonicalModelToLegacySpec(
          forwardArtifacts.spec as CanonicalRebuildModel | undefined,
          bundle["businessSemantics"] as Record<string, unknown> | undefined
        ),
        architecturePlan: forwardArtifacts.architecture,
      };

    case "code-generation-agent": {
      const spec = canonicalModelToLegacySpec(
        forwardArtifacts.spec as CanonicalRebuildModel | undefined,
        bundle["businessSemantics"] as Record<string, unknown> | undefined
      );
      return {
        canonicalSpec: spec,
        architecturePlan: forwardArtifacts.architecture,
        domainModel: forwardArtifacts.domainModel,
        apiContract: forwardArtifacts.apiContract,
        uiStructure: forwardArtifacts.uiStructure,
        targetStack,
        targetStyle,
        systemPurpose: spec?.["systemPurpose"] ?? "Generated system",
      };
    }

    case "forward-critic-agent":
      return {
        canonicalSpec: canonicalModelToLegacySpec(
          forwardArtifacts.spec as CanonicalRebuildModel | undefined,
          bundle["businessSemantics"] as Record<string, unknown> | undefined
        ),
        apiContract: forwardArtifacts.apiContract,
        uiStructure: forwardArtifacts.uiStructure,
        generatedCodebase: forwardArtifacts.generatedCodebase,
      };

    default:
      return {};
  }
};

const mapForwardStepToArtifactKey = (step: ForwardPlanStepId): keyof ForwardArtifactStore => {
  switch (step) {
    case "canonical-rebuild-spec-agent": return "spec";
    case "architecture-planner-agent": return "architecture";
    case "domain-model-generator-agent": return "domainModel";
    case "api-contract-generator-agent": return "apiContract";
    case "ui-structure-generator-agent": return "uiStructure";
    case "code-generation-agent": return "generatedCodebase";
    case "forward-critic-agent": return "forwardCritic";
    default: return "spec";
  }
};

const persistForwardRunArtifacts = (
  runId: string,
  request: OrchestratorRunRequest,
  forwardArtifacts: ForwardArtifactStore
): RunRecord["markdownFiles"] => {
  const runDir = path.join(runsOutputRoot, runId);
  fs.mkdirSync(runDir, { recursive: true });

  const savedFiles: RunRecord["markdownFiles"] = [];

  const saveFile = (relPath: string, content: string, step?: string): void => {
    const filePath = path.join(runDir, relPath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
    savedFiles.push({ fileName: relPath, filePath, step });
  };

  const targetStack = request.targetStack ?? "react + node";
  const spec = forwardArtifacts.spec as Record<string, unknown> | undefined;
  const arch = forwardArtifacts.architecture as Record<string, unknown> | undefined;
  const domain = forwardArtifacts.domainModel as Record<string, unknown> | undefined;
  const api = forwardArtifacts.apiContract as Record<string, unknown> | undefined;
  const ui = forwardArtifacts.uiStructure as Record<string, unknown> | undefined;
  const code = forwardArtifacts.generatedCodebase as Record<string, unknown> | undefined;
  const critic = forwardArtifacts.forwardCritic as Record<string, unknown> | undefined;

  // ── 00-run-summary.md ─────────────────────────────────────────────────────
  saveFile(
    "00-run-summary.md",
    [
      "# Forward Engineering Run Summary",
      "",
      `**Run ID:** ${runId}`,
      `**Mode:** forward`,
      `**Target Stack:** ${targetStack}`,
      `**Target Style:** ${request.targetStyle ?? "starter-enterprise"}`,
      `**Started At:** ${new Date().toISOString()}`,
      "",
      "## Folder Structure",
      "```",
      `${runId}/`,
      "├── 00-run-summary.md",
      "├── 01-canonical-spec.md",
      "├── 02-architecture-plan.md",
      "├── 03-domain-model.md",
      "├── 04-api-contract.md",
      "├── 05-ui-structure.md",
      "├── 06-generated-code.md   ← summary of generated files",
      "├── 07-forward-critic.md",
      "└── generated-code/        ← actual generated files",
      "```",
      "",
      "## Suggested Reading Order",
      "1. `01-canonical-spec.md` — what the system does (start here)",
      "2. `02-architecture-plan.md` — how to structure the new codebase",
      "3. `03-domain-model.md` — entities, DTOs, validations",
      "4. `04-api-contract.md` — all REST endpoints",
      "5. `05-ui-structure.md` — pages, routes, components",
      "6. `06-generated-code.md` — generated starter files index",
      "7. `07-forward-critic.md` — quality review and gaps to address",
    ].join("\n"),
    "summary"
  );

  // ── 01-canonical-spec.md ──────────────────────────────────────────────────
  if (spec) {
    saveFile("01-canonical-spec.md", toMarkdownFromObject("Canonical Rebuild Specification", spec), "spec");
  }

  // ── 02-architecture-plan.md ───────────────────────────────────────────────
  if (arch) {
    saveFile("02-architecture-plan.md", toMarkdownFromObject("Architecture Plan", arch), "architecture");
  }

  // ── 03-domain-model.md ────────────────────────────────────────────────────
  if (domain) {
    saveFile("03-domain-model.md", toMarkdownFromObject("Domain Model", domain), "domainModel");
  }

  // ── 04-api-contract.md ────────────────────────────────────────────────────
  if (api) {
    saveFile("04-api-contract.md", toMarkdownFromObject("API Contract", api), "apiContract");
  }

  // ── 05-ui-structure.md ────────────────────────────────────────────────────
  if (ui) {
    saveFile("05-ui-structure.md", toMarkdownFromObject("UI Structure", ui), "uiStructure");
  }

  // ── 06-generated-code.md + actual generated files ─────────────────────────
  if (code) {
    const files = Array.isArray(code["files"]) ? (code["files"] as Array<{ path: string; content: string; category: string }>) : [];

    // Write each generated file to generated-code/ subfolder
    for (const file of files) {
      if (!file.path || !file.content) continue;
      // Sanitise path
      const safePath = file.path.replace(/\.\.\//g, "").replace(/^\/+/, "");
      saveFile(`generated-code/${safePath}`, file.content, "generatedCodebase");
    }

    // Write a summary index
    const indexLines = [
      "# Generated Code Summary",
      "",
      `**Target Stack:** ${targetStack}`,
      `**Files Generated:** ${files.length}`,
      "",
      "## File Listing",
      "",
      "| File | Category |",
      "|------|----------|",
      ...files.map((f) => `| \`generated-code/${f.path}\` | ${f.category} |`),
      "",
      "## Setup Instructions",
      "",
      ...(Array.isArray(code["setupInstructions"])
        ? (code["setupInstructions"] as string[]).map((i, idx) => `${idx + 1}. ${i}`)
        : ["See README.md in generated-code/ folder."]),
    ];
    saveFile("06-generated-code.md", indexLines.join("\n"), "generatedCodebase");
  }

  // ── 07-forward-critic.md ──────────────────────────────────────────────────
  if (critic) {
    saveFile("07-forward-critic.md", toMarkdownFromObject("Forward Engineering Quality Review", critic), "forwardCritic");
  }

  // ── manifest.json ─────────────────────────────────────────────────────────
  const manifest = {
    runId,
    generatedAt: new Date().toISOString(),
    mode: "forward",
    targetStack,
    readingOrder: savedFiles
      .filter((f) => f.fileName.endsWith(".md"))
      .map((f) => f.fileName),
    files: savedFiles.map((f) => ({ path: f.fileName, step: f.step ?? null })),
  };
  saveFile("manifest.json", JSON.stringify(manifest, null, 2), "manifest");

  return savedFiles;
};

const runForwardPipeline = async (runId: string, request: OrchestratorRunRequest): Promise<void> => {
  const record = runStore.get(runId);
  if (!record) return;

  const forwardArtifacts: ForwardArtifactStore = {};
  record.forwardArtifacts = forwardArtifacts;

  const markStep = (stepId: string, patch: Partial<RunStep>): void => {
    const step = record.steps.find((s) => s.step === stepId);
    if (!step) return;
    Object.assign(step, patch);
  };

  const forwardPlan = record.executionPlan as ForwardPlanStepId[];
  let failedStep: string | null = null;

  for (const stepId of forwardPlan) {
    markStep(stepId, { status: "running", startedAt: new Date().toISOString() });
    broadcastToRun(runId, "step:start", { step: stepId, status: "running" });

    try {
      const config = forwardAgentConfig[stepId];
      const payload = buildForwardAgentInput(stepId, request, forwardArtifacts);
      const taskId = await submitTask(config.url, config.taskName, payload, runId);
      const taskResult = await pollTask(config.url, taskId);
      const output = (taskResult.artifacts || {}) as Record<string, unknown>;
      const key = mapForwardStepToArtifactKey(stepId);
      forwardArtifacts[key] = output;

      markStep(stepId, { status: "completed", completedAt: new Date().toISOString() });
      broadcastToRun(runId, "step:done", { step: stepId, status: "completed" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Step failed";
      failedStep = stepId;

      markStep(stepId, { status: "failed", completedAt: new Date().toISOString(), error: message });
      broadcastToRun(runId, "step:error", { step: stepId, status: "failed", error: message });

      record.errors.push({
        step: stepId,
        agent: stepId,
        message,
        at: new Date().toISOString(),
      });

      // For non-critical steps, continue; for canonical rebuild spec (step 1), fail fast
      if (stepId === "canonical-rebuild-spec-agent") break;
    }
  }

  // Final result
  record.result = {
    mode: "forward",
    targetStack: request.targetStack ?? "react + node",
    executionPlan: forwardPlan,
    result: {
      canonicalRebuildSpec: forwardArtifacts.spec ?? null,
      architecturePlan: forwardArtifacts.architecture ?? null,
      domainModel: forwardArtifacts.domainModel ?? null,
      apiContract: forwardArtifacts.apiContract ?? null,
      uiStructure: forwardArtifacts.uiStructure ?? null,
      generatedCodebase: forwardArtifacts.generatedCodebase
        ? {
          targetStack: (forwardArtifacts.generatedCodebase as Record<string, unknown>)["targetStack"],
          fileCount: Array.isArray((forwardArtifacts.generatedCodebase as Record<string, unknown>)["files"])
            ? ((forwardArtifacts.generatedCodebase as Record<string, unknown>)["files"] as unknown[]).length
            : 0,
          setupInstructions: (forwardArtifacts.generatedCodebase as Record<string, unknown>)["setupInstructions"],
        }
        : null,
      critic: forwardArtifacts.forwardCritic ?? null,
    },
  };

  record.forwardArtifacts = forwardArtifacts;
  record.completedAt = new Date().toISOString();

  const criticData = forwardArtifacts.forwardCritic as Record<string, unknown> | undefined;
  const criticScoreRaw = criticData?.["confidenceScore"];
  const criticScore = typeof criticScoreRaw === "number" ? criticScoreRaw : Number(criticScoreRaw ?? NaN);
  const failUiGate = criticData?.["failUiGate"] === true;
  const uiQualityFailed = (!Number.isNaN(criticScore) && criticScore < FORWARD_UI_QUALITY_MIN_SCORE) || failUiGate;
  if (uiQualityFailed) {
    const scoreTxt = Number.isNaN(criticScore) ? "n/a" : String(criticScore);
    const message = `Forward UI quality gate failed (score=${scoreTxt}, min=${FORWARD_UI_QUALITY_MIN_SCORE}, failUiGate=${String(failUiGate)})`;
    record.errors.push({
      step: "forward-critic-agent",
      agent: "forward-critic-agent",
      message,
      at: new Date().toISOString(),
    });
    record.status = "failed";
  } else if (!failedStep) {
    record.status = "completed";
  } else if (Object.keys(forwardArtifacts).length > 0) {
    record.status = "partial";
  } else {
    record.status = "failed";
  }

  record.outputDir = path.join(runsOutputRoot, runId);
  record.markdownFiles = persistForwardRunArtifacts(runId, request, forwardArtifacts);

  // ── Push docs to source repo ─────────────────────────────────────────────
  if (record.outputDir) {
    const pushRepoUrl = request.repoUrl ?? "";
    const pushBranch = request.outputDocsBranch ?? request.branch;
    const rawToken = request.token;
    const pushToken = normalizeToken(rawToken);
    console.log(`[orchestrator][${runId.slice(0, 8)}] push-docs (forward) — repo: ${pushRepoUrl}, branch: ${pushBranch ?? "HEAD"}, rawToken: ${rawToken ? `"${rawToken.slice(0, 12)}..."` : "none"}, normalizedToken: ${pushToken ? "present" : "absent (public/no-auth)"}`);
    record.pushedToRepo = await pushOutputDocsToRepo(
      pushRepoUrl,
      pushBranch,
      pushToken,
      record.outputDir,
      runId
    );
    // Write push status to output dir so result is visible without polling the API
    const pushStatusLines = [
      `# Push Status`,
      ``,
      `- **Success:** ${record.pushedToRepo.success ? "Yes" : "No"}`,
      `- **Message:** ${record.pushedToRepo.message}`,
      ...(record.pushedToRepo.branch ? [`- **Branch:** ${record.pushedToRepo.branch}`] : []),
      ...(record.pushedToRepo.commitSha ? [`- **Commit SHA:** ${record.pushedToRepo.commitSha}`] : []),
      `- **Generated at:** ${new Date().toISOString()}`,
    ];
    fs.writeFileSync(path.join(record.outputDir, "push-status.md"), pushStatusLines.join("\n"), "utf8");
    console.log(`[orchestrator][${runId.slice(0, 8)}] push-docs (forward) result — success: ${record.pushedToRepo.success}, message: ${record.pushedToRepo.message}${record.pushedToRepo.commitSha ? `, sha: ${record.pushedToRepo.commitSha}` : ""}`);
  }

  const payload = {
    runId,
    ...toPublicResponse(record),
    completedAt: record.completedAt,
  };

  broadcastToRun(runId, `run:${record.status}`, payload);
  closeRunClients(runId);
};

// ─────────────────────────────────────────────────────────────────────────────

app.post("/run", async (req: Request, res: Response) => {
  const input = req.body as OrchestratorRunRequest;
  const runMode = input?.mode === "forward" ? "forward" : "reverse";
  const waitForCompletion = input?.waitForCompletion === true;
  const requestedTimeout = Number(input?.waitTimeoutMs);
  const normalizedWaitTimeoutMs =
    Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.min(Math.floor(requestedTimeout), MAX_WAIT_TIMEOUT_MS)
      : DEFAULT_WAIT_TIMEOUT_MS;

  // ── Forward engineering mode ─────────────────────────────────────────────
  if (runMode === "forward") {
    if (!input?.reverseEngineeringBundle || typeof input.reverseEngineeringBundle !== "object") {
      res.status(400).json({ error: "reverseEngineeringBundle is required for forward mode" });
      return;
    }
    if (!input.targetStack || typeof input.targetStack !== "string") {
      res.status(400).json({ error: "targetStack is required for forward mode (e.g. 'react + node')" });
      return;
    }

    const forwardPlan: ForwardPlanStepId[] = [
      "canonical-rebuild-spec-agent",
      "architecture-planner-agent",
      "domain-model-generator-agent",
      "api-contract-generator-agent",
      "ui-structure-generator-agent",
      "code-generation-agent",
      "forward-critic-agent",
    ];

    const runId = crypto.randomUUID();
    const now = new Date().toISOString();

    const record: RunRecord = {
      runId,
      status: "running",
      mode: "forward",
      intent: "full-analysis",
      repoUrl: `forward:${input.targetStack}`,
      source: buildSource(input),
      startedAt: now,
      executionPlan: forwardPlan,
      steps: forwardPlan.map((step) => ({ step, status: "pending" as StepStatus })),
      result: null,
      artifacts: {},
      forwardArtifacts: {},
      errors: [],
      markdownFiles: [],
    };

    runStore.set(runId, record);

    runForwardPipeline(runId, input).catch((err) => {
      const existing = runStore.get(runId);
      if (!existing) return;
      existing.status = Object.keys(existing.forwardArtifacts ?? {}).length > 0 ? "partial" : "failed";
      existing.completedAt = new Date().toISOString();
      const lastRunningStep = [...existing.steps].reverse().find((s) => s.status === "running")?.step ?? forwardPlan[0];
      existing.errors.push({
        step: lastRunningStep,
        agent: lastRunningStep,
        message: err instanceof Error ? err.message : "Unhandled forward pipeline failure",
        at: new Date().toISOString(),
      });
      broadcastToRun(runId, `run:${existing.status}`, {
        runId,
        ...toPublicResponse(existing),
        completedAt: existing.completedAt,
      });
      closeRunClients(runId);
    });

    if (!waitForCompletion) {
      res.status(202).json({
        runId,
        status: "running",
        mode: "forward",
        executionPlan: forwardPlan,
        targetStack: input.targetStack,
        startedAt: now,
        meta: { service: "orchestrator", version: "2.0.0" },
      });
      return;
    }

    const finalRecord = await waitForRunTerminalState(runId, normalizedWaitTimeoutMs);
    if (!finalRecord || finalRecord.status === "running") {
      res.status(202).json({
        runId,
        status: "running",
        mode: "forward",
        executionPlan: forwardPlan,
        targetStack: input.targetStack,
        startedAt: now,
        waitTimedOut: true,
        waitTimeoutMs: normalizedWaitTimeoutMs,
        pollUrl: `/runs/${runId}`,
        streamUrl: `/runs/${runId}/stream`,
        meta: { service: "orchestrator", version: "2.0.0" },
      });
      return;
    }

    res.json(toRunDetailsResponse(finalRecord));
    return;
  }

  // ── Reverse engineering mode (existing logic) ────────────────────────────
  const hasMultiRepo = Array.isArray(input?.repos) && input.repos.length > 0;
  const hasSingleRepo = typeof input?.repoUrl === "string" && input.repoUrl.trim().length > 0;

  if (!hasMultiRepo && !hasSingleRepo) {
    res.status(400).json({ error: "Either repoUrl (single repo) or repos[] (multi-repo) is required" });
    return;
  }

  if (hasMultiRepo) {
    for (const r of input.repos!) {
      if (!r?.url || typeof r.url !== "string") {
        res.status(400).json({ error: "Each entry in repos[] must have a url field" });
        return;
      }
    }
  }

  if (!input?.userIntent || typeof input.userIntent !== "string" || !input.userIntent.trim()) {
    res.status(400).json({ error: "userIntent is required" });
    return;
  }

  const intent = await normalizeIntentWithLLM(input.userIntent, input.requestedOutputs);
  const executionPlan = buildExecutionPlan(intent, input.options) as PlanStepId[];
  console.log(`[orchestrator] Selected intent: "${intent}" | Execution plan: [${executionPlan.join(" → ")}]`);

  const runId = crypto.randomUUID();
  const now = new Date().toISOString();

  // Canonical display URL: first repo URL for multi-repo, or the single repoUrl
  const displayRepoUrl = hasMultiRepo
    ? input.repos!.map((r) => `${r.role ?? "repo"}:${r.url}`).join(" + ")
    : input.repoUrl;

  const record: RunRecord = {
    runId,
    status: "running",
    mode: "reverse",
    intent,
    repoUrl: displayRepoUrl,
    source: buildSource(input),
    startedAt: now,
    executionPlan,
    steps: executionPlan.map((step) => ({ step, status: "pending" as StepStatus })),
    result: null,
    artifacts: {},
    critic: undefined,
    errors: [],
    markdownFiles: [],
  };

  runStore.set(runId, record);

  runPipeline(runId, {
    repoUrl: input.repoUrl ?? "",
    repos: input.repos,
    branch: input.branch,
    token: input.token,
    userIntent: input.userIntent,
    requestedOutputs: input.requestedOutputs,
    options: input.options,
    pushOutputDocs: input.pushOutputDocs,
    outputDocsBranch: input.outputDocsBranch,
  }).catch((err) => {
    const existing = runStore.get(runId);
    if (!existing) return;

    existing.status = Object.keys(existing.artifacts || {}).length > 0 ? "partial" : "failed";
    existing.completedAt = new Date().toISOString();

    // Determine which step was last running when the unhandled error occurred
    const lastRunningStep =
      [...existing.steps].reverse().find((s) => s.status === "running")?.step ??
      existing.executionPlan[0];

    existing.errors.push({
      step: lastRunningStep,
      agent: lastRunningStep,
      message: err instanceof Error ? err.message : "Unhandled orchestrator failure",
      at: new Date().toISOString(),
    });

    broadcastToRun(runId, `run:${existing.status}`, {
      runId,
      ...toPublicResponse(existing),
      completedAt: existing.completedAt,
    });
    closeRunClients(runId);
  });

  if (!waitForCompletion) {
    res.status(202).json({
      runId,
      status: "running",
      intent,
      executionPlan,
      startedAt: now,
      meta: { service: "orchestrator", version: "2.0.0" },
    });
    return;
  }

  const finalRecord = await waitForRunTerminalState(runId, normalizedWaitTimeoutMs);
  if (!finalRecord || finalRecord.status === "running") {
    res.status(202).json({
      runId,
      status: "running",
      mode: "reverse",
      intent,
      executionPlan,
      startedAt: now,
      waitTimedOut: true,
      waitTimeoutMs: normalizedWaitTimeoutMs,
      pollUrl: `/runs/${runId}`,
      streamUrl: `/runs/${runId}/stream`,
      meta: { service: "orchestrator", version: "2.0.0" },
    });
    return;
  }

  res.json(toRunDetailsResponse(finalRecord));
});

app.get("/runs/:runId", (req: Request, res: Response) => {
  const runId = Array.isArray(req.params.runId) ? req.params.runId[0] : req.params.runId;
  const record = runStore.get(runId);

  if (!record) {
    res.status(404).json({ error: "Run not found", runId });
    return;
  }

  res.json(toRunDetailsResponse(record));
});

app.get("/runs/:runId/files", (req: Request, res: Response) => {
  const runId = Array.isArray(req.params.runId) ? req.params.runId[0] : req.params.runId;
  const record = runStore.get(runId);

  if (!record) {
    res.status(404).json({ error: "Run not found", runId });
    return;
  }

  res.json({
    runId,
    status: record.status,
    files: record.markdownFiles.map((file) => ({
      fileName: file.fileName,
      step: file.step,
      downloadUrl: `/runs/${runId}/download/${encodeURIComponent(file.fileName)}`,
    })),
  });
});

app.get("/runs/:runId/download", (req: Request, res: Response) => {
  const runId = Array.isArray(req.params.runId) ? req.params.runId[0] : req.params.runId;
  const record = runStore.get(runId);

  if (!record) {
    res.status(404).json({ error: "Run not found", runId });
    return;
  }

  const preferred =
    record.markdownFiles.find((f) => f.step === "documentation") ||
    record.markdownFiles.find((f) => f.fileName === "01-selected-result.md") ||
    record.markdownFiles[0];

  if (!preferred || !fs.existsSync(preferred.filePath)) {
    res.status(404).json({ error: "No markdown artifacts found for this run", runId });
    return;
  }

  res.download(preferred.filePath, preferred.fileName);
});

app.get("/runs/:runId/download/:fileName(*)", (req: Request, res: Response) => {
  const runId = Array.isArray(req.params.runId) ? req.params.runId[0] : req.params.runId;
  // Support both flat names ("02-ingestion.md") and relative subfolder paths
  // ("repos/community-frontend/02-ingestion.md") encoded as %2F or as real slashes.
  const rawFileName = req.params["fileName"] ?? (req.params as Record<string, string>)[0] ?? "";
  const relFileName = decodeURIComponent(rawFileName).replace(/\\/g, "/");

  // Reject path traversal attempts
  if (path.isAbsolute(relFileName) || relFileName.split("/").some((seg) => seg === "..")) {
    res.status(400).json({ error: "Invalid file name" });
    return;
  }

  const record = runStore.get(runId);
  if (!record) {
    res.status(404).json({ error: "Run not found", runId });
    return;
  }

  // Match by relative path first, fall back to bare filename for backward compat
  const file =
    record.markdownFiles.find((item) => item.fileName === relFileName) ??
    record.markdownFiles.find((item) => path.basename(item.fileName) === relFileName);

  if (!file || !fs.existsSync(file.filePath)) {
    res.status(404).json({ error: "Markdown file not found", runId, fileName: relFileName });
    return;
  }

  res.download(file.filePath, path.basename(file.fileName));
});

app.get("/runs/:runId/stream", (req: Request, res: Response) => {
  const runId = Array.isArray(req.params.runId) ? req.params.runId[0] : req.params.runId;
  const record = runStore.get(runId);

  if (!record) {
    res.status(404).json({ error: "Run not found", runId });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  res.write(`event: snapshot\ndata: ${JSON.stringify({
    runId: record.runId,
    status: record.status,
    intent: record.intent,
    executionPlan: record.executionPlan,
    steps: record.steps,
    startedAt: record.startedAt,
  })}\n\n`);

  if (record.status !== "running") {
    res.write(`event: run:${record.status}\ndata: ${JSON.stringify({
      runId: record.runId,
      ...toPublicResponse(record),
      completedAt: record.completedAt,
    })}\n\n`);
    res.end();
    return;
  }

  if (!sseClients.has(runId)) {
    sseClients.set(runId, new Set());
  }
  sseClients.get(runId)!.add(res);

  const heartbeat = setInterval(() => {
    res.write(": heartbeat\n\n");
  }, 15_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.get(runId)?.delete(res);
  });
});

app.listen(orchestratorPort, () => {
  console.log("");
  console.log("✓ [orchestrator] Server ready and listening on port", orchestratorPort);
  console.log("");
  console.log("Available endpoints:");
  console.log(`  POST http://localhost:${orchestratorPort}/run          - Start a run`);
  console.log(`  GET  http://localhost:${orchestratorPort}/runs/:runId  - Get run status`);
  console.log(`  GET  http://localhost:${orchestratorPort}/runs/:runId/stream - SSE stream`);
  console.log("");
});
