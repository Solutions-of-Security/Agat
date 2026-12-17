import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ScenarioPreflightPanel } from "../src/components/ScenarioPreflightPanel.tsx";
import { scenarioStartAllowed, recoveryTarget, type ScenarioPreflight } from "../src/scenarioPreflight.ts";
import { parseAppRoute, workspaceCapabilities } from "../src/navigation.ts";
import { canRecoverReport, ReportRecoveryAccess } from "../src/reportRecovery.ts";

const ready: ScenarioPreflight = { checkedAt: "2026-09-18T10:00:00Z", processId: "process/one", version: 2, saved: true, queueable: true,
  runnableNow: true, scenarioVerified: false, verification: null, fingerprint: "test", blockers: [], notices: [] };
const render = (result: ScenarioPreflight | null, error: string | null = null) => renderToStaticMarkup(createElement(ScenarioPreflightPanel, { result, error, onRefresh() {} }));

test("start stays disabled for loading/failure and requires deliberate queue mode when only queueable", () => {
  assert.equal(scenarioStartAllowed(null, "now"), false);
  assert.equal(scenarioStartAllowed(null, "queue"), false);
  const queueable = { ...ready, runnableNow: false };
  assert.equal(scenarioStartAllowed(queueable, "now"), false);
  assert.equal(scenarioStartAllowed(queueable, "queue"), true);
  assert.equal(scenarioStartAllowed({ ...queueable, queueable: false }, "queue"), false);
  assert.equal(scenarioStartAllowed(ready, "now"), true);
});

test("panel renders all four independent states without claiming an untested scenario is verified", () => {
  const html = render(ready);
  for (const label of ["Сохранено", "Можно в очередь", "Можно выполнить сейчас", "Проверено на сценарии"]) assert.ok(html.includes(label));
  assert.match(html, /data-ready="false"><strong>Проверено на сценарии/);
  assert.match(html, /Сценарий ещё не проверен/);
  assert.match(html, /закреплённая версия v2/);
  const verified = render({ ...ready, scenarioVerified: true, runnableNow: false, verification: { runtime: "temporal", instanceId: "instance", runId: "run", completedAt: ready.checkedAt, href: "#runs/run" } });
  assert.match(verified, /data-ready="false"><strong>Можно выполнить сейчас/);
  assert.match(verified, /data-ready="true"><strong>Проверено на сценарии/);
  assert.match(verified, /href="#runs\/run"/);
  assert.match(verified, /Выполнено в Temporal/);
  const local = render({...ready, scenarioVerified: true, verification: {runtime: "database", instanceId: "local", runId: "run", completedAt: ready.checkedAt, href: "#runs/run"}});
  assert.match(local, /Выполнено встроенным движком/);
  assert.doesNotMatch(local, /Выполнено в Temporal/);
});

test("each blocker shows its reason, queue impact, and exact navigable recovery link", () => {
  const href = "#processes?processId=process%2Fone&tab=schema&nodeId=review%20step";
  const result: ScenarioPreflight = { ...ready, queueable: false, runnableNow: false, blockers: [
    { code: "agent", category: "team", blocks: "queue", message: "Назначьте агента этапу review step", recovery: { label: "Назначить агента", href } },
    { code: "embeddings", category: "embeddings", blocks: "run", message: "Не готова коллекция Evidence", recovery: { label: "Индексировать Evidence", href: "#knowledge?collectionId=evidence" } },
  ] };
  const html = render(result);
  assert.match(html, /Назначьте агента этапу review step/);
  assert.match(html, /Блокирует постановку в очередь/);
  assert.doesNotMatch(html, /можно ожидать в очереди/i);
  assert.match(render({...result, queueable: true, blockers: result.blockers.slice(1)}), /можно ожидать в очереди/i);
  assert.match(html, /href="#knowledge\?collectionId=evidence"/);
  assert.equal(parseAppRoute(href).view, "processes");
  assert.equal(recoveryTarget(href).get("processId"), "process/one");
  assert.equal(recoveryTarget(href).get("nodeId"), "review step");
  for (const view of ["agents", "models", "nodes", "tools", "knowledge"]) assert.equal(parseAppRoute(`#${view}?target=id`).view, view);
});

test("loading and failed preflights expose accessible status and retry without stale success", () => {
  assert.match(render(null), /aria-busy="true"/);
  assert.match(render(null), /role="status"/);
  const failed = render(null, "Сервер недоступен");
  assert.match(failed, /role="alert"/);
  assert.match(failed, /Проверить снова/);
  assert.doesNotMatch(failed, /Блокирующих причин сейчас нет/);
});

test("a designer gets a precise admin recovery link instead of navigation to a forbidden infrastructure page", () => {
  const result: ScenarioPreflight = { ...ready, runnableNow: false, blockers: [{ code: "runtime", category: "runtime", blocks: "run", message: "Нет worker", recovery: { label: "Подключить worker", href: "#nodes?runtime=langgraph" } }] };
  const html = renderToStaticMarkup(createElement(ScenarioPreflightPanel, { result, error: null, onRefresh() {}, roles: ["designer"] }));
  assert.match(html, /Нужен администратор/);
  assert.match(html, /data-recovery-href="#nodes\?runtime=langgraph"/);
  assert.doesNotMatch(html, /<a href="#nodes/);
});

test("report recovery shares fixed guidance and keeps role-specific actions local", () => {
  const secret = "Project-999";
  const model = {code: "model:" + secret, category: "model", blocks: "run", message: secret,
    recovery: {href: "#nodes?model=" + secret, label: "Настроить узел " + secret}} as const;
  const sources = {...model, category: "knowledge", code: "collection:" + secret, blocks: "queue",
    recovery: {href: "#knowledge?collectionId=" + secret, label: "Исправить " + secret}} as const;
  const result: ScenarioPreflight = {...ready, processId: secret, runnableNow: false, queueable: false, notices: [secret],
    blockers: [model, {...model, code: "other"}, sources]};
  function renderPanel(roles?: ("operator" | "admin" | "designer")[], scopes?: string[], value = result) {
    const access = roles ? workspaceCapabilities({roles, scopes, projectIds: [], activeProjectId: "current", subject: "test",
      username: "test", email: null, local: !!scopes, authenticationMode: scopes ? "local" : "oidc"}) : null;
    // Follow-up and start both resolve rights from the current workspace.
    return renderToStaticMarkup(createElement(ReportRecoveryAccess.Provider, {value: access},
      createElement(ScenarioPreflightPanel, {result: value, error: null, onRefresh() {}, report: true})));
  }
  const copy = (html: string) => html.match(/<textarea[^>]*>([^<]*)<\/textarea>/)?.[1];
  const note = copy(renderPanel(["operator"]));
  assert.ok(note);
  assert.equal(note, copy(renderPanel(["admin"])));
  assert.equal(note, copy(renderPanel()));
  assert.doesNotMatch(note, /Project-999|Настроить|Исправить|https?:|#nodes|model:|other/);
  assert.equal(note.match(/выбранной модели/g)?.length, 1);
  assert.match(note, /очередь недоступна/);
  assert.match(note, /доступность выбранных коллекций/);
  assert.doesNotMatch(renderPanel(), /href=|data-recovery-href|Скопировать ссылку/);
  assert.doesNotMatch(renderPanel(["operator"]), /href=|data-recovery-href|Скопировать ссылку/);
  assert.doesNotMatch(renderPanel(["admin"], ["read", "run"]), /href=|Скопировать ссылку/);
  const designer = renderPanel(["designer"], ["read", "design"]);
  assert.match(designer, /href="#knowledge/);
  assert.match(copy(designer)!, /нужен оператор/);
  assert.match(copy(renderPanel(["designer"], ["read", "design"], ready))!, /кто сможет запустить/);
  const tools = {...model, category: "scopes", recovery: {href: "#tools?credentials=abc", label: "Настроить"}} as const;
  const access = {canCreateRuns: true, canManageCredentials: false, canManageGlobal: false, canDesign: true, canManageProject: false};
  assert.equal(canRecoverReport(access, tools), false);
  assert.equal(canRecoverReport({...access, canManageCredentials: true}, tools), true);
  assert.match(renderPanel(["admin"]), /href="#nodes\?model=Project-999"/);
  assert.match(renderPanel(["designer"]), /href="#knowledge\?collectionId=Project-999"/);
  assert.doesNotMatch(renderPanel(["designer"]), /href="#nodes/);
  const link = (href: string) => renderPanel(["admin"], undefined,
    {...result, blockers: [{...model, recovery: {...model.recovery, href}}]});
  assert.doesNotMatch(link("https://example.invalid/view"), /href=/);
  assert.doesNotMatch(link("#unknown"), /href=/);
});

test("a report handoff clears on pending and healthy checks and strips failed responses", () => {
  const panel = (result: ScenarioPreflight | null, error: string | null) => renderToStaticMarkup(
    createElement(ScenarioPreflightPanel, {result, error, onRefresh() {}, report: true, roles: ["operator"]}));
  assert.doesNotMatch(panel(null, null), /textarea|Передать вопрос/);
  assert.doesNotMatch(panel(ready, null), /textarea|Передать вопрос/);
  const unavailable = panel(null, "PRIVATE-REQUEST");
  assert.match(unavailable, /PRIVATE-REQUEST/);
  assert.match(unavailable, /Не удалось подтвердить готовность/);
  assert.doesNotMatch(unavailable.split("<textarea")[1]!, /PRIVATE-REQUEST/);
  assert.match(panel({...ready, runnableNow: false, blockers: []}, null), /Проверьте готовность сценария/);
  assert.match(panel({...ready, runnableNow: false, blockers: []}, null), /Можно поставить отчёт в очередь/);
});
