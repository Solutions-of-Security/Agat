import { useState, type FormEvent } from "react";
import { qualityDraft } from "../qualityFlow";
import type { Agent, CreateEvalExperimentRequest, EvalSnapshot } from "../types";

import { EvalModelField } from "./EvalModelField";
import { modelAfterPromptChange, type EvalModels, type candidateChoice } from "../lib/evalModels";

interface ExperimentProps {
  value: CreateEvalExperimentRequest;
  localModels: EvalModels;
  choice: ReturnType<typeof candidateChoice>;
  targets: EvalSnapshot;
  agents: Agent[];
  busy: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onChange: (value: CreateEvalExperimentRequest) => void;
  onClose: () => void;
}

export function ExperimentForm({ value, targets, agents, choice, localModels, busy, onSubmit, onChange, onClose }: ExperimentProps) {
  const [nameEdited, setNameEdited] = useState(false);
  const [modelEdited, setModelEdited] = useState(false);
  const prompt = targets.prompts.find((p) => p.id === value.promptId);
  const dataset = targets.datasets.find((d) => d.id === value.datasetId);
  const examples = dataset?.versions.find((v) => v.version === value.datasetVersion)?.examples.length;
  const comparison = prompt?.agentId && value.agentId !== prompt.agentId;
  const change = (patch: Partial<CreateEvalExperimentRequest>) => onChange({ ...value, ...patch });

  function choose(datasetId: string, promptId: string, version: number) {
    const selected = targets.datasets.find((d) => d.id === datasetId);
    const instruction = targets.prompts.find((p) => p.id === promptId);
    if (!selected || !instruction) return;
    const next = qualityDraft(selected, instruction, version, value.agentId);
    change({
      ...next,
      datasetVersion: datasetId === value.datasetId ? value.datasetVersion : next.datasetVersion,
      name: nameEdited ? value.name : next.name,
      model: modelAfterPromptChange(value, instruction, localModels, modelEdited),
      agentId: promptId === value.promptId ? value.agentId : next.agentId,
      minQualityScore: value.minQualityScore,
    });
  }

  return (
    <form className="eval-form" onSubmit={onSubmit}>
      <div className="eval-form__grid">
        <label className="field">
          <span>Набор примеров</span>
          <select
            required
            value={value.datasetId}
            onChange={(event) => choose(event.target.value, value.promptId, value.promptVersion)}
          >
            {targets.datasets.map((d) => (
              <option value={d.id} key={d.id}>
                {d.name} · v{d.id === value.datasetId ? value.datasetVersion : d.currentVersion}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Версия инструкции</span>
          <select
            required
            value={`${value.promptId}:${value.promptVersion}`}
            onChange={(event) => {
              const selection = event.target.value;
              const last = selection.lastIndexOf(":");
              choose(value.datasetId, selection.slice(0, last), Number(selection.slice(last + 1)));
            }}
          >
            {targets.prompts.flatMap((p) =>
              p.versions.map((v) => (
                <option value={`${p.id}:${v.version}`} key={`${p.id}:${v.version}`}>
                  {p.name} · v{v.version}
                  {v.active ? " · активная" : ""}
                </option>
              )),
            )}
          </select>
        </label>
      </div>
      <div className="eval-form__grid">
        <label className="field">
          <span>Агент</span>
          <select required value={value.agentId} onChange={(event) => change({ agentId: event.target.value })}>
            {agents.map((agent) => (
              <option value={agent.id} key={agent.id}>
                {agent.name}
              </option>
            ))}
          </select>
        </label>
        <EvalModelField value={value.model} choice={choice} disabled={busy}
          onChange={(model) => {
            setModelEdited(true);
            change({ model: model || null });
          }} />
      </div>
      {comparison && (
        <p className="run-wizard__warning" role="status">
          Это сравнение с другим агентом. Для активации инструкции нужна проверка с агентом «{prompt.agentName}».
        </p>
      )}
      <label className="field">
        <span>Название</span>
        <input
          required
          maxLength={120}
          value={value.name}
          onChange={(event) => {
            setNameEdited(true);
            change({ name: event.target.value });
          }}
        />
      </label>
      <label className="field">
        <span>Проходной балл · {value.minQualityScore}/100</span>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={value.minQualityScore}
          onChange={(event) => change({ minQualityScore: Number(event.target.value) })}
        />
      </label>
      <p className="eval-launch-summary" role="status">
        Запусков по примерам — {examples ?? "—"}. Действующая инструкция останется прежней.
      </p>
      <div className="dialog-actions">
        <button className="button button--secondary" type="button" onClick={onClose} disabled={busy}>
          Отмена
        </button>
        <button
          className="button button--primary"
          type="submit"
          disabled={busy || !value.name.trim() || !value.agentId || !examples || !!choice.error}
        >
          Запустить проверку
        </button>
      </div>
    </form>
  );
}
