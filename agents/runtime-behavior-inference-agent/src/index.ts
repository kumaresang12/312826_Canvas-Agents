import dotenv from "dotenv";
import path from "path";
import { BaseAgentServer, requireInputFields } from "../../../shared/base-agent";
import { invokeA2AModel, parseJsonFromLLM, warmupA2AModel } from "../../../shared/bedrock";
import { AgentCard, RuntimeBehaviorArtifacts, StaticCodeAnalysisArtifacts } from "../../../shared/contracts";
import { relativePath, safeReadText, walkFiles } from "../../../shared/repo-utils";

dotenv.config({ path: path.resolve(__dirname, "../../../../.env") });

const card: AgentCard = {
  name: "runtime-behavior-inference-agent",
  version: "2.0.0",
  description: "Infers likely runtime paths and behavior from static evidence",
  supportedTasks: ["infer_runtime_behavior"],
};

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

// Flow classification type
type FlowType = "page-load" | "form-submit" | "mutation-action" | "navigation-search" | "review-moderation" | "backend-chain";

type HttpCall = {
  verb: string;       // get | post | put | delete | patch
  urlPattern: string; // raw URL pattern from source
  methodName: string; // service method that issues this call (if known)
};

type ServiceFacts = {
  source: string;
  usesHttpClient: boolean;
  httpCalls: HttpCall[];
  publicMethods: string[];
  // quick-lookup: verb → method names (e.g. "get" → ["getAll", "getById"])
  verbToMethods: Map<string, string[]>;
};

// Calls placed FROM a component onto a specific service variable
type ServiceCallRef = {
  localVar: string;  // e.g. "authService"
  method: string;    // e.g. "login"
};

type ComponentFacts = {
  source: string;
  injectedServices: Array<{ localVar: string; typeName: string }>;
  onInitCalls: ServiceCallRef[];
  submitHandlers: string[];
  // method-level service calls per submit handler (handler → [svc.method])
  handlerServiceCalls: Map<string, ServiceCallRef[]>;
  subscribeCalls: ServiceCallRef[];
  navigateCalls: string[];
  formNames: string[];
};

type FlowPattern = {
  name: string;
  flowType: FlowType;
  pathKeywords: string[];
  componentKeywords: string[];
  serviceKeywords: string[];
  // HTTP verbs this flow is expected to use (used to filter service methods)
  expectedVerbs: string[];
  submitKeywords: string[];
  trigger: string;
  expectedResult: string[];
};

// ---------------------------------------------------------------------------
// Route parsing
// ---------------------------------------------------------------------------

const ROUTE_FILE_RE = /app\.routes\.(ts|js)$|app-routing\.module\.(ts|js)$|\.routes\.(ts|js)$/;

const parseRouteFile = (content: string): Map<string, string> => {
  const routeMap = new Map<string, string>();
  const routePattern = /path\s*:\s*['"`]([^'"`]*?)['"`][^{}]{0,200}?component\s*:\s*(\w+)/gms;
  let m: RegExpExecArray | null;
  while ((m = routePattern.exec(content)) !== null) {
    const p = m[1].trim();
    const c = m[2].trim();
    if (p !== undefined && c && !routeMap.has(p)) routeMap.set(p, c);
  }
  const lazyPattern = /path\s*:\s*['"`]([^'"`]*?)['"`][^{}]{0,200}?loadComponent\s*:/gms;
  let lm: RegExpExecArray | null;
  while ((lm = lazyPattern.exec(content)) !== null) {
    const p = lm[1].trim();
    if (p !== undefined && !routeMap.has(p)) routeMap.set(p, `lazy:${p}`);
  }
  return routeMap;
};

// ---------------------------------------------------------------------------
// Component analysis
// ---------------------------------------------------------------------------

const extractComponentFacts = (content: string, source: string): ComponentFacts => {
  const injectedServices: ComponentFacts["injectedServices"] = [];
  const onInitCalls: ServiceCallRef[] = [];
  const submitHandlers: string[] = [];
  const handlerServiceCalls = new Map<string, ServiceCallRef[]>();
  const subscribeCalls: ServiceCallRef[] = [];
  const navigateCalls: string[] = [];
  const formNames: string[] = [];

  // ── Injection ────────────────────────────────────────────────────────────
  // Constructor: private/public varName: TypeName
  const ctorMatch = content.match(/constructor\s*\(([^)]*)\)/ms);
  if (ctorMatch) {
    const paramRe = /(?:private|public|protected|readonly)\s+(\w+)\s*:\s*(\w+)/g;
    let pm: RegExpExecArray | null;
    while ((pm = paramRe.exec(ctorMatch[1])) !== null) {
      injectedServices.push({ localVar: pm[1], typeName: pm[2] });
    }
  }
  // inject() = signal-style
  const injectRe = /(?:private|public|protected|readonly)?\s*(\w+)\s*=\s*inject\s*\(\s*(\w+)\s*\)/g;
  let im: RegExpExecArray | null;
  while ((im = injectRe.exec(content)) !== null) {
    if (!injectedServices.some((s) => s.localVar === im![1])) {
      injectedServices.push({ localVar: im[1], typeName: im[2] });
    }
  }

  // ── Helper: extract this.var.method() calls from a block of code ─────────
  const extractCalls = (block: string): ServiceCallRef[] => {
    const calls: ServiceCallRef[] = [];
    const re = /this\.(\w+)\.(\w+)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(block)) !== null) calls.push({ localVar: m[1], method: m[2] });
    return calls;
  };

  // ── ngOnInit ──────────────────────────────────────────────────────────────
  // Capture until the next top-level method or closing brace
  const onInitMatch = content.match(/ngOnInit\s*\(\s*\)\s*:?[^{]*\{([\s\S]*?)(?=\n  (?:public|private|protected|async|ngOn|\w+\s*\()|\n})/m);
  if (onInitMatch) {
    onInitCalls.push(...extractCalls(onInitMatch[1]));
  }

  // ── Named submit/action handlers ─────────────────────────────────────────
  const HANDLER_RE =
    /\b(onSubmit|onLogin|onRegister|onSignup|handleSubmit|onSignIn|onForgotPassword|onResetPassword|onSave|onUpdate|onCreate|onDelete|onPost|onSearch|onFilter|submitForm|saveChanges|publishPost|createQuestion|sendReset|updateProfile|onApprove|onReject|onFlag|markAsRead|markAllRead)\s*\(/g;
  let sm: RegExpExecArray | null;
  while ((sm = HANDLER_RE.exec(content)) !== null) {
    const handlerName = sm[1];
    if (!submitHandlers.includes(handlerName)) {
      submitHandlers.push(handlerName);
      // Capture body of the handler
      const handlerBodyMatch = content.match(
        new RegExp(`${handlerName}\\s*\\([^)]*\\)\\s*[:{][^{]*\\{([\\s\\S]{0,800}?)(?=\\n  (?:public|private|protected|async|\\w+\\s*\\()|\n})`, "m")
      );
      if (handlerBodyMatch) {
        handlerServiceCalls.set(handlerName, extractCalls(handlerBodyMatch[1]));
      }
    }
  }

  // ── Subscribe chains: this.svcVar.method(...).subscribe( ─────────────────
  const subRe = /this\.(\w+)\.(\w+)\s*\([^)]*\)[^.]*\.subscribe\s*\(/g;
  let sr: RegExpExecArray | null;
  while ((sr = subRe.exec(content)) !== null) {
    const ref: ServiceCallRef = { localVar: sr[1], method: sr[2] };
    if (!subscribeCalls.some((s) => s.localVar === ref.localVar && s.method === ref.method)) {
      subscribeCalls.push(ref);
    }
  }

  // ── Router navigation ─────────────────────────────────────────────────────
  const navRe = /(?:this\.router|this\.#router)\s*\.navigate(?:ByUrl)?\s*\(\s*([^)]{0,80})\)/g;
  let nv: RegExpExecArray | null;
  while ((nv = navRe.exec(content)) !== null) navigateCalls.push(`router.navigate(${nv[1].trim()})`);

  // ── Reactive form names ───────────────────────────────────────────────────
  const formRe = /(\w*[Ff]orm\w*)\s*[=:]\s*(?:new\s+FormGroup|this\.fb\.group|this\.formBuilder\.group)/g;
  let fp: RegExpExecArray | null;
  while ((fp = formRe.exec(content)) !== null) {
    if (!formNames.includes(fp[1])) formNames.push(fp[1]);
  }

  return { source, injectedServices, onInitCalls, submitHandlers, handlerServiceCalls, subscribeCalls, navigateCalls, formNames };
};

// ---------------------------------------------------------------------------
// Service analysis
// ---------------------------------------------------------------------------

const extractServiceFacts = (content: string, source: string): ServiceFacts => {
  const usesHttpClient = /this\.http\.(get|post|put|delete|patch)\s*[<(]/.test(content);
  const httpCalls: HttpCall[] = [];
  const verbToMethods = new Map<string, string[]>();

  // Map method names→their body to correlate HTTP verb with method name
  // Match: methodName(...): Observable<...> { ... }
  const methodBodyRe = /(?:public\s+)?(\w+)\s*\([^)]*\)\s*:\s*Observable[^{]*\{([\s\S]{0,400}?)(?=\n  (?:public|private|protected|async|\w+\s*\()|\n})/gm;
  let mb: RegExpExecArray | null;
  while ((mb = methodBodyRe.exec(content)) !== null) {
    const methodName = mb[1];
    if (["constructor", "ngOnInit", "ngOnDestroy"].includes(methodName)) continue;
    const body = mb[2];

    // Find HTTP calls inside this method body
    const httpInMethod = /this\.http\.(get|post|put|delete|patch)\s*(?:<[^>]*>)?\s*\(\s*(['"`])([^'"`]+)\2/g;
    let hm: RegExpExecArray | null;
    while ((hm = httpInMethod.exec(body)) !== null) {
      httpCalls.push({ verb: hm[1], urlPattern: hm[3].substring(0, 80), methodName });
      const existing = verbToMethods.get(hm[1]) ?? [];
      if (!existing.includes(methodName)) verbToMethods.set(hm[1], [...existing, methodName]);
    }
    // template literals
    const httpTmpl = /this\.http\.(get|post|put|delete|patch)\s*(?:<[^>]*>)?\s*\(\s*`([^`]+)`/g;
    let tm: RegExpExecArray | null;
    while ((tm = httpTmpl.exec(body)) !== null) {
      httpCalls.push({ verb: tm[1], urlPattern: tm[2].substring(0, 80), methodName });
      const existing = verbToMethods.get(tm[1]) ?? [];
      if (!existing.includes(methodName)) verbToMethods.set(tm[1], [...existing, methodName]);
    }
  }

  // Also do a loose pass for any HTTP calls not inside a named Observable method
  if (httpCalls.length === 0) {
    const looseHttpRe = /this\.http\.(get|post|put|delete|patch)\s*(?:<[^>]*>)?\s*\(\s*(['"`])([^'"`]+)\2/g;
    let lh: RegExpExecArray | null;
    while ((lh = looseHttpRe.exec(content)) !== null) {
      httpCalls.push({ verb: lh[1], urlPattern: lh[3].substring(0, 80), methodName: "(unknown)" });
    }
  }

  // All public methods returning Observable (as a listing for display)
  const publicMethods: string[] = [];
  const methodRe = /(?:public\s+)?(\w+)\s*\([^)]*\)\s*:\s*Observable/g;
  let mm: RegExpExecArray | null;
  while ((mm = methodRe.exec(content)) !== null) {
    if (!["constructor", "ngOnInit", "ngOnDestroy"].includes(mm[1])) publicMethods.push(mm[1]);
  }

  return { source, usesHttpClient, httpCalls, publicMethods, verbToMethods };
};

// ---------------------------------------------------------------------------
// Well-known frontend flow patterns
// ---------------------------------------------------------------------------

const FLOW_PATTERNS: FlowPattern[] = [
  {
    name: "Login",
    flowType: "form-submit",
    pathKeywords: ["login", "sign-in", "signin"],
    componentKeywords: ["login", "sign-in", "signin"],
    serviceKeywords: ["auth", "authentication", "login"],
    expectedVerbs: ["post"],
    submitKeywords: ["onLogin", "onSubmit", "signIn"],
    trigger: "User submits login form",
    expectedResult: ["auth state updated", "token stored", "router.navigate to home or dashboard"],
  },
  {
    name: "Register",
    flowType: "form-submit",
    pathKeywords: ["register", "signup", "sign-up", "registration"],
    componentKeywords: ["register", "signup", "sign-up", "registration"],
    serviceKeywords: ["auth", "registration", "user"],
    expectedVerbs: ["post"],
    submitKeywords: ["onRegister", "onSignup", "register"],
    trigger: "User submits registration form",
    expectedResult: ["account created", "navigate to login or auto-login"],
  },
  {
    name: "Forgot Password",
    flowType: "form-submit",
    pathKeywords: ["forgot", "forgot-password", "reset-password", "reset"],
    componentKeywords: ["forgot", "reset-password", "forgot-password"],
    serviceKeywords: ["auth", "password", "reset"],
    expectedVerbs: ["post"],
    submitKeywords: ["onForgotPassword", "onResetPassword", "forgotPassword", "sendReset"],
    trigger: "User submits forgot-password form",
    expectedResult: ["password reset email sent", "navigate to confirmation"],
  },
  {
    name: "Profile Update",
    flowType: "form-submit",
    pathKeywords: ["profile", "edit-profile", "account-settings", "settings"],
    componentKeywords: ["edit-profile", "profile-edit", "account-settings", "settings"],
    serviceKeywords: ["user", "profile", "account"],
    expectedVerbs: ["put", "patch", "post"],
    submitKeywords: ["updateProfile", "saveProfile", "onSave", "saveChanges"],
    trigger: "User submits profile update form",
    expectedResult: ["profile saved", "success notification or navigate back"],
  },
  {
    name: "Notifications",
    flowType: "page-load",
    pathKeywords: ["notification", "notifications"],
    componentKeywords: ["notification", "notifications"],
    serviceKeywords: ["notification", "alert"],
    expectedVerbs: ["get", "patch"],
    submitKeywords: ["markAsRead", "markAllRead", "dismiss"],
    trigger: "Component loads or user marks notification as read",
    expectedResult: ["notifications fetched on ngOnInit", "read status updated via service call"],
  },
  {
    name: "Search",
    flowType: "navigation-search",
    pathKeywords: ["search", "results", "find"],
    componentKeywords: ["search", "results"],
    serviceKeywords: ["search", "question", "post", "blog"],
    expectedVerbs: ["get"],
    submitKeywords: ["onSearch", "doSearch", "filter"],
    trigger: "User types query and triggers search",
    expectedResult: ["service called with query params", "results list rendered"],
  },
  {
    name: "Create / Post",
    flowType: "form-submit",
    pathKeywords: ["create", "new", "add", "write", "ask"],
    componentKeywords: ["create", "new-post", "add-post", "ask", "write", "create-question"],
    serviceKeywords: ["question", "post", "blog", "article", "content"],
    expectedVerbs: ["post"],
    submitKeywords: ["onPost", "onSubmit", "publishPost", "createQuestion", "onCreate"],
    trigger: "User submits create or post form",
    expectedResult: ["content created via service", "navigate to detail or list"],
  },
  {
    name: "Detail View",
    flowType: "page-load",
    pathKeywords: ["detail", ":id", "answer"],
    componentKeywords: ["detail", "view", "single", "answer"],
    serviceKeywords: ["question", "post", "blog", "article"],
    expectedVerbs: ["get"],
    submitKeywords: [],
    trigger: "User navigates to resource detail page",
    expectedResult: ["resource loaded by route param ID on ngOnInit", "data rendered in template"],
  },
  {
    name: "Moderation / Review",
    flowType: "review-moderation",
    pathKeywords: ["moderate", "review", "admin", "report", "moderation"],
    componentKeywords: ["moderate", "moderation", "review", "admin", "report"],
    serviceKeywords: ["moderation", "report", "admin"],
    expectedVerbs: ["get", "post", "patch", "put"],
    submitKeywords: ["onApprove", "onReject", "onModerate", "onFlag"],
    trigger: "Moderator reviews or actions a report or content item",
    expectedResult: ["status updated via service", "UI reflects new moderation state"],
  },
  {
    name: "List / Feed",
    flowType: "page-load",
    pathKeywords: ["list", "feed", "home", "dashboard", "questions", "posts", "blogs"],
    componentKeywords: ["list", "feed", "home", "dashboard", "questions", "posts"],
    serviceKeywords: ["question", "post", "blog", "article", "content"],
    expectedVerbs: ["get"],
    submitKeywords: [],
    trigger: "User navigates to list or feed page",
    expectedResult: ["service.getAll() or equivalent called on ngOnInit", "items rendered in template"],
  },
];

// ---------------------------------------------------------------------------
// Resolve which service methods a component actually calls for a given pattern
// ---------------------------------------------------------------------------

const resolveCalledMethods = (
  comp: ComponentFacts,
  svc: ServiceFacts,
  pattern: FlowPattern
): string[] => {
  // Collect all confirmed calls from this component to this service variable
  const svcVarNames = comp.injectedServices
    .filter((i) => {
      const base = path.basename(svc.source).replace(/\.service\.(ts|js)$/, "").toLowerCase();
      const varLower = i.typeName.toLowerCase().replace("service", "");
      return varLower.includes(base) || base.includes(varLower);
    })
    .map((i) => i.localVar);

  if (svcVarNames.length === 0) return [];

  const calledMethods = new Set<string>();

  // From ngOnInit
  for (const call of comp.onInitCalls) {
    if (svcVarNames.includes(call.localVar)) calledMethods.add(call.method);
  }
  // From subscribe chains
  for (const call of comp.subscribeCalls) {
    if (svcVarNames.includes(call.localVar)) calledMethods.add(call.method);
  }
  // From submit handlers
  for (const [, calls] of comp.handlerServiceCalls) {
    for (const call of calls) {
      if (svcVarNames.includes(call.localVar)) calledMethods.add(call.method);
    }
  }

  const confirmed = [...calledMethods];

  // Filter: keep only methods whose HTTP verb aligns with this pattern's expectedVerbs
  // If we can map the method name to a verb from the service, filter; otherwise keep all confirmed ones
  const filtered = confirmed.filter((m) => {
    const call = svc.httpCalls.find((c) => c.methodName === m);
    if (!call) return true; // can't determine verb — keep (may be non-HTTP or not captured)
    return pattern.expectedVerbs.length === 0 || pattern.expectedVerbs.includes(call.verb);
  });

  return filtered.length > 0 ? filtered : confirmed.length > 0 ? confirmed : [];
};

// ---------------------------------------------------------------------------
// Build a single flow from evidence — strict validation
// ---------------------------------------------------------------------------

const buildFlow = (
  pattern: FlowPattern,
  routeEntry: string | undefined,         // undefined = route not confirmed from route file
  routeConfirmedComponent: string | undefined, // component name directly from route config
  componentFacts: ComponentFacts | undefined,
  serviceFacts: ServiceFacts[],
  mockVsApi: string
): RuntimeBehaviorArtifacts["technicalSequenceFlows"][0] => {
  const evidence: string[] = [];
  const steps: string[] = [];
  const servicePath: string[] = [];
  const integrationPath: string[] = [];
  const result: string[] = [...pattern.expectedResult];

  // ── Entry point resolution ────────────────────────────────────────────────
  const routeConfirmed = routeEntry !== undefined;
  const componentConfirmed = componentFacts !== undefined;
  const entryParts: string[] = [];

  if (routeConfirmed) {
    const displayRoute = `/${routeEntry}`;
    entryParts.push(displayRoute);
    evidence.push(`route confirmed: ${displayRoute} in route config`);
  }
  if (componentFacts) {
    const displayComp = path.basename(componentFacts.source);
    // Only link route→component when the component name from routes matches the file
    if (routeConfirmed && routeConfirmedComponent) {
      const compBase = path.basename(componentFacts.source)
        .replace(/\.(component|page|container)\.(ts|js)$/, "")
        .toLowerCase()
        .replace(/-/g, "");
      const routeComp = routeConfirmedComponent.toLowerCase().replace("component", "").replace(/-/g, "");
      const linked = compBase.includes(routeComp) || routeComp.includes(compBase);
      entryParts.push(linked ? displayComp : `${displayComp} (entry inferred from component/service usage, not directly confirmed from route config)`);
      evidence.push(`component: ${componentFacts.source}`);
    } else if (!routeConfirmed) {
      entryParts.push(`${displayComp} (entry inferred from component/service usage, not directly confirmed from route config)`);
      evidence.push(`component: ${componentFacts.source}`);
    } else {
      entryParts.push(displayComp);
      evidence.push(`component: ${componentFacts.source}`);
    }
  }
  const entryPoint = entryParts.join(" → ") || "entry point unknown";

  steps.push(`1. User navigates to ${entryPoint}`);

  // ── ngOnInit service calls ────────────────────────────────────────────────
  if (componentFacts && componentFacts.onInitCalls.length > 0) {
    const calls = componentFacts.onInitCalls.slice(0, 4)
      .map((c) => `${c.localVar}.${c.method}()`)
      .join(", ");
    steps.push(`2. ngOnInit: ${calls}`);
    evidence.push(`ngOnInit calls: ${calls}`);
  }

  // ── Form initialisation ───────────────────────────────────────────────────
  if (componentFacts && componentFacts.formNames.length > 0) {
    steps.push(`3. Reactive form initialised: ${componentFacts.formNames.join(", ")}`);
  }

  // ── Submit handlers ───────────────────────────────────────────────────────
  if (componentFacts && componentFacts.submitHandlers.length > 0) {
    const handlers = componentFacts.submitHandlers.slice(0, 2).join(", ");
    steps.push(`4. User action triggers: ${handlers}`);
    evidence.push(`submit handlers: ${handlers}`);
  }

  // ── Service / HTTP resolution — strict method matching ───────────────────
  const serviceMethodsConfirmed: string[] = [];

  for (const svc of serviceFacts) {
    const calledMethods = componentFacts ? resolveCalledMethods(componentFacts, svc, pattern) : [];
    const relevantCalls = calledMethods.length > 0
      ? svc.httpCalls.filter((c) => calledMethods.includes(c.methodName))
      : svc.httpCalls.filter((c) => pattern.expectedVerbs.length === 0 || pattern.expectedVerbs.includes(c.verb));

    servicePath.push(svc.source);
    serviceMethodsConfirmed.push(...calledMethods);

    if (relevantCalls.length > 0) {
      const desc = relevantCalls.slice(0, 2).map((c) => {
        const methodLabel = c.methodName !== "(unknown)" ? `${c.methodName}()` : "";
        return `${svc.source}${methodLabel ? ` [${methodLabel}]` : ""} → ${c.verb.toUpperCase()} ${c.urlPattern}`;
      }).join("; ");
      integrationPath.push(desc);
      steps.push(`5. Service HTTP call: ${desc}`);
      evidence.push(`HTTP usage confirmed in ${svc.source} (${relevantCalls.map((c) => c.verb.toUpperCase()).join("/")})`);
    } else if (svc.usesHttpClient && calledMethods.length > 0) {
      // Service uses HttpClient and component calls methods, but URL not captured
      const methodsLabel = calledMethods.slice(0, 2).join(", ");
      const desc = `${svc.source} [${methodsLabel}] → HTTP (URL pattern not captured)`;
      integrationPath.push(desc);
      steps.push(`5. Service call: ${desc}`);
      evidence.push(`method-level call confirmed: ${methodsLabel} in ${svc.source}`);
    } else if (calledMethods.length > 0) {
      const desc = `${svc.source} [${calledMethods.slice(0, 2).join(", ")}] (no HttpClient — may be in-memory or shared store)`;
      integrationPath.push(desc);
      steps.push(`5. Service call: ${desc}`);
    }
  }

  if (integrationPath.length === 0) {
    if (mockVsApi === "mock-driven") {
      integrationPath.push("mock data response (mock-driven repo — no real HTTP calls detected)");
      steps.push("5. Mock data returned (no confirmed HttpClient calls)");
    } else {
      integrationPath.push("service interaction not confirmed from static evidence");
    }
  }

  // ── Subscribe chains ──────────────────────────────────────────────────────
  if (componentFacts && componentFacts.subscribeCalls.length > 0) {
    const calls = componentFacts.subscribeCalls.slice(0, 2)
      .map((c) => `${c.localVar}.${c.method}(...).subscribe()`)
      .join("; ");
    steps.push(`6. Subscribe: ${calls}`);
    evidence.push(`subscribe chains: ${calls}`);
  }

  // ── Router navigation ─────────────────────────────────────────────────────
  if (componentFacts && componentFacts.navigateCalls.length > 0) {
    const nav = componentFacts.navigateCalls[0];
    result.push(`navigation: ${nav}`);
    steps.push(`7. ${nav}`);
    evidence.push(`router.navigate confirmed: ${nav}`);
  }

  // ── Confidence scoring ────────────────────────────────────────────────────
  // high = route + component + service methods all confirmed
  // medium = one of those is inferred
  // low = two or more are inferred
  const routePts = routeConfirmed ? 1 : 0;
  const compPts = componentConfirmed ? 1 : 0;
  const svcPts = serviceMethodsConfirmed.length > 0 ? 1 : (serviceFacts.length > 0 ? 0 : -1);
  const httpPts = integrationPath.some((p) => /→\s*(GET|POST|PUT|DELETE|PATCH)/i.test(p)) ? 1 : 0;

  const total = routePts + compPts + svcPts + httpPts;
  const confidence: "high" | "medium" | "low" = total >= 4 ? "high" : total >= 2 ? "medium" : "low";

  return {
    name: `${pattern.name} flow`,
    flowType: pattern.flowType,
    trigger: pattern.trigger,
    entryPoint,
    routeConfirmed,
    componentConfirmed,
    serviceMethodsConfirmed,
    servicePath,
    integrationPath,
    result,
    confidence,
    evidence,
    steps: steps.length > 0 ? steps : [`${pattern.name}: inferred from codebase signals only`],
  };
};

// ---------------------------------------------------------------------------
// Frontend flow inference (Angular)
// ---------------------------------------------------------------------------

// Components that are structural/shared — should NOT be a flow's main entry point
const SHARED_COMPONENT_RE = /avatar|uploader|header|footer|sidebar|card|badge|button|nav|toolbar|spinner|modal|dialog|chip|tag|toast|toast/i;

const inferFrontendFlows = (
  repoPath: string,
  allFiles: string[],
  staticResult: StaticCodeAnalysisArtifacts
): RuntimeBehaviorArtifacts["technicalSequenceFlows"] => {
  // ── Parse route files ─────────────────────────────────────────────────────
  const routeMap = new Map<string, string>(); // routePath → component class name
  for (const rf of allFiles.filter((f) => ROUTE_FILE_RE.test(f))) {
    for (const [p, c] of parseRouteFile(safeReadText(rf))) {
      if (!routeMap.has(p)) routeMap.set(p, c);
    }
  }
  // Reverse: component class name (lower) → route path
  const classToRoute = new Map<string, string>();
  for (const [rp, cls] of routeMap) classToRoute.set(cls.toLowerCase(), rp);

  // ── Extract component facts ───────────────────────────────────────────────
  const compFactsMap = new Map<string, ComponentFacts>();
  for (const cf of allFiles.filter((f) => /\.(component|page|container)\.(ts|js)$/.test(f) && !/\.spec\./.test(f))) {
    if (SHARED_COMPONENT_RE.test(path.basename(cf))) continue; // skip structural/shared components
    const src = relativePath(repoPath, cf);
    compFactsMap.set(src, extractComponentFacts(safeReadText(cf), src));
  }

  // ── Extract service facts ─────────────────────────────────────────────────
  const svcFactsMap = new Map<string, ServiceFacts>();
  for (const sf of allFiles.filter((f) => /\.service\.(ts|js)$/.test(f) && !/\.spec\./.test(f))) {
    const src = relativePath(repoPath, sf);
    svcFactsMap.set(src, extractServiceFacts(safeReadText(sf), src));
  }

  const mockVsApi = (staticResult as Record<string, any>).mockVsApiAssessment?.classification ?? "unknown";
  const flows: RuntimeBehaviorArtifacts["technicalSequenceFlows"] = [];

  // ── Match known patterns ──────────────────────────────────────────────────
  for (const pattern of FLOW_PATTERNS) {
    // Find component(s) matching the pattern keywords — prefer page-level components
    const matchingComps = [...compFactsMap.values()]
      .filter((cf) => pattern.componentKeywords.some((kw) => cf.source.toLowerCase().includes(kw)))
      .sort((a, b) => {
        // prefer page/container components over generic components
        const aIsPage = /page|container/i.test(a.source) ? -1 : 0;
        const bIsPage = /page|container/i.test(b.source) ? -1 : 0;
        return aIsPage - bIsPage;
      });

    // Find route: prefer exact route-file confirmation
    const matchingRoute = [...routeMap.entries()].find(([rp]) =>
      pattern.pathKeywords.some((kw) => rp.toLowerCase() === kw || rp.toLowerCase().includes(kw))
    );

    if (matchingComps.length === 0 && !matchingRoute) continue;

    // Prefer component that is actually mapped by a route, then fall back to keyword match
    let compFacts = matchingComps[0];
    const routeEntry = matchingRoute?.[0];
    const routeConfirmedComponent = matchingRoute?.[1]; // class name from route config

    // Try to find the component file whose class name matches the route-declared class name
    if (routeConfirmedComponent) {
      const routeClassLower = routeConfirmedComponent.toLowerCase().replace("component", "").replace(/[-_]/g, "");
      const routeMappedComp = [...compFactsMap.values()].find((cf) => {
        const base = path.basename(cf.source)
          .replace(/\.(component|page|container)\.(ts|js)$/, "")
          .toLowerCase()
          .replace(/-/g, "");
        return base === routeClassLower || routeClassLower.includes(base) || base.includes(routeClassLower);
      });
      if (routeMappedComp) compFacts = routeMappedComp;
    }

    // Gather services injected in the matched component
    const usedSvcFacts: ServiceFacts[] = [];
    if (compFacts) {
      for (const inj of compFacts.injectedServices) {
        const found = [...svcFactsMap.values()].find((sf) => {
          const base = path.basename(sf.source).replace(/\.service\.(ts|js)$/, "").toLowerCase();
          const typeLower = inj.typeName.toLowerCase().replace("service", "");
          return typeLower === base || typeLower.includes(base) || base.includes(typeLower);
        });
        if (found && !usedSvcFacts.some((s) => s.source === found.source)) usedSvcFacts.push(found);
      }
    }
    // Fallback: match service file by pattern keyword only if no injection match
    if (usedSvcFacts.length === 0) {
      for (const sf of svcFactsMap.values()) {
        if (pattern.serviceKeywords.some((kw) => sf.source.toLowerCase().includes(kw))) {
          usedSvcFacts.push(sf);
          break;
        }
      }
    }

    flows.push(buildFlow(pattern, routeEntry, routeConfirmedComponent, compFacts, usedSvcFacts, mockVsApi));
  }

  // ── Generic flows for routes not matched by known patterns ────────────────
  for (const [routePath, componentName] of routeMap) {
    if (flows.length >= 12) break;
    if (FLOW_PATTERNS.some((p) => p.pathKeywords.some((kw) => routePath.toLowerCase().includes(kw)))) continue;
    if (componentName.startsWith("lazy:") && routePath.length < 2) continue;

    const routeClassLower = componentName.toLowerCase().replace("component", "").replace(/[-_]/g, "");
    const compFacts = [...compFactsMap.values()].find((cf) => {
      const base = path.basename(cf.source).replace(/\.(component|page|container)\.(ts|js)$/, "").toLowerCase().replace(/-/g, "");
      return base === routeClassLower || routeClassLower.includes(base) || base.includes(routeClassLower);
    });

    if (!compFacts) continue; // skip generic routes without a resolved component

    const svcFacts = [...svcFactsMap.values()].filter((sf) =>
      compFacts.injectedServices.some((inj) =>
        sf.source.toLowerCase().includes(inj.typeName.toLowerCase().replace("service", ""))
      )
    );

    const displayName = componentName.replace(/Component$/, "").replace(/Page$/, "") || routePath;
    const genericPattern: FlowPattern = {
      name: displayName,
      flowType: compFacts.submitHandlers.length > 0 ? "form-submit" : "page-load",
      pathKeywords: [routePath],
      componentKeywords: [componentName],
      serviceKeywords: [],
      expectedVerbs: [],
      submitKeywords: [],
      trigger: `User navigates to /${routePath}`,
      expectedResult: ["data loaded on init", "UI rendered"],
    };

    const flow = buildFlow(genericPattern, routePath, componentName, compFacts, svcFacts, mockVsApi);
    // Only include generic flows with at least medium confidence (route + component confirmed)
    if (flow.confidence !== "low") flows.push(flow);
  }

  return flows;
};

// ---------------------------------------------------------------------------
// Backend flow inference (controller → service → repository)
// ---------------------------------------------------------------------------

const inferBackendFlows = (
  dependencyGraph: StaticCodeAnalysisArtifacts["dependencyGraph"]
): RuntimeBehaviorArtifacts["technicalSequenceFlows"] => {
  const flows: RuntimeBehaviorArtifacts["technicalSequenceFlows"] = [];
  for (const dep of dependencyGraph) {
    if (!/controller/i.test(dep.file)) continue;
    const svcImports = dep.imports.filter((i) => /service/i.test(i));
    const repoImports = dep.imports.filter((i) => /repo|repository/i.test(i));
    const chain = [dep.file, ...svcImports, ...repoImports];
    if (chain.length <= 1) continue;
    flows.push({
      name: `Flow from ${dep.file}`,
      flowType: "backend-chain",
      trigger: "HTTP request received at controller",
      entryPoint: dep.file,
      routeConfirmed: false,
      componentConfirmed: false,
      serviceMethodsConfirmed: [],
      servicePath: svcImports,
      integrationPath: repoImports,
      result: ["response returned to client"],
      confidence: "medium",
      evidence: [`controller imports: ${dep.imports.slice(0, 5).join(", ")}`],
      steps: chain,
    });
  }
  return flows;
};

// ---------------------------------------------------------------------------
// Workflow state transition grouping
// ---------------------------------------------------------------------------

const WORKFLOW_GROUPS = [
  { workflow: "Authentication", keywords: ["auth", "token", "session", "logged", "authenticated", "isLoggedIn"] },
  { workflow: "Blog/Post Lifecycle", keywords: ["post", "blog", "article", "published", "draft", "archived"] },
  { workflow: "Question/Answer Lifecycle", keywords: ["question", "answer", "solved", "unanswered", "accepted"] },
  { workflow: "Moderation/Report Lifecycle", keywords: ["report", "flagged", "approved", "rejected", "pending", "moderate"] },
  { workflow: "Notification Read State", keywords: ["notification", "unread", "read", "seen", "unseen"] },
  { workflow: "User Profile State", keywords: ["profile", "avatar", "bio", "username"] },
  { workflow: "Form/Loading State", keywords: ["loading", "error", "success", "submitted", "isLoading", "isError"] },
];

const inferWorkflowStateTransitions = (
  repoPath: string,
  allFiles: string[]
): RuntimeBehaviorArtifacts["workflowStateTransitions"] => {
  type RawT = { stateProp: string; value: string; source: string };
  const rawMap = new Map<string, RawT>();

  for (const file of allFiles.filter((f) => /\.(ts|js)$/.test(f) && !/\.spec\./.test(f))) {
    const src = relativePath(repoPath, file);
    for (const line of safeReadText(file).split("\n")) {
      const m = line.match(/(status|state|isLoading|isError|isSubmitting|isSubmitted)\s*[=:]\s*['"`]([^'"`]+)['"`]/i);
      if (m) {
        const key = `${m[1].toLowerCase()}=${m[2].toLowerCase()}`;
        if (!rawMap.has(key)) rawMap.set(key, { stateProp: m[1], value: m[2], source: src });
      }
    }
  }

  const results: NonNullable<RuntimeBehaviorArtifacts["workflowStateTransitions"]> = [];
  for (const wg of WORKFLOW_GROUPS) {
    const relevant = [...rawMap.values()].filter((t) =>
      wg.keywords.some(
        (kw) =>
          t.value.toLowerCase().includes(kw) ||
          t.stateProp.toLowerCase().includes(kw) ||
          t.source.toLowerCase().includes(kw)
      )
    );
    if (relevant.length === 0) continue;
    results.push({
      workflow: wg.workflow,
      states: [...new Set(relevant.map((t) => t.value))],
      transitions: relevant.slice(0, 8).map((t) => ({
        from: "previous state",
        to: t.value,
        trigger: `${t.stateProp} assigned in ${t.source}`,
        source: t.source,
      })),
    });
  }
  return results;
};

const toLegacyStateTransitions = (
  wf: RuntimeBehaviorArtifacts["workflowStateTransitions"] = []
): RuntimeBehaviorArtifacts["stateTransitions"] =>
  wf.flatMap((w) =>
    (w.transitions ?? []).map((t) => ({ state: t.to, transition: t.trigger, source: t.source }))
  );

// ---------------------------------------------------------------------------
// Meaningful exception handling analysis
// ---------------------------------------------------------------------------

const inferExceptionHandling = (
  repoPath: string,
  allFiles: string[]
): RuntimeBehaviorArtifacts["exceptionHandlingBehavior"] => {
  const results: RuntimeBehaviorArtifacts["exceptionHandlingBehavior"] = [];
  const seen = new Set<string>();

  type SurfacedAt = "interceptor-layer" | "service-layer" | "component-subscribe-block" | "component-property";

  const add = (key: string, source: string, pattern: string, surfacedAt: SurfacedAt, impact: string) => {
    if (!seen.has(key)) { seen.add(key); results.push({ source, pattern, surfacedAt, impact }); }
  };

  for (const file of allFiles.filter((f) => /\.(ts|js)$/.test(f) && !/\.spec\./.test(f))) {
    const src = relativePath(repoPath, file);
    const content = safeReadText(file);
    const isInterceptor = /interceptor/i.test(src);
    const isService = /\.service\.(ts|js)$/.test(src);
    const isComponent = /\.(component|page)\.(ts|js)$/.test(src);

    if (/catchError\s*\(/.test(content)) {
      const hasUiBinding = /snackBar|toast|alert\(|notify|this\.error\s*=|this\.errorMsg\s*=|this\.errorMessage\s*=/.test(content);
      if (isInterceptor) {
        add(`catchError:${src}`, src, "Observable error handling via catchError() in HTTP interceptor",
          "interceptor-layer",
          "HTTP errors caught before reaching components — likely transforms or re-throws error response");
      } else if (isService) {
        add(`catchError:${src}`, src, "Observable error handling via catchError() in service",
          "service-layer",
          hasUiBinding
            ? "Error surfaced to caller via transformed observable — component subscribe block will receive error"
            : "Error caught in service-layer stream; may be swallowed — confirm component error handling");
      } else if (isComponent) {
        add(`catchError:${src}`, src, "Observable error handling via catchError() in component",
          "component-subscribe-block",
          hasUiBinding
            ? "Error triggers UI update (snackBar/toast/error property) in component"
            : "Error caught in component stream — check whether user sees any feedback");
      }
    }

    if (/\.finalize\s*\(/.test(content) && /isLoading|loading/.test(content)) {
      const layer: SurfacedAt = isService ? "service-layer" : "component-subscribe-block";
      add(`finalize:${src}`, src, "Loading state cleanup via finalize()",
        layer,
        "isLoading flag reset on stream completion or error — prevents spinner getting stuck");
    }

    if (isInterceptor && /catchError|HttpErrorResponse|status\s*===?\s*[45]\d\d/.test(content)) {
      const has401 = /401|unauthorized/i.test(content);
      const has403 = /403|forbidden/i.test(content);
      const has5xx = /5\d\d|server.?error/i.test(content);
      add(
        `intercept:${src}`, src,
        `HTTP interceptor handles${has401 ? " 401 Unauthorized" : ""}${has403 ? " 403 Forbidden" : ""}${has5xx ? " 5xx Server Error" : ""} responses`,
        "interceptor-layer",
        has401
          ? "On 401: likely clears auth token and redirects to /login route"
          : "HTTP error propagated from interceptor layer — individual component subscribe blocks may still receive error"
      );
    }

    if (isComponent && /this\.errorMessage\s*=|this\.error\s*=|this\.errorMsg\s*=/.test(content)) {
      add(`errprop:${src}`, src, "Error state bound to component property (errorMessage / error / errorMsg)",
        "component-property",
        "Auth/form/API errors set on component and rendered in template via data binding");
    }

    if (/snackBar\.open|MatSnackBar|toast\.error|toast\.show|notification\.error|alertService/i.test(content)) {
      const layer: SurfacedAt = isService ? "service-layer" : "component-subscribe-block";
      add(`snack:${src}`, src, "User-visible error or success notification via SnackBar/Toast/AlertService",
        layer,
        "User is informed of the operation result through a UI notification overlay");
    }
  }

  return results.slice(0, 30);
};

// ---------------------------------------------------------------------------
// Cron / batch job detection — strict (avoids false frontend positives)
// ---------------------------------------------------------------------------

const inferCronJobs = (
  repoPath: string,
  allFiles: string[],
  isFrontendOnly: boolean
): RuntimeBehaviorArtifacts["cronBatchJobs"] => {
  // Frontend-only Angular apps do not have cron jobs
  if (isFrontendOnly) return [];

  const results: RuntimeBehaviorArtifacts["cronBatchJobs"] = [];
  const seen = new Set<string>();

  for (const file of allFiles.filter((f) => /\.(ts|js|yml|yaml)$/.test(f))) {
    const src = relativePath(repoPath, file);
    const content = safeReadText(file);

    // Require concrete scheduler evidence — not just the word "worker"
    const hasCron = /@Cron\s*\(|@Schedule\s*\(/.test(content);
    const hasBullmq = /\bbullmq\b|BullModule|new\s+Queue\s*\(|@InjectQueue|@Process\s*\(/.test(content);
    const hasSchedulerApi = /\bsetInterval\s*\(|TimerTask|ScheduledExecutorService|node-cron|cron\.schedule\s*\(/.test(content);
    const hasWebWorker = /new\s+Worker\s*\(|postMessage\s*\(|onmessage\s*=/.test(content);

    if (!hasCron && !hasBullmq && !hasSchedulerApi && !hasWebWorker) continue;
    if (seen.has(src)) continue;
    seen.add(src);

    let indicator = "Background task or scheduler pattern detected";
    const cronMatch = content.match(/@Cron\s*\(\s*['"`]([^'"`]+)['"`]\)/);
    if (cronMatch) indicator = `Cron schedule: ${cronMatch[1]}`;
    else if (hasBullmq) indicator = "BullMQ job queue or worker detected";
    else if (hasSchedulerApi) indicator = "Timer/scheduler-based polling or background task";
    else if (hasWebWorker) indicator = "Web Worker detected — offloads work to background thread";

    results.push({ source: src, indicator });
  }
  return results.slice(0, 20);
};

// ---------------------------------------------------------------------------
// Missing areas & remediation
// ---------------------------------------------------------------------------

const buildMissingAreas = (
  flows: RuntimeBehaviorArtifacts["technicalSequenceFlows"],
  allFiles: string[],
  hasRouteFile: boolean
): NonNullable<RuntimeBehaviorArtifacts["missingOrWeakAreas"]> => {
  const result: NonNullable<RuntimeBehaviorArtifacts["missingOrWeakAreas"]> = [];

  const highFlows = flows.filter((f) => f.confidence === "high").length;
  const medFlows = flows.filter((f) => f.confidence === "medium").length;
  const lowFlows = flows.filter((f) => f.confidence === "low");
  const unconfirmedRouteFlows = flows.filter((f) => !f.routeConfirmed).map((f) => f.name);
  const unconfirmedSvcFlows = flows.filter((f) => !f.componentConfirmed || f.serviceMethodsConfirmed.length === 0).map((f) => f.name);

  if (highFlows === 0 && medFlows < 2) {
    result.push({
      issue: "No high-confidence runtime flows could be inferred",
      whyItMatters: "Cannot reconstruct reliable user journeys; behavioral documentation will be speculative",
      affectedFlows: flows.map((f) => f.name),
      confidence: "high",
      suggestedNextRefinement: "Verify app.routes.ts exists and component files follow Angular naming conventions (*.component.ts, *.page.ts)",
    });
  }

  if (!hasRouteFile) {
    result.push({
      issue: "No Angular route file found (app.routes.ts / app-routing.module.ts)",
      whyItMatters: "Route→component mapping is not confirmed — all entry points are inferred from file names only",
      affectedFlows: unconfirmedRouteFlows.slice(0, 5),
      confidence: "high",
      suggestedNextRefinement:
        "Locate routing module — check NgModule imports or look for standalone bootstrapApplication() with routes array",
    });
  } else if (unconfirmedRouteFlows.length > 0) {
    result.push({
      issue: `${unconfirmedRouteFlows.length} flow(s) have entry points inferred from component names, not confirmed from route config`,
      whyItMatters: "These flows may reference wrong page components as entry points",
      affectedFlows: unconfirmedRouteFlows.slice(0, 5),
      confidence: "medium",
      suggestedNextRefinement: "Verify each flow's route in app.routes.ts and confirm component class name matches",
    });
  }

  const compFiles = allFiles.filter((f) => /\.component\.(ts|js)$/.test(f) && !/\.spec/.test(f));
  const submitCount = compFiles
    .slice(0, 20)
    .filter((f) => /onSubmit|onLogin|handleSubmit|onRegister|onSave/i.test(safeReadText(f))).length;
  if (submitCount === 0 && compFiles.length > 0) {
    result.push({
      issue: "No explicit form submit handlers found in component files",
      whyItMatters: "Form submission flows (login, register, create) cannot be traced from static evidence",
      affectedFlows: flows.filter((f) => f.flowType === "form-submit").map((f) => f.name),
      confidence: "medium",
      suggestedNextRefinement:
        "Search templates for (ngSubmit) bindings; verify handler names match expected conventions (onSubmit, onLogin, etc.)",
    });
  }

  if (unconfirmedSvcFlows.length > 0) {
    result.push({
      issue: `${unconfirmedSvcFlows.length} flow(s) could not confirm which service methods are called`,
      whyItMatters: "Service interaction for these flows is inferred from service file names, not from component injection + method call evidence",
      affectedFlows: unconfirmedSvcFlows.slice(0, 6),
      confidence: "medium",
      suggestedNextRefinement:
        "Confirm service method names by reading component constructors and tracing this.serviceName.methodName() call sites",
    });
  }

  if (lowFlows.length > 2) {
    result.push({
      issue: `${lowFlows.length} flows are low-confidence — two or more of route, component, and service are unconfirmed`,
      whyItMatters: "These flows are largely speculative and should not be presented as factual user journeys",
      affectedFlows: lowFlows.map((f) => f.name),
      confidence: "medium",
      suggestedNextRefinement: "These flows should be verified manually by inspecting route config, page components, and injected services",
    });
  }

  // Backend-only limitation note for frontend repos
  if (!allFiles.some((f) => /controller\.(ts|js)$/.test(f)) && flows.some((f) => f.flowType !== "backend-chain")) {
    result.push({
      issue: "Backend endpoint details are unavailable — flow integration paths represent frontend service calls only",
      whyItMatters: "HTTP method and response shape are inferred from frontend service files; actual backend contract is unknown",
      affectedFlows: flows.filter((f) => f.integrationPath && f.integrationPath.length > 0).map((f) => f.name).slice(0, 5),
      confidence: "low",
      suggestedNextRefinement: "Inspect the backend API or OpenAPI spec to validate URL paths and response contracts",
    });
  }

  return result.slice(0, 8);
};

const buildRemediationNotes = (
  flows: RuntimeBehaviorArtifacts["technicalSequenceFlows"],
  allFiles: string[],
  hasRouteFile: boolean
): NonNullable<RuntimeBehaviorArtifacts["remediationNotes"]> => {
  const notes: NonNullable<RuntimeBehaviorArtifacts["remediationNotes"]> = [];

  if (!hasRouteFile) {
    const hints = allFiles.filter((f) => /routing|routes/i.test(f)).map((f) => path.basename(f)).slice(0, 5);
    notes.push({
      reason: "Route file not found — flow entry points inferred from file naming only, not from actual route configuration",
      filesToInspect: hints.length > 0 ? hints : ["app.routes.ts", "app-routing.module.ts"],
      issueType: "analysis-gap",
    });
  }

  const lowConf = flows.filter((f) => f.confidence === "low");
  if (lowConf.length > 0) {
    // Collect unique service files referenced by low-confidence flows
    const svcFiles = [...new Set(lowConf.flatMap((f) => f.servicePath ?? []))].slice(0, 4);
    notes.push({
      reason: `${lowConf.length} flow(s) are low-confidence — route, component, or service method could not be confirmed`,
      filesToInspect: [
        "app.routes.ts",
        ...svcFiles,
        "src/app/*/components/",
      ],
      issueType: "analysis-gap",
    });
  }

  const formFlowsNoHandler = flows.filter((f) => f.flowType === "form-submit" && f.serviceMethodsConfirmed.length === 0);
  if (formFlowsNoHandler.length > 0) {
    const relatedComps = [...new Set(
      formFlowsNoHandler.flatMap((f) => f.evidence ?? []).filter((e) => e.startsWith("component:")).map((e) => e.replace("component: ", ""))
    )].slice(0, 3);
    notes.push({
      reason: `${formFlowsNoHandler.length} form-submit flow(s) have no confirmed service method calls — submit handlers may not be named by convention or may use inline (ngSubmit)`,
      filesToInspect: relatedComps.length > 0 ? relatedComps : ["src/app/*/components/"],
      issueType: "missing-explicit-action",
    });
  }

  if (!allFiles.some((f) => /\.spec\.(ts|js)$/.test(f))) {
    notes.push({
      reason: "No test files found — runtime behavior cannot be validated against test assertions or mocked service expectations",
      filesToInspect: [],
      issueType: "missing-tests",
    });
  }

  // Navigation hints for navigation flows without confirmed navigate calls
  const navFlowsNoNav = flows.filter((f) =>
    (f.flowType === "navigation-search" || f.flowType === "page-load") &&
    !(f.evidence ?? []).some((e) => e.includes("router.navigate"))
  );
  if (navFlowsNoNav.length > 0) {
    notes.push({
      reason: `${navFlowsNoNav.length} page-load/navigation flow(s) have no confirmed router.navigate() calls — post-action navigation is inferred`,
      filesToInspect: navFlowsNoNav.flatMap((f) => f.evidence ?? []).filter((e) => e.startsWith("component:")).map((e) => e.replace("component: ", "")).slice(0, 3),
      issueType: "missing-explicit-action",
    });
  }

  return notes.slice(0, 6);
};

// ---------------------------------------------------------------------------
// Main inference function
// ---------------------------------------------------------------------------

const inferRuntimeBehavior = async (input: Record<string, unknown>): Promise<RuntimeBehaviorArtifacts> => {
  requireInputFields(input, ["repoPath"]);
  await warmupA2AModel();

  const repoPath = String(input.repoPath);

  const staticResult = (input.staticCodeAnalysis || {}) as StaticCodeAnalysisArtifacts;
  const dependencyGraph = Array.isArray(staticResult.dependencyGraph) ? staticResult.dependencyGraph : [];
  const allFiles = walkFiles(repoPath, [".ts", ".js", ".java", ".py", ".yml", ".yaml"]);

  const hasRouteFile = allFiles.some((f) => ROUTE_FILE_RE.test(f));
  const isFrontend =
    allFiles.some((f) => /\.(component|page)\.(ts|js)$/.test(f)) || hasRouteFile;
  const isBackend =
    allFiles.some((f) => /controller\.(ts|js)$/.test(f)) ||
    dependencyGraph.some((d) => /controller/i.test(d.file));
  const isFrontendOnly = isFrontend && !isBackend;

  // Build runtime flows
  let sequenceFlows: RuntimeBehaviorArtifacts["technicalSequenceFlows"] = [];
  if (isFrontend) {
    sequenceFlows = inferFrontendFlows(repoPath, allFiles, staticResult);
  }
  if (isBackend || sequenceFlows.length === 0) {
    sequenceFlows = [...sequenceFlows, ...inferBackendFlows(dependencyGraph)];
  }

  // State transitions
  const workflowStateTransitions = inferWorkflowStateTransitions(repoPath, allFiles);
  const stateTransitions = toLegacyStateTransitions(workflowStateTransitions);

  // E2E paths: only medium/high confidence flows, or flows with confirmed service methods
  const endToEndTransactionPaths: RuntimeBehaviorArtifacts["endToEndTransactionPaths"] = sequenceFlows
    .filter((f) => f.confidence !== "low" || f.serviceMethodsConfirmed.length > 0)
    .slice(0, 10)
    .map((f) => ({ name: f.name, chain: f.steps ?? [], confidence: f.confidence }));

  const exceptionHandlingBehavior = inferExceptionHandling(repoPath, allFiles);
  const cronBatchJobs = inferCronJobs(repoPath, allFiles, isFrontendOnly);
  const missingOrWeakAreas = buildMissingAreas(sequenceFlows, allFiles, hasRouteFile);
  const remediationNotes = buildRemediationNotes(sequenceFlows, allFiles, hasRouteFile);

  const highCount = sequenceFlows.filter((f) => f.confidence === "high").length;
  const medCount = sequenceFlows.filter((f) => f.confidence === "medium").length;
  const lowCount = sequenceFlows.filter((f) => f.confidence === "low").length;
  const confidenceNotes: string[] = [
    `${sequenceFlows.length} total flows inferred (${highCount} high / ${medCount} medium / ${lowCount} low confidence)`,
    isFrontend
      ? `Frontend Angular repo: flows inferred from${hasRouteFile ? " confirmed route config" : " component/service names (no route file found)"}${ isBackend ? " + backend controller chains" : ""}`
      : "Backend repo: flows inferred from controller→service→repository import chains",
    `Route-confirmed entry points: ${sequenceFlows.filter((f) => f.routeConfirmed).length} of ${sequenceFlows.length}`,
    `Service methods confirmed: ${sequenceFlows.filter((f) => f.serviceMethodsConfirmed.length > 0).length} of ${sequenceFlows.length} flows`,
    (workflowStateTransitions?.length ?? 0) > 0
      ? `State transitions grouped into ${workflowStateTransitions!.length} workflow(s)`
      : "No domain workflow state transitions found",
    exceptionHandlingBehavior.length > 0
      ? `${exceptionHandlingBehavior.length} exception handling pattern(s) detected`
      : "No meaningful exception handling patterns detected",
  ];

  // LLM enrichment: translate technical import-chain flows into business-readable descriptions
  let llmFlowDescriptions: Array<{ name: string; businessDescription: string }> | undefined;

  const flowsForLLM = sequenceFlows
    .filter((f) => f.confidence !== "low" || f.serviceMethodsConfirmed.length > 0)
    .slice(0, 10);

  if (flowsForLLM.length > 0) {
    const flowLines = flowsForLLM
      .map((f) => `Flow: "${f.name}"\nSteps: ${(f.steps ?? []).join(" → ")}\nType: ${f.flowType}`)
      .join("\n\n");

    const llmFlowPrompt = [
      "Technical sequence flows inferred from codebase import chains:",
      "",
      flowLines,
      "",
      "For each flow, write exactly one sentence describing what the user or system is doing in business terms.",
      "Avoid technical file names or framework terms — speak to a product manager.",
      "",
      "Return raw JSON only (no markdown fences):",
      `[{ "name": "<exact flow name>", "businessDescription": "<one business sentence>" }]`,
    ].join("\n");

    const llmFlowRaw = await invokeA2AModel(
      "You translate technical software flow chains into clear business process descriptions for product stakeholders.",
      llmFlowPrompt,
      600
    );
    const parsed = parseJsonFromLLM<Array<{ name: string; businessDescription: string }>>(llmFlowRaw);
    if (Array.isArray(parsed) && parsed.length > 0) llmFlowDescriptions = parsed;
  }

  return {
    technicalSequenceFlows: sequenceFlows,
    stateTransitions,
    endToEndTransactionPaths,
    workflowStateTransitions,
    cronBatchJobs,
    exceptionHandlingBehavior,
    missingOrWeakAreas,
    remediationNotes,
    confidenceNotes,
    llmFlowDescriptions,
  };
};

const server = new BaseAgentServer(card);
server.registerTask("infer_runtime_behavior", inferRuntimeBehavior as (input: Record<string, unknown>) => Promise<Record<string, unknown>>);

const port = Number(process.env.PORT || 4203);
server.start(port);
