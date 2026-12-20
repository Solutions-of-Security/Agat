type Fields = Record<string, unknown>;

function object(value: unknown): Fields | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : null;
}

export function supports(values: unknown, name: string): boolean | null {
  if (!Array.isArray(values) || !values.every(v => typeof v === "string" && v.length && v.trim() === v)) return null;
  return values.includes(name);
}

export function tokenLimit(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

// Catalog rates are decimal USD strings. Never round them to the coordinator's
// billing units or infer free usage from a missing, dynamic or invalid rate.
function usd(value: unknown): string | null {
  return typeof value === "string" && value.length <= 48
    && /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d{1,2})?$/.test(value) ? value : null;
}

export function openRouterPricing(value: unknown) {
  const price = object(value);
  return {
    promptPerToken:usd(price?.prompt),
    completionPerToken:usd(price?.completion),
    perRequest:usd(price?.request),
    cachedInputPerToken:usd(price?.input_cache_read),
    cacheWritePerToken:usd(price?.input_cache_write),
    reasoningPerToken:usd(price?.internal_reasoning),
    conditional:Array.isArray(price?.overrides) ? price.overrides.length > 0 : null,
  };
}

export function openRouterCapabilities(value: unknown) {
  return {
    tools:supports(value, "tools"),
    toolChoice:supports(value, "tool_choice"),
    structuredOutputs:supports(value, "structured_outputs"),
    responseFormat:supports(value, "response_format"),
  };
}

// A model-level listing does not identify the endpoint selected for a call.
export function openRouterCatalogEntry(entry: Fields, observedAt: string) {
  const architecture = object(entry.architecture);
  const top = object(entry.top_provider);
  return {
    observedAt,
    contextLength:tokenLimit(entry.context_length),
    topProvider:{
      contextLength:tokenLimit(top?.context_length),
      maxCompletionTokens:tokenLimit(top?.max_completion_tokens),
    },
    chat:supports(entry.endpoints, "/api/v1/chat/completions"),
    textInput:supports(architecture?.input_modalities, "text"),
    textOutput:supports(architecture?.output_modalities, "text"),
    capabilities:openRouterCapabilities(entry.supported_parameters),
    pricingUsd:openRouterPricing(entry.pricing),
  };
}

export type OpenRouterCatalogEntry = ReturnType<typeof openRouterCatalogEntry>;
