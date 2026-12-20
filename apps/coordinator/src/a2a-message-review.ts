import { createHash } from "node:crypto";
import { a2aRequestBody } from "./a2a-transport.js";
import { detectDataCategories } from "./data-policy.js";
import { parseStrictJsonText } from "./strict-json.js";
import type { AuthContext } from "./auth.js";
import type { A2ANormalizedMessage, A2ARemoteAuthMaterial, A2ARemoteConnection } from "./types.js";

export class DirectMessageError extends Error {
  constructor(readonly status: 400 | 403 | 409, readonly code: string, message: string) {
    super(message);
  }
}

const sha256=(value:string)=>createHash("sha256").update(value).digest("hex");
const uuid=/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

function deny(): never {
  throw new DirectMessageError(403,"A2A_DATA_POLICY","Поручение содержит защищённые данные или реквизиты доступа.");
}

// Inspect what leaves the coordinator, including structured values and keys.
// Do not echo matches, file contents or the request body in the review.
function checkContents(normalized: A2ANormalizedMessage, outbound: Record<string,unknown>,
  secrets: (string | null | undefined)[]) {
  const fields: string[]=[];
  function visit(value: unknown, depth=0) {
    if (depth>64) throw new DirectMessageError(400,"A2A_INVALID_CONTENT","Слишком много уровней вложенности в поручении");
    if (typeof value==="string" || typeof value==="number") fields.push(String(value));
    else if (Array.isArray(value)) for (const entry of value) visit(entry,depth+1);
    else if (value && typeof value==="object") for (const [key,entry] of Object.entries(value)) {
      fields.push(key+":");
      visit(entry,depth+1);
    }
  }
  const {message,files}=normalized;
  const ids=[message.messageId,message.contextId];
  for (const id of ids) if (id && !uuid.test(id)) visit(id);
  visit(message.extensions);
  visit(message.referenceTaskIds);
  visit(outbound.metadata);
  visit(outbound.configuration);
  const text: string[]=[];
  const flush=()=>{
    if (text.length) {
      fields.push(text.join(""));
      if (text.length>1) fields.push(text.join(" "));
      text.length=0;
    }
  };
  for (const part of message.parts) {
    if (part.text!==undefined) text.push(part.text);
    else { flush(); visit(part.data); }
  }
  flush();
  const inspected=files.map(file=>{
    visit(file.filename);
    const textual=file.mediaType.startsWith("text/") || file.mediaType.endsWith("+json") ||
      ["application/xml","application/x-ndjson"].includes(file.mediaType);
    if (textual) {
      let contents: string;
      try { contents=new TextDecoder("utf-8",{fatal:true}).decode(file.bytes); }
      catch { return deny(); }
      if (contents.includes("\0")) deny();
      visit(contents);
      // Apply the same checks to decoded property names and values as to
      // structured parts. Escaped strings must be interpreted before review.
      if (file.mediaType.endsWith("+json") || file.mediaType==="application/x-ndjson") {
        const documents=file.mediaType==="application/x-ndjson" ? contents.split("\n").filter(row=>row.trim()) : [contents];
        if (!documents.length) deny();
        for (const document of documents) {
          let decoded: unknown;
          try { decoded=parseStrictJsonText(document); }
          catch { return deny(); }
          visit(decoded);
        }
      }
    }
    return {mediaType:file.mediaType,bytes:file.bytes.length,sha256:file.sha256,
      inspection:textual ? "utf8" : "opaque"};
  });
  const original=fields.join("\n");
  const folded=original.normalize("NFKC").replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu,"");
  if (secrets.some(key=>key && (original.includes(key) || folded.includes(key) ||
      ids.some(id=>id?.includes(key)) || files.some(file=>file.bytes.includes(key)))) ||
      detectDataCategories([{role:"user",content:folded.replace(/\s+/gu," ")}]).length) deny();
  return inspected;
}

export function reviewDirectMessage(remote: A2ARemoteConnection, revision: number, actor: AuthContext,
  auth: A2ARemoteAuthMaterial, callerSecrets: (string | null | undefined)[], normalized: A2ANormalizedMessage,
  outbound: Record<string,unknown>) {
  const files=checkContents(normalized,outbound,[auth.bearerToken,auth.clientSecret,...callerSecrets]);
  const body=a2aRequestBody(remote,outbound);
  const summary={
    projectId:remote.projectId,remoteId:remote.id,updatedAt:remote.updatedAt,policyRevision:revision,
    interfaceUrl:remote.interfaceUrl,tenant:remote.tenant,skillId:remote.skillId,authMode:remote.authMode,
    tokenEndpointOrigin:remote.tokenEndpointOrigin,
    messageId:normalized.message.messageId,contextId:normalized.contextId,
    partCount:normalized.message.parts.length,
    dataPartCount:normalized.message.parts.filter(part=>part.data!==undefined).length,
    hasMetadata:outbound.metadata!==undefined,
    files,
    byteLength:Buffer.byteLength(body),bodySha256:sha256(body),
  };
  // An equality check, not a bearer capability. The caller, the policy and the
  // live registration must still be authorized when the request is sent.
  const reviewSha256=sha256(JSON.stringify(["a2a-direct-v1",actor.subject,actor.identitySource,
    actor.credentialId,remote.cardSha256,summary]));
  return {...summary,reviewSha256};
}
