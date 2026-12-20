// Only request-level opt-outs supported by the Chat Completions API.
// A locked account setting still takes precedence. Do not override provider
// moderation or add a server tool to try to disable it.
const optionalPlugins=[
  "web","file-parser","response-healing","context-compression","fusion",
  "auto-router","auto-beta-router","pareto-router",
] as const;

export function disabledOpenRouterPlugins() {
  return optionalPlugins.map(id=>({id,enabled:false as const}));
}

// A preset can inject tools and instructions. A router or a Fusion run may
// use models other than the model named in the approved connection.
function indirectModel(model:string) {
  const base=model.split(":")[0]!.toLowerCase();
  return /@preset(?:\/|$)/i.test(model) || /:online(?:[:@/]|$)/i.test(model)
    || /^openrouter\/(?:auto(?:-[a-z0-9-]+)?|free|fusion|pareto|bodybuilder)$/.test(base)
    || base==="nvidia/switchyard";
}

function isOpenRouterHost(endpoint:string) {
  return /(?:^|\.)openrouter\.ai$/i.test(new URL(endpoint).hostname.replace(/\.+$/,""));
}

export function allowedTextProfile(provider:string,endpoint:string,model:string) {
  return provider==="openrouter" ? !indirectModel(model) : !isOpenRouterHost(endpoint);
}

export function requireOpenRouterTextModel(model:string) {
  if (indirectModel(model)) {
    throw new Error("Серверная модель OpenRouter должна быть указана напрямую, без пресетов, веб-поиска или автоматического выбора модели");
  }
}

export function requireOpenRouterAdapter(provider:string,endpoint:string) {
  if (provider!=="openrouter" && isOpenRouterHost(endpoint)) {
    throw new Error("Для адреса OpenRouter выберите подключение OpenRouter и укажите поставщика");
  }
}
