import { detectDataCategories } from "./data-policy.js";
import type { McpServerConnection } from "./mcp.js";
import { TransferPolicyError } from "./project-transfer-policy.js";

export const MCP_DATA_DENIED = "Аргументы MCP содержат данные, которые нельзя передавать по HTTP";

function fold(value: string) {
  return value.normalize("NFKC").replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, "");
}

// A pagination token is an ordinary argument. Authentication belongs to the
// server connection and must never be copied into a tool's JSON input.
const credentialField = /^(?:authorization|proxyauthorization|cookie|setcookie|token|(?:api|access|auth|bearer|refresh|id)token|apikey|password|passphrase|privatekey|secret|clientsecret|credentials?)$/i;

export function mcpHttpArgumentsDenied(server: Pick<McpServerConnection, "transport" | "credential">,
  input: unknown): boolean {
  if ((server.transport ?? "http") !== "http") return false;
  if (!input || typeof input !== "object" || Array.isArray(input)) return true;
  const {credential} = server;
  const raw = credential?.type === "api_key" ? credential.data.apiKey
    : credential?.type === "http_header" ? credential.data.headerValue : undefined;
  const secret = raw?.trim();
  const token = credential?.type === "http_header" && secret
    ? /^(?:Bearer|Basic|Token)\s+(\S+)$/i.exec(secret)?.[1] : undefined;
  const secrets = [secret, token].flatMap(value => value ? [{value, normalized:fold(value)}] : []);

  function blocked(text: string, key = false) {
    const normalized = fold(text);
    if (secrets.some(s => text.includes(s.value) || (s.normalized && normalized.includes(s.normalized)))) return true;
    if (key && credentialField.test(normalized.replace(/[\s_.-]/gu, ""))) return true;
    const content = normalized.replace(/\s+/gu, " ") + (key ? ":" : "");
    if (/(?:^|[^\p{L}\p{N}])(?:authorization|(?:access|auth|api|refresh)[_ -]?token|api[_ -]?key|password|secret)["']?\s*[:=]|\bbearer\s+[\w.~+/-]+=*/iu.test(content)) return true;
    return detectDataCategories([{role:"user", content}]).length !== 0;
  }

  // Object order is insignificant. Only adjacent strings of the same array
  // can be fragments of a single message. Check both common ways to join them.
  const blockedFragments = (parts: string[]) =>
    parts.length > 1 && (blocked(parts.join("")) || blocked(parts.join(" ")));
  const pending: unknown[] = [input];
  while (pending.length) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      const fragments: string[] = [];
      for (const item of value) {
        if (typeof item === "string") fragments.push(item);
        else {
          if (blockedFragments(fragments)) return true;
          fragments.length = 0;
        }
        pending.push(item);
      }
      if (blockedFragments(fragments)) return true;
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (blocked(key, true)) return true;
        if (typeof item === "string") {
          // A classification can depend on its own field name (e.g. a document marking).
          if (blocked(key + ": " + item)) return true;
        } else pending.push(item);
      }
    } else if (value !== null && blocked(String(value))) return true;
  }
  return false;
}

export function requireMcpHttpArguments(server: McpServerConnection, input: unknown) {
  if (mcpHttpArgumentsDenied(server, input)) throw new TransferPolicyError("mcp", 403, MCP_DATA_DENIED);
}
