import dotenv from "dotenv";
import path from "path";
import { BaseAgentServer, requireInputFields } from "../../../shared/base-agent";
import { getLastBedrockError, invokeA2AModel, parseJsonFromLLM, warmupA2AModel } from "../../../shared/bedrock";
import {
  AgentCard,
  BusinessSemanticsArtifacts,
  DocumentationSynthesisArtifacts,
  RepositoryIngestionArtifacts,
  RuntimeBehaviorArtifacts,
  StaticCodeAnalysisArtifacts,
} from "../../../shared/contracts";

const envPaths = [
  path.resolve(__dirname, "../../../../.env"),
  path.resolve(__dirname, "../../../.env"),
  path.resolve(__dirname, "../../.env"),
];
for (const p of envPaths) { const r = dotenv.config({ path: p }); if (!r.error) break; }

const card: AgentCard = {
  name: "documentation-synthesis-agent",
  version: "1.0.0",
  description: "Builds BRD-style functional documentation from prior agent outputs",
  supportedTasks: ["synthesize_documentation"],
};

const toMarkdown = (sections: Array<{ title: string; body: string }>): string => {
  const lines: string[] = [];
  for (const section of sections) {
    lines.push(`## ${section.title}`);
    lines.push(section.body);
    lines.push("");
  }
  return lines.join("\n");
};

const safeText = (value: string): string => value.replace(/\|/g, "\\|").replace(/\n/g, " ").trim();

const toTable = (headers: string[], rows: string[][]): string => {
  const head = `| ${headers.join(" | ")} |`;
  const divider = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.join(" | ")} |`).join("\n");
  return [head, divider, body].filter(Boolean).join("\n");
};

const toBulletList = (items: string[], emptyText: string): string => {
  if (!items.length) {
    return emptyText;
  }
  return items.map((item) => `- ${item}`).join("\n");
};

const toTopN = <T>(arr: T[], limit = 500): T[] => arr.slice(0, limit);

const isLowLevelCapability = (value: string): boolean => {
  const v = value.toLowerCase();
  const bannedExact = new Set(["id", "email", "password", "slug", "title", "q", "confirmpassword"]);
  if (bannedExact.has(v.trim())) {
    return true;
  }
  return /^manage\s+(id|email|password|slug|title|q|confirmpassword)$/i.test(value.trim());
};

const uniqueSorted = (items: string[]): string[] => Array.from(new Set(items.filter(Boolean))).sort();

const classifyFiles = (files: string[]): { components: string[]; services: string[]; others: string[] } => {
  const components: string[] = [];
  const services: string[] = [];
  const others: string[] = [];

  for (const file of files) {
    const lower = file.toLowerCase();
    if (lower.endsWith(".component.ts") || lower.includes("/components/")) {
      components.push(file);
    } else if (lower.endsWith(".service.ts") || lower.includes("/services/")) {
      services.push(file);
    } else {
      others.push(file);
    }
  }

  return {
    components: uniqueSorted(components),
    services: uniqueSorted(services),
    others: uniqueSorted(others),
  };
};

const technicalNoisePatterns = new Set([
  "core",
  "component",
  "layout",
  "header",
  "footer",
  "sidebar",
  "main",
  "button",
  "interceptor",
  "model",
  "environment",
  "placeholder",
  "lifecycle",
  "module",
  "uploader",
  "loader",
  "resolver",
  "guard",
  "middleware",
  "plugin",
  "extension",
  "adapter",
  "factory",
  "builder",
  "decorator",
  "observer",
  "subscriber",
  "emitter",
]);

const isFrameworkOrTechnicalConstruct = (name: string): boolean => {
  const lower = name.toLowerCase();
  for (const pattern of technicalNoisePatterns) {
    if (lower.includes(pattern)) {
      return true;
    }
  }
  return /^(src|lib|app|common|shared|index|main)$/.test(lower);
};

const stopTokens = new Set([
  "src",
  "lib",
  "app",
  "component",
  "service",
  "controller",
  "route",
  "routes",
  "module",
  "index",
  "utils",
  "helper",
  "helpers",
  "common",
  "shared",
  "api",
  "http",
  "https",
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "ts",
  "js",
  "config",
  "constant",
  "constant",
  "type",
  "interface",
  "class",
  "function",
  "handler",
]);

const titleCase = (value: string): string =>
  value
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");

const tokenize = (value: string): string[] => {
  const deCamel = value.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return deCamel.split(/[^a-z0-9]+/).filter(Boolean);
};

const capabilityRules: Array<{ capability: string; patterns: RegExp[] }> = [
  { capability: "Authentication", patterns: [/\bauth\b/, /\blogin\b/, /\bregister\b/, /\bsignin\b/, /\bsignup\b/, /\bforgot\b/, /\bpassword\b/, /\btoken\b/] },
  { capability: "Authorization & Access Control", patterns: [/\brole\b/, /\bpermission\b/, /\brbac\b/, /\bpolicy\b/] },
  { capability: "User Management", patterns: [/\buser\b/, /\bprofile\b/, /\baccount\b/, /\bmember\b/] },
  { capability: "Content Management", patterns: [/\bcontent\b/, /\bcms\b/, /\barticle\b/, /\bpage\b/, /\bpost\b/, /\beditor\b/] },
  { capability: "Catalog Management", patterns: [/\bcatalog\b/, /\bproduct\b/, /\bsku\b/, /\bitem\b/, /\binventory\b/, /\bstock\b/] },
  { capability: "Order Management", patterns: [/\border\b/, /\bcheckout\b/, /\bfulfillment\b/, /\bshipment\b/, /\bcart\b/] },
  { capability: "Billing & Payments", patterns: [/\bpayment\b/, /\binvoice\b/, /\bbilling\b/, /\bsubscription\b/, /\brefund\b/, /\bcharge\b/] },
  { capability: "Workflow & Approvals", patterns: [/\bworkflow\b/, /\bapproval\b/, /\breview\b/, /\bprocess\b/] },
  { capability: "Notifications & Preferences", patterns: [/\bnotification\b/, /\balert\b/, /\bpreference\b/, /\bemail\b/, /\bsms\b/] },
  { capability: "Search & Discovery", patterns: [/\bsearch\b/, /\bfilter\b/, /\bdiscover\b/, /\bquery\b/] },
  { capability: "Administration", patterns: [/\badmin\b/, /\bgovernance\b/, /\bcompliance\b/, /\bsecurity\b/] },
  { capability: "Moderation", patterns: [/\bmoderation\b/, /\bflag\b/, /\bviolation\b/, /\breview\b/] },
  { capability: "Reporting & Analytics", patterns: [/\banalytics\b/, /\breport\b/, /\bdashboard\b/, /\bmetric\b/, /\bkpi\b/] },
  { capability: "Case & Ticket Management", patterns: [/\bcase\b/, /\bticket\b/, /\bincident\b/, /\bsupport\b/] },
  { capability: "Integration", patterns: [/\bintegration\b/, /\bwebhook\b/, /\bconnector\b/, /\bsync\b/] },
  { capability: "Document Management", patterns: [/\bdocument\b/, /\bfile\b/, /\battachment\b/, /\bupload\b/] },
  { capability: "Scheduling", patterns: [/\bschedule\b/, /\bcalendar\b/, /\bappointment\b/, /\bslot\b/] },
];

const mapToBusinessCapability = (name: string): string | null => {
  if (isFrameworkOrTechnicalConstruct(name)) {
    return null;
  }

  const n = name.toLowerCase();

  for (const rule of capabilityRules) {
    if (rule.patterns.some((pattern) => pattern.test(n))) {
      return rule.capability;
    }
  }

  const meaningfulTokens = tokenize(name).filter((token) => token.length > 2 && !stopTokens.has(token));
  if (meaningfulTokens.length > 0) {
    return `${titleCase(meaningfulTokens.slice(0, 2).join(" "))} Operations`;
  }

  return null;
};

interface ApplicationTypeResult {
  label: string;
  confidence: "high" | "medium" | "low";
  evidence: string[];
}

const inferApplicationType = (signals: string[]): ApplicationTypeResult => {
  const joined = signals.join(" ").toLowerCase();

  const appTypeRules: Array<{ appType: string; minConfidence: number; patterns: RegExp[] }> = [
    { appType: "E-commerce platform", minConfidence: 3, patterns: [/catalog/, /product/, /order/, /checkout/, /payment/, /cart/, /inventory/] },
    { appType: "Content management platform", minConfidence: 2, patterns: [/cms/, /content/, /article/, /page/, /editorial/, /publish/] },
    { appType: "Customer support platform", minConfidence: 2, patterns: [/ticket/, /case/, /incident/, /support/, /sla/] },
    { appType: "Workflow and operations platform", minConfidence: 2, patterns: [/workflow/, /approval/, /process/, /operation/, /task/] },
  ];

  let best: { appType: string; score: number; patterns: RegExp[] } = { appType: "", score: 0, patterns: [] };
  for (const rule of appTypeRules) {
    const matchedPatterns = rule.patterns.filter((p) => p.test(joined));
    const score = matchedPatterns.length;
    if (score >= rule.minConfidence && score > best.score) {
      best = { appType: rule.appType, score, patterns: matchedPatterns };
    }
  }

  if (best.score >= 3) {
    return {
      label: best.appType,
      confidence: "high",
      evidence: best.patterns.map((p) => p.source),
    };
  }

  if (best.score >= 2) {
    return {
      label: best.appType,
      confidence: "medium",
      evidence: best.patterns.map((p) => p.source),
    };
  }

  const hasSignificantContent = signals.length > 20 || joined.split(/\s+/).length > 50;
  return {
    label: hasSignificantContent
      ? "This system appears to provide several business-facing capabilities, though the exact business domain is not fully explicit from static analysis."
      : "Web application",
    confidence: "low",
    evidence: [],
  };
};

const inferActors = (signals: string[], actorMapping: Array<{ actor: string; capabilities: string[] }>): string[] => {
  const explicitActors = uniqueSorted((actorMapping || []).map((a) => a.actor));
  if (explicitActors.length > 0) {
    return explicitActors;
  }

  const signalText = signals.join(" ").toLowerCase();
  const inferred: string[] = [];

  const authEvidence = /auth|login|register|authenticated|session/.test(signalText);
  const adminEvidence = /admin|administrat/.test(signalText);
  const moderationEvidence = /moderation|moderate/.test(signalText);

  if (authEvidence) {
    inferred.push("Authenticated User");
    if (!/^admin|guest-only/.test(signalText)) {
      inferred.push("Guest User");
    }
  }

  if (adminEvidence) {
    inferred.push("Administrator");
  }

  if (moderationEvidence) {
    inferred.push("Moderator");
  }

  return uniqueSorted(inferred);
};

const buildWorkflowForCapability = (capability: string, evidence: { flows: string[]; entities: string[]; states: string[] }): string => {
  const flowName = titleCase(capability);

  if (evidence.flows.length > 0) {
    const flowSteps = evidence.flows.slice(0, 4).map((f, i) => `${i + 1}. ${f}`);
    return `### ${flowName}\n${flowSteps.join("\n")}\n`;
  }

  const statefulHint = evidence.states.length > 0 ? ` involving state changes like ${evidence.states.slice(0, 2).join(" → ")}` : "";
  const entityHint = evidence.entities.length > 0 ? ` (entities: ${evidence.entities.slice(0, 2).join(", ")})` : "";

  return `### ${flowName}\nA user initiates ${capability.toLowerCase()} activity${entityHint}. The system validates input and access context, executes business logic${statefulHint}, and returns a user-facing outcome.\n`;
};

const tagToCapabilityEvidence = (
  tag: string,
  apiCatalog: Array<{ method: string; path: string; source: string }>,
  stateTransitions: Array<{ state: string; transition: string; source: string }>,
  entityCandidates: string[]
): { flows: string[]; entities: string[]; states: string[] } => {
  const tagLower = tag.toLowerCase();

  const relevantApis = apiCatalog.filter((a) => a.path.toLowerCase().includes(tagLower) || a.source.toLowerCase().includes(tagLower)).slice(0, 3);
  const flows = relevantApis.map((a) => `${a.method} ${a.path} is exposed`);

  const relevantStates = stateTransitions.filter((s) => s.source.toLowerCase().includes(tagLower)).slice(0, 2);
  const states = relevantStates.map((s) => s.state);

  const relevantEntities = entityCandidates.filter((e) => e.toLowerCase().includes(tagLower)).slice(0, 2);

  return { flows, entities: relevantEntities, states };
};

const inferModuleRole = (filePath: string): string => {
  const lower = filePath.toLowerCase();
  if (lower.includes("/controllers/") || lower.includes("controller") || lower.includes("/routes/") || lower.includes("route")) {
    return "request orchestration";
  }
  if (lower.includes("/services/") || lower.includes("service")) {
    return "business logic execution";
  }
  if (lower.includes("/repo/") || lower.includes("repository") || lower.includes("dao") || lower.includes("model")) {
    return "data access and persistence coordination";
  }
  if (lower.includes("/components/") || lower.includes("component") || lower.includes("/pages/") || lower.includes("/views/")) {
    return "user interaction and presentation";
  }
  if (lower.includes("event") || lower.includes("queue") || lower.includes("worker") || lower.includes("job")) {
    return "asynchronous processing and event handling";
  }
  return "cross-cutting application behavior";
};

const extractModuleFocus = (filePath: string, entities: string[]): string => {
  const baseName = (filePath.split("/").pop() || filePath).replace(/\.[^.]+$/, "");
  const tokenFocus = tokenize(baseName).filter((t) => t.length > 2 && !stopTokens.has(t));
  const entityFocus = entities
    .map((e) => tokenize(e))
    .flat()
    .filter((t) => t.length > 2 && !stopTokens.has(t));

  const focus = uniqueSorted([...entityFocus, ...tokenFocus]).slice(0, 3);
  return focus.length > 0 ? focus.map((f) => titleCase(f)).join(", ") : "core domain operations";
};

const buildDetailedModuleSummary = (
  dep: { file: string; imports: string[] },
  apiCatalog: Array<{ method: string; path: string; source: string }>,
  stateTransitions: Array<{ state: string; transition: string; source: string }>,
  symbolGraph: Array<{ from: string; to: string; relation: string }> | undefined,
  eventProducers: Array<{ file: string; type: "producer" | "consumer"; symbol: string }> | undefined,
  entityCandidates: string[]
): string => {
  const fileName = dep.file;
  const fileLower = fileName.toLowerCase();

  const capability = mapToBusinessCapability(fileName);

  // Collect evidence for module-level functional narrative.
  const relevantApis = apiCatalog.filter((a) => a.source.toLowerCase().includes(fileLower)).slice(0, 3);
  const apiVerbs = uniqueSorted(relevantApis.map((a) => a.method.toUpperCase()));

  const relevantEntities = entityCandidates.filter((e) => {
    const eLower = e.toLowerCase();
    return fileLower.includes(eLower.split(/[^a-z]/)[0]) || eLower.includes(fileLower.split("/").pop()?.split(".")[0] || "");
  });

  const relevantState = stateTransitions.filter((s) => s.source.toLowerCase().includes(fileLower)).slice(0, 3);
  const stateFlow = relevantState.length > 0 ? relevantState.map((s) => s.state).join(" → ") : "";

  const relevantEvents = (eventProducers || []).filter((e) => e.file.toLowerCase().includes(fileLower));
  const relevantSymbols = (symbolGraph || []).filter((s) => s.from.toLowerCase().includes(fileLower)).slice(0, 5);
  const definedSymbols = uniqueSorted(relevantSymbols.map((s) => s.to));

  const moduleRole = inferModuleRole(fileName);
  const moduleFocus = extractModuleFocus(fileName, relevantEntities);
  const capabilityText = capability || "Inferred business capability not explicit";

  const narrativeParts: string[] = [];
  narrativeParts.push(
    `This module is responsible for ${moduleRole} with a primary focus on ${moduleFocus.toLowerCase()}.`
  );
  if (capability) {
    narrativeParts.push(`Its behavior aligns most closely with ${capability.toLowerCase()}.`);
  }
  if (relevantApis.length > 0) {
    narrativeParts.push(
      `Evidence shows externally visible operations (${apiVerbs.join(", ")}) such as ${relevantApis
        .map((a) => `${a.method} ${a.path}`)
        .join("; ")}.`
    );
  }
  if (stateFlow) {
    narrativeParts.push(`Observed lifecycle behavior indicates state progression through ${stateFlow}.`);
  }
  if (relevantEntities.length > 0) {
    narrativeParts.push(`The module appears to manipulate or coordinate domain entities including ${relevantEntities.slice(0, 4).join(", ")}.`);
  }
  if (relevantEvents.length > 0) {
    const eventNames = uniqueSorted(relevantEvents.map((e) => e.symbol)).slice(0, 4);
    narrativeParts.push(`It participates in event-driven interactions via ${eventNames.join(", ")}.`);
  }
  if (definedSymbols.length > 0) {
    narrativeParts.push(`Key exported or referenced symbols include ${definedSymbols.slice(0, 5).join(", ")}.`);
  }
  if (dep.imports.length > 0) {
    narrativeParts.push(`Dependencies suggest collaboration with ${dep.imports.slice(0, 5).join(", ")}.`);
  }

  return [
    `**${fileName}** — *${capabilityText}*`,
    "",
    narrativeParts.join(" "),
  ].join("\n");
};

const buildSummaryFromKeyModule = (
  keyModule: { module: string; role: string; importanceScore: number; whyImportant: string[] },
  dependencyHotspots: Array<{ hotspotModule: string; whyCritical: string; dependsOnFeatures: string[]; dependentModules: string[] }>,
  architectureLayers: Array<{ layer: string; responsibilities: string; keyModules: string[]; exampleFiles: string[] }>
): string => {
  const hotspot = dependencyHotspots.find((h) => h.hotspotModule === keyModule.module);
  const layer = architectureLayers.find((l) =>
    l.exampleFiles.some((f) => f === keyModule.module) || l.keyModules.some((m) => keyModule.module.toLowerCase().includes(m.toLowerCase()))
  );
  const capability = mapToBusinessCapability(keyModule.module);

  const parts: string[] = [];
  parts.push(`This module acts as ${keyModule.role} with an estimated architectural importance score of ${keyModule.importanceScore}.`);
  if (layer) {
    parts.push(`It is associated with the ${layer.layer.toLowerCase()} where responsibilities include ${layer.responsibilities.toLowerCase()}.`);
  }
  if (capability) {
    parts.push(`Its function aligns with ${capability.toLowerCase()}.`);
  }
  if (hotspot) {
    parts.push(
      `Dependency analysis marks this as a hotspot because ${hotspot.whyCritical.toLowerCase()} and it influences features: ${hotspot.dependsOnFeatures.length ? hotspot.dependsOnFeatures.join(", ") : "core"
      }.`
    );
  }
  if (keyModule.whyImportant.length > 0) {
    parts.push(`Evidence: ${keyModule.whyImportant.join("; ")}.`);
  }

  return [`**${keyModule.module}**`, "", parts.join(" ")].join("\n");
};

const synthesizeDocumentation = async (input: Record<string, unknown>): Promise<DocumentationSynthesisArtifacts> => {
  requireInputFields(input, ["repositoryIngestion", "staticCodeAnalysis", "businessSemantics"]);
  await warmupA2AModel();

  const repo = (input.repositoryIngestion || {}) as RepositoryIngestionArtifacts;
  const staticResult = (input.staticCodeAnalysis || {}) as StaticCodeAnalysisArtifacts;
  const runtime = (input.runtimeBehaviorInference || {}) as RuntimeBehaviorArtifacts;
  const business = (input.businessSemantics || {}) as BusinessSemanticsArtifacts;

  const dependencyGraph = staticResult.dependencyGraph || [];
  const apiCatalog = staticResult.apiCatalog || [];
  const stateTransitions = runtime.stateTransitions || [];
  const entityCandidates = staticResult.entityCandidates || [];
  const architectureLayers = staticResult.architectureLayers || [];
  const keyModules = staticResult.keyModules || [];
  const dependencyHotspots = staticResult.dependencyHotspots || [];

  const files = dependencyGraph.map((d) => d.file);
  const fileClassification = classifyFiles(files);

  const signals = [
    ...(business.businessCapabilities || []),
    ...(business.processCandidates || []),
    ...files,
    ...apiCatalog.map((a) => `${a.method} ${a.path}`),
  ];

  const actors = inferActors(signals, business.actorMapping || []);
  const appTypeResult = inferApplicationType(signals);

  const rawCapabilities = [
    ...(business.businessCapabilities || []),
    ...(business.processCandidates || []),
    ...entityCandidates,
  ].filter((c) => !isLowLevelCapability(c) && !isFrameworkOrTechnicalConstruct(c));

  const mappedCapabilities = uniqueSorted(
    rawCapabilities
      .map((cap) => mapToBusinessCapability(cap))
      .filter((cap): cap is string => cap !== null)
  );

  const actors_section = actors.length > 0 ? toBulletList(actors, "No explicit actor evidence found.") : "No explicit actor evidence found.";

  const capabilities_section =
    mappedCapabilities.length > 0
      ? toBulletList(mappedCapabilities, "No business-level capabilities could be inferred with confidence.")
      : "No business-level capabilities could be inferred with confidence.";

  const workflowBlocks: string[] = mappedCapabilities.slice(0, 6).map((cap) => {
    const evidence = tagToCapabilityEvidence(cap, apiCatalog, stateTransitions, entityCandidates);
    return buildWorkflowForCapability(cap, evidence);
  });

  if (workflowBlocks.length === 0) {
    workflowBlocks.push(
      "### Primary Application Flow\nUsers interact with the application through defined entry points. The system processes requests through service layers and persists state according to domain rules.\n"
    );
  }

  const businessRules: string[] = [];
  const lowerSignal = signals.join(" ").toLowerCase();

  if (/\bauth\b|login|register/.test(lowerSignal)) {
    businessRules.push("Authentication is required for protected user operations.");
  }

  if (/\brole\b|permission|admin|rbac/.test(lowerSignal)) {
    businessRules.push("Role-based or permission-based access control governs sensitive operations.");
  }

  const publishingStates = stateTransitions.filter((s) => /draft|publish|archived|active|inactive/i.test(s.state));
  if (publishingStates.length > 0) {
    businessRules.push("Content or entity status directly controls visibility and accessibility to users.");
  }

  if (!businessRules.length) {
    businessRules.push("Business rules could not be fully inferred from static analysis; runtime validation and documentation review are recommended.");
  }

  const systemInteractionRows = [
    ["API Endpoints Detected", String(apiCatalog.length)],
    ["State Transitions Observed", String(stateTransitions.length)],
    ["Domain Entity Candidates", String(entityCandidates.length)],
    ["Component Files", String(fileClassification.components.length)],
    ["Service Files", String(fileClassification.services.length)],
  ];

  const assumptions = [
    "Static analysis infers intent from naming patterns and structural evidence; runtime behavior may differ.",
    "Some routes or API-like constructs may originate from frontend navigation rather than backend services.",
    "Actor roles are inferred from evidence and may not capture all possible system users.",
    "Business capabilities are derived from keywords and patterns; manual review is recommended to validate domain accuracy.",
    appTypeResult.confidence === "low"
      ? "The precise business domain is unclear from analysis; consider manual review to confirm system purpose."
      : undefined,
  ].filter(Boolean) as string[];

  const apiRows = toTopN(apiCatalog, 1200).map((item) => [safeText(item.method), safeText(item.path), safeText(item.source)]);
  const stateRows = toTopN(stateTransitions, 1200).map((item) => [safeText(item.state), safeText(item.transition), safeText(item.source)]);
  const componentRows = toTopN(fileClassification.components, 2000).map((f) => [safeText(f)]);
  const serviceRows = toTopN(fileClassification.services, 2000).map((f) => [safeText(f)]);
  const sqlRows = toTopN(staticResult.sqlUsage || [], 1200).map((s) => [safeText(s.file), safeText(s.snippet)]);

  const detailedModuleSummaries = toTopN(dependencyGraph, 500)
    .map((dep) =>
      buildDetailedModuleSummary(
        dep,
        apiCatalog,
        stateTransitions,
        staticResult.symbolGraph || [],
        staticResult.eventProducersConsumers || [],
        entityCandidates
      )
    )
    .join("\n\n");

  const keyModuleSummaries = keyModules
    .slice(0, 15)
    .map((km) => buildSummaryFromKeyModule(km, dependencyHotspots, architectureLayers))
    .join("\n\n");

  const layeredArchitectureSection = architectureLayers.length
    ? architectureLayers
      .map(
        (layer) =>
          `- **${layer.layer}**: ${layer.responsibilities}\n  - Example files: ${layer.exampleFiles.slice(0, 4).join(", ") || "N/A"}`
      )
      .join("\n")
    : "No architecture layer decomposition provided by static analysis.";

  const hotspotRows = dependencyHotspots.slice(0, 20).map((h) => [
    safeText(h.hotspotModule),
    safeText(h.whyCritical),
    safeText(h.dependsOnFeatures.join(", ") || "core"),
  ]);

  const moduleSummaryPrompt = [
    "Create a concise functional module overview from this evidence.",
    "Output requirements:",
    "1. Business-readable module catalog",
    "2. Explain what modules collectively achieve",
    "3. Highlight major functional areas only from evidence",
    "4. No invented capabilities",
    "",
    "Evidence:",
    detailedModuleSummaries.slice(0, 20000),
  ].join("\n");

  const llmModuleOverview = await invokeA2AModel(
    "You produce functional documentation for business and architecture reviewers.",
    moduleSummaryPrompt,
    1400
  );
  const bedrockError = getLastBedrockError();

  // ── LLM enrichment: Executive Summary ──────────────────────────────
  // Generated by GitHub Copilot
  /**
   * Uses LLM to generate a polished, contextual executive summary
   * instead of the template-based one.
   */
  let executiveSummary = "";
  {
    const capSample = rawCapabilities.slice(0, 10).join(", ") || "none";
    const actorSample = actors.join(", ") || "unknown users";
    const flowSample = (runtime?.technicalSequenceFlows || []).slice(0, 5).map((f: Record<string, unknown>) => String(f.name)).join(", ") || "none";
    const entitySample = entityCandidates.slice(0, 8).join(", ") || "none";

    const execSummaryPrompt = [
      "Write a professional executive summary for a software system documentation.",
      "",
      `Application type: ${appTypeResult.label} (${appTypeResult.confidence} confidence)`,
      `Business capabilities: ${capSample}`,
      `Key actors: ${actorSample}`,
      `Core workflows: ${flowSample}`,
      `Domain entities: ${entitySample}`,
      `System purpose: ${business?.systemPurpose || "unknown"}`,
      "",
      "Requirements:",
      "1. Write 3-4 sentences summarizing the system for a business stakeholder.",
      "2. Mention key capabilities, target users, and the domain.",
      "3. Be factual — only state what the evidence supports.",
      "",
      "Return raw JSON only (no markdown fences):",
      `{ "executiveSummary": "<3-4 sentence summary>" }`,
    ].join("\n");

    try {
      const execRaw = await invokeA2AModel(
        "You write executive summaries for enterprise software documentation. Be concise, professional, and fact-based.",
        execSummaryPrompt,
        400
      );
      const execParsed = parseJsonFromLLM<{ executiveSummary?: string }>(execRaw);
      if (execParsed?.executiveSummary) {
        executiveSummary = execParsed.executiveSummary;
      }
    } catch (e) {
      console.error("[documentation] LLM executive summary failed:", e);
    }

    // Fallback to template-based summary if LLM didn't produce one
    if (!executiveSummary) {
      if (appTypeResult.confidence === "high") {
        executiveSummary = `This system appears to be a **${appTypeResult.label}**. The analysis identifies the following key business-facing capabilities and workflows.`;
      } else if (appTypeResult.confidence === "medium") {
        executiveSummary = `This system appears to provide **${appTypeResult.label}** functionality. The analysis identifies business capabilities and workflows below; however, full domain context should be validated with stakeholders.`;
      } else {
        executiveSummary = appTypeResult.label;
      }
    }
  }

  // ── LLM enrichment: Gap Analysis ───────────────────────────────────
  // Generated by GitHub Copilot
  /**
   * Uses LLM to compare documented capabilities vs actual code evidence
   * and highlight what's missing or inconsistent.
   */
  let llmGapAnalysis: string | undefined;
  {
    const docCaps = rawCapabilities.slice(0, 12).join(", ");
    const apiEvidenceCount = (staticResult.apiCatalog || []).length;
    const flowCount = (runtime?.technicalSequenceFlows || []).length;
    const entityCount = entityCandidates.length;
    const weakAreas = (business?.missingOrWeakAreas || [])
      .slice(0, 5)
      .map((w: Record<string, unknown>) => w.issue)
      .join("; ");

    const gapPrompt = [
      "Review the following software analysis for completeness gaps.",
      "",
      `Documented capabilities: ${docCaps || "none"}`,
      `API endpoints found: ${apiEvidenceCount}`,
      `Runtime flows inferred: ${flowCount}`,
      `Domain entities: ${entityCount}`,
      `Known weak areas: ${weakAreas || "none"}`,
      "",
      "Identify up to 3 gaps where the documentation might be incomplete or where evidence doesn't fully support the claims.",
      "Format as a brief markdown bullet list.",
      "",
      "Return raw JSON only (no markdown fences):",
      `{ "executiveSummary": "<markdown bullet list of gaps>" }`,
    ].join("\n");

    try {
      const gapRaw = await invokeA2AModel(
        "You are a documentation quality reviewer. Identify gaps between documented capabilities and code evidence.",
        gapPrompt,
        400
      );
      const gapParsed = parseJsonFromLLM<{ executiveSummary?: string }>(gapRaw);
      if (gapParsed?.executiveSummary) llmGapAnalysis = gapParsed.executiveSummary;
    } catch (e) {
      console.error("[documentation] LLM gap analysis failed:", e);
    }
  }

  const sections = [
    {
      title: "Executive Summary",
      body: [
        executiveSummary,
        "",
        `Repository: ${repo.repoPath || "unspecified"}`,
        `Generated from repository analysis using static code patterns and inferred semantics.`,
      ].join("\n"),
    },
    {
      title: "Actors",
      body: actors_section,
    },
    {
      title: "Business Capabilities",
      body: capabilities_section,
    },
    {
      title: "Functional Workflows",
      body: workflowBlocks.join("\n"),
    },
    {
      title: "Business Rules",
      body: toBulletList(businessRules, "No explicit business rules inferred."),
    },
    {
      title: "System Interactions",
      body: [
        "The platform coordinates user-facing features through API and component layers. Inferred interaction patterns follow standard web application design with frontend-to-service communication.",
        "",
        toTable(["Area", "Observation"], systemInteractionRows),
      ].join("\n"),
    },
    {
      title: "Assumptions and Open Questions",
      body: toBulletList(assumptions, "No assumptions captured."),
    },
    ...(llmGapAnalysis
      ? [
        {
          title: "Gap Analysis",
          body: llmGapAnalysis,
        },
      ]
      : []),
    {
      title: "Technical Appendix",
      body: [
        "### Functional Module Overview",
        llmModuleOverview ||
        `No Bedrock enrichment available; using deterministic module evidence below.${bedrockError ? ` Last Bedrock error: ${bedrockError}` : ""
        }`,
        "",
        "### Architecture Layers",
        layeredArchitectureSection,
        "",
        "### Module Catalog",
        keyModuleSummaries || detailedModuleSummaries || "No module details available.",
        "",
        "### Dependency Hotspots",
        hotspotRows.length ? toTable(["Module", "Why Critical", "Dependent Features"], hotspotRows) : "No dependency hotspots detected.",
        "",
        "### API Endpoints",
        apiRows.length ? toTable(["Method", "Path", "Source"], apiRows) : "No API signatures detected.",
        "",
        "### State Transitions",
        stateRows.length ? toTable(["State", "Transition", "Source"], stateRows) : "No state transitions detected.",
        "",
        "### Components",
        componentRows.length ? toTable(["File"], componentRows) : "No component files detected.",
        "",
        "### Services",
        serviceRows.length ? toTable(["File"], serviceRows) : "No service files detected.",
        "",
        "### SQL / Data Usage",
        sqlRows.length ? toTable(["File", "Snippet"], sqlRows) : "No SQL snippets detected.",
        "",
        "### Entity Candidates",
        toBulletList(entityCandidates.slice(0, 100).map((e) => safeText(e)), "No entity candidates detected."),
      ].join("\n"),
    },
  ];

  return {
    summary: executiveSummary,
    sections,
    documentationMarkdown: `# Functional Specification\n\n${executiveSummary}\n\n${toMarkdown(sections)}`,
  };
};

const server = new BaseAgentServer(card);
server.registerTask("synthesize_documentation", synthesizeDocumentation as (input: Record<string, unknown>) => Promise<Record<string, unknown>>);

const port = Number(process.env.PORT || 4205);
server.start(port);
