"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const dotenv_1 = __importDefault(require("dotenv"));
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const base_agent_1 = require("../../../shared/base-agent");
const bedrock_1 = require("../../../shared/bedrock");
const repo_utils_1 = require("../../../shared/repo-utils");
dotenv_1.default.config({ path: path_1.default.resolve(__dirname, "../../../../.env") });
const card = {
    name: "repository-ingestion-agent",
    version: "1.0.0",
    description: "Clones/reads repositories and builds a technical profile",
    supportedTasks: ["ingest_repository"],
};
const BUILD_FILE_NAMES = [
    "package.json",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "go.mod",
    "Cargo.toml",
    "pyproject.toml",
    "requirements.txt",
    "Makefile",
];
const CONFIG_FILE_NAMES = [
    "tsconfig.json",
    "eslint.config.js",
    ".eslintrc",
    ".eslintrc.json",
    "vite.config.ts",
    "next.config.js",
    "webpack.config.js",
    "docker-compose.yml",
    "application.yml",
    "application.properties",
];
const DEPLOYMENT_NAMES = ["Dockerfile", "docker-compose.yml", "k8s", "helm", ".github/workflows"];
const inferLanguage = (filePath) => {
    const ext = path_1.default.extname(filePath).toLowerCase();
    const languageByExt = {
        ".ts": "TypeScript",
        ".tsx": "TypeScript",
        ".js": "JavaScript",
        ".jsx": "JavaScript",
        ".java": "Java",
        ".py": "Python",
        ".go": "Go",
        ".rs": "Rust",
        ".cs": "C#",
        ".rb": "Ruby",
        ".php": "PHP",
        ".sql": "SQL",
    };
    return languageByExt[ext] ?? null;
};
// ─── Deep Framework Detection ──────────────────────────────────────────
const detectFrameworks = (repoPath, allFiles, fileCache) => {
    const signals = [];
    const packagePath = path_1.default.join(repoPath, "package.json");
    // Check package.json dependencies
    if (fs_1.default.existsSync(packagePath)) {
        try {
            const raw = fileCache.get(packagePath) ?? fs_1.default.readFileSync(packagePath, "utf8");
            fileCache.set(packagePath, raw);
            const pkg = JSON.parse(raw);
            const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
            const framewokDeps = [
                [["express"], "Express"],
                [["@nestjs/core"], "NestJS"],
                [["react"], "React"],
                [["next"], "Next.js"],
                [["vue"], "Vue"],
                [["angular"], "Angular"],
                [["@angular/core"], "Angular"],
                [["fastify"], "Fastify"],
                [["bullmq"], "BullMQ"],
                [["@typeorm/core", "typeorm"], "TypeORM"],
                [["@prisma/client"], "Prisma"],
                [["mongoose"], "Mongoose"],
                [["sequelize"], "Sequelize"],
                [["graphql", "apollo-server"], "GraphQL"],
                [["trpc"], "tRPC"],
            ];
            for (const [depNames, name] of framewokDeps) {
                if (depNames.some(d => deps[d])) {
                    signals.push({
                        name,
                        confidence: "high",
                        evidence: [`Found in package.json: ${depNames.find(d => deps[d])}`],
                    });
                }
            }
        }
        catch {
            // Silent fail
        }
    }
    // Deep code inspection for frameworks
    const codeEvidence = inspectCodeForFrameworks(repoPath, allFiles, fileCache);
    signals.push(...codeEvidence);
    // Check for config files that indicate specific frameworks
    const configEvidence = inspectConfigFilesForFrameworks(repoPath);
    signals.push(...configEvidence);
    // Deduplicate by framework name, keeping highest confidence
    const deduplicated = new Map();
    for (const signal of signals) {
        const existing = deduplicated.get(signal.name);
        if (!existing || confidenceRank(signal.confidence) > confidenceRank(existing.confidence)) {
            deduplicated.set(signal.name, signal);
        }
    }
    return Array.from(deduplicated.values());
};
const inspectCodeForFrameworks = (repoPath, allFiles, fileCache) => {
    const signals = [];
    const srcFiles = allFiles.filter(f => (f.endsWith(".ts") || f.endsWith(".tsx") || f.endsWith(".js") || f.endsWith(".jsx")) && !f.includes("node_modules")).slice(0, 50);
    for (const file of srcFiles) {
        try {
            let content = fileCache.get(file);
            if (content === undefined) {
                content = fs_1.default.readFileSync(file, "utf8");
                fileCache.set(file, content);
            }
            // NestJS decorators
            if (content.includes("@Controller") || content.includes("@Service") || content.includes("@Module")) {
                signals.push({ name: "NestJS", confidence: "high", evidence: [`Found NestJS decorators in ${path_1.default.basename(file)}`] });
            }
            // Angular decorators
            if (content.includes("@Component") || content.includes("@Injectable") || content.includes("@NgModule")) {
                signals.push({ name: "Angular", confidence: "high", evidence: [`Found Angular decorators in ${path_1.default.basename(file)}`] });
            }
            // React hooks
            if (content.includes("useState") || content.includes("useEffect") || content.includes("useContext")) {
                signals.push({ name: "React", confidence: "high", evidence: [`Found React hooks in ${path_1.default.basename(file)}`] });
            }
            // Vue specific
            if (content.includes("export default") && (content.includes("template") || content.includes("<template>"))) {
                signals.push({ name: "Vue", confidence: "medium", evidence: [`Found Vue template syntax in ${path_1.default.basename(file)}`] });
            }
            // GraphQL
            if (content.includes("gql`") || content.includes("graphql`") || content.includes("@Query") || content.includes("@Mutation")) {
                signals.push({ name: "GraphQL", confidence: "high", evidence: [`Found GraphQL usage in ${path_1.default.basename(file)}`] });
            }
            // TypeORM decorators
            if (content.includes("@Entity") || content.includes("@Column") || content.includes("@PrimaryGeneratedColumn")) {
                signals.push({ name: "TypeORM", confidence: "high", evidence: [`Found TypeORM decorators in ${path_1.default.basename(file)}`] });
            }
            // Express middleware patterns
            if (content.includes("app.use") || content.includes("router.get") || content.includes("router.post")) {
                if (!signals.some(s => s.name === "Express")) {
                    signals.push({ name: "Express", confidence: "medium", evidence: [`Found Express middleware patterns in ${path_1.default.basename(file)}`] });
                }
            }
        }
        catch {
            // Skip read errors
        }
    }
    return signals;
};
const inspectConfigFilesForFrameworks = (repoPath) => {
    const signals = [];
    // Check for Next.js
    if (fs_1.default.existsSync(path_1.default.join(repoPath, "next.config.js")) || fs_1.default.existsSync(path_1.default.join(repoPath, "next.config.ts"))) {
        signals.push({ name: "Next.js", confidence: "high", evidence: ["next.config.js/ts found"] });
    }
    // Check for Nuxt
    if (fs_1.default.existsSync(path_1.default.join(repoPath, "nuxt.config.ts")) || fs_1.default.existsSync(path_1.default.join(repoPath, "nuxt.config.js"))) {
        signals.push({ name: "Nuxt", confidence: "high", evidence: ["nuxt.config.ts/js found"] });
    }
    // Check for Gatsby
    if (fs_1.default.existsSync(path_1.default.join(repoPath, "gatsby-config.js"))) {
        signals.push({ name: "Gatsby", confidence: "high", evidence: ["gatsby-config.js found"] });
    }
    // Check for Vite
    if (fs_1.default.existsSync(path_1.default.join(repoPath, "vite.config.ts")) || fs_1.default.existsSync(path_1.default.join(repoPath, "vite.config.js"))) {
        signals.push({ name: "Vite", confidence: "high", evidence: ["vite.config.ts/js found"] });
    }
    // Check for Webpack
    if (fs_1.default.existsSync(path_1.default.join(repoPath, "webpack.config.js")) || fs_1.default.existsSync(path_1.default.join(repoPath, "webpack.config.ts"))) {
        signals.push({ name: "Webpack", confidence: "high", evidence: ["webpack.config.js/ts found"] });
    }
    return signals;
};
const confidenceRank = (conf) => {
    return { high: 3, medium: 2, low: 1 }[conf];
};
const detectFilesByName = (repoPath, candidates) => {
    const allFiles = (0, repo_utils_1.walkFiles)(repoPath);
    const set = new Set(candidates);
    return allFiles
        .filter((filePath) => set.has(path_1.default.basename(filePath)))
        .map((filePath) => (0, repo_utils_1.relativePath)(repoPath, filePath));
};
const detectDeploymentDescriptors = (repoPath) => {
    const allFiles = (0, repo_utils_1.walkFiles)(repoPath);
    return allFiles
        .filter((filePath) => DEPLOYMENT_NAMES.some((name) => filePath.includes(name)))
        .map((filePath) => (0, repo_utils_1.relativePath)(repoPath, filePath));
};
const detectTestStructure = (repoPath) => {
    const allFiles = (0, repo_utils_1.walkFiles)(repoPath);
    return allFiles
        .filter((filePath) => /test|spec|__tests__/i.test(filePath))
        .slice(0, 40)
        .map((filePath) => (0, repo_utils_1.relativePath)(repoPath, filePath));
};
const detectEntryPoints = (repoPath) => {
    const candidates = [
        "src/index.ts",
        "src/main.ts",
        "src/server.ts",
        "index.js",
        "main.go",
        "app.py",
        "cmd/main.go",
    ];
    return candidates
        .map((candidate) => path_1.default.join(repoPath, candidate))
        .filter((candidatePath) => fs_1.default.existsSync(candidatePath))
        .map((candidatePath) => ({
        path: (0, repo_utils_1.relativePath)(repoPath, candidatePath),
        reason: "Common runtime entrypoint naming",
    }));
};
const buildModuleMap = (repoPath) => {
    const topDirs = (0, repo_utils_1.topLevelDirectories)(repoPath);
    return topDirs.map((dirName) => {
        const files = (0, repo_utils_1.walkFiles)(path_1.default.join(repoPath, dirName));
        return {
            module: dirName,
            path: dirName,
            fileCount: files.length,
        };
    });
};
const toTitle = (value) => {
    return value
        .replace(/[-_]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/\b\w/g, (m) => m.toUpperCase());
};
const ACTION_ROUTE_SEGMENTS = new Set([
    "login",
    "logout",
    "register",
    "signup",
    "signin",
    "new",
    "create",
    "edit",
    "update",
    "delete",
    "remove",
    "view",
    "detail",
    "details",
    "list",
    "ask",
    "search",
    "home",
]);
const TECHNICAL_CONTEXT_TOKENS = new Set([
    "api",
    "model",
    "models",
    "component",
    "components",
    "service",
    "services",
    "core",
    "shared",
    "layout",
    "utils",
    "common",
    "placeholder",
    "scaffold",
]);
const GENERIC_ROUTE_SEGMENTS = new Set(["user", "users", "item", "items", "data", "form", "page"]);
const singularize = (value) => {
    if (value.length <= 3) {
        return value;
    }
    if (/ies$/i.test(value)) {
        return value.replace(/ies$/i, "y");
    }
    if (/sses$/i.test(value)) {
        return value.replace(/es$/i, "");
    }
    if (/s$/i.test(value) && !/ss$/i.test(value)) {
        return value.slice(0, -1);
    }
    return value;
};
const contextCanonicalKey = (raw) => {
    const cleaned = raw.toLowerCase().replace(/[^a-z0-9\s_-]/g, "").trim();
    if (!cleaned) {
        return "";
    }
    return singularize(cleaned.replace(/\s+/g, " "));
};
const isTechnicalContextName = (value) => {
    const key = contextCanonicalKey(value);
    if (!key) {
        return true;
    }
    return key.split(/[\s_-]+/).some((token) => TECHNICAL_CONTEXT_TOKENS.has(token));
};
const normalizeContextName = (raw) => {
    const value = contextCanonicalKey(raw);
    if (!value) {
        return "";
    }
    // Keep context naming generic and repository-driven.
    // Only normalize separators/casing and preserve short acronyms (e.g. qa -> QA).
    if (/^[a-z]{2,4}$/.test(value)) {
        return value.toUpperCase();
    }
    return toTitle(value);
};
const inferBoundedContexts = (repoPath, allFiles, moduleMap) => {
    const relFiles = allFiles.map((f) => (0, repo_utils_1.relativePath)(repoPath, f));
    const contextStore = new Map();
    const addContext = (rawName, evidence, source) => {
        const key = contextCanonicalKey(rawName);
        if (!key || isTechnicalContextName(key)) {
            return;
        }
        const label = normalizeContextName(key);
        if (!label) {
            return;
        }
        if (!contextStore.has(key)) {
            contextStore.set(key, {
                label,
                evidence: new Set(),
                sources: new Set(),
            });
        }
        const entry = contextStore.get(key);
        entry?.evidence.add(evidence);
        entry?.sources.add(source);
    };
    for (const rel of relFiles) {
        const featureMatch = rel.match(/(?:^|\/)(?:src\/app\/)?features\/([^\/]+)/i);
        if (featureMatch?.[1]) {
            addContext(featureMatch[1], `Feature folder: ${featureMatch[1]} (${rel})`, "feature");
        }
        const serviceMatch = rel.match(/([^\/]+)\.service\.(?:ts|js)$/i);
        if (serviceMatch?.[1]) {
            addContext(serviceMatch[1], `Service: ${path_1.default.basename(rel)}`, "service");
        }
        const modelMatch = rel.match(/([^\/]+)\.(?:model|entity|dto)\.(?:ts|js)$/i);
        if (modelMatch?.[1]) {
            addContext(modelMatch[1], `Model/Entity: ${path_1.default.basename(rel)}`, "model");
        }
    }
    const routeFiles = allFiles.filter((f) => /route|routing/i.test(path_1.default.basename(f)) && /\.(ts|js)$/.test(f));
    for (const file of routeFiles.slice(0, 80)) {
        try {
            const content = fs_1.default.readFileSync(file, "utf8");
            const matches = content.match(/path\s*:\s*["']([^"']+)["']/g) || [];
            for (const m of matches) {
                const segMatch = m.match(/["']([^"']+)["']/);
                const segment = segMatch?.[1]?.split("/").filter(Boolean)[0]?.toLowerCase();
                if (!segment || ["", "**", ":id", ":slug"].includes(segment)) {
                    continue;
                }
                if (ACTION_ROUTE_SEGMENTS.has(segment)) {
                    continue;
                }
                if (GENERIC_ROUTE_SEGMENTS.has(segment)) {
                    // Avoid route-only CRUD words as bounded contexts unless corroborated by other evidence.
                    continue;
                }
                addContext(segment, `Route segment: ${segment} (${(0, repo_utils_1.relativePath)(repoPath, file)})`, "route");
            }
        }
        catch {
            // Ignore parse errors
        }
    }
    // Fallback: structural modules only when stronger evidence is absent.
    if (contextStore.size === 0) {
        const excluded = new Set(["src", "test", "tests", "config", "scripts", "docs", "infra", "node_modules", "dist"]);
        for (const module of moduleMap) {
            if (!excluded.has(module.module.toLowerCase()) && !isTechnicalContextName(module.module)) {
                addContext(module.module, `Directory ${module.path} with ${module.fileCount} files`, "module");
            }
        }
    }
    const results = [];
    for (const [, value] of contextStore) {
        // Drop noisy route-only contexts that were never corroborated by feature/service/model/module evidence.
        if (value.sources.size === 1 && value.sources.has("route")) {
            continue;
        }
        results.push({
            name: value.label,
            evidence: Array.from(value.evidence).slice(0, 8),
        });
    }
    return results.sort((a, b) => a.name.localeCompare(b.name));
};
// ─── Architecture Pattern Detection ────────────────────────────────────
const detectArchitecturePattern = (repoPath, allFiles, moduleMap, fileCache) => {
    const patterns = [];
    const moduleNames = moduleMap.map((m) => m.module.toLowerCase());
    const relFiles = allFiles.map((f) => (0, repo_utils_1.relativePath)(repoPath, f));
    const featureFolders = new Set();
    for (const rel of relFiles) {
        const featureMatch = rel.match(/(?:^|\/)(?:src\/app\/)?features\/([^\/]+)/i);
        if (featureMatch?.[1]) {
            featureFolders.add(featureMatch[1]);
        }
    }
    // Feature-based architecture (frontend/backoffice feature directories)
    if (featureFolders.size > 0) {
        patterns.push({
            pattern: "Feature-Based Architecture",
            confidence: "high",
            evidence: [`Feature folders detected: ${Array.from(featureFolders).join(", ")}`],
        });
    }
    // Layered frontend/backend structure
    const layeredEvidence = [
        "src/app/core/services",
        "src/app/core/models",
        "src/app/core/layout",
        "src/app/shared",
        "src/app/features",
    ].filter((folder) => relFiles.some((f) => f.startsWith(`${folder}/`) || f === folder));
    const hasLayeredFolders = layeredEvidence.length > 0 ||
        relFiles.some((f) => /(?:^|\/)core\//i.test(f)) ||
        relFiles.some((f) => /(?:^|\/)services?\//i.test(f)) ||
        relFiles.some((f) => /(?:^|\/)models?\//i.test(f)) ||
        relFiles.some((f) => /(?:^|\/)layout\//i.test(f)) ||
        relFiles.some((f) => /(?:^|\/)shared\//i.test(f));
    if (hasLayeredFolders || (moduleNames.includes("controllers") && moduleNames.includes("services"))) {
        patterns.push({
            pattern: "Layered Architecture (UI/Services/Models)",
            confidence: "high",
            evidence: layeredEvidence.length > 0
                ? layeredEvidence.map((p) => `Detected folder: ${p}`)
                : ["Detected layered folders (core/services/models/layout/shared)"],
        });
    }
    // Framework-specific patterns (Angular standalone/routing/guards/interceptors)
    const angularComponents = allFiles.filter((f) => /\.component\.ts$/i.test(f));
    let standaloneCount = 0;
    for (const file of angularComponents.slice(0, 120)) {
        try {
            let content = fileCache.get(file);
            if (content === undefined) {
                content = fs_1.default.readFileSync(file, "utf8");
                fileCache.set(file, content);
            }
            if (/standalone\s*:\s*true/i.test(content)) {
                standaloneCount += 1;
            }
        }
        catch {
            // Ignore read errors
        }
    }
    const guardFiles = relFiles.filter((f) => /\.guard\.(ts|js)$/i.test(f));
    const interceptorFiles = relFiles.filter((f) => /\.interceptor\.(ts|js)$/i.test(f));
    const routingFiles = relFiles.filter((f) => /routing|routes/i.test(path_1.default.basename(f)) && /\.(ts|js)$/.test(f));
    if (standaloneCount > 0 || routingFiles.length > 0 || guardFiles.length > 0 || interceptorFiles.length > 0) {
        patterns.push({
            pattern: "Framework-Specific Patterns (Angular/Routing/Guards)",
            confidence: standaloneCount > 0 ? "high" : "medium",
            evidence: [
                standaloneCount > 0 ? `Angular standalone components: ${standaloneCount}` : "No standalone component evidence",
                `Routing files: ${routingFiles.length}`,
                `Guards: ${guardFiles.length}`,
                `Interceptors: ${interceptorFiles.length}`,
            ],
        });
    }
    // Microservices: multiple independent services
    if (moduleNames.includes("orchestrator") || moduleNames.includes("agents")) {
        patterns.push({
            pattern: "Microservices / Agent-Based",
            confidence: "high",
            evidence: ["Found orchestrator/agents structure suggesting service choreography"],
        });
    }
    // Domain-driven: domain-specific subdirectories
    if (moduleNames.some(m => m.includes("domain") || m.includes("bounded"))) {
        patterns.push({
            pattern: "Domain-Driven Design",
            confidence: "high",
            evidence: ["Found domain-specific module structure"],
        });
    }
    // Modular monolith: lib/ or modules/ with shared core
    if (moduleNames.includes("lib") || moduleNames.includes("modules") || moduleNames.includes("core")) {
        patterns.push({
            pattern: "Modular Monolith",
            confidence: "medium",
            evidence: ["Found lib/modules/core indicating modular structure"],
        });
    }
    // Routing-driven architecture
    if (routingFiles.length > 0) {
        patterns.push({
            pattern: "Routing-Driven Architecture",
            confidence: "high",
            evidence: [`Routing files detected: ${routingFiles.slice(0, 5).join(", ")}`],
        });
    }
    // Check for pipeline/workflow architecture
    if (moduleNames.includes("pipeline") || moduleNames.includes("workflow") || moduleNames.includes("stages")) {
        patterns.push({
            pattern: "Pipeline/Workflow Architecture",
            confidence: "high",
            evidence: ["Found pipeline/workflow module structure"],
        });
    }
    if (patterns.length === 0) {
        patterns.push({
            pattern: "Modular Folder-Oriented Structure",
            confidence: "medium",
            evidence: ["Repository has module folders but no strong named architectural convention detected"],
        });
    }
    return patterns;
};
// ─── Repository Type Classification ────────────────────────────────────
const classifyRepositoryType = (repoPath, allFiles, moduleMap, frameworks, fileCache) => {
    const reasoning = [];
    const typeScores = {
        frontend: 0,
        backend: 0,
        "full-stack": 0,
        library: 0,
        monorepo: 0,
    };
    const moduleNames = moduleMap.map(m => m.module.toLowerCase());
    const packagePath = path_1.default.join(repoPath, "package.json");
    let pkg = {};
    if (fs_1.default.existsSync(packagePath)) {
        try {
            const raw = fileCache.get(packagePath) ?? fs_1.default.readFileSync(packagePath, "utf8");
            fileCache.set(packagePath, raw);
            pkg = JSON.parse(raw);
        }
        catch { /* ignore */ }
    }
    // Check for frontend indicators
    const frontendFrameworks = ["React", "Vue", "Angular", "Svelte", "Next.js", "Nuxt", "Gatsby"];
    if (frameworks.some((f) => frontendFrameworks.includes(f.name))) {
        typeScores.frontend += 30;
        reasoning.push(`Found frontend framework: ${frameworks.filter(f => frontendFrameworks.includes(f.name)).map(f => f.name).join(", ")}`);
    }
    const hasJsxTsxVue = allFiles.some((f) => f.endsWith(".jsx") || f.endsWith(".tsx") || f.endsWith(".vue"));
    const hasTemplateStyleFiles = allFiles.some((f) => f.endsWith(".html") || f.endsWith(".scss") || f.endsWith(".css"));
    if (hasJsxTsxVue || hasTemplateStyleFiles) {
        typeScores.frontend += 20;
        if (hasJsxTsxVue) {
            reasoning.push("Found JSX/TSX/Vue files");
        }
        else {
            reasoning.push("Found template/style frontend files (.html/.scss/.css)");
        }
    }
    if (moduleNames.includes("components") || moduleNames.includes("pages") || moduleNames.includes("views") || allFiles.some((f) => /(?:^|\/)features\//i.test(f))) {
        typeScores.frontend += 15;
        reasoning.push("Found frontend module structure (components/pages/views)");
    }
    // Check for backend indicators
    const backendFrameworks = ["Express", "NestJS", "Fastify", "Django", "Flask", "Spring", "Ruby on Rails"];
    if (frameworks.some((f) => backendFrameworks.includes(f.name))) {
        typeScores.backend += 30;
        reasoning.push(`Found backend framework: ${frameworks.filter(f => backendFrameworks.includes(f.name)).map(f => f.name).join(", ")}`);
    }
    if (moduleNames.includes("controllers") || moduleNames.includes("services") || moduleNames.includes("repositories")) {
        typeScores.backend += 25;
        reasoning.push("Found backend architecture pattern (controllers/services/repositories)");
    }
    if (allFiles.some(f => f.endsWith(".sql") || f.includes("migrations") || f.includes("schema"))) {
        typeScores.backend += 20;
        reasoning.push("Found database/migration files");
    }
    // Check for library indicators
    if (pkg.main || pkg.module || pkg.exports) {
        typeScores.library += 20;
        reasoning.push("package.json has main/module/exports field (library indicator)");
    }
    if (allFiles.some(f => f.includes(".test.ts") || f.includes(".spec.ts")) && !moduleNames.includes("src")) {
        typeScores.library += 15;
        reasoning.push("Found test files at repo root (library pattern)");
    }
    // Check for monorepo indicators
    const workspaceCount = moduleMap.filter(m => fs_1.default.existsSync(path_1.default.join(repoPath, m.module, "package.json"))).length;
    if (workspaceCount >= 2) {
        typeScores.monorepo += 40;
        reasoning.push(`Found ${workspaceCount} workspace packages (monorepo indicator)`);
    }
    if (fs_1.default.existsSync(path_1.default.join(repoPath, "lerna.json")) || fs_1.default.existsSync(path_1.default.join(repoPath, "pnpm-workspace.yaml"))) {
        typeScores.monorepo += 30;
        reasoning.push("Found lerna.json or pnpm-workspace.yaml");
    }
    if (moduleNames.includes("packages") || moduleNames.includes("apps") || moduleNames.includes("modules")) {
        typeScores.monorepo += 20;
        reasoning.push("Found monorepo pattern in folder structure");
    }
    // Full-stack indicators
    if (typeScores.frontend > 20 && typeScores.backend > 20) {
        typeScores["full-stack"] += Math.min(typeScores.frontend, typeScores.backend) * 1.5;
        reasoning.push("Both frontend and backend indicators detected");
    }
    const sorted = Object.entries(typeScores)
        .sort(([, a], [, b]) => b - a)
        .map(([type]) => type);
    const topType = sorted[0];
    const topScore = typeScores[topType];
    const confidence = topScore >= 40 ? "high" : topScore >= 20 ? "medium" : "low";
    return {
        classification: topType,
        confidence,
        reasoning,
    };
};
const detectApiIntegrationSignals = (repoPath, allFiles) => {
    const sourceFiles = allFiles.filter((f) => /\.(ts|js)$/.test(f) && !f.includes("node_modules")).slice(0, 240);
    const evidence = [];
    let hasHttpClientUsage = false;
    let hasEnvironmentApiConfig = false;
    const mockDataFiles = allFiles.filter((f) => /mock|fixture|stub|fake/i.test((0, repo_utils_1.relativePath)(repoPath, f)));
    const envFiles = allFiles.filter((f) => /environment(\.[a-z]+)?\.(ts|js)$/i.test(path_1.default.basename(f)));
    for (const file of sourceFiles) {
        try {
            const content = fs_1.default.readFileSync(file, "utf8");
            if (/\bHttpClient\b/.test(content) || /\bthis\.http\./.test(content) || /fetch\(|axios\./.test(content)) {
                hasHttpClientUsage = true;
            }
            if (/environment\./.test(content) && /(api|baseUrl|endpoint)/i.test(content)) {
                hasEnvironmentApiConfig = true;
            }
        }
        catch {
            // Ignore read errors
        }
    }
    if (hasHttpClientUsage) {
        evidence.push("Http client usage detected in source code");
    }
    if (envFiles.length > 0 || hasEnvironmentApiConfig) {
        evidence.push(`Environment-based config detected (${envFiles.length} environment file(s))`);
    }
    if (mockDataFiles.length > 0) {
        evidence.push(`Mock-data files/folders detected (${mockDataFiles.length})`);
    }
    if (hasHttpClientUsage && (hasEnvironmentApiConfig || envFiles.length > 0)) {
        return { classification: "api-integrated", evidence };
    }
    if (hasHttpClientUsage) {
        return { classification: "api-ready", evidence };
    }
    if (mockDataFiles.length > 0) {
        return { classification: "mock-backed", evidence };
    }
    return { classification: "unknown", evidence: evidence.length ? evidence : ["No clear API integration signals detected"] };
};
const detectArtifactAreas = (repoPath, allFiles) => {
    const relFiles = allFiles.map((f) => (0, repo_utils_1.relativePath)(repoPath, f));
    const technicalArtifacts = relFiles
        .filter((f) => /api\.model\.(ts|js)$/i.test(path_1.default.basename(f)) || /\.(dto|entity|model)\.(ts|js)$/i.test(path_1.default.basename(f)))
        .slice(0, 40);
    const scaffoldingOrPlaceholderAreas = relFiles
        .filter((f) => /placeholder|scaffold|boilerplate|todo|stub|dummy/i.test(f))
        .slice(0, 40);
    const supportingInfrastructure = relFiles
        .filter((f) => /interceptor|guard|middleware|config|environment|core\//i.test(f))
        .slice(0, 60);
    return {
        technicalArtifacts,
        scaffoldingOrPlaceholderAreas,
        supportingInfrastructure,
    };
};
const inferDomainGroups = (boundedContexts) => {
    const groups = new Map();
    const add = (group, name) => {
        if (!groups.has(group)) {
            groups.set(group, new Set());
        }
        groups.get(group)?.add(name);
    };
    for (const context of boundedContexts) {
        const key = context.name.toLowerCase();
        if (/(auth|access|user|profile|account|setting|permission|notification)/.test(key)) {
            add("User & Access", context.name);
        }
        else if (/(content|blog|post|article|qa|qna|question|answer|tag|topic|search|catalog|feed|discover)/.test(key)) {
            add("Content & Discovery", context.name);
        }
        else if (/(moderation|admin|govern|policy|analytics|report|audit|compliance)/.test(key)) {
            add("Governance", context.name);
        }
        else if (/(billing|payment|integration|api|platform|system|workflow|pipeline)/.test(key)) {
            add("Platform & Integrations", context.name);
        }
        else {
            add("Domain Modules", context.name);
        }
    }
    return Array.from(groups.entries()).map(([domain, modules]) => ({
        domain,
        modules: Array.from(modules).sort((a, b) => a.localeCompare(b)),
    }));
};
const detectRepoSignals = (repoPath, allFiles, frameworks, repositoryType, fileCache) => {
    const signals = [];
    // Angular-aware test analysis
    const componentSpecs = allFiles.filter((f) => /\.component\.spec\.ts$/i.test(f));
    const serviceSpecs = allFiles.filter((f) => /\.service\.spec\.ts$/i.test(f));
    const guardSpecs = allFiles.filter((f) => /\.guard\.spec\.ts$/i.test(f));
    const specTotal = allFiles.filter((f) => /\.spec\.(ts|js)$/i.test(f)).length;
    const srcFiles = allFiles.filter((f) => (f.endsWith(".ts") || f.endsWith(".js")) && !f.includes("node_modules") && !f.includes(".spec.")).length;
    if (specTotal === 0 || (componentSpecs.length === 0 && serviceSpecs.length === 0)) {
        signals.push({
            signal: "Weak Structured Unit Test Coverage",
            type: "gap",
            evidence: "No structured unit test coverage detected for components/services",
            gapClassification: "Repo Maturity Gap",
        });
    }
    else {
        signals.push({
            signal: "Structured Unit Test Coverage Present",
            type: "strength",
            evidence: `Component specs: ${componentSpecs.length}, service specs: ${serviceSpecs.length}, guard specs: ${guardSpecs.length}`,
        });
        if (specTotal < Math.max(3, Math.floor(srcFiles * 0.2))) {
            signals.push({
                signal: "Partial Test Coverage",
                type: "weakness",
                evidence: `Spec files (${specTotal}) are low relative to source files (${srcFiles})`,
            });
        }
    }
    // Documentation signal
    const docFiles = allFiles.filter((f) => /(^|\/)readme\.md$/i.test(f) || f.endsWith(".md")).length;
    if (docFiles === 0) {
        signals.push({
            signal: "Missing Documentation",
            type: "gap",
            evidence: "No README or markdown documentation found",
            gapClassification: "Repo Maturity Gap",
        });
    }
    else {
        signals.push({ signal: "Has Documentation", type: "strength", evidence: `Found ${docFiles} documentation files` });
    }
    // Deployment signal (frontend-aware: non-critical for pure frontend)
    const deploymentFiles = allFiles.filter((f) => f.includes("Dockerfile") || f.includes("docker-compose") || f.includes("k8s") || f.includes(".github/workflows")).length;
    if (deploymentFiles === 0) {
        const frontendOnly = repositoryType === "frontend";
        signals.push({
            signal: "Limited Deployment Descriptors",
            type: frontendOnly ? "weakness" : "gap",
            evidence: frontendOnly ? "No Docker/Kubernetes/CI configs found (acceptable for SPA repos)" : "No Docker/Kubernetes/CI configs found",
            gapClassification: frontendOnly ? "Analysis Gap" : "Repo Maturity Gap",
        });
    }
    else {
        signals.push({ signal: "Has Deployment Config", type: "strength", evidence: `Found ${deploymentFiles} deployment configuration files` });
    }
    // Frontend-specific maturity signals
    const featureFiles = allFiles.filter((f) => /(?:^|\/)(?:src\/app\/)?features\//i.test(f));
    const routingFiles = allFiles.filter((f) => /routing|routes/i.test(path_1.default.basename(f)) && /\.(ts|js)$/.test(f));
    const serviceFiles = allFiles.filter((f) => /\.service\.(ts|js)$/i.test(f));
    const componentFiles = allFiles.filter((f) => /\.component\.(ts|tsx|js|jsx)$/i.test(f));
    const guardFiles = allFiles.filter((f) => /\.guard\.(ts|js)$/i.test(f));
    const interceptorFiles = allFiles.filter((f) => /\.interceptor\.(ts|js)$/i.test(f));
    const mockFiles = allFiles.filter((f) => /mock|fixture|stub|fake/i.test(f));
    const apiClientFiles = allFiles.filter((f) => /api|http|client/i.test(path_1.default.basename(f)) && /\.(ts|js)$/.test(f));
    if (repositoryType === "frontend" || repositoryType === "full-stack") {
        if (featureFiles.length > 0) {
            signals.push({ signal: "Feature Modularity", type: "strength", evidence: `Feature-based folder structure found (${featureFiles.length} files in features/)` });
        }
        else {
            signals.push({
                signal: "Feature Modularity Not Explicit",
                type: "weakness",
                evidence: "No explicit features/ structure found; UI modules may be less isolated",
            });
        }
        if (routingFiles.length > 0) {
            signals.push({ signal: "Routing Structure Present", type: "strength", evidence: `Routing files detected: ${routingFiles.length}` });
        }
        else {
            signals.push({
                signal: "Routing Structure Unclear",
                type: "gap",
                evidence: "No routing files detected to infer navigation architecture",
                gapClassification: "Analysis Gap",
            });
        }
        if (serviceFiles.length > 0) {
            signals.push({ signal: "Service Layer Usage", type: "strength", evidence: `Service files detected: ${serviceFiles.length}` });
        }
        else {
            signals.push({
                signal: "Missing Service Layer",
                type: "gap",
                evidence: "No service files detected; data-fetch and business logic may be embedded in components",
                gapClassification: "Code Gap",
            });
        }
        if (componentFiles.length > 0 && featureFiles.length > 0) {
            signals.push({ signal: "UI Modularity", type: "strength", evidence: `Component files (${componentFiles.length}) mapped with feature folders` });
        }
        if (guardFiles.length > 0 || interceptorFiles.length > 0) {
            signals.push({
                signal: "Cross-Cutting Frontend Controls",
                type: "strength",
                evidence: `Guards: ${guardFiles.length}, interceptors: ${interceptorFiles.length}`,
            });
        }
        if (mockFiles.length > 0 && apiClientFiles.length === 0) {
            signals.push({
                signal: "Mock-Heavy API Usage",
                type: "weakness",
                evidence: `Mock files detected (${mockFiles.length}) with no clear real API client usage`,
            });
        }
        if (apiClientFiles.length > 0) {
            signals.push({ signal: "Real API Integration Clues", type: "strength", evidence: `API/HTTP client files detected: ${apiClientFiles.length}` });
        }
    }
    // Backend observability/maturity checks (only backend/full-stack)
    if (repositoryType === "backend" || repositoryType === "full-stack") {
        const packagePath = path_1.default.join(repoPath, "package.json");
        if (fs_1.default.existsSync(packagePath)) {
            let pkg = {};
            try {
                const raw = fileCache.get(packagePath) ?? fs_1.default.readFileSync(packagePath, "utf8");
                fileCache.set(packagePath, raw);
                pkg = JSON.parse(raw);
            }
            catch {
                // ignore malformed package
            }
            const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
            const hasLogging = deps.pino || deps.winston || deps.bunyan;
            const hasMetrics = deps.promClient || deps["prom-client"] || deps.prometheus;
            const hasTracing = deps["@opentelemetry/api"] || deps.jaeger;
            if (!hasLogging) {
                signals.push({
                    signal: "No Structured Logging",
                    type: "gap",
                    evidence: "Missing logging library (pino, winston, etc.)",
                    gapClassification: "Repo Maturity Gap",
                });
            }
            if (!hasMetrics && !hasTracing) {
                signals.push({
                    signal: "No Observability",
                    type: "gap",
                    evidence: "Missing metrics/tracing (Prometheus, OpenTelemetry, etc.)",
                    gapClassification: "Repo Maturity Gap",
                });
            }
        }
    }
    // Framework maturity
    const matureFrameworks = ["NestJS", "Next.js", "Angular"];
    const hasMatureFramework = frameworks.some(f => matureFrameworks.includes(f.name));
    if (hasMatureFramework) {
        signals.push({ signal: "Enterprise Framework", type: "strength", evidence: `Using mature framework: ${frameworks.filter(f => matureFrameworks.includes(f.name)).map(f => f.name).join(", ")}` });
    }
    return signals;
};
const detectArchitecturalInsights = (repoPath, allFiles, architectureStyle, fileCache) => {
    const insights = [];
    const relFiles = allFiles.map((f) => (0, repo_utils_1.relativePath)(repoPath, f));
    const featureFolders = new Set();
    for (const rel of relFiles) {
        const match = rel.match(/(?:^|\/)(?:src\/app\/)?features\/([^\/]+)/i);
        if (match?.[1]) {
            featureFolders.add(match[1]);
        }
    }
    if (featureFolders.size > 0) {
        insights.push(`Feature-based folder structure detected with contexts: ${Array.from(featureFolders).join(", ")}`);
    }
    const angularComponents = allFiles.filter((f) => /\.component\.ts$/i.test(f));
    let standalone = 0;
    for (const file of angularComponents.slice(0, 120)) {
        try {
            let content = fileCache.get(file);
            if (content === undefined) {
                content = fs_1.default.readFileSync(file, "utf8");
                fileCache.set(file, content);
            }
            if (/standalone\s*:\s*true/i.test(content)) {
                standalone += 1;
            }
        }
        catch {
            // Ignore read errors
        }
    }
    if (standalone > 0) {
        insights.push(`Angular standalone components detected (${standalone})`);
    }
    const guardCount = relFiles.filter((f) => /\.guard\.(ts|js)$/i.test(f)).length;
    const interceptorCount = relFiles.filter((f) => /\.interceptor\.(ts|js)$/i.test(f)).length;
    if (guardCount > 0 || interceptorCount > 0) {
        insights.push(`Guards/interceptors present (guards: ${guardCount}, interceptors: ${interceptorCount})`);
    }
    const routingFiles = relFiles.filter((f) => /routing|routes/i.test(path_1.default.basename(f)) && /\.(ts|js)$/.test(f));
    if (routingFiles.length > 0) {
        insights.push(`Routing-driven architecture clues found (${routingFiles.length} routing files)`);
    }
    const mockFiles = relFiles.filter((f) => /mock|fixture|stub|fake/i.test(f));
    const apiFiles = relFiles.filter((f) => /api|http|client/i.test(path_1.default.basename(f)) && /\.(ts|js)$/.test(f));
    if (mockFiles.length > 0 && apiFiles.length === 0) {
        insights.push("Mock-data usage appears dominant over real API integration");
    }
    else if (apiFiles.length > 0) {
        insights.push("Real API integration clues detected (API/HTTP client files present)");
    }
    if (insights.length === 0 && architectureStyle.length > 0) {
        insights.push(`Architecture inferred from structure: ${architectureStyle.map((a) => a.pattern).join(", ")}`);
    }
    return insights;
};
/** Analyse a single already-cloned repo and return its ingestion artifact. */
const analyseSingleRepo = async (repoUrl, repoPath, repoName, role) => {
    const allFiles = (0, repo_utils_1.walkFiles)(repoPath);
    // Shared file-content cache — prevents reading the same file multiple times
    // across framework detection, architecture analysis, and signal detection.
    const fileCache = new Map();
    const languageSet = new Set();
    for (const filePath of allFiles) {
        const language = inferLanguage(filePath);
        if (language) {
            languageSet.add(language);
        }
    }
    // Enhanced framework detection
    const frameworks = detectFrameworks(repoPath, allFiles, fileCache);
    // Build module map and detect architecture
    const moduleMap = buildModuleMap(repoPath);
    const architecturePatterns = detectArchitecturePattern(repoPath, allFiles, moduleMap, fileCache);
    // Classify repository type
    const repoClassification = classifyRepositoryType(repoPath, allFiles, moduleMap, frameworks, fileCache);
    const apiIntegration = detectApiIntegrationSignals(repoPath, allFiles);
    const artifactAreas = detectArtifactAreas(repoPath, allFiles);
    // Detect important signals
    const repoSignals = detectRepoSignals(repoPath, allFiles, frameworks, repoClassification.classification, fileCache);
    const techStackProfile = {
        languages: Array.from(languageSet).sort(),
        frameworks: frameworks.map(f => `${f.name} (${f.confidence})`),
        buildFiles: detectFilesByName(repoPath, BUILD_FILE_NAMES),
        configFiles: detectFilesByName(repoPath, CONFIG_FILE_NAMES),
        deploymentDescriptors: detectDeploymentDescriptors(repoPath),
        testStructure: detectTestStructure(repoPath),
    };
    const entryPoints = detectEntryPoints(repoPath);
    const boundedContexts = inferBoundedContexts(repoPath, allFiles, moduleMap);
    const keyArchitecturalInsights = detectArchitecturalInsights(repoPath, allFiles, architecturePatterns, fileCache);
    const inferredDomainGroups = inferDomainGroups(boundedContexts);
    const architectureStyle = architecturePatterns.map(p => ({
        pattern: p.pattern,
        confidence: p.confidence,
        evidence: p.evidence,
    }));
    const repositoryType = {
        classification: repoClassification.classification,
        confidence: repoClassification.confidence,
        reasoning: repoClassification.reasoning,
    };
    const repoSignalsOutput = {
        strengths: repoSignals.filter(s => s.type === "strength").map(s => ({ signal: s.signal, evidence: s.evidence })),
        weaknesses: repoSignals.filter(s => s.type === "weakness").map(s => ({ signal: s.signal, evidence: s.evidence })),
        gaps: repoSignals
            .filter((s) => s.type === "gap")
            .map((s) => ({
            signal: s.signal,
            evidence: s.evidence,
            gapClassification: (s.gapClassification || "Analysis Gap"),
        })),
    };
    const technicalArtifactsOutput = {
        technicalArtifacts: artifactAreas.technicalArtifacts,
        scaffoldingOrPlaceholderAreas: artifactAreas.scaffoldingOrPlaceholderAreas,
        supportingInfrastructure: artifactAreas.supportingInfrastructure,
    };
    const apiIntegrationSignalsOutput = {
        classification: apiIntegration.classification,
        evidence: apiIntegration.evidence,
    };
    // LLM enrichment: generate a human-readable system overview from heuristic facts
    let systemOverview;
    let primaryDomain;
    const llmOverviewPrompt = [
        `Repository: ${repoUrl}`,
        `Languages: ${techStackProfile.languages.join(", ") || "unknown"}`,
        `Frameworks: ${techStackProfile.frameworks.join(", ") || "none detected"}`,
        `Architecture style: ${architectureStyle.map((a) => `${a.pattern} (${a.confidence})`).join(", ") || "unknown"}`,
        `Repository type: ${repositoryType.classification} (${repositoryType.confidence} confidence)`,
        `Module count: ${moduleMap.length}`,
        `Top modules: ${moduleMap.slice(0, 8).map((m) => m.module).join(", ")}`,
        `Key strengths: ${repoSignalsOutput.strengths.slice(0, 4).map((s) => s.signal).join("; ")}`,
        "",
        "Return raw JSON only (no markdown fences):",
        `{ "systemOverview": "<2-3 sentence technical overview>", "primaryDomain": "<one-phrase business domain>" }`,
    ].join("\n");
    const llmOverviewRaw = await (0, bedrock_1.invokeA2AModel)("You analyze repository metadata and write precise technical overviews for engineering teams. Be concise and factual.", llmOverviewPrompt, 350);
    const llmOverviewParsed = (0, bedrock_1.parseJsonFromLLM)(llmOverviewRaw);
    if (llmOverviewParsed?.systemOverview)
        systemOverview = llmOverviewParsed.systemOverview;
    if (llmOverviewParsed?.primaryDomain)
        primaryDomain = llmOverviewParsed.primaryDomain;
    return {
        techStackProfile,
        moduleMap,
        entryPoints,
        boundedContexts,
        repoPath,
        repoName: repoName ?? repoUrl.split("/").pop()?.replace(/\.git$/, "") ?? repoUrl,
        role: role ?? "unknown",
        architectureStyle,
        repositoryType,
        repoSignals: repoSignalsOutput,
        keyArchitecturalInsights,
        apiIntegrationSignals: apiIntegrationSignalsOutput,
        technicalArtifacts: technicalArtifactsOutput,
        scaffoldingOrPlaceholderAreas: artifactAreas.scaffoldingOrPlaceholderAreas,
        inferredDomainGroups: inferredDomainGroups,
        systemOverview,
        primaryDomain,
    };
};
/** Derive cross-repo API matches: look for paths that appear as both HTTP calls (frontend) and route declarations (backend). */
const buildCrossRepoInsights = async (repos) => {
    const frontendRepos = repos.filter((r) => r.role === "frontend" || r.repositoryType?.classification === "frontend");
    const backendRepos = repos.filter((r) => r.role === "backend" || r.repositoryType?.classification === "backend");
    // Heuristic: scan each repo's module paths and entry points for API path patterns
    const extractPaths = (repo) => {
        const paths = [];
        const pathRe = /\/[a-zA-Z0-9/_-]{2,40}/g;
        for (const ep of repo.entryPoints) {
            const matches = ep.path.match(pathRe) ?? [];
            paths.push(...matches);
        }
        return [...new Set(paths)];
    };
    const frontendPaths = frontendRepos.flatMap(extractPaths);
    const backendPaths = backendRepos.flatMap(extractPaths);
    const apiMatches = frontendPaths
        .filter((p) => backendPaths.some((bp) => bp === p || bp.includes(p) || p.includes(bp)))
        .slice(0, 20)
        .map((p) => ({
        frontendCall: `HTTP call: ${p}`,
        backendRoute: `Route: ${backendPaths.find((bp) => bp === p || bp.includes(p) || p.includes(bp)) ?? p}`,
        matchedPath: p,
        confidence: "medium",
    }));
    // Shared domain concepts: entity/module names that appear in both repos
    const frontendModules = new Set(frontendRepos.flatMap((r) => r.moduleMap.map((m) => m.module.toLowerCase())));
    const backendModules = backendRepos.flatMap((r) => r.moduleMap.map((m) => m.module.toLowerCase()));
    const sharedDomainConcepts = [...new Set(backendModules.filter((m) => frontendModules.has(m)))].slice(0, 20);
    // Data contract candidates: files named *.dto, *.model, *.interface, *.type across both repos
    const contractPatterns = /\.(dto|model|interface|schema|type|contract)\./i;
    const dataContractCandidates = [
        ...frontendRepos.flatMap((r) => r.moduleMap.filter((m) => contractPatterns.test(m.module)).map((m) => m.module)),
        ...backendRepos.flatMap((r) => r.moduleMap.filter((m) => contractPatterns.test(m.module)).map((m) => m.module)),
    ].slice(0, 20);
    // LLM pass: generate an E2E flow summary and confirm role assignments
    const repoSummaries = repos.map((r) => `Repo: ${r.repoName} | Role: ${r.role} | Type: ${r.repositoryType?.classification} | Frameworks: ${r.techStackProfile.frameworks.slice(0, 3).join(", ")} | Modules: ${r.moduleMap.slice(0, 6).map((m) => m.module).join(", ")}`).join("\n");
    const llmCrossRepoPrompt = [
        "Multiple repositories from the same system:",
        repoSummaries,
        "",
        `Heuristic API path overlaps found: ${apiMatches.length > 0 ? apiMatches.slice(0, 5).map((m) => m.matchedPath).join(", ") : "none"}`,
        `Shared domain concepts: ${sharedDomainConcepts.slice(0, 8).join(", ") || "none"}`,
        "",
        "Tasks:",
        "1. Write a 2-3 sentence end-to-end flow summary describing how these repos work together (e.g. 'The React frontend calls the Express API to...').",
        "2. Confirm or correct the role of each repo.",
        "",
        "Return raw JSON only (no markdown fences):",
        `{ "e2eFlowSummary": "<2-3 sentences>", "repoRoles": [{ "repoName": "<name>", "detectedRole": "<role>" }] }`,
    ].join("\n");
    const llmRaw = await (0, bedrock_1.invokeA2AModel)("You analyse multi-repo systems and describe how the repositories interact end-to-end.", llmCrossRepoPrompt, 400);
    const llmParsed = (0, bedrock_1.parseJsonFromLLM)(llmRaw);
    return {
        apiMatches,
        sharedDomainConcepts,
        dataContractCandidates,
        e2eFlowSummary: llmParsed?.e2eFlowSummary,
        repoRoles: llmParsed?.repoRoles ?? repos.map((r) => ({ repoName: r.repoName ?? r.repoPath, detectedRole: r.role ?? "unknown" })),
    };
};
const ingestRepository = async (input) => {
    (0, base_agent_1.requireInputFields)(input, ["repos"]);
    await (0, bedrock_1.warmupA2AModel)();
    const rawRepos = input.repos;
    // Clone and analyse all repos sequentially (avoid saturating bandwidth/rate limits)
    const repoArtifacts = [];
    for (const repo of rawRepos) {
        const repoPath = await (0, repo_utils_1.cloneOrUseRepo)(repo.url, repo.branch, repo.token);
        const artifact = await analyseSingleRepo(repo.url, repoPath, repo.name, repo.role);
        repoArtifacts.push(artifact);
    }
    // Single-repo: return the artifact directly (no multi-repo fields)
    if (repoArtifacts.length === 1) {
        return repoArtifacts[0];
    }
    // Multi-repo: pick the primary repo (backend preferred, else first) as the root artifact
    // and attach per-repo profiles + cross-repo insights
    const primary = repoArtifacts.find((r) => r.role === "backend") ??
        repoArtifacts.find((r) => r.role === "service") ??
        repoArtifacts[0];
    const crossRepoInsights = await buildCrossRepoInsights(repoArtifacts);
    return {
        ...primary,
        repositories: repoArtifacts,
        crossRepoInsights,
    };
};
const server = new base_agent_1.BaseAgentServer(card);
server.registerTask("ingest_repository", ingestRepository);
const port = Number(process.env.PORT || 4201);
(0, repo_utils_1.startRepoCleanup)();
server.start(port);
