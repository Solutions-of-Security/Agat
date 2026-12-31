import { useEffect, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { DATA_CATEGORIES, DATA_CATEGORY_LABELS, DATA_REASON_LABELS } from "../dataPolicy";
import type { ComputeNode, DataCategory, ModelDataPolicy, ModelRoutingDecision, RequestDataPolicy } from "../types";
import "./data-policy.css";

function DeploymentPolicy({
  node,
  model,
  canManage,
  onChanged,
}: {
  node: ComputeNode;
  model: string;
  canManage: boolean;
  onChanged: () => Promise<void>;
}) {
  const saved = node.modelDataPolicies?.find((p) => p.model === model && p.endpoint === node.endpoint);
  const [zone, setZone] = useState<ModelDataPolicy["zone"]>(saved?.zone ?? "unclassified");
  const [categories, setCategories] = useState<DataCategory[]>(saved?.allowedCategories ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.setModelDataPolicy(node.id, {
        model,
        endpoint: node.endpoint,
        zone,
        allowedCategories: zone === "internal" ? categories : [],
      });
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось сохранить допуски");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="data-deployment"
      onSubmit={(event) => void submit(event)}
      aria-label={`Допуски ${model} на ${node.name}`}
    >
      <div>
        <strong>{model}</strong>
        <span>
          {node.name} · {node.embeddingModels.includes(model) ? "embeddings" : "ответы"}
        </span>
        <code>{node.endpoint}</code>
      </div>
      <label className="field">
        <span>Контур развёртывания</span>
        <select
          value={zone}
          disabled={!canManage || busy}
          onChange={(e) => {
            setZone(e.target.value as ModelDataPolicy["zone"]);
            setCategories([]);
          }}
        >
          <option value="unclassified">Не классифицировано</option>
          <option value="internal">Внутреннее</option>
          <option value="cloud">Облачное</option>
        </select>
      </label>
      <fieldset disabled={!canManage || busy || zone !== "internal"}>
        <legend>Разрешённые категории</legend>
        <div className="data-policy-categories">
          {DATA_CATEGORIES.map((category) => (
            <label key={category}>
              <input
                type="checkbox"
                checked={zone === "internal" && categories.includes(category)}
                onChange={(e) =>
                  setCategories((current) =>
                    e.target.checked ? [...current, category] : current.filter((c) => c !== category),
                  )
                }
              />
              {DATA_CATEGORY_LABELS[category]}
            </label>
          ))}
        </div>
      </fieldset>
      {canManage ? (
        <button className="button button--secondary" disabled={busy} type="submit">
          {busy ? "Сохраняем…" : "Сохранить допуски"}
        </button>
      ) : (
        <small>Допусками управляет администратор</small>
      )}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function ModelDataPolicies({
  nodes,
  canManage,
  onChanged,
}: {
  nodes: ComputeNode[];
  canManage: boolean;
  onChanged: () => Promise<void>;
}) {
  const [settings, setSettings] = useState<{ enabled: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    api
      .dataPolicySettings()
      .then((value) => {
        if (active) setSettings(value);
      })
      .catch(() => {
        if (active) setError("Не удалось загрузить состояние защищённого процесса");
      });
    return () => {
      active = false;
    };
  }, []);
  async function toggle(enabled: boolean) {
    const previous = settings;
    setSettings({ enabled });
    setSaving(true);
    setError(null);
    try {
      setSettings(await api.setDataPolicySettings(enabled));
    } catch (e) {
      setSettings(previous);
      setError(e instanceof Error ? e.message : "Не удалось изменить состояние");
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="data-model-policies" aria-labelledby="data-policy-title">
      <h2 id="data-policy-title" tabIndex={-1}>
        Допуски к данным
      </h2>
      <div className="data-policy-notice">
        <label>
          <input
            type="checkbox"
            checked={settings?.enabled ?? false}
            disabled={!canManage || !settings || saving}
            onChange={(event) => void toggle(event.target.checked)}
          />{" "}
          Разрешить новые запуски «Обработки запросов»
        </label>
        <p>
          Включайте после настройки допусков и успешных испытаний внутреннего классификатора. Отключение
          приостанавливает новые запуски; принятые запросы сохраняют все ограничения.
        </p>
        {error ? <p role="alert">{error}</p> : null}
      </div>
      <p>
        Каждое развёртывание имеет свой допуск. Изменение endpoint сбрасывает разрешение. Классификатору и
        embedding-модели нужны внутренний контур и все пять категорий.
      </p>
      {nodes.flatMap((node) =>
        [...new Set([...node.models, ...node.embeddingModels])].map((model) => (
          <DeploymentPolicy
            key={`${node.id}:${node.endpoint}:${model}:${node.modelDataPolicies?.find((p) => p.model === model)?.updatedAt ?? "new"}`}
            node={node}
            model={model}
            canManage={canManage}
            onChanged={onChanged}
          />
        )),
      )}
      {!nodes.length ? <p>Подключите worker, чтобы настроить допуски его моделей.</p> : null}
    </section>
  );
}

export function RequestDataSummary({
  policy,
  routing,
}: {
  policy: RequestDataPolicy;
  routing?: ModelRoutingDecision | null;
}) {
  return (
    <section className="data-policy-notice" aria-label="Решение о защите данных">
      <strong>
        {!policy.verdict
          ? "Контекст ожидает внутренней классификации"
          : policy.verdict.cloudAllowed
            ? "Облако разрешено · выбор модели по стратегии АГАТ"
            : "Только внутренняя обработка"}
      </strong>
      {policy.verdict ? (
        <>
          <p>
            Категории: {policy.verdict.categories.map((c) => DATA_CATEGORY_LABELS[c]).join(", ") || "не обнаружены"}
            {policy.verdict.uncertain ? ". Неопределённость: нужны все пять допусков." : ""}
          </p>
          <ul>
            {policy.verdict.reasons.map((reason) => (
              <li key={reason}>{DATA_REASON_LABELS[reason] ?? reason}</li>
            ))}
          </ul>
        </>
      ) : null}
      {routing?.selectedModel ? (
        <p>
          {routing.dataPolicy?.phase === "classify" ? "Классификатор" : "Модель ответа"}:{" "}
          <strong>{routing.selectedModel}</strong> · {routing.nodeName}
        </p>
      ) : null}
      {policy.blockReason ? <p role="status">{policy.blockReason}</p> : null}
      {policy.contextSha256 ? (
        <small>
          Проверенный контекст: <code>{policy.contextSha256}</code>
        </small>
      ) : null}
    </section>
  );
}
