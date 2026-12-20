import { openRouterCapabilities, openRouterPricing, supports, tokenLimit } from "./openrouter-catalog.js";
import type { ProviderConfig } from "./model-providers.js";

type Fields = Record<string, unknown>;
const object=(value:unknown)=>value!==null && typeof value==="object" && !Array.isArray(value) ? value as Fields : null;
const segment=/^[a-z0-9][a-z0-9_.-]*$/i;
const slug=/^[a-z0-9][a-z0-9_.:@+-]*$/i;
function tag(value:unknown):value is string {
  return typeof value==="string" && value.length<=160 && value.split("/").every(s=>segment.test(s));
}

function modelParts(value:unknown) {
  if (typeof value!=="string" || value.length>200) return null;
  const [author,name,...rest]=value.split("/");
  return author && segment.test(author) && name && slug.test(name) && !rest.length ? {author,name} : null;
}

// Never accept a URL or an arbitrary path from a client or the model listing.
export function openRouterEndpointsPath(c:ProviderConfig) {
  const parts=modelParts(c.model);
  if (c.provider!=="openrouter" || c.endpoint!=="https://openrouter.ai/api/v1" || !parts || !tag(c.upstream)) {
    throw new Error("Для проверки нужен идентификатор модели OpenRouter вида автор/модель и код поставщика");
  }
  return "/models/"+encodeURIComponent(parts.author)+"/"+encodeURIComponent(parts.name)+"/endpoints";
}

function routeInfo(entry:Fields, route:string, upstream:string) {
  const tier=entry.service_tier;
  return {
    tag:route,
    // The route's permanent identifier may differ from the model alias
    // accepted by the listing. Neither one is a generation receipt.
    permaslug:typeof entry.model_id==="string" && modelParts(entry.model_id) ? entry.model_id : null,
    match:route===upstream ? "exact" as const : "variant" as const,
    tier:tier===null ? "standard" : tier==="flex" || tier==="priority" || tier==="ultrafast" ? tier : null,
    status:typeof entry.status==="number" && Number.isSafeInteger(entry.status) ? String(entry.status) : null,
    contextLength:tokenLimit(entry.context_length),
    maxPromptTokens:tokenLimit(entry.max_prompt_tokens),
    maxCompletionTokens:tokenLimit(entry.max_completion_tokens),
    capabilities:openRouterCapabilities(entry.supported_parameters),
    pricingUsd:openRouterPricing(entry.pricing),
  };
}

// A provider slug selects a family of endpoints. A child must start at a
// segment boundary. Display names do not identify a routable provider.
export function openRouterEndpoints(c:ProviderConfig, body:Fields, observedAt=new Date().toISOString()) {
  openRouterEndpointsPath(c);
  const data=object(body.data);
  if (!data || data.id!==c.model || !Array.isArray(data.endpoints)) {
    throw new Error("Каталог маршрутов не подтверждает указанную модель OpenRouter");
  }
  const architecture=object(data.architecture);
  const routes:ReturnType<typeof routeInfo>[]=[];
  const seen=new Set<string>();
  let partial=body.has_more===true || data.has_more===true || data.endpoints.length>5000;
  for (const item of data.endpoints.slice(0,5000)) {
    const entry=object(item);
    if (!entry || !tag(entry.tag)) { partial=true; continue; }
    const route=entry.tag;
    if (route!==c.upstream && !route.startsWith(c.upstream+"/")) continue;
    if (seen.has(route)) throw new Error("В каталоге OpenRouter есть неоднозначные маршруты");
    seen.add(route);
    if (routes.length>=128) { partial=true; continue; }
    routes.push(routeInfo(entry,route,c.upstream));
  }
  return {model:c.model,upstream:c.upstream,observedAt,partial,
    textInput:supports(architecture?.input_modalities,"text"),
    textOutput:supports(architecture?.output_modalities,"text"),routes};
}

export type OpenRouterEndpoints = ReturnType<typeof openRouterEndpoints>;
