import { parseStrictJson } from "../../../coordinator/src/strict-json";

export async function readPermissionBody(response: Response, byteLimit = 1024) {
  const invalid = () => new Error("Не удалось проверить ответ с разрешением.");
  if (!response.body || response.redirected || response.headers.has("content-range")
      || response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    void response.body?.cancel().catch(() => {});
    throw invalid();
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(byteLimit);
  let used = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      if (used + value.length > bytes.length) {
        void reader.cancel().catch(() => {});
        throw invalid();
      }
      bytes.set(value,used);
      used += value.length;
    }
    return parseStrictJson(bytes.subarray(0,used),"unsigned-integer");
  } finally { reader.releaseLock(); }
}

export type PermissionChannel = "model" | "agent" | "push" | "mcp";

export type TransferPermission = {
  enabled: boolean;
  revision: number;
  configurable: boolean;
};

export function checkedPermission(raw: unknown, previous?: TransferPermission, writing = false): TransferPermission {
  const invalid = () => new Error("Не удалось проверить версию разрешения.");
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 3) throw invalid();
  const { enabled, revision, configurable } = raw as Partial<TransferPermission>;
  if (typeof enabled !== "boolean" || typeof configurable !== "boolean" || typeof revision !== "number"
    || !Number.isInteger(revision) || revision < 0 || revision > 2_147_483_647
    || (enabled !== (revision % 2 === 0)) || (!configurable && revision !== 0)) throw invalid();
  if (previous && (revision < previous.revision || revision === previous.revision && enabled !== previous.enabled
    || previous.configurable && !configurable)) throw invalid();
  if (writing && (!previous?.configurable || !configurable || revision !== previous.revision+1 || enabled === previous.enabled))
    throw invalid();
  return { enabled, revision, configurable };
}
