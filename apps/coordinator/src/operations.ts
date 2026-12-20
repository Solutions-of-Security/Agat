import type { AgatRole } from "./auth.js";
import { DATA_CATEGORIES } from "./data-policy.js";
import { ADMIN_ROLES, APPROVE_ROLES, DESIGN_ROLES, EXECUTE_ROLES, EXPORT_ROLES, READ_ROLES, hasAllowedRole } from "./access-policy.js";

export interface Operation {
  name: string;
  description: string;
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  roles: readonly AgatRole[];
  inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
  readOnly: boolean;
  destructive: boolean;
}

function operation(
  name: string, description: string, method: Operation["method"], path: string,
  roles: readonly AgatRole[], body?: Record<string, unknown>, options: { destructive?: boolean; optionalBody?: boolean } = {},
): Operation {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  if (path.includes(":id")) {
    properties.id = { type: "string", minLength: 1, maxLength: 200, description: "Resource ID in the active project" };
    required.push("id");
  }
  if (body) {
    properties.body = { type: "object", description: "HTTP request body; see docs/api.md", ...body };
    if (!options.optionalBody) required.push("body");
  }
  return { name, description, method, path, roles, readOnly: method === "GET", destructive: options.destructive ?? false,
    inputSchema: { type: "object", properties, required, additionalProperties: false } };
}

const text = { type: "string" };
const strings = { type: "array", items: text };
const publicModelContext = { ...strings, minItems: 1, uniqueItems: true,
  description: "Confirm that the context is public for this run. List each approved external recipient once. For agents use consentReference from the current overview when present, otherwise connection:<id>:<revision>. For processes use externalModels[].reference from the current preflight." };
const expectedDraftRevision = { ...text, pattern: "^[0-9a-f]{64}$", maxLength: 64,
  description: "Use draftRevision from the process you reviewed. On PROCESS_DRAFT_CONFLICT read the process and review the new draft." };
const updateProcessBody = {
  properties: { name: { ...text, minLength: 1 }, description: { ...text, description: "Omitting this field clears the process description." },
    isTemplate: { type: "boolean" },
    graph: { type: "object" }, expectedDraftRevision },
  required: ["name", "graph"], additionalProperties: false,
};
const publishProcessBody = {
  properties: { expectedDraftRevision }, required: ["expectedDraftRevision"], additionalProperties: false,
};
const runBody = {
  properties: { name: { ...text, minLength: 1 }, input: text, agentIds: { ...strings, minItems: 1 },
    publicModelContext, approvalRequired: { type: "boolean" }, priority: { type: "integer", minimum: 0, maximum: 100 },
    knowledgeCollectionIds: strings, resultDestination: { enum: ["history", "artifacts"] } },
  required: ["name", "input", "agentIds"],
};
const startBody = {
  properties: {
    input: { ...text, maxLength: 100_000 },
    publicModelContext,
    inputIsPublic: { type: "boolean", description: "Explicit confirmation for sensitive-v1. Defaults to false." },
    dataCategories: { type: "array", items: { enum: [...DATA_CATEGORIES] }, uniqueItems: true,
      description: "Declared categories add restrictions. The classifier may add more." },
    files: { type: "array", maxItems: 20, description: "Up to 5 MiB total before base64 encoding",
      items: { type: "object", properties: {
        name: { ...text, minLength: 1, maxLength: 200 }, contentBase64: { ...text, minLength: 1 },
      }, required: ["name", "contentBase64"] } },
    version: { type: "integer", minimum: 1 }, priority: { type: "integer", minimum: 0, maximum: 100 },
    knowledgeCollectionIds: strings, startMode: { enum: ["queue", "now"] },
  },
  anyOf: [
    { required: ["input"], properties: { input: { type: "string", minLength: 1 } } },
    { required: ["files"], properties: { files: { type: "array", minItems: 1 } } },
  ],
};
const decisionBody = {
  properties: { decision: { enum: ["approve", "reject"] }, reason: text, comment: text, formData: { type: "object" } },
  required: ["decision"],
};

// Stable operation names are also MCP tool names (dots become underscores).
// Paths address only dashboard APIs, never worker, enrollment or internal APIs.
export const OPERATIONS: readonly Operation[] = [
  operation("identity.get", "Get the authenticated subject, roles and projects", "GET", "/auth/me", READ_ROLES),
  operation("projects.list", "List projects accessible to the authenticated subject", "GET", "/projects", READ_ROLES),
  operation("projects.create", "Create a project", "POST", "/projects", ADMIN_ROLES, {}),
  operation("overview.get", "Read the active project overview", "GET", "/overview", READ_ROLES),
  operation("agents.list", "List agents in the active project", "GET", "/agents", READ_ROLES),
  operation("agents.create", "Create an agent", "POST", "/agents", DESIGN_ROLES, {}),
  operation("agents.update", "Update an agent using existing promotion rules", "PATCH", "/agents/:id", DESIGN_ROLES, {}),
  operation("runs.list", "List up to 100 runs in dashboard order in the active project", "GET", "/runs", READ_ROLES),
  operation("runs.get", "Get a run, its status and saved output", "GET", "/runs/:id", READ_ROLES),
  operation("runs.create", "Queue a task for explicit agent IDs; returns a run ID without waiting for the model", "POST", "/runs", EXECUTE_ROLES, runBody),
  operation("runs.cancel", "Cancel a run", "POST", "/runs/:id/cancel", EXECUTE_ROLES, undefined, { destructive: true }),
  operation("runs.replay", "Replay a run; inspect side effects before requesting a live replay", "POST", "/runs/:id/replay", EXECUTE_ROLES, {}),
  operation("runs.trace", "Read the saved execution trace of a run", "GET", "/runs/:id/trace", READ_ROLES),
  operation("runs.knowledge", "Read saved knowledge citations for a run", "GET", "/runs/:id/knowledge", READ_ROLES),
  operation("processes.list", "List processes in the active project", "GET", "/processes", READ_ROLES),
  operation("processes.get", "Get a process definition", "GET", "/processes/:id", READ_ROLES),
  operation("processes.create", "Create a draft process or copy a catalog template", "POST", "/processes", DESIGN_ROLES, {}),
  operation("processes.update", "Save a draft. Pass expectedDraftRevision to avoid overwriting concurrent edits", "PATCH", "/processes/:id", DESIGN_ROLES, updateProcessBody),
  operation("processes.publish", "Publish an immutable version. Omitting the body publishes the current draft unconditionally", "POST", "/processes/:id/publish", DESIGN_ROLES, publishProcessBody, { optionalBody: true }),
  operation("processes.preflight", "Check process readiness without starting it", "POST", "/processes/:id/preflight", READ_ROLES, {}),
  operation("processes.start", "Start a published process; returns an instance ID without waiting for completion", "POST", "/processes/:id/start", EXECUTE_ROLES, startBody),
  operation("templates.list", "List built-in process templates", "GET", "/process-templates", READ_ROLES),
  operation("instances.list", "List the latest 100 process instances", "GET", "/process-instances", READ_ROLES),
  operation("instances.get", "Get a process instance and saved results", "GET", "/process-instances/:id", READ_ROLES),
  operation("instances.cancel", "Cancel a process instance", "POST", "/process-instances/:id/cancel", EXECUTE_ROLES, undefined, { destructive: true }),
  operation("instances.replay", "Replay a process instance; prefer safe mode to reuse recorded side effects", "POST", "/process-instances/:id/replay", EXECUTE_ROLES, {}),
  operation("approvals.list", "Read pending stage and MCP approvals; does not grant permission to decide them", "GET", "/approvals", READ_ROLES),
  operation("approvals.decide", "Approve or reject a stage using the authenticated operator identity", "POST", "/approvals/:id", APPROVE_ROLES, decisionBody),
  operation("mcp-approvals.decide", "Decide an outbound MCP approval; existing four-eyes policy still applies", "POST", "/mcp/tool-calls/:id/decision", APPROVE_ROLES, decisionBody),
  operation("knowledge.get", "Read knowledge collections, documents and memory", "GET", "/knowledge", READ_ROLES),
  operation("knowledge.document", "Read a knowledge document", "GET", "/knowledge/documents/:id", READ_ROLES),
  operation("knowledge.export", "Export project knowledge, including full source text", "GET", "/knowledge/export", EXPORT_ROLES),
  operation("knowledge.save-memory", "Explicitly save project memory", "POST", "/knowledge/memory", EXECUTE_ROLES, {
    oneOf: ["working", "episodic"].map(kind => ({
      type: "object", additionalProperties: false, required: ["kind", "content"],
      properties: {
        kind: {const: kind},
        content: {type: "string", minLength: 1, maxLength: 20_000,
          description: "Server requires 1 to 20000 UTF-16 code units after trimming. Supplementary characters count as two units."},
        agentId: {type: ["string", "null"], maxLength: 100},
        ...(kind === "working" ? {ttlSeconds: {type: ["integer", "null"], minimum: 60, maximum: 2_592_000, default: 86_400}} : {}),
      },
    })),
  }),
  operation("fleet.get", "Read fleet status and project policy", "GET", "/fleet", READ_ROLES),
  operation("scheduler.update", "Update the global scheduler", "PATCH", "/settings/scheduler", ADMIN_ROLES, {}),
];

export function availableOperations(roles: ReadonlySet<AgatRole>): Operation[] {
  return OPERATIONS.filter((item) => hasAllowedRole(roles, item.roles));
}

export function operationToolName(name: string): string {
  return `agat_${name.replace(/[.-]/g, "_")}`;
}

export function invocationOpenApi(operations: readonly Operation[], mode: "oidc" | "legacy" | "local" | "legacy-loopback") {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const item of operations) {
    const parameters: unknown[] = [{ in: "header", name: "X-Agat-Project-Id", required: false,
      schema: { type: "string", default: "default" }, description: "Project checked against the authenticated subject" }];
    if (item.path.includes(":id")) parameters.push({ in: "path", name: "id", required: true, schema: { type: "string" } });
    const operationPath = item.path.replace(":id", "{id}");
    (paths[operationPath] ??= {})[item.method.toLowerCase()] = {
      operationId: item.name, summary: item.description, "x-agat-roles": item.roles, parameters,
      ...(item.inputSchema.properties.body ? { requestBody: { required: item.inputSchema.required.includes("body"),
        content: { "application/json": { schema: item.inputSchema.properties.body } } } } : {}),
      responses: {
        "2XX": { description: "Operation accepted or completed; task creation returns an ID. See the endpoint contract for the exact status and payload." },
        "400": { description: "Invalid input" }, "401": { description: "Missing or invalid credentials" },
        "403": { description: "Role or project access denied" }, "404": { description: "Resource not found in the active project" },
        "409": { description: "State conflict or process readiness check failed" }, "413": { description: "Request body too large" },
        "503": { description: "Dependency unavailable; check operation status before retrying a mutation" },
      },
    };
  }
  return { openapi: "3.1.0", info: { title: "Agat invocation API", version: "1.7.0",
    description: "Role-filtered invocation surface. The full dashboard API is documented in docs/api.md." },
    servers: [{ url: "/api/v1" }],
    security: mode === "legacy-loopback" ? [] : mode === "legacy" ? [{ legacyAdmin: [] }] : mode === "local" ? [{ localBearer: [] }] : [{ oidc: [] }],
    components: { securitySchemes: { oidc: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      localBearer: { type: "http", scheme: "bearer" },
      legacyAdmin: { type: "apiKey", in: "header", name: "X-Agat-Admin-Token" } } }, paths };
}

export function operationRequest(item: Operation, input: unknown): { path: string; body?: Record<string, unknown> } {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Operation arguments must be an object");
  const args = input as Record<string, unknown>;
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(item.inputSchema.properties, key)) throw new Error(`Unknown operation argument: ${key}`);
  }
  for (const key of item.inputSchema.required) {
    if (!Object.hasOwn(args, key)) throw new Error(`Missing operation argument: ${key}`);
  }
  let requestPath = item.path;
  if (requestPath.includes(":id")) {
    if (typeof args.id !== "string" || !args.id.trim() || args.id.length > 200 || /[\x00-\x1f\x7f]/.test(args.id)
      || args.id === "." || args.id === "..") throw new Error("Invalid resource ID");
    requestPath = requestPath.replace(":id", encodeURIComponent(args.id));
  }
  if (Object.hasOwn(args, "body") && (!args.body || typeof args.body !== "object" || Array.isArray(args.body))) {
    throw new Error("Operation body must be an object");
  }
  return { path: requestPath, ...(args.body ? { body: args.body as Record<string, unknown> } : {}) };
}
