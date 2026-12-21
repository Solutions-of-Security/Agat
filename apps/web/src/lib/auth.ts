import Keycloak from "keycloak-js";

export interface AuthConfig {
  mode?: "legacy" | "oidc" | "local";
  deployment?: { controlPlaneAvailable: boolean; blockers: Array<{ code: string; message: string }> };
  enabled: boolean;
  url: string;
  realm: string;
  clientId: string;
}

const PROJECT_KEY = "agat.project-id.v1";
let config: AuthConfig = { enabled: false, url: "", realm: "", clientId: "agat-web" };
let keycloak: Keycloak | null = null;
let oidcSession: ReturnType<typeof trackOidcSession> | null = null;

// A refreshed access token normally belongs to the same browser session.
// Losing that session must invalidate pending reads, even after signing
// back in under the same subject.
export function trackOidcSession(client: Keycloak, changed: () => void) {
  function identity() {
    return client.authenticated && client.subject && client.token
      ? JSON.stringify([client.subject, client.sessionId ?? client.tokenParsed?.sid ?? null]) : null;
  }
  let current = identity();
  const update = () => {
    const next = identity();
    if (next !== current) { current = next; changed(); }
  };
  const end = () => { current = null; changed(); };
  client.onAuthSuccess = update;
  client.onAuthRefreshSuccess = update;
  client.onAuthLogout = end;
  return {
    active() {
      if (!current || current !== identity()) return false;
      try { return !client.isTokenExpired(0); } catch { return false; }
    },
    end, update,
  };
}
export function oidcSessionAuthenticated() { return config.enabled && oidcSession?.active() === true; }
let localAuthenticated = false;
let sessionRevision = 0;
export function localSessionRevision() { return sessionRevision; }
let localCsrf: string | null = null;
const sessionListeners = new Set<() => void>();
export function localAuthEnabled(): boolean { return config.mode === "local"; }
export function localSessionAuthenticated(): boolean { return localAuthenticated; }
export function csrfToken(): string | null { return localCsrf; }
export function subscribeLocalSession(listener: () => void): () => void { sessionListeners.add(listener); return () => sessionListeners.delete(listener); }
export function expireLocalSession(): void { sessionRevision++; localAuthenticated = false; localCsrf = null; for (const listener of sessionListeners) listener(); }
export function acceptLocalSession(value: { csrfToken: string }): void {
  if (typeof value.csrfToken !== "string" || !value.csrfToken) throw new Error("Некорректная сессия входа");
  sessionRevision++;
  localCsrf = value.csrfToken;
  localAuthenticated = true;
  for (const listener of sessionListeners) listener();
}
// A parallel login can replace the cookie without updating this tab.
// Only compare the session. Never adopt a new token for an earlier intent.
export async function matchesLocalSession(signal: AbortSignal): Promise<boolean> {
  if (!localAuthEnabled()) return true;
  const token = csrfToken();
  if (!token || !localSessionAuthenticated()) return false;
  const response = await fetch("/api/v1/auth/local/session", {
    credentials: "same-origin", cache: "no-store", redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (response.status === 401 || response.status === 403) return false;
  if (response.status !== 200 || response.headers.has("content-range")) throw new Error("Не удалось проверить сеанс");
  const current = await response.json() as { csrfToken?: unknown };
  return current?.csrfToken === token && csrfToken() === token && !signal.aborted;
}
export async function loginLocal(token: string): Promise<void> {
  const response = await fetch("/api/v1/auth/local/login", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? "Не удалось выполнить вход");
  }
  acceptLocalSession(await response.json() as { csrfToken: string });
}

export async function initializeAuth(): Promise<void> {
  const response = await fetch("/api/v1/auth/config", { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error("Не удалось загрузить конфигурацию входа");
  config = await response.json() as AuthConfig;
  if (config.deployment?.controlPlaneAvailable === false) throw new Error(config.deployment.blockers.find((issue) => issue.code !== "temporal_required")?.message ?? "Профиль развёртывания недоступен");
  if (localAuthEnabled()) {
    window.localStorage.removeItem("agat.admin-token.v1");
    const session = await fetch("/api/v1/auth/local/session", { credentials: "same-origin", cache: "no-store" });
    if (session.ok) acceptLocalSession(await session.json() as { csrfToken: string });
    else if (session.status !== 401) throw new Error("Не удалось проверить локальную сессию");
    return;
  }
  if (!config.enabled) return;
  if (!config.url || !config.realm || !config.clientId) throw new Error("OIDC настроен неполностью");
  keycloak = new Keycloak({ url: config.url, realm: config.realm, clientId: config.clientId });
  const authenticated = await keycloak.init({
    onLoad: "login-required",
    flow: "standard",
    pkceMethod: "S256",
    checkLoginIframe: false,
  });
  if (!authenticated) await keycloak.login();
  oidcSession = trackOidcSession(keycloak, () => {
    sessionRevision++;
    for (const listener of sessionListeners) listener();
  });
  sessionRevision++;
  for (const listener of sessionListeners) listener();
  keycloak.onTokenExpired = () => {
    void keycloak?.updateToken(30).catch(() => keycloak?.login());
  };
}

export function oidcEnabled(): boolean {
  return config.enabled;
}

export async function accessToken(): Promise<string | null> {
  if (!keycloak) return null;
  try {
    await keycloak.updateToken(30);
  } catch {
    await keycloak.login();
    return null;
  }
  return keycloak.token ?? null;
}

// localStorage is shared across tabs. Use its last selection only to seed
// a new tab, then keep reads and writes bound to that tab's own selection.
let selectedProject: string | undefined;
let projectRevision = 0;
const projectListeners = new Set<() => void>();
export function activeProjectRevision() { return projectRevision; }
export function subscribeActiveProject(listener: () => void) {
  projectListeners.add(listener);
  return () => { projectListeners.delete(listener); };
}
export function activeProjectId(): string {
  if (selectedProject) return selectedProject;
  try {
    selectedProject = (window.sessionStorage.getItem(PROJECT_KEY)
      ?? window.localStorage.getItem(PROJECT_KEY))?.trim().toLowerCase() || "default";
  } catch {
    selectedProject = "default";
  }
  return selectedProject;
}

export function setActiveProjectId(projectId: string): void {
  const changed = activeProjectId() !== projectId;
  selectedProject = projectId;
  if (changed) {
    projectRevision++;
    for (const listener of projectListeners) listener();
  }
  try {
    window.sessionStorage.setItem(PROJECT_KEY, projectId);
    window.localStorage.setItem(PROJECT_KEY, projectId);
  } catch {
    // The in-memory selection remains valid with storage disabled.
  }
}

export async function logout(): Promise<void> {
  if (localAuthEnabled()) {
    const response = await fetch("/api/v1/auth/local/logout", { method: "POST", credentials: "same-origin", headers: { "x-agat-csrf-token": localCsrf ?? "" } });
    if (!response.ok && response.status !== 401) throw new Error("Не удалось закрыть сессию. Повторите выход.");
    expireLocalSession();
    return;
  }
  if (keycloak) {
    oidcSession?.end();
    try { await keycloak.logout({ redirectUri: window.location.origin }); }
    catch (error) { oidcSession?.update(); throw error; }
    return;
  }
  window.location.reload();
}
