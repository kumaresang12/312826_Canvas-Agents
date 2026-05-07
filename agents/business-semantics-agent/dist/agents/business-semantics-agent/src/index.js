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
    name: "business-semantics-agent",
    version: "2.0.0",
    description: "Maps technical evidence into business-facing semantics",
    supportedTasks: ["infer_business_semantics"],
};
const CONFIDENCE_SCORE = {
    low: 1,
    medium: 2,
    high: 3,
};
const TECHNICAL_STOP_WORDS = new Set([
    "component",
    "components",
    "service",
    "services",
    "module",
    "modules",
    "controller",
    "controllers",
    "dto",
    "model",
    "models",
    "entity",
    "entities",
    "layout",
    "shared",
    "common",
    "utils",
    "utility",
    "helpers",
    "index",
    "main",
    "core",
    "app",
    "src",
    "id",
    "slug",
    "type",
    "data",
    "list",
    "item",
    "items",
    "page",
    "pages",
    "container",
    "widgets",
    "widget",
    "button",
    "badge",
    "header",
    "footer",
    "sidebar",
    "card",
]);
const ACTION_WORDS = new Set([
    "create",
    "update",
    "delete",
    "remove",
    "view",
    "browse",
    "list",
    "search",
    "find",
    "read",
    "write",
    "login",
    "signin",
    "sign",
    "register",
    "signup",
    "reset",
    "password",
    "profile",
    "manage",
    "review",
    "approve",
    "reject",
    "moderation",
    "notification",
    "auth",
    "session",
    "admin",
]);
const splitWords = (input) => {
    return input
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/[._\-/\\()\[\]{}:]+/g, " ")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
};
const singularize = (word) => {
    if (word.endsWith("ies") && word.length > 3)
        return `${word.slice(0, -3)}y`;
    if (word.endsWith("ses") && word.length > 3)
        return word.slice(0, -2);
    if (word.endsWith("s") && !word.endsWith("ss") && word.length > 3)
        return word.slice(0, -1);
    return word;
};
const pluralize = (word) => {
    if (word.endsWith("y") && word.length > 2)
        return `${word.slice(0, -1)}ies`;
    if (word.endsWith("s"))
        return word;
    return `${word}s`;
};
const toTitle = (value) => value
    .split(/\s+/)
    .filter(Boolean)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join(" ");
const isProbablyTechnicalArtifact = (text) => {
    const lower = text.toLowerCase().trim();
    if (/(header|footer|sidebar|button|badge|avatar|layout|card)/i.test(lower)) {
        return true;
    }
    return TECHNICAL_STOP_WORDS.has(lower);
};
const uniqueSorted = (items) => Array.from(new Set(items.filter(Boolean))).sort((a, b) => a.localeCompare(b));
const maxConfidence = (a, b) => CONFIDENCE_SCORE[a] >= CONFIDENCE_SCORE[b] ? a : b;
const collectDomainNouns = (staticResult, runtimeResult) => {
    const sources = [
        ...(staticResult.entityCandidates || []),
        ...((staticResult.keyModules || []).map((m) => m.module)),
        ...((staticResult.dependencyGraph || []).map((d) => d.file)),
        ...((runtimeResult.technicalSequenceFlows || []).map((f) => `${f.name} ${f.entryPoint || ""}`)),
    ];
    const score = new Map();
    for (const src of sources) {
        for (const token of splitWords(src)) {
            const clean = singularize(token);
            if (clean.length < 3 ||
                ACTION_WORDS.has(clean) ||
                TECHNICAL_STOP_WORDS.has(clean) ||
                isProbablyTechnicalArtifact(clean)) {
                continue;
            }
            score.set(clean, (score.get(clean) || 0) + 1);
        }
    }
    return Array.from(score.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([noun]) => noun)
        .slice(0, 8);
};
// Detect specific business domains from repository evidence
const detectDomains = (staticResult, runtimeResult) => {
    const domains = new Map();
    const allText = [
        ...(staticResult.entityCandidates || []),
        ...((staticResult.keyModules || []).map((m) => m.module)),
        ...((staticResult.dependencyGraph || []).map((d) => d.file)),
        ...((staticResult.apiCatalog || []).map((a) => `${a.method} ${a.path}`)),
        ...((runtimeResult.technicalSequenceFlows || []).map((f) => `${f.name} ${f.trigger || ""} ${f.entryPoint || ""}`)),
    ].join(" ").toLowerCase();
    // Q&A Domain
    const qaMatch = allText.match(/(question|answer|ask|qa|q\s*&\s*a)/gi) || [];
    if (qaMatch.length >= 3) {
        domains.set("Q&A", {
            name: "Q&A & Knowledge Sharing",
            evidence: qaMatch.slice(0, 3),
            confidence: qaMatch.length >= 5 ? "high" : "medium",
        });
    }
    // Blogs Domain
    const blogMatch = allText.match(/(blog|post|article|publish|writer|author)/gi) || [];
    if (blogMatch.length >= 3) {
        domains.set("Blogs", {
            name: "Blogs & Publishing",
            evidence: blogMatch.slice(0, 3),
            confidence: blogMatch.length >= 5 ? "high" : "medium",
        });
    }
    // Tags/Topics/Search Domain
    const tagsMatch = allText.match(/(tag|topic|category|label|filter|search)/gi) || [];
    if (tagsMatch.length >= 3) {
        domains.set("TagsTopics", {
            name: "Search, Tags & Topics",
            evidence: tagsMatch.slice(0, 3),
            confidence: tagsMatch.length >= 5 ? "high" : "medium",
        });
    }
    // Notifications Domain
    const notifMatch = allText.match(/(notification|notify|alert|event|subscribe)/gi) || [];
    if (notifMatch.length >= 2) {
        domains.set("Notifications", {
            name: "Notifications & Preferences",
            evidence: notifMatch.slice(0, 2),
            confidence: notifMatch.length >= 4 ? "high" : "medium",
        });
    }
    // Moderation Domain
    const modMatch = allText.match(/(moderation|moderat|review|report|flag|approve|reject)/gi) || [];
    if (modMatch.length >= 2) {
        domains.set("Moderation", {
            name: "Governance & Administration",
            evidence: modMatch.slice(0, 2),
            confidence: modMatch.length >= 4 ? "high" : "medium",
        });
    }
    // Analytics/Admin Domain
    const analyticsMatch = allText.match(/(analytics|analytics|dashboard|report|admin|statistic)/gi) || [];
    if (analyticsMatch.length >= 2) {
        domains.set("Analytics", {
            name: "Analytics & Administration",
            evidence: analyticsMatch.slice(0, 2),
            confidence: analyticsMatch.length >= 4 ? "high" : "medium",
        });
    }
    return domains;
};
// Generate domain-specific capabilities based on detected domains
const generateDomainSpecificCapabilities = (domainName, confidence, evidence) => {
    const signals = [];
    if (domainName === "Q&A") {
        signals.push({ capability: "Browse questions", domain: "Content Management", confidence, evidence });
        signals.push({ capability: "View question details", domain: "Content Management", confidence, evidence });
        signals.push({ capability: "Ask question", domain: "Content Management", confidence, evidence });
        signals.push({ capability: "Browse answers", domain: "Content Management", confidence: "medium", evidence });
        signals.push({ capability: "Write answer", domain: "Content Management", confidence: "medium", evidence });
    }
    else if (domainName === "Blogs") {
        signals.push({ capability: "Browse blog posts", domain: "Content Management", confidence, evidence });
        signals.push({ capability: "View blog post details", domain: "Content Management", confidence, evidence });
        signals.push({ capability: "Create or edit blog post", domain: "Content Management", confidence, evidence });
        signals.push({ capability: "Publish blog post", domain: "Content Management", confidence: "medium", evidence });
        signals.push({ capability: "Manage blog drafts", domain: "Content Management", confidence: "medium", evidence });
    }
    else if (domainName === "TagsTopics") {
        signals.push({ capability: "Browse tags", domain: "Content Organization", confidence, evidence });
        signals.push({ capability: "Browse topics", domain: "Content Organization", confidence, evidence });
        signals.push({ capability: "Search content", domain: "Content Organization", confidence, evidence });
        signals.push({ capability: "Filter by tags", domain: "Content Organization", confidence: "medium", evidence });
    }
    else if (domainName === "Notifications") {
        signals.push({ capability: "View notifications", domain: "Notifications & Preferences", confidence, evidence });
        signals.push({ capability: "Mark notifications as read", domain: "Notifications & Preferences", confidence: "medium", evidence });
        signals.push({ capability: "Update notification preferences", domain: "Notifications & Preferences", confidence: "medium", evidence });
    }
    else if (domainName === "Moderation") {
        signals.push({ capability: "Review moderation queue", domain: "Governance & Administration", confidence, evidence });
        signals.push({ capability: "Approve content", domain: "Governance & Administration", confidence: "medium", evidence });
        signals.push({ capability: "Reject flagged items", domain: "Governance & Administration", confidence: "medium", evidence });
    }
    else if (domainName === "Analytics") {
        signals.push({ capability: "View analytics dashboard", domain: "Analytics & Administration", confidence, evidence });
        signals.push({ capability: "Review operational reports", domain: "Analytics & Administration", confidence: "medium", evidence });
    }
    return signals;
};
const inferCapabilitySignals = (staticResult, runtimeResult) => {
    const signals = [];
    const detectedDomains = detectDomains(staticResult, runtimeResult);
    const addSignal = (capability, domain, confidence, evidence) => {
        if (!capability || isProbablyTechnicalArtifact(capability))
            return;
        signals.push({ capability, domain, confidence, evidence });
    };
    // Add detected domain-specific capabilities with high priority
    for (const [key, domain] of detectedDomains) {
        const domainSignals = generateDomainSpecificCapabilities(key, domain.confidence, `evidence: ${domain.evidence.join(", ")}`);
        signals.push(...domainSignals);
    }
    // Runtime flows are highest-value evidence for cross-domain capabilities
    for (const flow of runtimeResult.technicalSequenceFlows || []) {
        const flowText = `${flow.name} ${flow.trigger || ""} ${flow.entryPoint || ""} ${(flow.serviceMethodsConfirmed || []).join(" ")}`.toLowerCase();
        const conf = flow.confidence === "high" ? "high" : flow.confidence === "medium" ? "medium" : "low";
        // Universal capabilities detected from flows
        if (/login|sign.?in|auth/.test(flowText))
            addSignal("Log in", "User & Access", conf, `runtime flow: ${flow.name}`);
        if (/register|sign.?up|signup/.test(flowText))
            addSignal("Register account", "User & Access", conf, `runtime flow: ${flow.name}`);
        if (/forgot|reset/.test(flowText) && /password/.test(flowText)) {
            addSignal("Reset password", "User & Access", conf, `runtime flow: ${flow.name}`);
        }
        if (/profile|account.?settings/.test(flowText)) {
            addSignal("Maintain profile", "User & Access", conf, `runtime flow: ${flow.name}`);
        }
        if (/mark.*read|read.*status/.test(flowText)) {
            addSignal("Mark notifications as read", "Notifications & Preferences", conf, `runtime flow: ${flow.name}`);
        }
        if (/notification/.test(flowText)) {
            addSignal("View notifications", "Notifications & Preferences", conf, `runtime flow: ${flow.name}`);
        }
        if (/moderation|review|report|approve|reject/.test(flowText) || flow.flowType === "review-moderation") {
            addSignal("Review moderation queue", "Governance & Administration", conf, `runtime flow: ${flow.name}`);
        }
        if (/admin|user.?management|manage.?users/.test(flowText)) {
            addSignal("Manage users", "Governance & Administration", conf, `runtime flow: ${flow.name}`);
        }
        if (/analytics|dashboard|report/.test(flowText)) {
            addSignal("View analytics dashboard", "Analytics & Administration", conf, `runtime flow: ${flow.name}`);
        }
    }
    // API catalog hints - map routes to domain-specific capabilities
    for (const api of staticResult.apiCatalog || []) {
        const route = `${api.method} ${api.path}`.toLowerCase();
        const method = (api.method || "GET").toUpperCase();
        // Check for domain-specific routes
        if (/\/questions?|\/qa|\/answers?|\/ask/.test(route)) {
            if (method === "GET" && /\/:|\{.*\}/.test(api.path)) {
                addSignal("View question details", "Content Management", "high", `api route: ${api.method} ${api.path}`);
            }
            else if (method === "GET") {
                addSignal("Browse questions", "Content Management", "high", `api route: ${api.method} ${api.path}`);
            }
            else if (method === "POST") {
                addSignal("Ask question", "Content Management", "high", `api route: ${api.method} ${api.path}`);
            }
        }
        else if (/\/answers?/.test(route)) {
            if (method === "GET")
                addSignal("Browse answers", "Content Management", "high", `api route: ${api.method} ${api.path}`);
            if (method === "POST")
                addSignal("Write answer", "Content Management", "high", `api route: ${api.method} ${api.path}`);
        }
        else if (/\/blogs?|\/posts?|\/articles?|\/publish/.test(route)) {
            if (method === "GET" && /\/:|\{.*\}/.test(api.path)) {
                addSignal("View blog post details", "Content Management", "high", `api route: ${api.method} ${api.path}`);
            }
            else if (method === "GET") {
                addSignal("Browse blog posts", "Content Management", "high", `api route: ${api.method} ${api.path}`);
            }
            else if (method === "POST" || method === "PUT") {
                addSignal("Create or edit blog post", "Content Management", "high", `api route: ${api.method} ${api.path}`);
            }
        }
        else if (/\/tags?|\/topics?|\/categories?/.test(route)) {
            if (method === "GET")
                addSignal("Browse tags", "Content Organization", "high", `api route: ${api.method} ${api.path}`);
        }
        else if (/\/search|\/filter/.test(route)) {
            addSignal("Search content", "Content Organization", "high", `api route: ${api.method} ${api.path}`);
        }
        else if (/\/notifications?/.test(route)) {
            if (method === "GET")
                addSignal("View notifications", "Notifications & Preferences", "high", `api route: ${api.method} ${api.path}`);
            if (method === "PUT" || method === "PATCH")
                addSignal("Update notification preferences", "Notifications & Preferences", "high", `api route: ${api.method} ${api.path}`);
        }
        else if (/\/moderation|\/review|\/flag/.test(route)) {
            if (method === "GET")
                addSignal("Review moderation queue", "Governance & Administration", "high", `api route: ${api.method} ${api.path}`);
            if (method === "PUT" || method === "PATCH")
                addSignal("Approve content", "Governance & Administration", "high", `api route: ${api.method} ${api.path}`);
        }
        else if (/\/analytics|\/dashboard|\/reports?/.test(route)) {
            addSignal("View analytics dashboard", "Analytics & Administration", "high", `api route: ${api.method} ${api.path}`);
        }
        // Generic auth routes
        if (/login|sign.?in|auth/.test(route))
            addSignal("Log in", "User & Access", "high", `api route: ${api.method} ${api.path}`);
        if (/register|signup|sign.?up/.test(route))
            addSignal("Register account", "User & Access", "high", `api route: ${api.method} ${api.path}`);
        if (/reset/.test(route) && /password/.test(route))
            addSignal("Reset password", "User & Access", "high", `api route: ${api.method} ${api.path}`);
        if (/profile|account|user.*settings/.test(route))
            addSignal("Maintain profile", "User & Access", "medium", `api route: ${api.method} ${api.path}`);
    }
    // Runtime workflow transitions to lifecycle semantics
    for (const wf of runtimeResult.workflowStateTransitions || []) {
        const w = wf.workflow.toLowerCase();
        if (/auth|session/.test(w))
            addSignal("Log in", "User & Access", "medium", `workflow transition: ${wf.workflow}`);
        if (/notification/.test(w))
            addSignal("View notifications", "Notifications & Preferences", "high", `workflow transition: ${wf.workflow}`);
        if (/moderation|review|report/.test(w))
            addSignal("Review moderation queue", "Governance & Administration", "high", `workflow transition: ${wf.workflow}`);
        if (/admin|user/.test(w))
            addSignal("Manage users", "Governance & Administration", "medium", `workflow transition: ${wf.workflow}`);
    }
    return signals;
};
const summarizeSystemPurpose = (capabilities, detectedDomains) => {
    const domainKeys = Array.from(detectedDomains.keys());
    const hasQA = domainKeys.includes("Q&A");
    const hasBlogs = domainKeys.includes("Blogs");
    const hasModeration = domainKeys.includes("Moderation");
    const hasAnalytics = domainKeys.includes("Analytics");
    // Specific purpose based on detected domains
    if (hasQA && hasBlogs) {
        return "This is a platform supporting multiple content types (questions, answers, and blog publishing) with collaborative knowledge sharing and integrated governance controls.";
    }
    if (hasQA) {
        return "This is a question and answer platform enabling users to ask questions, discover answers, and share knowledge with moderation and governance support.";
    }
    if (hasBlogs) {
        return "This is a publishing platform enabling users to create, author, and publish content with discovery and administration features.";
    }
    if (hasModeration && hasAnalytics) {
        return "This platform supports user-generated content with comprehensive moderation, governance, and analytics capabilities for administrative oversight.";
    }
    // Generic fallback based on capabilities
    const hasAuth = capabilities.some((c) => /log in|register|password|profile/i.test(c));
    const hasDiscovery = capabilities.some((c) => /browse|view|search|tag|topic/i.test(c));
    const hasMutation = capabilities.some((c) => /create|edit|publish|write|update|remove/i.test(c));
    const hasGov = capabilities.some((c) => /moderation|manage users|analytics|approve|reject/i.test(c));
    const hasNotif = capabilities.some((c) => /notification/i.test(c));
    if (hasAuth && hasDiscovery && hasMutation && hasGov) {
        return "This application provides authenticated user access to content discovery, creation, and sharing with integrated governance, moderation, and administrative controls.";
    }
    if (hasAuth && hasDiscovery && hasMutation) {
        return "This application enables authenticated users to discover, view, and create or modify content across the platform.";
    }
    if (hasAuth && (hasDiscovery || hasMutation)) {
        return "This application provides account-based access to content operations including discovery and create/update workflows.";
    }
    if (hasDiscovery && hasNotif) {
        return "This application centers on content discovery with integrated notification and user preference management.";
    }
    return "This application implements multi-user workflows with access management, content operations, and various business processes.";
};
const deriveProcessCandidates = (capabilities) => {
    const processSet = new Set();
    if (capabilities.some((c) => /register account/i.test(c)))
        processSet.add("User onboarding");
    if (capabilities.some((c) => /log in|reset password/i.test(c)))
        processSet.add("Authentication");
    if (capabilities.some((c) => /reset password/i.test(c)))
        processSet.add("Password recovery");
    if (capabilities.some((c) => /maintain profile/i.test(c)))
        processSet.add("Profile maintenance");
    if (capabilities.some((c) => /view notifications/i.test(c)))
        processSet.add("Notification review");
    if (capabilities.some((c) => /mark.*read/i.test(c)))
        processSet.add("Notification read status management");
    if (capabilities.some((c) => /review moderation queue/i.test(c)))
        processSet.add("Moderation review and resolution");
    if (capabilities.some((c) => /manage users/i.test(c)))
        processSet.add("User administration");
    if (capabilities.some((c) => /search content|filter by/i.test(c)))
        processSet.add("Search and discovery");
    // Domain-specific process candidates based on detected content types
    if (capabilities.some((c) => /question/i.test(c))) {
        processSet.add("Question and answer discovery");
    }
    if (capabilities.some((c) => /answer/i.test(c))) {
        processSet.add("Answer discovery and contribution");
    }
    if (capabilities.some((c) => /blog|post|article/i.test(c))) {
        processSet.add("Content authoring and publishing");
    }
    if (capabilities.some((c) => /publish/i.test(c))) {
        processSet.add("Content publication workflow");
    }
    if (capabilities.some((c) => /browse tags|browse topics/i.test(c))) {
        processSet.add("Content categorization and browsing");
    }
    if (capabilities.some((c) => /approve content|reject flagged/i.test(c))) {
        processSet.add("Content governance and approval");
    }
    if (capabilities.some((c) => /view analytics dashboard/i.test(c))) {
        processSet.add("Operational analytics and reporting");
    }
    // Generic fallback patterns
    const hasBrowse = capabilities.some((c) => /browse /i.test(c));
    const hasViewDetail = capabilities.some((c) => /view .* details/i.test(c));
    const hasCreate = capabilities.some((c) => /create |edit |write |publish/i.test(c));
    const hasUpdateOrRemove = capabilities.some((c) => /update |remove |reject /i.test(c));
    if (hasBrowse && hasViewDetail) {
        processSet.add("Content discovery and exploration");
    }
    if (hasCreate && (hasBrowse || hasViewDetail)) {
        processSet.add("Content creation and discovery");
    }
    if (hasUpdateOrRemove) {
        processSet.add("Content lifecycle management");
    }
    if (processSet.size === 0) {
        processSet.add("Core application interaction");
    }
    return uniqueSorted(Array.from(processSet));
};
const deriveBusinessRules = (staticResult, runtimeResult, capabilities) => {
    const rules = new Set();
    const dependencyFiles = (staticResult.dependencyGraph || []).map((d) => d.file.toLowerCase());
    const hasGuard = dependencyFiles.some((f) => /guard|auth-guard|canactivate/.test(f));
    const hasRoleSignals = dependencyFiles.some((f) => /role|permission|admin|moderator/.test(f));
    const hasAuthCapability = capabilities.some((c) => /log in|register|password|profile/i.test(c));
    // Authentication and access rules
    if (hasGuard || hasAuthCapability) {
        rules.add("Certain routes appear restricted to authenticated users.");
    }
    if (hasRoleSignals || capabilities.some((c) => /review moderation queue|manage users/i.test(c))) {
        rules.add("Moderation and administration operations appear role-protected.");
    }
    // Content lifecycle rules
    if (capabilities.some((c) => /draft|manage.*draft/i.test(c))) {
        rules.add("Content likely follows draft-to-published lifecycle states.");
    }
    if (capabilities.some((c) => /publish/i.test(c)) && !capabilities.some((c) => /draft/i.test(c))) {
        rules.add("Content publishing decision gates may exist before visibility.");
    }
    // Moderation rules
    if (capabilities.some((c) => /approve|reject.*flagged/i.test(c))) {
        rules.add("Flagged or reported items likely move through pending-to-resolved review states.");
    }
    // Notification rules
    if (capabilities.some((c) => /mark.*read|notification/i.test(c))) {
        rules.add("Notifications support read/unread state tracking and user preference management.");
    }
    // Content ownership/permissions
    if (capabilities.some((c) => /create|ask question|write answer|edit|publish/i.test(c)) && capabilities.some((c) => /edit|update/i.test(c))) {
        rules.add("Users likely can edit or modify their own contributions.");
    }
    // Workflow state transitions from runtime evidence
    for (const wf of runtimeResult.workflowStateTransitions || []) {
        const name = wf.workflow.toLowerCase();
        if (/moderation|report|flag/.test(name)) {
            rules.add("Content moderation follows clear pending-to-resolved decision workflows.");
            continue;
        }
        if (/notification/.test(name)) {
            rules.add("Notifications track read/unread state with optional lifecycle.");
            continue;
        }
        if (/auth|session|login/.test(name)) {
            rules.add("Session state distinguishes authenticated and unauthenticated user access.");
            continue;
        }
        if (/draft|publish|state|lifecycle/.test(name)) {
            rules.add("Content entities follow explicit multi-state authoring and publication lifecycle.");
            continue;
        }
        if ((wf.states || []).length >= 2) {
            rules.add("Primary domain entities appear to follow explicit multi-state lifecycle transitions.");
        }
    }
    if (capabilities.some((c) => /maintain profile|update notification/i.test(c))) {
        rules.add("Users likely control personal settings and preferences within authenticated areas.");
    }
    if (rules.size === 0) {
        rules.add("Business rules could not be confidently inferred; route guards, role checks, and lifecycle patterns may exist outside analyzed signals.");
    }
    return uniqueSorted(Array.from(rules));
};
const deriveActors = (capabilities, staticResult, runtimeResult) => {
    const actors = [];
    const depFiles = (staticResult.dependencyGraph || []).map((d) => d.file.toLowerCase());
    const flowTexts = (runtimeResult.technicalSequenceFlows || []).map((f) => `${f.name} ${f.trigger || ""}`.toLowerCase());
    const addActor = (actor, capabilityPatterns, evidence) => {
        const matched = capabilities.filter((c) => capabilityPatterns.some((re) => re.test(c)));
        if (matched.length === 0)
            return;
        const confidence = evidence.length >= 3 ? "high" : evidence.length >= 2 ? "medium" : "low";
        actors.push({ actor, capabilities: uniqueSorted(matched), confidence, evidence: uniqueSorted(evidence) });
    };
    // Guest/unauthenticated user - can browse, search, view, and register/login
    addActor("Guest user", [
        /register account|sign.?up/i,
        /log in|sign.?in/i,
        /reset password/i,
        /browse /i,
        /view .* details/i,
        /search content|filter/i,
    ], [
        ...flowTexts.filter((t) => /login|register|forgot|reset|browse|search|detail|view|tag|topic/.test(t)).map((t) => `runtime flow: ${t}`),
        ...depFiles.filter((f) => /auth|login|register|public|landing/.test(f)).map((f) => `code signal: ${f}`),
    ].slice(0, 5));
    // Authenticated user - can create, edit, publish, update, maintain account
    addActor("Authenticated user", [
        /create |edit |write |publish|ask |browse /i,
        /update |remove /i,
        /maintain profile/i,
        /view notifications/i,
        /search content|filter/i,
        /mark.*read/i,
    ], [
        ...flowTexts.filter((t) => /profile|create|edit|publish|update|delete|notification|submit|workflow/.test(t)).map((t) => `runtime flow: ${t}`),
        ...depFiles.filter((f) => /profile|notification|content|workflow|state|auth/.test(f)).map((f) => `code signal: ${f}`),
    ].slice(0, 5));
    // Moderator - can review and manage flagged content and reports
    addActor("Moderator", [/review moderation queue|approve|reject .*(flagged|item)/i], [
        ...flowTexts.filter((t) => /moderation|review|report|flag|approve|reject/.test(t)).map((t) => `runtime flow: ${t}`),
        ...depFiles.filter((f) => /moderat|report|review|flag|approve/.test(f)).map((f) => `code signal: ${f}`),
    ].slice(0, 4));
    // Admin - can manage users, perform system operations, view analytics
    addActor("Admin", [
        /manage users/i,
        /view analytics|review operational/i,
        /review moderation queue|approve|reject/i,
    ], [
        ...flowTexts.filter((t) => /admin|user management|dashboard|analytics|configuration/.test(t)).map((t) => `runtime flow: ${t}`),
        ...depFiles.filter((f) => /admin|role|permission|user.*management|config/.test(f)).map((f) => `code signal: ${f}`),
    ].slice(0, 4));
    return actors;
};
const inferBusinessSemantics = async (input) => {
    (0, base_agent_1.requireInputFields)(input, ["staticCodeAnalysis", "runtimeBehaviorInference"]);
    await (0, bedrock_1.warmupA2AModel)();
    const staticResult = (input.staticCodeAnalysis || {});
    const runtimeResult = (input.runtimeBehaviorInference || {});
    const detectedDomains = detectDomains(staticResult, runtimeResult);
    const rawSignals = inferCapabilitySignals(staticResult, runtimeResult);
    // Aggregate capability signals by capability name and keep strongest confidence.
    const capabilityMap = new Map();
    for (const signal of rawSignals) {
        const existing = capabilityMap.get(signal.capability);
        if (!existing) {
            capabilityMap.set(signal.capability, {
                domain: signal.domain,
                confidence: signal.confidence,
                evidence: new Set([signal.evidence]),
            });
        }
        else {
            existing.confidence = maxConfidence(existing.confidence, signal.confidence);
            existing.evidence.add(signal.evidence);
            capabilityMap.set(signal.capability, existing);
        }
    }
    // Fallback to avoid empty capability list when there is any runtime/static evidence.
    if (capabilityMap.size === 0 &&
        ((runtimeResult.technicalSequenceFlows || []).length > 0 || (staticResult.dependencyGraph || []).length > 0)) {
        capabilityMap.set("Explore application content", {
            domain: "Content Management",
            confidence: "low",
            evidence: new Set(["fallback from repository structure signals"]),
        });
    }
    const domainMap = new Map();
    for (const [capability, detail] of capabilityMap.entries()) {
        const existing = domainMap.get(detail.domain) || [];
        existing.push(capability);
        domainMap.set(detail.domain, existing);
    }
    const businessCapabilitiesByDomain = Array.from(domainMap.entries())
        .map(([domain, capabilities]) => ({
        domain,
        capabilities: uniqueSorted(capabilities),
    }))
        .sort((a, b) => a.domain.localeCompare(b.domain));
    const businessCapabilities = uniqueSorted(businessCapabilitiesByDomain.flatMap((d) => d.capabilities));
    const processCandidates = deriveProcessCandidates(businessCapabilities);
    const actorMapping = deriveActors(businessCapabilities, staticResult, runtimeResult);
    const businessRuleInterpretations = deriveBusinessRules(staticResult, runtimeResult, businessCapabilities);
    const highConfidenceCapabilities = Array.from(capabilityMap.entries())
        .filter(([, v]) => v.confidence === "high")
        .map(([k]) => k);
    const mediumConfidenceCapabilities = Array.from(capabilityMap.entries())
        .filter(([, v]) => v.confidence === "medium")
        .map(([k]) => k);
    const inferredRouteFlows = (runtimeResult.technicalSequenceFlows || [])
        .filter((f) => !f.routeConfirmed)
        .map((f) => f.name);
    const partialServiceFlows = (runtimeResult.technicalSequenceFlows || [])
        .filter((f) => (f.serviceMethodsConfirmed || []).length === 0)
        .map((f) => f.name);
    const hasBackendChain = (runtimeResult.technicalSequenceFlows || []).some((f) => f.flowType === "backend-chain");
    const missingOrWeakAreas = [];
    if (inferredRouteFlows.length > 0) {
        missingOrWeakAreas.push({
            issue: `${inferredRouteFlows.length} flow(s) use inferred entry mapping (not directly route-confirmed).`,
            whyItMatters: "Business capabilities tied to those flows may describe the right intent but wrong page context.",
            affectedFlows: inferredRouteFlows.slice(0, 6),
            suggestedNextRefinement: "Inspect route configuration and verify route-to-page mappings for those flows.",
        });
    }
    if (partialServiceFlows.length > 0) {
        missingOrWeakAreas.push({
            issue: `${partialServiceFlows.length} flow(s) have partial service-method evidence.`,
            whyItMatters: "Capabilities for those flows are inferred from naming and flow intent, not full method-level confirmation.",
            affectedFlows: partialServiceFlows.slice(0, 6),
            suggestedNextRefinement: "Inspect page component submit handlers and service methods to confirm business action boundaries.",
        });
    }
    if (!hasBackendChain && (runtimeResult.technicalSequenceFlows || []).length > 0) {
        missingOrWeakAreas.push({
            issue: "Frontend-dominant evidence: backend transaction intent is only partially visible.",
            whyItMatters: "Some business semantics may miss validation, policy, or workflow steps implemented server-side.",
            suggestedNextRefinement: "Add backend controller/service artifacts or API contract details to strengthen semantics.",
        });
    }
    if (mediumConfidenceCapabilities.length > 0) {
        missingOrWeakAreas.push({
            issue: `${mediumConfidenceCapabilities.length} capability(ies) inferred with medium confidence from naming and structure evidence.`,
            whyItMatters: "Product-level interpretation may be directionally correct but not fully explicit in source behavior.",
            affectedFlows: mediumConfidenceCapabilities.slice(0, 4),
            suggestedNextRefinement: "Review domain service method names and route labels for explicit business vocabulary.",
        });
    }
    const confidenceNotes = [
        `${businessCapabilities.length} business capabilities identified across ${businessCapabilitiesByDomain.length} domains.`,
        `${highConfidenceCapabilities.length} capabilities are strongly supported by runtime flow or route evidence.`,
        `${mediumConfidenceCapabilities.length} capabilities are medium-confidence inferences from static structure and naming.`,
        `${detectedDomains.size} specific business domain(s) detected in repository structure.`,
        `${(runtimeResult.technicalSequenceFlows || []).length} runtime flow(s) were translated into process-level semantics.`,
    ];
    const heuristicSystemPurpose = summarizeSystemPurpose(businessCapabilities, detectedDomains);
    // LLM enrichment: replace keyword-lookup systemPurpose and refine capabilities with semantic understanding
    let systemPurpose = heuristicSystemPurpose;
    let llmRefinedCapabilities;
    let primaryDomain;
    const entitySample = (staticResult.entityCandidates || []).slice(0, 15).join(", ") || "none";
    const apiSample = (staticResult.apiCatalog || []).slice(0, 10).map((a) => `${a.method} ${a.path}`).join(", ") || "none";
    const serviceSample = (staticResult.keyModules || [])
        .filter((m) => m.role === "service" || m.role === "model" || m.role === "route")
        .slice(0, 10)
        .map((m) => m.module)
        .join(", ") || "none";
    const flowSample = (runtimeResult.technicalSequenceFlows || []).slice(0, 6).map((f) => f.name).join(", ") || "none";
    const heuristicCapSample = businessCapabilities.slice(0, 15).join(", ");
    const llmSemanticsPrompt = [
        "Technical signals extracted from a codebase:",
        `Entity names: ${entitySample}`,
        `API endpoints: ${apiSample}`,
        `Service/model modules: ${serviceSample}`,
        `Inferred flows: ${flowSample}`,
        `Keyword-matched capabilities (may be incomplete): ${heuristicCapSample}`,
        "",
        "Based on these signals:",
        "1. Write a precise 1-sentence system purpose that describes what this software does for its users.",
        "2. List 5-12 accurate business capabilities (verb phrases, e.g. 'Manage product catalogue').",
        "3. Identify the primary business domain (e.g. 'E-commerce', 'HR Management', 'Developer tooling').",
        "",
        "Return raw JSON only (no markdown fences):",
        `{ "systemPurpose": "<sentence>", "refinedCapabilities": ["<cap1>", "<cap2>"], "primaryDomain": "<domain>" }`,
    ].join("\n");
    const llmSemanticsRaw = await (0, bedrock_1.invokeA2AModel)("You analyse software systems and describe their business purpose and capabilities for product managers and stakeholders. Be precise and concise.", llmSemanticsPrompt, 600);
    const llmSemanticsParsed = (0, bedrock_1.parseJsonFromLLM)(llmSemanticsRaw);
    if (llmSemanticsParsed?.systemPurpose)
        systemPurpose = llmSemanticsParsed.systemPurpose;
    if (Array.isArray(llmSemanticsParsed?.refinedCapabilities) && llmSemanticsParsed.refinedCapabilities.length > 0) {
        llmRefinedCapabilities = llmSemanticsParsed.refinedCapabilities;
    }
    if (llmSemanticsParsed?.primaryDomain)
        primaryDomain = llmSemanticsParsed.primaryDomain;
    return {
        systemPurpose,
        businessCapabilitiesByDomain,
        businessCapabilities,
        processCandidates,
        actorMapping,
        businessRuleInterpretations,
        missingOrWeakAreas,
        confidenceNotes,
        llmRefinedCapabilities,
        primaryDomain,
    };
};
const server = new base_agent_1.BaseAgentServer(card);
server.registerTask("infer_business_semantics", inferBusinessSemantics);
const port = Number(process.env.PORT || 4204);
server.start(port);
