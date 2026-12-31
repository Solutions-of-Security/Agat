import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import type { Agent, CreateAgentRequest } from "../types";
import { qualityRoute } from "../qualityFlow";
import { Icon } from "./Icon";
import type { CheckedAgent } from "../lib/agentModelCheck";
import { useAgentModelCheck } from "./AgentModelCheck";

interface AgentDialogProps {
  canRun: boolean;
  projectId: string;
  clearError: () => void;
  connections?: import("../types").ModelConnection[];
  open: boolean;
  agent: Agent | null;
  initialValue: CreateAgentRequest | null;
  agents: Agent[];
  models: string[];
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (payload: CreateAgentRequest, checked?: CheckedAgent, launch?: boolean) => void;
}

const emptyForm: CreateAgentRequest = {
  name: "",
  role: "",
  systemPrompt: "",
  model: null,
  runtime: "single",
  runtimeConfig: {
    profile: "tool_loop_v1",
    maxIterations: 6,
  },
};

function copyRequest(request: CreateAgentRequest): CreateAgentRequest {
  return {
    ...request,
    runtimeConfig:
      request.runtimeConfig.profile === "specialist_team_v1"
        ? { ...request.runtimeConfig, specialistAgentIds: [...request.runtimeConfig.specialistAgentIds] }
        : { ...request.runtimeConfig },
  };
}

export function AgentDialog({
  canRun,
  projectId,
  clearError,
  connections = [],
  open,
  agent,
  initialValue,
  agents,
  models,
  busy,
  error,
  onClose,
  onSubmit,
}: AgentDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [form, setForm] = useState<CreateAgentRequest>(emptyForm);
  const check = useAgentModelCheck(projectId,
    open && !agent && !initialValue && Boolean(form.model?.startsWith("connection:")),form,
    connections.find(c=>c.reference === form.model),busy,clearError);
  const allowLaunch = canRun && !agent && !form.model?.startsWith("connection:");
  const changed =
    agent &&
    (form.name !== agent.name ||
      form.role !== agent.role ||
      form.runtime !== agent.runtime ||
      JSON.stringify(form.runtimeConfig) !== JSON.stringify(agent.runtimeConfig));
  const specialistCandidates = useMemo(
    () =>
      agents.filter(
        (candidate) => candidate.id !== agent?.id && candidate.runtimeConfig.profile !== "specialist_team_v1",
      ),
    [agent?.id, agents],
  );
  const teamConfig = form.runtimeConfig.profile === "specialist_team_v1" ? form.runtimeConfig : null;
  const teamMemberError =
    teamConfig && (teamConfig.specialistAgentIds.length < 2 || teamConfig.specialistAgentIds.length > 8)
      ? "Выберите от 2 до 8 специалистов."
      : null;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setForm(
        agent
          ? {
              name: agent.name,
              role: agent.role,
              systemPrompt: agent.systemPrompt,
              model: agent.model,
              runtime: agent.runtime,
              runtimeConfig: agent.runtimeConfig,
            }
          : initialValue
            ? copyRequest(initialValue)
            : emptyForm,
      );
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [agent, initialValue, open]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || teamMemberError || check.blocked) return;
    if (check.checked) check.consume();
    const launch = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "launch";
    onSubmit({ ...form, model: form.model?.trim() || null }, check.checked, allowLaunch && launch);
  }

  return (
    <dialog
      className="run-dialog agent-dialog"
      ref={dialogRef}
      aria-labelledby="agent-dialog-title"
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onClose();
      }}
      onClose={onClose}
    >
      <form onSubmit={submit}>
        <div className="agent-dialog__body">
          <div className="dialog-head">
            <div>
              <h2 id="agent-dialog-title">
                {agent ? "Настройка агента" : initialValue ? "Установить шаблон" : "Новый агент"}
              </h2>
              <p>
                {agent
                  ? "Измените роль и способ выполнения. Новую инструкцию и модель сначала проверьте в разделе «Качество»."
                  : initialValue
                    ? "Адаптируйте роль, инструкцию и модель. В проекте появится ваша копия агента."
                    : "Задайте агенту задачу, ожидаемый результат и правила работы."}
              </p>
            </div>
            <button className="icon-button" type="button" onClick={onClose} disabled={busy} aria-label="Закрыть">
              <Icon name="close" />
            </button>
          </div>

          <label className="field">
            <span>Имя агента</span>
            <input
              disabled={busy}
              value={form.name}
              required
              maxLength={80}
              autoFocus
              placeholder="Например, Юрист по договорам"
              onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
            />
          </label>
          <label className="field">
            <span>Роль</span>
            <input
              disabled={busy}
              value={form.role}
              required
              maxLength={280}
              placeholder="Что агент делает и какой результат передаёт дальше"
              onChange={(event) => setForm((current) => ({ ...current, role: event.target.value }))}
            />
          </label>
          <label className="field">
            <span id="agent-instruction-label">Инструкция агента</span>
            <textarea
              aria-labelledby="agent-instruction-label"
              value={form.systemPrompt}
              required
              maxLength={20_000}
              rows={7}
              placeholder="Инструкции, ограничения, формат ответа и критерии качества"
              disabled={busy || Boolean(agent)}
              onChange={(event) => setForm((current) => ({ ...current, systemPrompt: event.target.value }))}
            />
            {agent ? (
              <small className="field-hint">Новую инструкцию можно активировать после успешной проверки.</small>
            ) : null}
          </label>
          {connections.length > 0 && <label className="field">
            <span>Подключение модели</span>
            <select disabled={busy || Boolean(agent)} value={form.model?.startsWith("connection:") ? form.model : ""}
              onChange={e => setForm(prev => ({ ...prev, model:e.target.value || null,
                runtime:"single", runtimeConfig:{profile:"tool_loop_v1",maxIterations:6} }))}>
              <option value="">Модель на воркере</option>
              {connections.map(c => <option key={c.reference} value={c.reference} disabled={!c.enabled}>{c.name} · {c.provider} / {c.model}{c.enabled ? "" : " · отключено"}</option>)}
            </select>
            {form.model?.startsWith("connection:") && <small>Текстовый шаг на сервере. Для поиска по знаниям и инструментов используйте воркер.</small>}
          </label>}
          {!form.model?.startsWith("connection:") && <label className="field">
            <span>Модель</span>
            <input
              value={form.model ?? ""}
              list="agat-model-options"
              maxLength={200}
              placeholder="Автовыбор по доступному узлу"
              disabled={busy || Boolean(agent)}
              onChange={(event) => setForm((current) => ({ ...current, model: event.target.value || null }))}
            />
            <small className="field-hint">{agent ? "Смена модели доступна после успешной проверки качества." : "Оставьте пустым для автоматического выбора или укажите доступную модель."}</small>
            <datalist id="agat-model-options">
              {models.filter(model=>!model.startsWith("connection:")).map((model) => <option value={model} key={model} />)}
            </datalist>
          </label>}
          {!form.model?.startsWith("connection:") && <label className="field">
            <span>Способ выполнения</span>
            <select
              value={form.runtime}
              onChange={(event) => setForm((current) => ({
                ...current,
                runtime: event.target.value === "langgraph" ? "langgraph" : "single",
                runtimeConfig: event.target.value === "langgraph" || current.runtimeConfig.profile === "tool_loop_v1"
                  ? current.runtimeConfig
                  : { profile: "tool_loop_v1", maxIterations: current.runtimeConfig.maxIterations },
              }))}
            >
              <option value="single">Один агент · модель и инструменты</option>
              <option value="langgraph">LangGraph · граф действий и команда</option>
            </select>
            <small className="field-hint">
              Выберите LangGraph, если агенту нужны последовательные действия или команда специалистов.
            </small>
          </label>}
          {form.runtime === "langgraph" ? (
            <>
              <label className="field">
                <span>Режим работы</span>
                <select
                  value={form.runtimeConfig.profile}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      runtimeConfig:
                        event.target.value === "specialist_team_v1"
                          ? {
                              profile: "specialist_team_v1",
                              maxIterations: current.runtimeConfig.maxIterations,
                              maxHandoffs: 4,
                              stateSchema: "specialist_team_state_v1",
                              specialistAgentIds: [],
                            }
                          : { profile: "tool_loop_v1", maxIterations: current.runtimeConfig.maxIterations },
                    }))
                  }
                >
                  <option value="tool_loop_v1">Один агент с инструментами</option>
                  <option value="specialist_team_v1">Команда специалистов с руководителем</option>
                </select>
              </label>
              <label className="field">
                <span>Максимум итераций</span>
                <input
                  type="number"
                  min={1}
                  max={12}
                  step={1}
                  value={form.runtimeConfig.maxIterations}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      runtimeConfig: {
                        ...current.runtimeConfig,
                        maxIterations: Number(event.target.value),
                      },
                    }))
                  }
                />
                <small className="field-hint">
                  От 1 до 12 шагов рассуждения; доступный предел зависит от исполнителя.
                </small>
              </label>
              {teamConfig ? (
                <div className="agent-team-config">
                  <label className="field">
                    <span>Максимум передач между специалистами</span>
                    <input
                      type="number"
                      min={1}
                      max={8}
                      step={1}
                      value={teamConfig.maxHandoffs}
                      onChange={(event) =>
                        setForm((current) =>
                          current.runtimeConfig.profile === "specialist_team_v1"
                            ? {
                                ...current,
                                runtimeConfig: {
                                  ...current.runtimeConfig,
                                  maxHandoffs: Number(event.target.value),
                                },
                              }
                            : current,
                        )
                      }
                    />
                  </label>
                  <fieldset className="agent-team-picker">
                    <legend>Специалисты · {teamConfig.specialistAgentIds.length}/8</legend>
                    <p>Каждый запуск сохраняет состав команды и версии инструкций.</p>
                    <div>
                      {specialistCandidates.map((candidate) => {
                        const selected = teamConfig.specialistAgentIds.includes(candidate.id);
                        return (
                          <label key={candidate.id}>
                            <input
                              type="checkbox"
                              checked={selected}
                              disabled={!selected && teamConfig.specialistAgentIds.length >= 8}
                              onChange={() =>
                                setForm((current) => {
                                  if (current.runtimeConfig.profile !== "specialist_team_v1") return current;
                                  const ids = current.runtimeConfig.specialistAgentIds;
                                  return {
                                    ...current,
                                    runtimeConfig: {
                                      ...current.runtimeConfig,
                                      specialistAgentIds: ids.includes(candidate.id)
                                        ? ids.filter((id) => id !== candidate.id)
                                        : [...ids, candidate.id],
                                    },
                                  };
                                })
                              }
                            />
                            <span>
                              <strong>{candidate.name}</strong>
                              <small>
                                {candidate.role} · {candidate.model ?? "автовыбор"}
                              </small>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                    {specialistCandidates.length === 0 ? (
                      <small className="field-hint">Сначала создайте как минимум двух обычных агентов.</small>
                    ) : null}
                    {teamMemberError ? <small className="form-error">{teamMemberError}</small> : null}
                  </fieldset>
                  <p className="agent-team-schema">
                    Схема состояния <code>{teamConfig.stateSchema}</code> · участниками команды могут быть отдельные
                    агенты.
                  </p>
                </div>
              ) : null}
            </>
          ) : null}

          {check.panel}
          {agent &&
            (changed || busy ? (
              <p className="field-hint">Сохраните изменения перед переходом к версиям инструкции.</p>
            ) : (
              <a className="agent-quality" href={qualityRoute(agent.id)} onClick={onClose}>
                <Icon name="shield" size={17} />
                Версии и проверки агента
              </a>
            ))}
        </div>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="dialog-actions agent-dialog__actions">
          <button className="button button--secondary" type="button" disabled={busy} onClick={onClose}>
            Отмена
          </button>
          <button className="button button--primary" type="submit" disabled={busy || check.blocked || Boolean(teamMemberError)}>
            <Icon name={agent ? "check" : "plus"} size={17} />
            {busy ? "Сохраняем…" : agent ? "Сохранить" : initialValue ? "Установить агента" : "Создать агента"}
          </button>
          {allowLaunch ? (
            <button
              className="button button--secondary"
              type="submit"
              value="launch"
              disabled={busy || check.blocked || Boolean(teamMemberError)}
            >
              <Icon name="play" size={17} />
              Создать и перейти к задаче
            </button>
          ) : null}
        </div>
      </form>
    </dialog>
  );
}
