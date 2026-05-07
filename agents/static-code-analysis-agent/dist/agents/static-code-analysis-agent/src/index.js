"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const dotenv_1 = __importDefault(require("dotenv"));
const path_1 = __importDefault(require("path"));
const base_agent_1 = require("../../../shared/base-agent");
const bedrock_1 = require("../../../shared/bedrock");
const repo_utils_1 = require("../../../shared/repo-utils");
dotenv_1.default.config({ path: path_1.default.resolve(__dirname, "../../../../.env") });
const card = {
    name: "static-code-analysis-agent",
    version: "1.0.0",
    description: "Heuristic static analysis for symbols, routes, entities, SQL, and events",
    supportedTasks: ["analyze_static_code"],
};
const CODE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".java", ".py", ".go", ".sql"];
const parseImports = (content) => {
    const imports = [];
    const importRegex = /import\s+[^;]+from\s+["']([^"']+)["']/g;
    const requireRegex = /require\(["']([^"']+)["']\)/g;
    for (const match of content.matchAll(importRegex)) {
        imports.push(match[1]);
    }
    for (const match of content.matchAll(requireRegex)) {
        imports.push(match[1]);
    }
    return Array.from(new Set(imports));
};
const parseServerRoutes = (content, source) => {
    const routes = [];
    const sourceLower = source.toLowerCase();
    const backendEvidence = /controller|routes?|server|api/i.test(sourceLower) || /express\(|fastify\(|@controller|router\./i.test(content);
    if (!backendEvidence) {
        return routes;
    }
    const routeRegex = /\.(get|post|put|delete|patch)\s*\(\s*["'`]([^"'`]+)["'`]/gi;
    for (const match of content.matchAll(routeRegex)) {
        routes.push({ method: match[1].toUpperCase(), path: match[2], source });
    }
    return routes;
};
const parseHttpApis = (content, source) => {
    const apis = [];
    // Build a field→staticPath map from class field declarations that compose URLs.
    // Handles patterns like:
    //   private readonly apiUrl = `${environment.apiBaseUrl}/blogs`   → apiUrl → "/blogs"
    //   private apiUrl = environment.apiBaseUrl + '/auth'             → apiUrl → "/auth"
    const fieldPathMap = new Map();
    // Template literal: field = `${something}/path`
    const fieldTemplateDeclRegex = /(?:private|protected|public|readonly|\bconst\b|\blet\b|\bvar\b)\s+(?:readonly\s+)?(\w+)\s*=\s*`\$\{[^}]+\}(\/[^`]*)`/g;
    for (const m of content.matchAll(fieldTemplateDeclRegex)) {
        if (m[2])
            fieldPathMap.set(m[1], m[2].replace(/`/g, ""));
    }
    // Concatenation: field = something + '/path'
    const fieldConcatDeclRegex = /(?:private|protected|public|readonly|\bconst\b|\blet\b|\bvar\b)\s+(?:readonly\s+)?(\w+)\s*=\s*\S+\s*\+\s*["'`](\/[^"'`]*)["'`]/g;
    for (const m of content.matchAll(fieldConcatDeclRegex)) {
        if (m[2])
            fieldPathMap.set(m[1], m[2]);
    }
    /** Resolve a template literal body to a concrete path using fieldPathMap. */
    const resolveTemplate = (tmpl) => {
        let resolved = tmpl;
        // Step 1: replace known field references (${this.apiUrl} → /blogs)
        // Keep unknowns intact so Step 2 can normalise them.
        resolved = resolved.replace(/\$\{(?:this\.)?(\w+)\}/g, (full, name) => {
            const mapped = fieldPathMap.get(name);
            return mapped !== undefined ? mapped : full;
        });
        // Step 2: remaining ${...} are dynamic path parameters — normalise to :param
        resolved = resolved.replace(/\$\{[^}]+\}/g, ":param");
        // Collapse any accidental double-slashes produced by prefix + empty suffix
        resolved = resolved.replace(/\/\//g, "/");
        // Only accept if it starts with / or http
        if (!resolved.startsWith("/") && !resolved.startsWith("http"))
            return null;
        return resolved;
    };
    // HTTP method suffix: optional generic type params like .get<T>(...) before the opening paren
    // e.g. this.http.get<PaginatedResponse<any>>(`${this.apiUrl}`)
    // [^(]* captures <PaginatedResponse<any>> without consuming the opening paren
    const genericTypeAndParen = "(?:<[^(]*>)?\\s*\\(\\s*";
    // Template literal HTTP calls: this.http.get(`${this.apiUrl}/path`)
    const templateHttpRegex = new RegExp(`\\b(?:this\\.)?http\\.(get|post|put|delete|patch)${genericTypeAndParen}\`([^\`]*)\``, "gi");
    for (const m of content.matchAll(templateHttpRegex)) {
        const resolved = resolveTemplate(m[2]);
        if (resolved)
            apis.push({ method: m[1].toUpperCase(), path: resolved, source });
    }
    // String literal Angular HttpClient: this.http.get('/api/x') or this.http.get<T>('/api/x')
    const httpClientRegex = new RegExp(`\\b(?:this\\.)?http\\.(get|post|put|delete|patch)${genericTypeAndParen}["']([^"']+)["']`, "gi");
    for (const m of content.matchAll(httpClientRegex)) {
        apis.push({ method: m[1].toUpperCase(), path: m[2], source });
    }
    // fetch('/api/x', { method: 'POST' })
    const fetchRegex = /\bfetch\s*\(\s*["'`]([^"'`]+)["'`](?:\s*,\s*\{[^}]*method\s*:\s*["'`](GET|POST|PUT|DELETE|PATCH)["'`])?/gi;
    for (const m of content.matchAll(fetchRegex)) {
        apis.push({ method: (m[2] || "GET").toUpperCase(), path: m[1], source });
    }
    // axios.post('/api/x') style
    const axiosRegex = /\baxios\.(get|post|put|delete|patch)\s*\(\s*["'`]([^"'`]+)["'`]/gi;
    for (const m of content.matchAll(axiosRegex)) {
        apis.push({ method: m[1].toUpperCase(), path: m[2], source });
    }
    // Request builders: request({ method: 'GET', url: '/api/x' })
    const requestBuilderRegex = /\brequest\s*\(\s*\{[^}]*method\s*:\s*["'`](GET|POST|PUT|DELETE|PATCH)["'`][^}]*url\s*:\s*["'`]([^"'`]+)["'`]/gi;
    for (const m of content.matchAll(requestBuilderRegex)) {
        apis.push({ method: m[1].toUpperCase(), path: m[2], source });
    }
    return apis;
};
const parseSymbols = (content, source) => {
    const symbols = [];
    const fnRegex = /function\s+([a-zA-Z0-9_]+)/g;
    const classRegex = /class\s+([a-zA-Z0-9_]+)/g;
    for (const match of content.matchAll(fnRegex)) {
        symbols.push({ from: source, to: match[1], relation: "important_symbol" });
    }
    for (const match of content.matchAll(classRegex)) {
        symbols.push({ from: source, to: match[1], relation: "important_symbol" });
    }
    return symbols;
};
const parseSqlUsage = (content, source) => {
    const lines = content.split("\n");
    const usage = [];
    for (const line of lines) {
        if (/\b(select|insert|update|delete|from|join)\b/i.test(line)) {
            usage.push({ file: source, snippet: line.trim().slice(0, 180) });
        }
    }
    return usage.slice(0, 20);
};
const parseEvents = (content, source) => {
    const events = [];
    const mechanisms = [
        { re: /new\s+EventEmitter\s*\(/g, symbol: "EventEmitter", type: "producer" },
        { re: /new\s+Subject\s*</g, symbol: "Subject", type: "producer" },
        { re: /new\s+BehaviorSubject\s*</g, symbol: "BehaviorSubject", type: "producer" },
        { re: /new\s+ReplaySubject\s*</g, symbol: "ReplaySubject", type: "producer" },
        { re: /\.next\s*\(/g, symbol: "Subject.next", type: "producer" },
        { re: /\.subscribe\s*\(/g, symbol: "Observable.subscribe", type: "consumer" },
        { re: /\.asObservable\s*\(/g, symbol: "Observable.asObservable", type: "consumer" },
    ];
    for (const mech of mechanisms) {
        if (mech.re.test(content)) {
            events.push({ file: source, type: mech.type, symbol: mech.symbol });
        }
    }
    return events;
};
const parseEntities = (content) => {
    const entities = new Set();
    const classRegex = /class\s+([A-Z][a-zA-Z0-9_]*(Model|Entity)?)/g;
    const schemaRegex = /(table|schema|entity|model)\s*[:=]\s*["'`]([a-zA-Z0-9_]+)["'`]/gi;
    for (const match of content.matchAll(classRegex)) {
        entities.add(match[1]);
    }
    for (const match of content.matchAll(schemaRegex)) {
        entities.add(match[2]);
    }
    return Array.from(entities);
};
const inferFileRole = (source) => {
    const lower = source.toLowerCase();
    const base = path_1.default.basename(lower);
    if (/\.component\.(ts|tsx|js|jsx)$/.test(base)) {
        return "component";
    }
    if (/\.page\.(ts|tsx|js|jsx)$/.test(base) || /(pages\/|views\/)/.test(lower)) {
        return "page";
    }
    if (/layout/.test(base) || /\/layout\//.test(lower)) {
        return "layout";
    }
    if (/\.service\.(ts|js)$/.test(base) || /\/services?\//.test(lower)) {
        return "service";
    }
    if (/\.(model|entity|dto)\.(ts|js)$/.test(base) || /\/models?\//.test(lower)) {
        return "model";
    }
    if (/\.guard\.(ts|js)$/.test(base)) {
        return "guard";
    }
    if (/\.interceptor\.(ts|js)$/.test(base)) {
        return "interceptor";
    }
    if (/routing|routes/.test(base)) {
        return "route";
    }
    if (/api|client|http/.test(base)) {
        return "api-client";
    }
    if (/\/shared\//.test(lower) || /\/common\//.test(lower)) {
        return "shared";
    }
    if (/util|helper/.test(base)) {
        return "utility";
    }
    return "other";
};
const inferFeature = (source) => {
    const match = source.match(/(?:^|\/)(?:src\/app\/)?features\/([^\/]+)/i);
    return match?.[1] || null;
};
const placeholderEvidence = (source, content) => {
    const lower = source.toLowerCase();
    const evidence = [];
    if (/placeholder|scaffold|boilerplate|dummy|stub/.test(lower)) {
        evidence.push("placeholder/scaffold-like file name");
    }
    if (/TODO|FIXME|TBD|coming soon|placeholder/i.test(content)) {
        evidence.push("todo/fixme or placeholder text in code/template");
    }
    if (/throw new Error\(["'`]Not implemented/i.test(content) || /return\s+null\s*;\s*$/im.test(content)) {
        evidence.push("stub/empty implementation detected");
    }
    return evidence;
};
const pickTop = (arr, n) => arr.slice(0, n);
const unique = (arr) => Array.from(new Set(arr));
const inferLayerForRole = (role) => {
    if (role === "component" || role === "page" || role === "layout" || role === "route") {
        return "Presentation Layer";
    }
    if (role === "service") {
        return "Application Layer";
    }
    if (role === "model") {
        return "Domain Layer";
    }
    if (role === "guard" || role === "interceptor" || role === "api-client") {
        return "Infrastructure Layer";
    }
    if (role === "shared" || role === "utility") {
        return "Shared Layer";
    }
    return null;
};
const hasConfidentEndpointPath = (p) => {
    if (!p || p.length < 2) {
        return false;
    }
    const pathValue = p.trim();
    if (/^[?$:{]/.test(pathValue)) {
        return false;
    }
    if (/^[a-zA-Z0-9_]+$/.test(pathValue) && ["id", "slug", "q", "email", "password", "title", "confirmpassword"].includes(pathValue.toLowerCase())) {
        return false;
    }
    if (!/(^\/|https?:\/\/|api\/|v\d+\/)/i.test(pathValue)) {
        return false;
    }
    const dynamicOnly = pathValue
        .split("/")
        .filter(Boolean)
        .every((seg) => /^[:{].+/.test(seg) || /^[a-z]+Id$/i.test(seg));
    if (dynamicOnly) {
        return false;
    }
    return true;
};
const isCentralModuleName = (source) => {
    const lower = source.toLowerCase();
    return /app\.routes|routes\.|routing\.module|main-layout|header|sidebar|auth\.service|notification|questions?\.service|blogs?\.service/.test(lower);
};
const inferServicePurpose = (source) => {
    const lower = source.toLowerCase();
    const mappings = [
        [/auth|login|signup|register|session/, "authentication and access"],
        [/question|answer|qa|qna/, "questions and answers"],
        [/blog|post|article/, "content publishing"],
        [/notification|alert/, "notifications"],
        [/tag|topic|category/, "taxonomy and discovery"],
        [/profile|user|account/, "user profile and account"],
        [/search|filter/, "search and filtering"],
    ];
    for (const [re, purpose] of mappings) {
        if (re.test(lower)) {
            return purpose;
        }
    }
    return "application orchestration";
};
const isPassiveConfigFile = (source) => {
    const lower = source.toLowerCase();
    return /environment\.|config\.|constants\.|settings\.|theme\./.test(lower) && !isCentralModuleName(source);
};
/** Run all static analysis on a single repoPath and return raw artifacts. */
const analyseOneRepo = async (repoPath) => {
    const files = (0, repo_utils_1.walkFiles)(repoPath, CODE_EXTENSIONS);
    const fileFacts = [];
    const symbolGraph = [];
    const dependencyGraph = [];
    const apiCatalogRaw = [];
    const entityCandidates = new Set();
    const sqlUsage = [];
    const eventProducersConsumers = [];
    const knownSources = new Set(files.map((f) => (0, repo_utils_1.relativePath)(repoPath, f)));
    const inboundCounts = new Map();
    const dependentsByTarget = new Map();
    for (const filePath of files) {
        const source = (0, repo_utils_1.relativePath)(repoPath, filePath);
        const content = (0, repo_utils_1.safeReadText)(filePath);
        if (!content) {
            continue;
        }
        const imports = parseImports(content);
        dependencyGraph.push({ file: source, imports });
        const role = inferFileRole(source);
        const feature = inferFeature(source);
        const usesHttpClient = /\bHttpClient\b|\bthis\.http\.|\bfetch\(|\baxios\./.test(content);
        const usesRouter = /\brouter\.|\bRouter\b|navigate\s*\(/.test(content);
        const usesMockData = /mock|fixture|stub|fake/i.test(source) || /mock|fixture|stub|fake/i.test(content);
        fileFacts.push({
            source,
            imports,
            role,
            feature,
            placeholderEvidence: placeholderEvidence(source, content),
            usesHttpClient,
            usesRouter,
            usesMockData,
            classNames: parseSymbols(content, source).filter((s) => s.relation === "important_symbol").map((s) => s.to).slice(0, 3),
            functionNames: [],
            content,
        });
        if (["component", "layout", "service", "guard", "interceptor", "route", "api-client", "model", "shared"].includes(role)) {
            for (const item of parseSymbols(content, source).slice(0, 4)) {
                const symbolLower = item.to.toLowerCase();
                const highValueSymbol = role === "service" ||
                    role === "guard" ||
                    role === "interceptor" ||
                    role === "model" ||
                    role === "layout" ||
                    role === "route" ||
                    /app|layout|header|sidebar|auth|shared|model|entity|guard|interceptor|service/.test(symbolLower);
                if (highValueSymbol) {
                    symbolGraph.push(item);
                }
            }
        }
        for (const route of parseServerRoutes(content, source)) {
            apiCatalogRaw.push(route);
        }
        for (const api of parseHttpApis(content, source)) {
            apiCatalogRaw.push(api);
        }
        for (const entity of parseEntities(content)) {
            entityCandidates.add(entity);
        }
        for (const usage of parseSqlUsage(content, source)) {
            sqlUsage.push(usage);
        }
        for (const evt of parseEvents(content, source)) {
            eventProducersConsumers.push(evt);
        }
        // Lightweight dependency hotspot indexing by basename match for local imports.
        for (const imp of imports.filter((i) => i.startsWith("."))) {
            const target = imp.replace(/\.\/?/g, "").split("/").filter(Boolean).pop() || "";
            if (!target) {
                continue;
            }
            const matched = Array.from(knownSources).find((src) => path_1.default.basename(src).startsWith(target));
            if (!matched) {
                continue;
            }
            inboundCounts.set(matched, (inboundCounts.get(matched) || 0) + 1);
            if (!dependentsByTarget.has(matched)) {
                dependentsByTarget.set(matched, new Set());
            }
            dependentsByTarget.get(matched)?.add(source);
        }
    }
    // Strict API catalog confidence: keep only explicit HTTP/service/backend routes.
    const apiCatalog = unique(apiCatalogRaw
        .filter((a) => a.path && hasConfidentEndpointPath(a.path))
        .map((a) => `${a.method} ${a.path}@@${a.source}`))
        .map((v) => {
        const [left, source] = v.split("@@");
        const method = left.split(" ")[0];
        const pathPart = left.slice(method.length + 1);
        return { method, path: pathPart, source };
    })
        .slice(0, 200);
    const frontendHttpUsageExists = fileFacts.some((f) => f.role === "service" && f.usesHttpClient);
    const apiCatalogFinal = frontendHttpUsageExists && apiCatalog.length === 0 ? [] : apiCatalog;
    const looksFrontend = fileFacts.some((f) => ["component", "page", "layout", "route"].includes(f.role));
    const looksBackend = fileFacts.some((f) => f.source.includes("controller") || f.source.includes("server") || /express|fastify|nestjs/i.test(f.content));
    const architectureLayers = [
        "Presentation Layer",
        "Application Layer",
        "Domain Layer",
        "Infrastructure Layer",
        "Shared Layer",
    ].map((layer) => {
        const members = fileFacts.filter((f) => inferLayerForRole(f.role) === layer).slice(0, 120);
        const responsibilities = {
            "Presentation Layer": "UI composition, pages/components, routing/navigation entry points",
            "Application Layer": "Use-case orchestration and service-level coordination",
            "Domain Layer": "Domain models/entities and core business data structures",
            "Infrastructure Layer": "Guards/interceptors/API clients/environment-facing integration",
            "Shared Layer": "Reusable utilities/shared components/common modules",
        };
        return {
            layer,
            responsibilities: responsibilities[layer],
            keyModules: pickTop(unique(members.map((m) => path_1.default.basename(m.source))), 12),
            exampleFiles: pickTop(unique(members.map((m) => m.source)), 8),
        };
    }).filter((layer) => layer.exampleFiles.length > 0);
    const scoredModules = fileFacts.map((f) => {
        const inbound = inboundCounts.get(f.source) || 0;
        const roleWeight = {
            service: 5,
            route: 5,
            "api-client": 4,
            component: 3,
            guard: 3,
            interceptor: 3,
            model: 2,
            page: 2,
            layout: 2,
            shared: 3,
            utility: 2,
            other: 1,
        };
        const centralRoutingBoost = f.role === "route" || /app\.routes|routing/.test(f.source.toLowerCase()) ? 6 : 0;
        const securityBoost = /auth|guard|permission|access/i.test(f.source) ? 5 : 0;
        const shellBoost = /layout|header|sidebar|shell/i.test(f.source) ? 5 : 0;
        const orchestrationBoost = f.role === "service" && f.usesHttpClient ? 5 : 0;
        const crossFeatureReuseBoost = unique(Array.from(dependentsByTarget.get(f.source) || []).map((d) => inferFeature(d) || "core")).length >= 2 ? 4 : 0;
        const domainCriticalityBoost = /auth|question|blog|notification|tag|topic|profile|search/i.test(f.source.toLowerCase()) ? 3 : 0;
        const passivePenalty = isPassiveConfigFile(f.source) ? -4 : 0;
        const preferredModuleBoost = isCentralModuleName(f.source) ? 5 : 0;
        const importance = inbound * 2 +
            roleWeight[f.role] +
            (f.feature ? 1 : 0) +
            centralRoutingBoost +
            securityBoost +
            shellBoost +
            orchestrationBoost +
            crossFeatureReuseBoost +
            domainCriticalityBoost +
            preferredModuleBoost +
            passivePenalty;
        const why = [
            `Role: ${f.role}`,
            inbound > 0 ? `Imported by ${inbound} module(s)` : "Limited incoming dependencies",
            f.feature ? `Feature scope: ${f.feature}` : "Cross-feature or core scope",
            f.usesHttpClient ? "Contains HTTP integration" : undefined,
            f.usesRouter ? "Contains router/navigation logic" : undefined,
        ].filter(Boolean);
        return { ...f, importance, why };
    });
    const keyModules = scoredModules
        .sort((a, b) => b.importance - a.importance)
        .slice(0, 15)
        .map((m) => ({
        module: m.source,
        role: m.role,
        importanceScore: m.importance,
        whyImportant: m.why,
    }));
    const dependencyHotspots = scoredModules
        .filter((m) => {
        const deps = Array.from(dependentsByTarget.get(m.source) || []);
        const featureSpan = unique(deps.map((d) => inferFeature(d) || "core")).length;
        const inbound = inboundCounts.get(m.source) || 0;
        return inbound >= 3 || featureSpan >= 2 || (isCentralModuleName(m.source) && inbound >= 1);
    })
        .sort((a, b) => (inboundCounts.get(b.source) || 0) - (inboundCounts.get(a.source) || 0))
        .slice(0, 12)
        .map((m) => {
        const deps = Array.from(dependentsByTarget.get(m.source) || []);
        const features = unique(deps
            .map((d) => inferFeature(d) || "core")
            .filter(Boolean));
        const lower = m.source.toLowerCase();
        const architecturalWhy = /auth|guard|permission/.test(lower)
            ? "Auth/security control point"
            : /route|routing|app\.routes/.test(lower)
                ? "Routing/navigation control point"
                : /api|http|client/.test(lower)
                    ? "API mapping/integration control point"
                    : /environment|config/.test(lower)
                        ? "Environment/configuration control point"
                        : /layout|header|sidebar|shell/.test(lower)
                            ? "Shared UI shell control point"
                            : "Cross-feature reusable module";
        return {
            hotspotModule: m.source,
            whyCritical: architecturalWhy,
            dependsOnFeatures: features,
            dependentModules: deps.slice(0, 10),
        };
    });
    const componentReuse = fileFacts
        .filter((f) => f.role === "component" || f.role === "shared" || f.role === "layout")
        .map((f) => {
        const deps = Array.from(dependentsByTarget.get(f.source) || []);
        const featureSet = unique(deps.map((d) => inferFeature(d) || "core"));
        const genericUiName = /card|badge|button|uploader|layout|header|sidebar/i.test(path_1.default.basename(f.source));
        return { source: f.source, dependents: deps, features: featureSet, genericUiName };
    })
        .filter((x) => x.dependents.length >= 2 || x.genericUiName);
    const crossFeatureReusable = componentReuse.filter((x) => x.features.length >= 2);
    const featureLocalReusable = componentReuse.filter((x) => x.features.length === 1 || (x.features.length === 0 && x.genericUiName));
    const architecturalPatterns = [
        {
            pattern: "feature-based structure",
            detected: fileFacts.some((f) => Boolean(f.feature)),
            evidence: unique(fileFacts.map((f) => f.feature).filter(Boolean)).slice(0, 8),
            confidence: fileFacts.some((f) => Boolean(f.feature)) ? "high" : "low",
        },
        {
            pattern: "service layer pattern",
            detected: fileFacts.some((f) => f.role === "service"),
            evidence: pickTop(fileFacts.filter((f) => f.role === "service").map((f) => f.source), 8),
            confidence: fileFacts.some((f) => f.role === "service") ? "high" : "low",
        },
        {
            pattern: "guard/interceptor usage",
            detected: fileFacts.some((f) => f.role === "guard" || f.role === "interceptor"),
            evidence: pickTop(fileFacts.filter((f) => f.role === "guard" || f.role === "interceptor").map((f) => f.source), 8),
            confidence: fileFacts.some((f) => f.role === "guard" || f.role === "interceptor") ? "high" : "low",
        },
        {
            pattern: "API abstraction layer",
            detected: fileFacts.some((f) => f.role === "api-client" || (f.role === "service" && f.usesHttpClient)),
            evidence: pickTop(fileFacts.filter((f) => f.role === "api-client" || (f.role === "service" && f.usesHttpClient)).map((f) => f.source), 8),
            confidence: fileFacts.some((f) => f.role === "api-client" || (f.role === "service" && f.usesHttpClient)) ? "high" : "low",
        },
        {
            pattern: "mock-data pattern",
            detected: fileFacts.some((f) => f.usesMockData),
            evidence: pickTop(fileFacts.filter((f) => f.usesMockData).map((f) => f.source), 8),
            confidence: fileFacts.some((f) => f.usesMockData) ? "high" : "low",
        },
        {
            pattern: "shared component reuse",
            detected: crossFeatureReusable.length > 0 || featureLocalReusable.length > 0,
            evidence: [
                ...pickTop(crossFeatureReusable.map((x) => `${x.source} (cross-feature: ${x.features.join(", ")})`), 6),
                ...pickTop(featureLocalReusable.map((x) => `${x.source} (feature-local reusable)`), 6),
            ],
            confidence: crossFeatureReusable.length > 0 ? "high" : featureLocalReusable.length > 0 ? "medium" : "low",
        },
        {
            pattern: "routing-driven navigation",
            detected: fileFacts.some((f) => f.role === "route" || f.usesRouter),
            evidence: pickTop(fileFacts.filter((f) => f.role === "route" || f.usesRouter).map((f) => f.source), 8),
            confidence: fileFacts.some((f) => f.role === "route" || f.usesRouter) ? "high" : "low",
        },
    ];
    const mockServices = fileFacts.filter((f) => f.role === "service" && f.usesMockData).map((f) => f.source);
    const apiServices = fileFacts.filter((f) => f.role === "service" && f.usesHttpClient).map((f) => f.source);
    const mockVsApiAssessment = {
        classification: mockServices.length > 0 && apiServices.length > 0
            ? "hybrid"
            : mockServices.length > 0
                ? "mock-driven"
                : apiServices.length > 0
                    ? "API-ready"
                    : "unknown",
        mockDataSignals: pickTop(mockServices, 10),
        realApiSignals: pickTop(apiServices, 10),
        notes: mockServices.length === 0 && apiServices.length === 0
            ? "No endpoint catalog confidently inferred from frontend-only evidence"
            : undefined,
    };
    const serviceHttpSummary = fileFacts
        .filter((f) => f.role === "service")
        .map((f) => {
        const endpoints = parseHttpApis(f.content, f.source).map((a) => `${a.method} ${a.path}`);
        return {
            serviceFile: f.source,
            usesHttpClient: f.usesHttpClient,
            likelyPurpose: inferServicePurpose(f.source),
            urlPathEvidenceFound: endpoints.length > 0,
            endpointExamples: unique(endpoints).slice(0, 5),
            confidence: endpoints.length > 0 ? "high" : f.usesHttpClient ? "medium" : "low",
        };
    })
        .filter((s) => s.usesHttpClient)
        .slice(0, 20);
    const duplicateBaseNames = new Map();
    for (const f of fileFacts) {
        const base = path_1.default.basename(f.source).toLowerCase();
        duplicateBaseNames.set(base, (duplicateBaseNames.get(base) || 0) + 1);
    }
    const codeQualityObservations = [
        ...fileFacts
            .filter((f) => f.placeholderEvidence.length > 0)
            .slice(0, 20)
            .map((f) => ({
            issue: f.placeholderEvidence.length >= 2 ? "placeholder/scaffold component" : "possible scaffold indicators",
            evidence: `${f.source} (${f.placeholderEvidence.join("; ")})`,
            confidence: f.placeholderEvidence.length >= 2 ? "high" : "low",
        })),
        ...Array.from(duplicateBaseNames.entries())
            .filter(([, count]) => count > 1)
            .slice(0, 20)
            .map(([name, count]) => ({
            issue: "duplicate definitions by filename",
            evidence: `${name} appears ${count} times`,
            confidence: "medium",
        })),
        ...fileFacts
            .filter((f) => path_1.default.basename(f.source) === "index.ts")
            .slice(0, 20)
            .map((f) => ({
            issue: "overly generic barrel candidate",
            evidence: f.source,
            confidence: "medium",
        })),
    ];
    const missingOrWeakAreas = [];
    if (!architecturalPatterns.find((p) => p.pattern === "service layer pattern")?.detected) {
        missingOrWeakAreas.push({
            issue: "Service layer pattern not clearly detected",
            whyItMatters: "Without service orchestration boundaries, business logic may be scattered and harder to govern.",
            confidence: "medium",
            suggestedNextRefinement: "Improve role inference for domain-specific orchestrator files and facades.",
        });
    }
    if (!architecturalPatterns.find((p) => p.pattern === "routing-driven navigation")?.detected) {
        missingOrWeakAreas.push({
            issue: "Routing/navigation structure not clearly detected",
            whyItMatters: "Navigation control points are critical for feature boundaries and UX flow analysis.",
            confidence: "medium",
            suggestedNextRefinement: "Expand routing detection to framework-specific route registration styles.",
        });
    }
    if (apiCatalogFinal.length === 0 && frontendHttpUsageExists) {
        missingOrWeakAreas.push({
            issue: "Endpoint path inference not confident",
            whyItMatters: "API contracts cannot be reliably reviewed without confident endpoint paths.",
            confidence: "high",
            suggestedNextRefinement: "Track URL builders/template strings and resolve base URL + path composition.",
        });
    }
    if (crossFeatureReusable.length === 0 && featureLocalReusable.length > 0) {
        missingOrWeakAreas.push({
            issue: "Shared component reuse only partially detected",
            whyItMatters: "Feature-local reuse is good, but cross-feature reuse reveals stronger design-system maturity.",
            confidence: "medium",
            suggestedNextRefinement: "Resolve re-exports/barrel imports to better detect cross-feature UI reuse.",
        });
    }
    if (fileFacts.some((f) => f.placeholderEvidence.length === 1)) {
        missingOrWeakAreas.push({
            issue: "Scaffold detection remains heuristic for some files",
            whyItMatters: "False positives can mislead architectural quality assessments.",
            confidence: "low",
            suggestedNextRefinement: "Add template AST checks for minimal/no-op UI implementations before flagging.",
        });
    }
    if (keyModules.slice(0, 5).filter((k) => isPassiveConfigFile(k.module)).length >= 2) {
        missingOrWeakAreas.push({
            issue: "Importance ranking may overweight config/import hubs",
            whyItMatters: "Top modules should reflect architectural control points, not passive metadata files.",
            confidence: "medium",
            suggestedNextRefinement: "Apply stronger penalties to passive config unless referenced by routing/security flows.",
        });
    }
    if (!fileFacts.some((f) => f.role === "model")) {
        missingOrWeakAreas.push({
            issue: "Domain model layer is weak or not explicit",
            whyItMatters: "Weak domain representation reduces confidence in business-architecture mapping.",
            confidence: "medium",
            suggestedNextRefinement: "Expand model detection to include view-model/state interfaces and schema objects.",
        });
    }
    const confidenceNotes = {
        overall: keyModules.length >= 8 && dependencyHotspots.length >= 4
            ? "high"
            : keyModules.length >= 4
                ? "medium"
                : "low",
        evidenceCoverage: {
            filesAnalyzed: fileFacts.length,
            keyModules: keyModules.length,
            hotspots: dependencyHotspots.length,
            apiSignals: apiCatalogFinal.length,
        },
        caveats: [
            apiCatalogFinal.length === 0 ? "API inference depends on explicit HTTP usage patterns in code" : undefined,
            looksFrontend && !looksBackend ? "Frontend-focused evidence detected; backend endpoint coverage may be limited" : undefined,
            !looksFrontend && looksBackend ? "Backend-focused evidence detected; presentation-layer insights may be limited" : undefined,
        ].filter(Boolean),
    };
    const compactSymbolGraph = unique(symbolGraph.map((s) => `${s.from}::${s.to}::${s.relation}`))
        .map((s) => {
        const [from, to, relation] = s.split("::");
        return { from, to, relation };
    })
        .slice(0, 80);
    const hasSql = sqlUsage.length > 0;
    const notableSnippets = fileFacts
        .filter((f) => f.role === "route" || f.role === "service" || f.role === "guard" || f.role === "interceptor")
        .slice(0, 30)
        .map((f) => {
        const lines = f.content.split("\n").find((line) => /RouterModule|provideRouter|HttpClient|interceptor|guard|BehaviorSubject|Subject/.test(line));
        return lines
            ? {
                file: f.source,
                snippet: lines.trim().slice(0, 220),
                rationale: "Supports architecture/interaction inference",
            }
            : null;
    })
        .filter(Boolean);
    const apiInferenceNote = looksFrontend && apiCatalogFinal.length === 0
        ? "No endpoint catalog confidently inferred from frontend-only evidence"
        : undefined;
    const frontendOnly = looksFrontend && !looksBackend;
    // LLM enrichment: annotate key modules with business purpose + summarise architecture
    let llmModuleAnnotations;
    let llmArchitectureSummary;
    const topModuleLines = keyModules
        .slice(0, 12)
        .map((m) => `${m.module} [${m.role}]: ${m.whyImportant.slice(0, 2).join("; ")}`)
        .join("\n");
    const topApis = apiCatalogFinal.slice(0, 8).map((a) => `${a.method} ${a.path}`).join(", ") || "none";
    const topEntities = Array.from(entityCandidates).sort().slice(0, 12).join(", ") || "none";
    const layerNames = architectureLayers.map((l) => l.layer).join(", ") || "unknown";
    const llmStaticPrompt = [
        "Codebase static analysis findings:",
        `Architecture layers: ${layerNames}`,
        `Entity candidates: ${topEntities}`,
        `API endpoints (sample): ${topApis}`,
        "",
        "Key modules:",
        topModuleLines,
        "",
        "Tasks:",
        "1. For each module listed, write a concise 1-sentence business purpose.",
        "2. Write a 2-sentence architecture summary for a non-engineer audience.",
        "",
        "Return raw JSON only (no markdown fences):",
        `{ "moduleAnnotations": [{ "module": "<name>", "businessPurpose": "<sentence>" }], "architectureSummary": "<2 sentences>" }`,
    ].join("\n");
    const llmStaticRaw = await (0, bedrock_1.invokeA2AModel)("You annotate software modules with their business purpose and summarise codebases for architecture reviewers.", llmStaticPrompt, 700);
    const llmStaticParsed = (0, bedrock_1.parseJsonFromLLM)(llmStaticRaw);
    if (Array.isArray(llmStaticParsed?.moduleAnnotations))
        llmModuleAnnotations = llmStaticParsed.moduleAnnotations;
    if (llmStaticParsed?.architectureSummary)
        llmArchitectureSummary = llmStaticParsed.architectureSummary;
    return {
        symbolGraph: compactSymbolGraph,
        dependencyGraph,
        apiCatalog: apiCatalogFinal,
        entityCandidates: Array.from(entityCandidates).sort(),
        ...(frontendOnly ? {} : { sqlUsage: hasSql ? sqlUsage.slice(0, 120) : [] }),
        eventProducersConsumers,
        architectureLayers,
        keyModules,
        dependencyHotspots,
        architecturalPatterns,
        mockVsApiAssessment,
        codeQualityObservations,
        missingOrWeakAreas,
        confidenceNotes,
        serviceHttpSummary,
        notableSnippets: pickTop(notableSnippets, 30),
        apiInferenceNote,
        llmModuleAnnotations,
        llmArchitectureSummary,
    };
};
/**
 * Normalize an API path for comparison:
 *  - strips the base URL (http://host/api → "")
 *  - strips a leading /api prefix
 *  - replaces dynamic path segments (:id, {id}, :param) with a placeholder
 *  - strips trailing slashes
 */
const normalizeApiPath = (p) => {
    let n = p.trim();
    // Strip full base URL
    n = n.replace(/^https?:\/\/[^/]+/, "");
    // Strip /api or /api/v1 style prefix
    n = n.replace(/^\/api\/v\d+(?=\/|$)/, "");
    n = n.replace(/^\/api(?=\/|$)/, "");
    // Normalise dynamic segments: :id, {id}, :param → :x
    n = n.replace(/\/(?::[a-zA-Z_]\w*|\{[a-zA-Z_]\w*\}|:param)/g, "/:x");
    // Strip trailing slash
    n = n.replace(/\/$/, "");
    return n || "/";
};
/**
 * Cross-reference frontend HTTP client calls against backend route declarations.
 * Uses three-tier matching: exact → prefix → fuzzy-base (dynamic segments ignored).
 */
const buildCrossRepoApiMatches = (perRepo) => {
    const frontendArtifacts = perRepo.filter((r) => r.role === "frontend").map((r) => r.artifact);
    const backendArtifacts = perRepo.filter((r) => r.role === "backend" || r.role === "service").map((r) => r.artifact);
    if (frontendArtifacts.length === 0 || backendArtifacts.length === 0)
        return [];
    // Collect backend routes with normalised paths
    const backendRoutes = backendArtifacts
        .flatMap((a) => a.apiCatalog)
        .map((r) => ({
        raw: r,
        key: `${r.method.toUpperCase()} ${r.path}`,
        normalizedPath: normalizeApiPath(r.path),
    }));
    // Collect frontend HTTP calls from serviceHttpSummary
    const frontendCalls = frontendArtifacts
        .flatMap((a) => a.serviceHttpSummary ?? [])
        .filter((s) => s.usesHttpClient)
        .flatMap((s) => s.endpointExamples.map((ep) => ({ file: s.serviceFile, ep })));
    const matches = [];
    const seen = new Set();
    for (const call of frontendCalls) {
        // endpointExamples are stored as "METHOD /path" strings (e.g. "GET /analytics/summary")
        const rawEp = call.ep.replace(/['"`]/g, "").trim();
        const spaceIdx = rawEp.indexOf(" ");
        const callMethod = spaceIdx > 0 ? rawEp.slice(0, spaceIdx).toUpperCase() : "GET";
        const callPath = spaceIdx > 0 ? rawEp.slice(spaceIdx + 1).trim() : rawEp;
        const normalizedEp = normalizeApiPath(callPath);
        if (!normalizedEp || normalizedEp === "/")
            continue;
        // Three-tier match: exact → prefix → fuzzy-base, also filter by method when known
        const matched = backendRoutes.find((br) => {
            // Method must agree (or one of them is unknown/wildcard)
            if (br.raw.method !== callMethod && br.raw.method !== "*")
                return false;
            const nr = br.normalizedPath;
            // Tier 1: exact normalised path match
            if (nr === normalizedEp)
                return true;
            // Tier 2: one is a path prefix of the other (sub-routes)
            if (normalizedEp.startsWith(nr + "/") || nr.startsWith(normalizedEp + "/"))
                return true;
            // Tier 3: base segments (non-dynamic) are identical
            const staticSegs = (s) => s.split("/").filter((seg) => seg && !seg.startsWith(":")).join("/");
            const epBase = staticSegs(normalizedEp);
            const routeBase = staticSegs(nr);
            return epBase.length > 1 && epBase === routeBase;
        });
        if (matched) {
            const dedupeKey = `${call.file}:${rawEp}→${matched.key}`;
            if (!seen.has(dedupeKey)) {
                seen.add(dedupeKey);
                const normalizedRoute = matched.normalizedPath;
                const confidence = normalizedRoute === normalizedEp
                    ? "high"
                    : normalizedEp.startsWith(normalizedRoute + "/") || normalizedRoute.startsWith(normalizedEp + "/")
                        ? "medium"
                        : "low";
                matches.push({
                    frontendCall: `${call.file}: ${callMethod} ${callPath}`,
                    backendRoute: `${matched.raw.source}: ${matched.key}`,
                    matchedPath: normalizedEp,
                    confidence,
                });
            }
        }
    }
    return matches.slice(0, 50);
};
const analyzeStaticCode = async (input) => {
    (0, base_agent_1.requireInputFields)(input, ["repoPath"]);
    await (0, bedrock_1.warmupA2AModel)();
    const repoPaths = Array.isArray(input.repoPaths)
        ? input.repoPaths.filter((r) => r?.repoPath)
        : [{ repoPath: String(input.repoPath), repoName: undefined, role: undefined }];
    if (repoPaths.length === 1) {
        // Single-repo: run existing full analysis unchanged
        return analyseOneRepo(repoPaths[0].repoPath);
    }
    // Multi-repo: analyse each repo independently then merge
    const perRepo = [];
    for (const entry of repoPaths) {
        const artifact = await analyseOneRepo(entry.repoPath);
        perRepo.push({ repoName: entry.repoName, role: entry.role, artifact });
    }
    // Merge: combine all artifacts, prefix file paths with repo name to avoid collisions
    const merged = perRepo.reduce((acc, { repoName, artifact }) => {
        const prefix = repoName ? `${repoName}/` : "";
        const prefixedDeps = artifact.dependencyGraph.map((d) => ({
            file: `${prefix}${d.file}`,
            imports: d.imports,
        }));
        const prefixedApis = artifact.apiCatalog.map((a) => ({
            ...a,
            source: `${prefix}${a.source}`,
        }));
        return {
            ...acc,
            symbolGraph: [...(acc.symbolGraph ?? []), ...(artifact.symbolGraph ?? [])].slice(0, 120),
            dependencyGraph: [...acc.dependencyGraph, ...prefixedDeps],
            apiCatalog: [...acc.apiCatalog, ...prefixedApis],
            entityCandidates: [...new Set([...acc.entityCandidates, ...artifact.entityCandidates])].slice(0, 60),
            eventProducersConsumers: [...acc.eventProducersConsumers, ...artifact.eventProducersConsumers],
            architectureLayers: [...(acc.architectureLayers ?? []), ...(artifact.architectureLayers ?? [])],
            keyModules: [...(acc.keyModules ?? []), ...(artifact.keyModules ?? [])].slice(0, 20),
            dependencyHotspots: [...(acc.dependencyHotspots ?? []), ...(artifact.dependencyHotspots ?? [])].slice(0, 15),
        };
    }, {
        symbolGraph: [],
        dependencyGraph: [],
        apiCatalog: [],
        entityCandidates: [],
        eventProducersConsumers: [],
    });
    const crossRepoApiMatches = buildCrossRepoApiMatches(perRepo);
    const perRepoAnalysis = perRepo.map(({ repoName, role, artifact }) => ({
        repoName: repoName ?? "unknown",
        role,
        apiCatalog: artifact.apiCatalog,
        dependencyGraph: artifact.dependencyGraph.slice(0, 50),
    }));
    return {
        ...merged,
        perRepoAnalysis,
        crossRepoApiMatches,
    };
};
const server = new base_agent_1.BaseAgentServer(card);
server.registerTask("analyze_static_code", analyzeStaticCode);
const port = Number(process.env.PORT || 4202);
server.start(port);
