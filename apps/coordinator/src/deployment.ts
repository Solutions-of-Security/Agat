import type { CoordinatorConfig } from "./config.js";
import { providerCredentialsKey } from "./credentials.js";
import { isLocal } from "./model-providers.js";

import { DEPLOYMENT_CONTRACT_VERSION, type DeploymentProfile, type AuthenticationMode, type DeploymentOperation, type DeploymentCapability, type DeploymentSnapshot } from "./deployment-contract.js";
export type { DeploymentProfile, AuthenticationMode, DeploymentOperation, DeploymentCapability, DeploymentSnapshot } from "./deployment-contract.js";

export interface DeploymentDependencies {
  runtime: { mode: "database" | "temporal"; connected: boolean };
  sandbox?: { available: boolean; networkPolicyEnforced: boolean } | null;
  projectId?: string;
  managedTools?: { workspace: boolean; stdio: boolean };
  localIdentityAvailable?: boolean;
  localIdentityInitialized?: boolean;
}

export function parseDeploymentProfile(value: string | undefined): DeploymentProfile | undefined {
  if (!value?.trim()) return undefined;
  const result = value.trim().toLowerCase();
  if (result === "single-user" || result === "lite" || result === "durable" || result === "production-ha") return result;
  throw new Error("AGAT_DEPLOYMENT_PROFILE должен быть single-user, lite, durable или production-ha");
}

export function parseAuthenticationMode(value: string | undefined): AuthenticationMode | undefined {
  if (!value?.trim()) return undefined;
  const result = value.trim().toLowerCase();
  if (result === "legacy" || result === "oidc" || result === "local") return result;
  throw new Error("AGAT_AUTH_MODE должен быть legacy, oidc или local");
}

export function authenticationMode(config: CoordinatorConfig): AuthenticationMode {
  return config.authMode ?? (config.oidcEnabled ? "oidc" : "legacy");
}

export function deploymentSnapshot(config: CoordinatorConfig, dependencies: DeploymentDependencies): DeploymentSnapshot {
  const mode = authenticationMode(config);
  const profile = config.deploymentProfile ?? (mode === "legacy" ? "single-user" : config.temporalEnabled ? "durable" : "lite");
  const blockers: DeploymentSnapshot["blockers"] = [];
  const identityReady = mode === "oidc" ? Boolean(config.oidcIssuer && config.oidcClientId)
    : mode === "local" && dependencies.localIdentityAvailable === true;
  if (mode === "local" && !dependencies.localIdentityAvailable) blockers.push({ code: "local_identity_unavailable", message: "Локальный вход не готов. Выполните offline bootstrap и задайте AGAT_LOCAL_AUTH_ORIGIN; переход к local-admin запрещён." });
  if (mode !== "local" && dependencies.localIdentityInitialized) blockers.push({ code: "identity_migration_required", message: "В базе есть индивидуальные локальные субъекты. Сохраните local auth либо выполните явную миграцию идентичностей; fallback запрещён." });
  if (mode === "oidc" && !identityReady) blockers.push({ code: "oidc_configuration_missing", message: "Для OIDC нужны issuer и client ID. Переход к local-admin запрещён." });
  if (mode !== "oidc" && config.oidcEnabled) blockers.push({ code: "identity_configuration_conflict", message: "Выберите один источник входа: local, legacy или OIDC." });
  if (profile === "single-user" && mode !== "legacy") blockers.push({ code: "identity_profile_conflict", message: "Профиль single-user предназначен для legacy оператора. Для индивидуального входа выберите lite или durable." });
  if (profile !== "single-user" && mode === "legacy") blockers.push({ code: "individual_identity_required", message: "Этот профиль требует индивидуальной аутентификации. Общий admin-token представляет одного local-admin." });
  if ((profile === "durable" || profile === "production-ha") && (!config.temporalEnabled || dependencies.runtime.mode !== "temporal" || !dependencies.runtime.connected)) blockers.push({ code: "temporal_required", message: "Профиль требует подключённого Temporal runtime." });
  if (profile === "production-ha" && config.stateStoreDriver !== "postgresql") blockers.push({ code: "postgresql_required", message: "Production HA профиль требует PostgreSQL state store." });

  const ready = blockers.length === 0;
  // A Temporal outage must not disable identity, diagnostics or independent agent runs.
  const accessBlocker = blockers.find((issue) => issue.code !== "temporal_required");
  const controlPlaneAvailable = !accessBlocker;
  const capabilities: DeploymentCapability[] = [];
  const capability = (operation: DeploymentOperation, label: string, available: boolean, code: string, message: string) => {
    const blocked = accessBlocker;
    capabilities.push({ operation, label, available: controlPlaneAvailable && available,
      code: blocked?.code ?? (available ? "available" : code), message: blocked?.message ?? (available ? "Доступно в текущей конфигурации. Готовность конкретного сценария проверяется отдельно." : message) });
  };
  capability("runs", "Обычные запуски", true, "", "");
  const requiresTemporal = profile === "durable" || profile === "production-ha";
  capability("processes", "Процессы", dependencies.runtime.connected && (!requiresTemporal || config.temporalEnabled && dependencies.runtime.mode === "temporal"), "runtime_disconnected", "Нужный этому профилю runtime процессов недоступен.");
  capability("schedules", "Durable процессы и расписания", mode !== "local" && config.temporalEnabled && dependencies.runtime.mode === "temporal" && dependencies.runtime.connected,
    mode === "local" ? "schedule_identity_unqualified" : "temporal_unavailable", mode === "local" ? "Расписания требуют квалифицированной service binding. Используйте авторизованный REST запуск." : "Нужен подключённый Temporal runtime. Обычные запуски не требуют Temporal.");
  capability("multiuser", "Индивидуальные пользователи", identityReady, "individual_identity_required", "Single-user режим использует одного local-admin. Для нескольких пользователей настройте отдельные субъекты.");
  capability("mcpHttp", "HTTP MCP tools", config.mcpEnabled, "mcp_disabled", "MCP gateway выключен.");
  capability("wasi", "Изолированные WASI tools", config.mcpEnabled && dependencies.sandbox?.available === true, "sandbox_unavailable", "Нужны MCP gateway и доступный sandbox executor.");
  capability("container", "Изолированные OCI tools", config.mcpEnabled && dependencies.sandbox?.available === true && dependencies.sandbox.networkPolicyEnforced,
    dependencies.sandbox?.available ? "network_policy_unverified" : "sandbox_unavailable", "Нужны sandbox executor и подтверждённое исполнение NetworkPolicy.");
  const isolated = config.mcpEnabled && dependencies.sandbox?.available === true && dependencies.sandbox.networkPolicyEnforced;
  capability("workspace", "Проверка патчей Git", isolated && dependencies.managedTools?.workspace === true, "workspace_unavailable",
    "Нужны изолированный OCI executor и разрешённые inspect, diff, verify для одного образа и снимка Git. Синхронизируйте все три профиля в проекте.");
  capability("stdio", "MCP STDIO", isolated && dependencies.managedTools?.stdio === true, "stdio_unavailable",
    "Нужны OCI executor с проверенной NetworkPolicy и разрешённый профиль MCP STDIO после синхронизации.");
  const chatAvailable = Boolean(config.chat?.enabled && mode === "local" && identityReady && config.stateStoreDriver === "sqlite");
  capability("chat", "Личные диалоги", chatAvailable, "chat_disabled", "Включите AGAT_CHAT_ENABLED при локальном входе и SQLite. Для Telegram дополнительно настройте бота и привязку пользователя.");
  capability("callbacks", "Уведомления о результатах диалогов", chatAvailable && Boolean(config.chat?.callback && config.chat.callback.project === dependencies.projectId), "callbacks_disabled", "Для диалогов настройте разрешённый HTTPS callback и ключ подписи.");
  capability("cloudModels", "Облачные подключения моделей",
    Boolean(config.modelEndpoints?.some(s => s.startsWith("https://") && !isLocal(s)) && providerCredentialsKey(config.credentialsKey, config.adminToken)),
    "cloud_executor_disabled", "Задайте разрешённые HTTPS-адреса AGAT_MODEL_ENDPOINTS и отдельный AGAT_CREDENTIALS_KEY длиной от 24 символов.");
  capability("productionHa", "Production HA qualification", false, "qualification_required", "Конфигурация не доказывает HA/DR. Нужны evidence и OPS gates выбранного контура.");
  return { contractVersion: DEPLOYMENT_CONTRACT_VERSION, profile,
    label: { "single-user": "Однопользовательский", lite: "Лёгкий многопользовательский", durable: "Durable", "production-ha": "Production HA" }[profile],
    ready, controlPlaneAvailable, authentication: { mode, individualSubjects: identityReady, label: mode === "legacy" ? "Один субъект local-admin" : mode === "oidc" ? "OIDC" : "Локальные идентичности" },
    stateStore: config.stateStoreDriver, runtime: dependencies.runtime.mode, ingress: config.deploymentIngress ?? "direct", productionQualified: false, blockers, capabilities };
}

export function deploymentPreflight(snapshot: DeploymentSnapshot, operations: unknown): { allowed: boolean; deployment: DeploymentSnapshot; capabilities: DeploymentCapability[] } {
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > snapshot.capabilities.length || operations.some((value) => typeof value !== "string")) throw new Error("operations должен содержать поддерживаемые операции deployment contract");
  const selected = [...new Set(operations as string[])].map((name) => {
    const entry = snapshot.capabilities.find((item) => item.operation === name);
    if (!entry) throw new Error("Неизвестная операция deployment contract");
    return entry;
  });
  return { allowed: selected.every((entry) => entry.available), deployment: snapshot, capabilities: selected };
}
