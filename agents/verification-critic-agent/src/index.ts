import dotenv from "dotenv";
import path from "path";
import { BaseAgentServer, requireInputFields } from "../../shared/base-agent";
import { invokeA2AModel, parseJsonFromLLM, warmupA2AModel } from "../../shared/bedrock";
import {
  AgentCard,
  BusinessSemanticsArtifacts,
  DiagramGenerationArtifacts,
  DocumentationSynthesisArtifacts,
  RepositoryIngestionArtifacts,
  RuntimeBehaviorArtifacts,
  StaticCodeAnalysisArtifacts,
  VerificationCriticArtifacts,
} from "../../shared/contracts";

dotenv.config({ path: path.resolve(__dirname, "../../../../.env") });

const card: AgentCard = {
  name: "verification-critic-agent",
  version: "1.2.0",
  description: "Clean, calibrated critic that validates evidence and detects contradictions",
  supportedTasks: ["verify_outputs"],
};

const PLACEHOLDER_STATE_PATTERN = /previous|unknown|state\s*\d+|step\s*\d+/i;
const INTEGRATION_PATTERN = /integration|external|stripe|oauth|firebase|twilio|sendgrid|payment|identity provider|notification service/i;
const WORKFLOW_PATTERN = /workflow|lifecycle|state transition|end-to-end flow/i;
const STRONG_WORKFLOW_PATTERN = /comprehensive workflow|complete workflow|robust workflow|full lifecycle/i;
const TECHNICAL_TERM_PATTERN = /component|service|controller|route|handler|module|class|function|api|endpoint/i;

type ScoringContext = {
  hasBackendApi: boolean;
  isFrontendHeavy: boolean;
  hasStrongFlows: boolean;
  hasWeakFlows: boolean;
  hasWeakStateEvidence: boolean;
  hasDomainModel: boolean;
  domainModelIsShallow: boolean;
  diagramsRelieOnInferred: boolean;
  hasExplicitIntegrationSupport: boolean;
};

const extractScoreContext = (
  staticResult: StaticCodeAnalysisArtifacts,
  runtime: RuntimeBehaviorArtifacts,
  diagrams: DiagramGenerationArtifacts,
  business: BusinessSemanticsArtifacts
): ScoringContext => {
  // Backend API presence
  const hasBackendApi = (staticResult.apiCatalog || []).length > 0;
  const frontendServiceCalls = (staticResult.serviceHttpSummary || []).filter((s) => s.usesHttpClient);
  const isFrontendHeavy = !hasBackendApi && frontendServiceCalls.length > 0;

  // Strong flows: route + component + service method all confirmed
  const flows = runtime.technicalSequenceFlows || [];
  const strongFlows = flows.filter(
    (f) => f.routeConfirmed && f.componentConfirmed && (f.serviceMethodsConfirmed || []).length > 0
  );
  const hasStrongFlows = strongFlows.length > 0;
  const hasWeakFlows = flows.length > 0 && !hasStrongFlows;

  // Lifecycle evidence
  const workflowTransitions = runtime.workflowStateTransitions || [];
  const meaningfulTransitions = workflowTransitions.flatMap((wf) =>
    (wf.transitions || []).filter(
      (t) =>
        !PLACEHOLDER_STATE_PATTERN.test(t.from) &&
        !PLACEHOLDER_STATE_PATTERN.test(t.to) &&
        t.from.trim().toLowerCase() !== t.to.trim().toLowerCase()
    )
  );
  const stateTransitions = runtime.stateTransitions || [];
  const weakStateTransitions = stateTransitions.filter(
    (t) => PLACEHOLDER_STATE_PATTERN.test(t.state) || PLACEHOLDER_STATE_PATTERN.test(t.transition)
  );
  const hasWeakStateEvidence =
    (workflowTransitions.length > 0 && meaningfulTransitions.length < 2) ||
    (workflowTransitions.length === 0 && stateTransitions.length > 0 && weakStateTransitions.length > 0);

  // Domain model presence and quality
  const domainDiagram = (diagrams.diagrams || []).find((d) => d.type === "domain-model");
  const hasDomainModel = !!domainDiagram;
  const mermaidLines = domainDiagram ? (domainDiagram.mermaid || "").split("\n") : [];
  const entityCount = mermaidLines.filter((line) => /^\s*class\s+/.test(line)).length;
  const relationCount = mermaidLines.filter((line) => /-->/.test(line)).length;
  const domainModelIsShallow = hasDomainModel && (entityCount < 3 || relationCount === 0);

  // Diagram evidence quality
  const diagramsWithInferredOnly = (diagrams.diagrams || []).filter((d) => {
    const inferredCount = (d.evidence || []).filter((e) => /inferred|signal-entity/i.test(e)).length;
    const explicitCount = (d.evidence || []).filter((e) => /route:confirmed|component:confirmed|serviceMethod:|model-file-entity|relation:/i.test(e)).length;
    return inferredCount > 0 && explicitCount === 0;
  });
  const diagramsRelieOnInferred = diagramsWithInferredOnly.length > 0;

  // Integration support
  const serviceSupport = (staticResult.serviceHttpSummary || []).some((s) => s.usesHttpClient && s.urlPathEvidenceFound);
  const snippetSupport = (staticResult.notableSnippets || []).some((s) =>
    /https?:\/\/|process\.env\.[a-z0-9_]*(api|base|url)|stripe|oauth|auth0|firebase|twilio|sendgrid|mailgun|smtp|redis|kafka|rabbitmq|sqs/i.test(
      `${s.file} ${s.snippet}`
    )
  );
  const hasExplicitIntegrationSupport = serviceSupport || snippetSupport;

  return {
    hasBackendApi,
    isFrontendHeavy,
    hasStrongFlows,
    hasWeakFlows,
    hasWeakStateEvidence,
    hasDomainModel,
    domainModelIsShallow,
    diagramsRelieOnInferred,
    hasExplicitIntegrationSupport,
  };
};

const verifyOutputs = async (input: Record<string, unknown>): Promise<VerificationCriticArtifacts> => {
  requireInputFields(input, ["staticCodeAnalysis"]);
  await warmupA2AModel();

  const repo = (input.repositoryIngestion || {}) as RepositoryIngestionArtifacts;
  const staticResult = (input.staticCodeAnalysis || {}) as StaticCodeAnalysisArtifacts;
  const runtime = (input.runtimeBehaviorInference || {}) as RuntimeBehaviorArtifacts;
  const business = (input.businessSemantics || {}) as BusinessSemanticsArtifacts;
  const diagrams = (input.diagramGeneration || {}) as DiagramGenerationArtifacts;
  const docs = (input.documentationSynthesis || {}) as DocumentationSynthesisArtifacts;

  const issues: Set<string> = new Set();
  const unsupportedClaims: Set<string> = new Set();
  const contradictions: Set<string> = new Set();
  const missingCoverage: Set<string> = new Set();

  const context = extractScoreContext(staticResult, runtime, diagrams, business);
  const docText = `${docs.summary || ""}\n${docs.documentationMarkdown || ""}`.toLowerCase();

  // ── MISSING COVERAGE ────────────────────────────────────────────────────────────

  if (!repo.repoPath) {
    missingCoverage.add("Repository path missing from ingestion output");
  }

  if (!context.hasBackendApi) {
    missingCoverage.add("No explicit backend API route definitions were confirmed from the analyzed repository");
    if (context.isFrontendHeavy) {
      missingCoverage.add("Frontend service interaction signals were detected, but backend route declarations were not present in analyzed files");
    }
  }

  if ((runtime.technicalSequenceFlows || []).length === 0) {
    missingCoverage.add("No technical sequence flows inferred");
  }

  if ((runtime.endToEndTransactionPaths || []).length === 0) {
    missingCoverage.add("No end-to-end transaction paths reported");
  }

  if ((staticResult.entityCandidates || []).length === 0) {
    missingCoverage.add("No entity candidates identified");
  }

  if (!context.hasDomainModel) {
    missingCoverage.add("Domain model diagram missing");
  }

  if (context.hasDomainModel && context.domainModelIsShallow) {
    missingCoverage.add("Domain model is shallow: insufficient entities or relationships");
  }

  if ((staticResult.keyModules || []).length === 0) {
    missingCoverage.add("No prioritized key modules identified");
  }

  if ((staticResult.architectureLayers || []).length === 0) {
    missingCoverage.add("No architecture layer decomposition identified");
  }

  if (!context.hasExplicitIntegrationSupport) {
    missingCoverage.add("No explicit external integration evidence was confirmed; integration references appear inferred or indirect");
  }

  if (!docs.summary) {
    missingCoverage.add("Documentation summary missing");
  }

  // ── UNSUPPORTED CLAIMS ──────────────────────────────────────────────────────────

  if (context.diagramsRelieOnInferred) {
    unsupportedClaims.add("Some diagrams rely primarily on inferred evidence without explicit support");
  }

  if (context.domainModelIsShallow && docText.includes("domain model")) {
    unsupportedClaims.add("Domain model is claimed but evidence is insufficient");
  }

  if (INTEGRATION_PATTERN.test(docText) && !context.hasExplicitIntegrationSupport) {
    unsupportedClaims.add("Integration behavior is asserted, but only inferred indicators were found without explicit integration evidence");
  }

  const actorClaims = business.actorMapping || [];
  if (actorClaims.length > 0 && !context.hasStrongFlows && !context.hasBackendApi) {
    unsupportedClaims.add("Actor/role mappings exist without strong flow or API support");
  }

  if (WORKFLOW_PATTERN.test(docText) && !context.hasStrongFlows) {
    unsupportedClaims.add("Workflow claims exist without confirmed route/component/service evidence");
  }

  if (context.hasWeakFlows && (staticResult.apiCatalog || []).length > 0) {
    unsupportedClaims.add("Workflow behavior is inferred, but confirmed route+component+service-method chains are incomplete");
  }

  // ── CONTRADICTIONS ──────────────────────────────────────────────────────────────

  if ((runtime.stateTransitions || []).length > 0 && docText.includes("no state")) {
    contradictions.add("State transitions detected but documentation claims no state behavior");
  }

  if (STRONG_WORKFLOW_PATTERN.test(docText) && (context.hasWeakFlows || context.hasWeakStateEvidence)) {
    contradictions.add("Documentation claims comprehensive workflows but runtime evidence is weak");
  }

  const integrationInDiagrams = (diagrams.diagrams || []).some((d) =>
    INTEGRATION_PATTERN.test(`${d.description} ${d.mermaid}`.toLowerCase())
  );
  if (integrationInDiagrams && !context.hasExplicitIntegrationSupport) {
    contradictions.add("Diagrams depict integrations, but static analysis did not provide explicit confirmation for those integrations");
  }

  const broadCapabilities = (business.businessCapabilities || []).length >= 5;
  const weakDomain = (staticResult.entityCandidates || []).length < 3 || context.domainModelIsShallow;
  if (broadCapabilities && weakDomain) {
    contradictions.add("Business capabilities are broad but domain entity evidence is weak");
  }

  const hasWorkflowStateDiagram = (diagrams.diagrams || []).some((d) => d.type === "workflow-state");
  const meaningfulTransitions = (runtime.workflowStateTransitions || [])
    .flatMap((wf) => wf.transitions || [])
    .filter((t) => !PLACEHOLDER_STATE_PATTERN.test(t.from) && !PLACEHOLDER_STATE_PATTERN.test(t.to));
  if (hasWorkflowStateDiagram && meaningfulTransitions.length < 2) {
    contradictions.add("Workflow-state diagram exists without real lifecycle transition evidence");
  }

  // ── GENERAL ISSUES ──────────────────────────────────────────────────────────────

  if (context.hasBackendApi && context.hasWeakFlows) {
    issues.add("API-related evidence exists, but runtime flow confirmation remains weak");
  }

  if (context.hasWeakStateEvidence) {
    issues.add("State transition evidence is weak and does not establish a reliable lifecycle");
  }

  const technicalCaps = (business.businessCapabilities || []).filter((c) => TECHNICAL_TERM_PATTERN.test(c));
  if ((business.businessCapabilities || []).length > 0 && technicalCaps.length >= (business.businessCapabilities || []).length / 2) {
    issues.add("Business capabilities appear technical rather than domain-focused");
  }

  if (context.hasDomainModel && context.domainModelIsShallow) {
    issues.add("Domain model is incomplete: missing entities or relationships");
  }

  // ── CONFIDENCE SCORING ──────────────────────────────────────────────────────────

  let confidenceScore = 80;

  if (!context.hasBackendApi) {
    confidenceScore -= context.isFrontendHeavy ? 8 : 15;
  }
  if (context.hasWeakStateEvidence) confidenceScore -= 10;
  if (context.diagramsRelieOnInferred) confidenceScore -= 10;
  if (context.domainModelIsShallow) confidenceScore -= 10;
  if (unsupportedClaims.size > 0) confidenceScore -= 5;
  if (contradictions.size > 0) confidenceScore -= 5;

  confidenceScore = Math.max(30, Math.min(95, confidenceScore));

  // LLM enrichment: semantic contradiction detection beyond rule-based checks
  let llmSemanticIssues: string[] | undefined;
  let llmOverallAssessment: string | undefined;

  const docSummaryText = (docs.summary || docs.documentationMarkdown || "").slice(0, 1200);
  const claimedCapabilities = (business.businessCapabilities || []).slice(0, 12).join(", ") || "none";
  const apiEvidence = (staticResult.apiCatalog || []).slice(0, 8).map((a) => `${a.method} ${a.path}`).join(", ") || "none";
  const systemPurpose = business.systemPurpose || "unknown";
  const ruleIssues = [...Array.from(issues), ...Array.from(contradictions)].slice(0, 8).join("; ") || "none";

  const llmCriticPrompt = [
    `System purpose claimed: ${systemPurpose}`,
    `Business capabilities claimed: ${claimedCapabilities}`,
    `API endpoints confirmed in code: ${apiEvidence}`,
    `Rule-based issues already found: ${ruleIssues}`,
    `Documentation excerpt: ${docSummaryText}`,
    "",
    "Review for SEMANTIC issues not caught by rule-based checks, such as:",
    "- Capabilities claimed but not supported by any API or code evidence",
    "- Contradictions between the described system purpose and the actual endpoints",
    "- Misleading or over-broad claims about system behaviour",
    "- Missing important capabilities that the API evidence strongly implies",
    "",
    "Return raw JSON only (no markdown fences):",
    `{ "semanticIssues": ["<issue1>", "<issue2>"], "overallAssessment": "<1-2 sentence quality verdict>" }`,
  ].join("\n");

  const llmCriticRaw = await invokeA2AModel(
    "You are a senior software architect reviewing documentation for semantic accuracy. Be critical, concise, and grounded in evidence.",
    llmCriticPrompt,
    500
  );
  const llmCriticParsed = parseJsonFromLLM<{ semanticIssues?: string[]; overallAssessment?: string }>(llmCriticRaw);
  if (Array.isArray(llmCriticParsed?.semanticIssues) && llmCriticParsed.semanticIssues.length > 0) {
    llmSemanticIssues = llmCriticParsed.semanticIssues;
  }
  if (llmCriticParsed?.overallAssessment) llmOverallAssessment = llmCriticParsed.overallAssessment;

  return {
    confidenceScore,
    issues: Array.from(issues),
    unsupportedClaims: Array.from(unsupportedClaims),
    contradictions: Array.from(contradictions),
    missingCoverage: Array.from(missingCoverage),
    llmSemanticIssues,
    llmOverallAssessment,
  };
};

const server = new BaseAgentServer(card);
server.registerTask("verify_outputs", verifyOutputs as (input: Record<string, unknown>) => Promise<Record<string, unknown>>);

const port = Number(process.env.PORT || 4207);
server.start(port);
