#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AgatApiClient, AgatApiError, type AgatClientOptions } from "./api-client.js";
import { OPERATIONS } from "./operations.js";

const HELP = `Agat CLI

Usage:
  agat capabilities
  agat whoami
  agat <resource> <action> [id] [--data JSON|@file|-]
  agat run --agent ID [--agent ID] --input TEXT|@file [--name NAME] [--public-model-context REFERENCE]
  agat call <operation> [--data JSON|@file|-]
  agat api <METHOD> </path-relative-to-api/v1> [--data JSON|@file|-]
  agat mcp

Examples:
  agat agents list
  agat runs get RUN_ID
  agat processes start PROCESS_ID --data '{"input":"Prepare a report"}'
  agat call runs.create --data '{"body":{"name":"Review","input":"Text","agentIds":["AGENT_ID"]}}'

Connection options:
  --url URL              AGAT_URL (default: http://127.0.0.1:8787)
  --project ID           AGAT_PROJECT_ID (default: default)
  --token-file PATH      AGAT_ACCESS_TOKEN_FILE, or AGAT_ACCESS_TOKEN in environment
  --admin-token-file PATH  AGAT_ADMIN_TOKEN_FILE, or AGAT_ADMIN_TOKEN (legacy mode)
  --timeout MS           AGAT_CLIENT_TIMEOUT_MS (default: 30000)
  --help, --version

Repeat --public-model-context for each approved external recipient. Use the current
modelConnections[].consentReference from GET /overview when present, or connection:ID:REVISION.

JSON results go to stdout; errors go to stderr. MCP uses stdout only for the protocol.
Task starts return IDs immediately. Read status/output with runs get or instances get.
Exit codes: 0 success, 2 usage/config, 3 authentication, 4 forbidden, 5 not found, 1 other error.
Documentation: docs/programmatic-access.md
`;

async function inputText(value: string): Promise<string> {
  if (!value.startsWith("@")) return value;
  try { return await readFile(value.slice(1), "utf8"); }
  catch { throw new AgatApiError("USAGE", "Cannot read the input file"); }
}

async function jsonInput(value: string | undefined): Promise<unknown> {
  if (value === undefined) return undefined;
  let source: string;
  if (value === "-") {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > 32 * 1024 * 1024) throw new AgatApiError("USAGE", "Input exceeds 32 MiB");
      chunks.push(bytes);
    }
    source = Buffer.concat(chunks).toString("utf8");
  } else source = await inputText(value);
  try { return JSON.parse(source); }
  catch { throw new AgatApiError("USAGE", "Invalid JSON input"); }
}

export async function runCli(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const parse = () => {
      try { return parseArgs({ args, allowPositionals: true, options: {
        url: { type: "string" }, project: { type: "string" }, "token-file": { type: "string" },
        "admin-token-file": { type: "string" }, timeout: { type: "string" }, data: { type: "string" },
        input: { type: "string" }, agent: { type: "string", multiple: true }, name: { type: "string" },
        "public-model-context": { type: "string", multiple: true },
        help: { type: "boolean" }, version: { type: "boolean" },
      } }); }
      catch { throw new AgatApiError("USAGE", "Invalid arguments; run agat --help"); }
    };
    const parsed = parse();
    const { values, positionals } = parsed;
    if (values.help || !positionals.length && !values.version) { process.stdout.write(HELP); return 0; }
    if (values.version) { process.stdout.write("1.7.0\n"); return 0; }
    const accessTokenFile = values["token-file"] ?? env.AGAT_ACCESS_TOKEN_FILE;
    const accessToken = accessTokenFile ? undefined : env.AGAT_ACCESS_TOKEN;
    const hasBearer = Boolean(accessTokenFile || accessToken);
    if (hasBearer && values["admin-token-file"]) throw new AgatApiError("CONFIG", "Bearer and legacy admin credentials cannot be combined");
    const adminTokenFile = hasBearer ? undefined : values["admin-token-file"] ?? env.AGAT_ADMIN_TOKEN_FILE;
    const options: AgatClientOptions = { url: values.url ?? env.AGAT_URL, projectId: values.project ?? env.AGAT_PROJECT_ID,
      accessToken, accessTokenFile, adminTokenFile, adminToken: hasBearer || adminTokenFile ? undefined : env.AGAT_ADMIN_TOKEN,
      timeoutMs: values.timeout || env.AGAT_CLIENT_TIMEOUT_MS ? Number(values.timeout ?? env.AGAT_CLIENT_TIMEOUT_MS) : undefined };
    const client = new AgatApiClient(options);
    const [command, action, id, ...extra] = positionals;
    if (command !== "run" && values["public-model-context"]) throw new AgatApiError("USAGE","--public-model-context requires agat run");
    if (command === "mcp") {
      if (positionals.length !== 1 || values.data || values.input || values.agent || values.name) {
        throw new AgatApiError("USAGE", "agat mcp accepts connection options only");
      }
      const { serveAgatMcp } = await import("./mcp-server.js");
      const handle = serveAgatMcp(client);
      const stop = () => { void handle.close(); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      return 0;
    }
    if (command !== "run" && (values.input || values.agent || values.name)) {
      throw new AgatApiError("USAGE", "--agent, --input and --name are supported by agat run");
    }
    const payload = await jsonInput(values.data);
    let result: unknown;
    if (command === "capabilities" || command === "whoami") {
      if (positionals.length !== 1 || payload !== undefined) throw new AgatApiError("USAGE", "Unexpected command arguments");
      result = command === "capabilities" ? await client.capabilities() : await client.call("identity.get");
    } else if (command === "api") {
      if (!action || !id || extra.length) throw new AgatApiError("USAGE", "Use: agat api METHOD /path [--data JSON]");
      result = await client.request(action.toUpperCase(), id.replace(/^\/api\/v1(?=\/|$)/, ""), payload);
    } else if (command === "run") {
      if (positionals.length !== 1 || !values.agent?.length || values.input === undefined || payload !== undefined) {
        throw new AgatApiError("USAGE", "Use: agat run --agent ID --input TEXT|@file [--name NAME]");
      }
      result = await client.call("runs.create", { body: { name: values.name || "CLI task", agentIds: values.agent,
        input: await inputText(values.input), ...(values["public-model-context"] ? { publicModelContext: values["public-model-context"] } : {}) } });
    } else if (command === "call") {
      if (!action || positionals.length !== 2) throw new AgatApiError("USAGE", "Use: agat call OPERATION [--data JSON]");
      result = await client.call(action, payload);
    } else {
      const item = OPERATIONS.find((operation) => operation.name === `${command}.${action}`);
      if (!item || extra.length) throw new AgatApiError("USAGE", "Unknown command; run agat --help or agat capabilities");
      const needsId = item.inputSchema.required.includes("id");
      const needsBody = item.inputSchema.required.includes("body");
      const allowsBody = Object.hasOwn(item.inputSchema.properties, "body");
      if (needsId !== Boolean(id) || !allowsBody && payload !== undefined) throw new AgatApiError("USAGE", "Unexpected or missing command arguments");
      result = await client.call(item.name, { ...(needsId ? { id } : {}), ...(needsBody || payload !== undefined ? { body: payload === undefined ? {} : payload } : {}) });
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    const detail = error instanceof AgatApiError ? error : new AgatApiError("INTERNAL", "Agat CLI failed");
    process.stderr.write(`${JSON.stringify({ error: { code: detail.code, status: detail.status, message: detail.message } })}\n`);
    return detail.status === 401 ? 3 : detail.status === 403 ? 4 : detail.status === 404 ? 5
      : detail.code === "USAGE" || detail.code === "CONFIG" ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await runCli(process.argv.slice(2));
}
