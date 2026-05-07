"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const dotenv_1 = __importDefault(require("dotenv"));
const path_1 = __importDefault(require("path"));
const base_agent_1 = require("../../../shared/base-agent");
const bedrock_1 = require("../../../shared/bedrock");
dotenv_1.default.config({ path: path_1.default.resolve(__dirname, "../../../../.env") });
const card = {
    name: "diagram-generation-agent",
    version: "2.1.0",
    description: "Generates evidence-based Mermaid diagrams and skips unsupported diagram types",
    supportedTasks: ["generate_diagrams"],
};
const TECHNICAL_ENTITY_NOISE = new Set([
    "component",
    "components",
    "service",
    "services",
    "module",
    "modules",
    "layout",
    "header",
    "footer",
    "sidebar",
    "button",
    "card",
    "widget",
    "page",
    "controller",
    "route",
    "routes",
    "helper",
    "helpers",
    "util",
    "utils",
    "index",
    "main",
    "api",
    "request",
    "response",
    "payload",
    "result",
    "config",
    "state",
    "data",
    "client",
]);
const PREFERRED_DOMAIN_ENTITIES = new Set([
    "user",
    "question",
    "answer",
    "blog post",
    "blogpost",
    "comment",
    "tag",
    "topic",
    "notification",
    "moderation case",
    "moderationcase",
]);
const GENERIC_ENTITY_BLOCKLIST = new Set([
    "api",
    "client",
    "data",
    "config",
    "request",
    "response",
    "payload",
    "result",
    "state",
    "router",
    "route",
]);
const CANONICAL_DOMAIN_ENTITIES = [
    { entity: "User", patterns: [/\buser(s)?\b/i, /\baccount(s)?\b/i, /\bmember(s)?\b/i] },
    { entity: "Question", patterns: [/\bquestion(s)?\b/i, /\bqna\b/i] },
    { entity: "Answer", patterns: [/\banswer(s)?\b/i, /\breply|replies\b/i] },
    { entity: "Tag", patterns: [/\btag(s)?\b/i, /\blabel(s)?\b/i] },
    { entity: "Topic", patterns: [/\btopic(s)?\b/i, /\bcategory|categories\b/i] },
    { entity: "Comment", patterns: [/\bcomment(s)?\b/i, /\bdiscussion(s)?\b/i] },
    { entity: "Notification", patterns: [/\bnotification(s)?\b/i, /\balert(s)?\b/i] },
    { entity: "Blog Post", patterns: [/\bblog\s*post(s)?\b/i, /\bpost(s)?\b/i] },
];
const unique = (items) => Array.from(new Set(items.filter(Boolean)));
const safeNode = (value) => value.replace(/[^a-zA-Z0-9_]/g, "_");
const basenameNoExt = (filePath) => {
    const base = filePath.split("/").pop() || filePath;
    return base.replace(/\.[^.]+$/, "");
};
const title = (value) => {
    const spaced = value.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[._\-/]+/g, " ");
    return spaced
        .split(/\s+/)
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ");
};
const stripConfidenceNoise = (value) => value
    .replace(/\((?:low|medium|high)?\s*confidence[^)]*\)/gi, "")
    .replace(/\[(?:low|medium|high)?\s*confidence[^\]]*\]/gi, "")
    .replace(/\((?:inferred|unconfirmed|estimated|likely)[^)]*\)/gi, "")
    .replace(/\[(?:inferred|unconfirmed|estimated|likely)[^\]]*\]/gi, "")
    .replace(/\b(inferred|unconfirmed|estimated|likely)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
const stripUncertaintyLabelNoise = (value) => value
    .replace(/not\s+directly\s+confirmed\s+from\s+route\s+config/gi, "")
    .replace(/not\s+directly\s+confirmed/gi, "")
    .replace(/uncertain|unknown|possibly|potentially/gi, "")
    .replace(/\busage\b/gi, "")
    .replace(/[()\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const sanitizeExternalLabel = (value) => {
    const raw = title(basenameNoExt(value));
    const normalized = raw
        .replace(/\b(Login|Logout|Fetch|Load|Create|Update|Delete|Post|Get|Put|Patch|Remove)\b/gi, "")
        .replace(/\bService\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();
    return normalized || "External System";
};
const isLikelyMethodLike = (value) => {
    const v = value.toLowerCase();
    return /\.|\(|\)|login|fetch|get|post|put|patch|delete|update|create/.test(v);
};
const inferFlowPrimaryPage = (flow) => {
    const flowText = `${flow.name} ${flow.trigger || ""} ${flow.entryPoint || ""} ${(flow.steps || []).join(" ")} ${(flow.result || []).join(" ")}`.toLowerCase();
    if (/forgot|reset/.test(flowText) && /password/.test(flowText))
        return "Forgot Password Page";
    if (/register|sign.?up|create\s+account/.test(flowText))
        return "Register Page";
    if (/login|sign.?in|authenticate/.test(flowText))
        return "Login Page";
    return "Page";
};
const toReadableParticipant = (value, fallback, flow, role = "component") => {
    const inferredPage = flow ? inferFlowPrimaryPage(flow) : "Page";
    if (!value)
        return role === "component" ? inferredPage : fallback;
    const base = basenameNoExt(stripUncertaintyLabelNoise(stripConfidenceNoise(value)));
    const cleaned = title(base)
        .replace(/\bComponent\b/gi, "")
        .replace(/\bPage\b/gi, " Page")
        .replace(/\bService\b/gi, " Service")
        .replace(/\bNot\b|\bDirectly\b|\bConfirmed\b|\bFrom\b|\bRoute\b|\bConfig\b/gi, "")
        .replace(/\bUsage\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();
    const genericOrNoisy = !cleaned || /^(service|application service|unknown|page)$/i.test(cleaned) || /not directly confirmed/i.test(cleaned);
    if (genericOrNoisy) {
        if (role === "component")
            return inferredPage;
        return /login|register|sign.?in|sign.?up|auth|password/i.test(`${flow?.name || ""} ${flow?.trigger || ""}`)
            ? "Auth Service"
            : fallback;
    }
    return cleaned;
};
const inferOutcomeText = (flow) => {
    const resultText = (flow.result || []).join(" ").toLowerCase();
    const evidenceText = (flow.evidence || []).join(" ").toLowerCase();
    const flowText = `${flow.name} ${flow.trigger || ""} ${flow.entryPoint || ""} ${(flow.steps || []).join(" ")} ${evidenceText}`.toLowerCase();
    if (/register|sign.?up/.test(resultText + " " + flowText)) {
        const autoLoginConfirmed = /auto\s*login|automatically\s+log\s*in|sign(?:ed)?\s*in\s+after\s+register|session\s+created\s+after\s+register/.test(`${resultText} ${evidenceText}`);
        return autoLoginConfirmed ? "registration successful and user signed in" : "registration successful";
    }
    if (/forgot|reset/.test(resultText + " " + flowText) && /password/.test(resultText + " " + flowText)) {
        if (/email|mail/.test(resultText + " " + flowText))
            return "email reset flow initiated";
        return "reset request accepted";
    }
    if (/login|sign.?in|authenticate/.test(resultText + " " + flowText))
        return "login success";
    if (/navigate|router|redirect/.test(resultText) || /navigate|router|redirect/.test(flowText)) {
        if (/home|dashboard/.test(resultText + " " + flowText))
            return "navigate to home";
        return "navigate to next page";
    }
    if (/notification/.test(resultText + " " + flowText))
        return "render notifications";
    if (/blog/.test(resultText + " " + flowText) && /detail|view/.test(resultText + " " + flowText))
        return "load blog details";
    if (/question/.test(resultText + " " + flowText) && /detail|view/.test(resultText + " " + flowText))
        return "load question details";
    if (/error|fail|invalid|denied/.test(resultText + " " + flowText))
        return "show validation/error feedback";
    if (/list|fetch|load/.test(resultText + " " + flowText))
        return "render fetched data";
    return "update UI with response";
};
const hasExplicitRouteChange = (flow) => {
    const explicitNavigationSignals = [
        flow.trigger || "",
        flow.entryPoint || "",
        ...(flow.steps || []),
        ...(flow.result || []),
        ...(flow.evidence || []),
    ]
        .join(" ")
        .toLowerCase();
    return /router\.navigate|history\.push|navigate\s+to|redirect\s+to|route\s+updated|route\s+change/.test(explicitNavigationSignals);
};
const isForgotPasswordFlow = (flow) => {
    const text = `${flow.name} ${flow.trigger || ""} ${flow.entryPoint || ""} ${(flow.steps || []).join(" ")} ${(flow.result || []).join(" ")}`.toLowerCase();
    return /forgot|reset/.test(text) && /password/.test(text);
};
const extractModelEntityNames = (files) => {
    const candidates = files
        .filter((f) => /\b(model|models|schema|schemas|entity|entities)\b/i.test(f))
        .map((f) => basenameNoExt(f))
        .map((n) => n.replace(/\b(model|schema|entity)\b/gi, "").replace(/[._-]+/g, " ").trim())
        .map((n) => title(n))
        .filter((n) => n.length > 2);
    return unique(candidates);
};
const inferExternalSystems = (staticResult, repoType) => {
    const labels = [];
    const evidence = [];
    const add = (label, reason) => {
        if (!label)
            return;
        labels.push(label);
        evidence.push(reason);
    };
    const snippets = staticResult.notableSnippets || [];
    for (const snippet of snippets) {
        const text = `${snippet.file} ${snippet.snippet}`.toLowerCase();
        if (/process\.env\.[a-z0-9_]*(api|base|url)/i.test(text) || /https?:\/\//.test(text)) {
            if (/stripe/.test(text))
                add("Stripe", `snippet:${snippet.file}`);
            else if (/auth0|oauth/.test(text))
                add("OAuth Provider", `snippet:${snippet.file}`);
            else if (/firebase/.test(text))
                add("Firebase", `snippet:${snippet.file}`);
            else if (/sendgrid|smtp|mailgun/.test(text))
                add("Email Service", `snippet:${snippet.file}`);
            else if (/twilio/.test(text))
                add("Twilio", `snippet:${snippet.file}`);
            else if (/s3|bucket|storage/.test(text))
                add("Object Storage", `snippet:${snippet.file}`);
            else if (/redis/.test(text))
                add("Redis", `snippet:${snippet.file}`);
            else if (/kafka|rabbitmq|sqs/.test(text))
                add("Message Queue", `snippet:${snippet.file}`);
            else if (/api/.test(text))
                add("External API", `snippet:${snippet.file}`);
        }
    }
    for (const summary of staticResult.serviceHttpSummary || []) {
        const purpose = `${summary.likelyPurpose} ${summary.serviceFile} ${(summary.endpointExamples || []).join(" ")}`.toLowerCase();
        if (!summary.usesHttpClient || !summary.urlPathEvidenceFound)
            continue;
        if (/stripe|payment|billing/.test(purpose))
            add("Payment Gateway", `service:${summary.serviceFile}`);
        else if (/auth0|oauth|identity|auth/.test(purpose))
            add("Identity Provider", `service:${summary.serviceFile}`);
        else if (/notification|email|sms|message/.test(purpose))
            add("Notification Service", `service:${summary.serviceFile}`);
        else if (/search|elastic|algolia/.test(purpose))
            add("Search Service", `service:${summary.serviceFile}`);
        else if (/api|backend/.test(purpose) && repoType === "frontend")
            add("Backend API", `service:${summary.serviceFile}`);
    }
    const uniqueLabels = unique(labels);
    return {
        labels: uniqueLabels,
        evidence: evidence.slice(0, 8),
        inferredFrontendApi: repoType === "frontend" && uniqueLabels.length === 0,
    };
};
const hasFrontendOnlyEvidence = (repoType, staticResult) => {
    const hasApiRoutes = (staticResult.apiCatalog || []).length > 0;
    return repoType === "frontend" && !hasApiRoutes;
};
const isPlaceholderState = (value) => /previous|unknown|state\s*\d+|step\s*\d+/i.test(value);
const getConfidenceFromEvidence = (count) => {
    if (count >= 4)
        return "high";
    if (count >= 2)
        return "medium";
    return "low";
};
const getConfidenceFromSources = (evidence, options) => {
    if (options?.forceLow)
        return "low";
    const sourceKinds = new Set(evidence.map((item) => item.split(":")[0]));
    if ((options?.allowHigh ?? false) && evidence.length >= 4 && sourceKinds.size >= 2)
        return "high";
    if (evidence.length >= 2)
        return "medium";
    return "low";
};
const inferRepoType = (files) => {
    const all = files.join(" ").toLowerCase();
    const hasFrontend = /\.component\.ts|\.tsx|\.jsx|pages\/|components\//.test(all);
    const hasBackend = /controllers?\/|routes?\/|server\.ts|app\.ts|express|nestjs/.test(all);
    const hasInfra = /dockerfile|terraform|\.tf\b|kubernetes|helm|ansible|cloudformation/.test(all);
    const hasCli = /\bbin\/|cli|command|yargs|commander/.test(all);
    const hasLibrarySignals = /index\.ts|lib\/|src\//.test(all) && !hasBackend && !hasFrontend;
    if (hasInfra)
        return "infra";
    if (hasFrontend && hasBackend)
        return "fullstack";
    if (hasFrontend)
        return "frontend";
    if (hasBackend)
        return "backend";
    if (hasCli)
        return "cli";
    if (hasLibrarySignals)
        return "library";
    return "unknown";
};
const isDomainEntity = (name) => {
    const lower = name.toLowerCase().trim();
    if (!lower || lower.length < 3)
        return false;
    if (GENERIC_ENTITY_BLOCKLIST.has(lower))
        return false;
    if (TECHNICAL_ENTITY_NOISE.has(lower))
        return false;
    for (const token of TECHNICAL_ENTITY_NOISE) {
        if (lower.includes(token))
            return false;
    }
    return true;
};
const gatherDomainEntitiesFromSignals = (staticResult, runtime, business) => {
    const signalTexts = [
        ...(staticResult.entityCandidates || []),
        ...(staticResult.symbolGraph || []).flatMap((edge) => [edge.from, edge.to, edge.relation]),
        ...(runtime.technicalSequenceFlows || []).flatMap((flow) => [
            flow.name,
            flow.trigger || "",
            flow.entryPoint || "",
            ...(flow.steps || []),
            ...((flow.result || [])),
        ]),
        ...(business.businessCapabilities || []),
        ...(business.processCandidates || []),
    ].map((x) => String(x || ""));
    const inferred = [];
    for (const rule of CANONICAL_DOMAIN_ENTITIES) {
        if (signalTexts.some((text) => rule.patterns.some((pattern) => pattern.test(text)))) {
            inferred.push(rule.entity);
        }
    }
    return unique(inferred);
};
const inferDomainRelationships = (entities, staticResult, runtime, business) => {
    const entitySet = new Set(entities.map((e) => e.toLowerCase()));
    const relationEvidence = [];
    const links = new Set();
    const sources = [
        ...(staticResult.symbolGraph || []).map((edge) => ({
            tag: `symbol:${edge.relation}`,
            text: `${edge.from} ${edge.to} ${edge.relation}`.toLowerCase(),
        })),
        ...(runtime.technicalSequenceFlows || []).map((flow) => ({
            tag: `flow:${flow.name}`,
            text: `${flow.name} ${flow.trigger || ""} ${flow.entryPoint || ""} ${(flow.steps || []).join(" ")} ${(flow.result || []).join(" ")}`.toLowerCase(),
        })),
        ...(business.processCandidates || []).map((p) => ({ tag: "process", text: p.toLowerCase() })),
        ...(business.businessCapabilities || []).map((c) => ({ tag: "capability", text: c.toLowerCase() })),
    ];
    const supportsPair = (left, right) => {
        const l = left.toLowerCase();
        const r = right.toLowerCase();
        const hit = sources.find((src) => src.text.includes(l) && src.text.includes(r));
        return hit ? hit.tag : null;
    };
    const addLinkIfSupported = (from, to) => {
        if (!entitySet.has(from.toLowerCase()) || !entitySet.has(to.toLowerCase()) || from === to)
            return;
        const support = supportsPair(from, to);
        if (!support)
            return;
        links.add(`${safeNode(from)} --> ${safeNode(to)}`);
        relationEvidence.push(`relation:${from}->${to} via ${support}`);
    };
    addLinkIfSupported("Question", "Answer");
    addLinkIfSupported("Question", "Tag");
    addLinkIfSupported("Question", "Topic");
    addLinkIfSupported("Question", "Comment");
    addLinkIfSupported("Answer", "Comment");
    addLinkIfSupported("User", "Question");
    addLinkIfSupported("User", "Answer");
    addLinkIfSupported("User", "Comment");
    addLinkIfSupported("Tag", "Topic");
    return {
        links: Array.from(links),
        relationEvidence: unique(relationEvidence),
    };
};
const generateDiagrams = async (input) => {
    (0, base_agent_1.requireInputFields)(input, ["staticCodeAnalysis"]);
    await (0, bedrock_1.warmupA2AModel)();
    const staticResult = (input.staticCodeAnalysis || {});
    const runtime = (input.runtimeBehaviorInference || {});
    const business = (input.businessSemantics || {});
    const files = (staticResult.dependencyGraph || []).map((d) => d.file);
    const repoType = inferRepoType(files);
    const diagrams = [];
    const skipped = [];
    // 1) System Context Diagram
    const actors = unique((business.actorMapping || []).map((a) => a.actor));
    const inferredExternal = inferExternalSystems(staticResult, repoType);
    const externalSignals = [...inferredExternal.labels];
    if (hasFrontendOnlyEvidence(repoType, staticResult) && externalSignals.length === 0) {
        externalSignals.push("Backend API (inferred)");
    }
    const inferredConsumers = [];
    if (actors.length === 0) {
        if (repoType === "library")
            inferredConsumers.push("Developer Consumer");
        if (repoType === "cli")
            inferredConsumers.push("Operator");
        if (repoType === "backend")
            inferredConsumers.push("Client Application");
    }
    const contextActors = actors.length > 0 ? actors : inferredConsumers;
    const contextEvidence = [
        ...contextActors.map((a) => `actor:${a}`),
        ...inferredExternal.evidence,
        ...(externalSignals.includes("Backend API (inferred)") ? ["inferred:frontend-only-without-explicit-backend-system"] : []),
        ...((staticResult.apiCatalog || []).slice(0, 2).map((a) => `api:${a.method} ${a.path}`)),
    ];
    if (contextActors.length > 0) {
        const appNode = repoType === "library" ? "Library" : repoType === "cli" ? "CLI App" : "Application";
        const mermaidLines = [
            "flowchart LR",
            `  BOUNDARY[${appNode} Boundary]`,
            `  APP[${appNode}]`,
            "  BOUNDARY -.contains.-> APP",
        ];
        contextActors.slice(0, 4).forEach((actor, i) => {
            mermaidLines.push(`  ACT${i}[${actor}] --> APP`);
        });
        externalSignals.slice(0, 4).forEach((ext, i) => {
            mermaidLines.push(`  APP --> EXT${i}[${title(ext)}]`);
        });
        diagrams.push({
            type: "system-context",
            description: externalSignals.length > 0
                ? "Shows actors/consumers, the application boundary, and evidence-backed external systems or inferred backend boundary."
                : "Shows actors/consumers and the application boundary; no external systems were confirmed.",
            mermaid: mermaidLines.join("\n"),
            evidence: contextEvidence.slice(0, 8),
            confidence: getConfidenceFromSources(contextEvidence, {
                allowHigh: externalSignals.length > 0 && !externalSignals.includes("Backend API (inferred)"),
            }),
        });
    }
    else {
        skipped.push({
            type: "system-context",
            reason: "No actor/consumer evidence found for this repository type, so a context boundary would be misleading",
        });
    }
    // 2) Architecture Diagram
    const layers = staticResult.architectureLayers || [];
    if (layers.length >= 2) {
        const lines = ["flowchart TB"];
        const evidence = [];
        layers.slice(0, 6).forEach((layer, index) => {
            const id = `L${index}`;
            lines.push(`  ${id}[${layer.layer}]`);
            evidence.push(`layer:${layer.layer}`);
            layer.exampleFiles.slice(0, 2).forEach((f) => evidence.push(`file:${f}`));
            if (index > 0) {
                lines.push(`  L${index - 1} --> ${id}`);
            }
        });
        diagrams.push({
            type: "architecture",
            description: "Layered architecture derived from static architecture-layer evidence.",
            mermaid: lines.join("\n"),
            evidence: evidence.slice(0, 10),
            confidence: getConfidenceFromSources(evidence, { allowHigh: layers.length >= 3 }),
        });
    }
    else {
        skipped.push({
            type: "architecture",
            reason: "Insufficient architecture layer evidence (need at least 2 layers with example files)",
        });
    }
    // 3) Sequence Diagrams (high value only)
    const candidateFlows = (runtime.technicalSequenceFlows || []).filter((f) => f.routeConfirmed && f.componentConfirmed && (f.serviceMethodsConfirmed || []).length > 0);
    if (candidateFlows.length > 0) {
        for (const flow of candidateFlows.slice(0, 3)) {
            const actor = /cron|batch|job/i.test(flow.trigger || "") ? "System" : "User";
            const componentRaw = flow.entryPoint || flow.steps.find((s) => /component|page|controller/i.test(s)) || flow.steps[0];
            const serviceMethod = (flow.serviceMethodsConfirmed || [])[0];
            const serviceCarrierRaw = flow.servicePath?.find((s) => /service/i.test(s)) ||
                flow.steps.find((s) => /service/i.test(s)) ||
                "ApplicationService";
            const component = toReadableParticipant(componentRaw, "Page", flow, "component");
            const serviceCarrier = toReadableParticipant(serviceCarrierRaw, "Service", flow, "service");
            const outcome = inferOutcomeText(flow);
            const hasNavigation = flow.routeConfirmed && hasExplicitRouteChange(flow);
            const allowRouterParticipant = !isForgotPasswordFlow(flow) || hasNavigation;
            const evidence = [
                `flow:${flow.name}`,
                `trigger:${flow.trigger || "unknown"}`,
                `entry:${flow.entryPoint || "unknown"}`,
                `serviceMethod:${serviceMethod}`,
                ...(flow.routeConfirmed ? ["route:confirmed"] : []),
                ...(flow.componentConfirmed ? ["component:confirmed"] : []),
                ...((flow.evidence || []).slice(0, 2)),
            ].filter(Boolean);
            const seq = [
                "sequenceDiagram",
                `  participant ${safeNode(actor)} as ${actor}`,
                `  participant ${safeNode(component)} as ${component}`,
                `  participant ${safeNode(serviceCarrier)} as ${serviceCarrier}`,
                "  participant HttpClient",
                ...(allowRouterParticipant && hasNavigation ? ["  participant Router"] : []),
                `  ${safeNode(actor)}->>${safeNode(component)}: ${flow.trigger || flow.name}`,
                `  ${safeNode(component)}->>${safeNode(serviceCarrier)}: ${serviceMethod}()`,
                `  ${safeNode(serviceCarrier)}->>HttpClient: request`,
                `  HttpClient-->>${safeNode(serviceCarrier)}: response`,
                `  ${safeNode(serviceCarrier)}-->>${safeNode(component)}: ${outcome}`,
                ...(allowRouterParticipant && hasNavigation
                    ? [`  ${safeNode(component)}->>Router: ${outcome}`, `  Router-->>${safeNode(actor)}: route updated`]
                    : [`  ${safeNode(component)}-->>${safeNode(actor)}: ${outcome}`]),
            ].join("\n");
            diagrams.push({
                type: "sequence",
                description: `Real runtime flow for ${flow.name} using confirmed component and service method evidence.`,
                mermaid: seq,
                evidence: evidence.slice(0, 8),
                confidence: flow.confidence === "high" && evidence.length >= 5 && hasNavigation
                    ? "high"
                    : flow.confidence === "high" || flow.confidence === "medium"
                        ? "medium"
                        : "low",
            });
        }
    }
    else {
        skipped.push({
            type: "sequence",
            reason: "No runtime flows meet strict criteria (routeConfirmed + componentConfirmed + confirmed serviceMethods)",
        });
    }
    // 4) Domain Model Diagram (entities only)
    const entityCandidates = unique((staticResult.entityCandidates || []).filter(isDomainEntity)).map((e) => title(e));
    const modelEntities = extractModelEntityNames(files).filter(isDomainEntity);
    const inferredFromSignals = gatherDomainEntitiesFromSignals(staticResult, runtime, business).filter(isDomainEntity);
    const filteredCandidates = entityCandidates.filter((e) => !/^(Api|Client|Data|Config|Request|Response|Payload|Result|State|Router|Route)$/i.test(e));
    const sortedEntities = unique([...modelEntities, ...filteredCandidates]).sort((a, b) => {
        const aPreferred = PREFERRED_DOMAIN_ENTITIES.has(a.toLowerCase()) ? 0 : 1;
        const bPreferred = PREFERRED_DOMAIN_ENTITIES.has(b.toLowerCase()) ? 0 : 1;
        return aPreferred - bPreferred || a.localeCompare(b);
    });
    const entities = unique([...sortedEntities, ...inferredFromSignals]).filter(isDomainEntity);
    if (entities.length >= 2) {
        const entitySet = new Set(entities.map((e) => e.replace(/\s+/g, "").toLowerCase()));
        const symbolLinks = unique((staticResult.symbolGraph || [])
            .filter((edge) => {
            const from = basenameNoExt(edge.from).replace(/\s+/g, "").toLowerCase();
            const to = basenameNoExt(edge.to).replace(/\s+/g, "").toLowerCase();
            return entitySet.has(from) && entitySet.has(to) && from !== to;
        })
            .map((edge) => `${title(basenameNoExt(edge.from))} --> ${title(basenameNoExt(edge.to))}`));
        const inferredRelations = inferDomainRelationships(entities, staticResult, runtime, business);
        const links = unique([...symbolLinks, ...inferredRelations.links]);
        const lines = [
            "classDiagram",
            ...entities.slice(0, 10).map((e) => `  class ${safeNode(e)}`),
            ...links.slice(0, 10).map((l) => `  ${l}`),
        ];
        const evidence = [
            ...modelEntities.slice(0, 4).map((e) => `model-file-entity:${e}`),
            ...entityCandidates.slice(0, 4).map((e) => `entity-candidate:${e}`),
            ...inferredFromSignals.slice(0, 4).map((e) => `signal-entity:${e}`),
            ...links.slice(0, 4).map((l) => `relation:${l}`),
            ...inferredRelations.relationEvidence.slice(0, 4),
        ];
        diagrams.push({
            type: "domain-model",
            description: "Domain model based on real entity candidates and symbol relationships.",
            mermaid: lines.join("\n"),
            evidence,
            confidence: getConfidenceFromSources(evidence, {
                allowHigh: modelEntities.length >= 2 && links.length > 0,
            }),
        });
    }
    else {
        skipped.push({
            type: "domain-model",
            reason: "No sufficiently strong model/entity evidence for domain objects after filtering technical and generic names",
        });
    }
    // 5) Workflow / State Diagram
    const workflowTransitions = runtime.workflowStateTransitions || [];
    if (workflowTransitions.length > 0) {
        const wf = workflowTransitions[0];
        const transitions = wf.transitions || [];
        const meaningfulTransitions = transitions.filter((t) => !isPlaceholderState(t.from) && !isPlaceholderState(t.to) && title(t.from) !== title(t.to));
        if (meaningfulTransitions.length >= 2 && unique(wf.states || []).length >= 2) {
            const lines = [
                "stateDiagram-v2",
                ...meaningfulTransitions
                    .slice(0, 12)
                    .map((t) => `  ${safeNode(title(t.from))} --> ${safeNode(title(t.to))}: ${t.trigger}`),
            ];
            const evidence = [
                `workflow:${wf.workflow}`,
                ...meaningfulTransitions.slice(0, 6).map((t) => `transition:${t.from}->${t.to} via ${t.trigger}`),
            ];
            diagrams.push({
                type: "workflow-state",
                description: `State lifecycle diagram for workflow: ${wf.workflow}.`,
                mermaid: lines.join("\n"),
                evidence,
                confidence: getConfidenceFromSources(evidence, { allowHigh: meaningfulTransitions.length >= 3 }),
            });
        }
        else {
            skipped.push({
                type: "workflow-state",
                reason: "Workflow states exist but do not show enough meaningful transition progression for a reliable lifecycle diagram",
            });
        }
    }
    else {
        const stateTransitions = runtime.stateTransitions || [];
        const groupedBySource = new Map();
        for (const transition of stateTransitions) {
            const key = transition.source || "unknown";
            const existing = groupedBySource.get(key) || [];
            existing.push(transition);
            groupedBySource.set(key, existing);
        }
        const bestSourceGroup = Array.from(groupedBySource.values()).sort((a, b) => b.length - a.length)[0] || [];
        if (bestSourceGroup.length >= 2) {
            const uniqueStates = unique(bestSourceGroup.flatMap((s) => [s.state, s.transition]).map((v) => title(v)));
            const weakTransitionSignals = stateTransitions.filter((s) => isPlaceholderState(s.state) || isPlaceholderState(s.transition));
            if (weakTransitionSignals.length === 0 && uniqueStates.length >= 2) {
                const lines = [
                    "stateDiagram-v2",
                    ...bestSourceGroup
                        .slice(0, 12)
                        .map((s) => `  ${safeNode(title(s.state))} --> ${safeNode(title(s.transition))}: ${basenameNoExt(s.source)}`),
                ];
                const evidence = bestSourceGroup
                    .slice(0, 6)
                    .map((s) => `state:${s.state} transition:${s.transition} source:${s.source}`);
                diagrams.push({
                    type: "workflow-state",
                    description: "State lifecycle inferred from runtime state transition evidence.",
                    mermaid: lines.join("\n"),
                    evidence,
                    confidence: getConfidenceFromSources(evidence, { allowHigh: false }),
                });
            }
            else {
                skipped.push({
                    type: "workflow-state",
                    reason: "State assignments were detected, but they do not establish a reliable multi-step lifecycle progression",
                });
            }
        }
        else {
            skipped.push({
                type: "workflow-state",
                reason: "No source shows enough repeated state-transition evidence to support a lifecycle diagram",
            });
        }
    }
    // LLM enrichment: replace generic descriptions with business-audience explanations for each diagram
    if (diagrams.length > 0) {
        const diagramSummary = diagrams
            .map((d) => `Type: ${d.type}\nCurrent description: ${d.description}\nConfidence: ${d.confidence}\nEvidence (sample): ${d.evidence.slice(0, 3).join(", ")}`)
            .join("\n\n");
        const llmDiagramPrompt = [
            "Architecture diagrams generated from codebase analysis:",
            "",
            diagramSummary,
            "",
            "For each diagram, rewrite the description as 1-2 sentences aimed at a business or product audience.",
            "Use plain language — avoid file names, framework names, or code terms.",
            "Preserve the diagram type exactly as given.",
            "",
            "Return raw JSON only (no markdown fences):",
            `[{ "type": "<exact type>", "description": "<business-audience description>" }]`,
        ].join("\n");
        const llmDiagramRaw = await (0, bedrock_1.invokeA2AModel)("You write clear, jargon-free descriptions of software architecture diagrams for product managers and business stakeholders.", llmDiagramPrompt, 500);
        const llmDiagramParsed = (0, bedrock_1.parseJsonFromLLM)(llmDiagramRaw);
        if (Array.isArray(llmDiagramParsed)) {
            for (const enriched of llmDiagramParsed) {
                const target = diagrams.find((d) => d.type === enriched.type);
                if (target && enriched.description) {
                    target.description = enriched.description;
                }
            }
        }
    }
    return {
        diagrams,
        skippedDiagrams: skipped,
    };
};
const server = new base_agent_1.BaseAgentServer(card);
server.registerTask("generate_diagrams", generateDiagrams);
const port = Number(process.env.PORT || 4206);
server.start(port);
