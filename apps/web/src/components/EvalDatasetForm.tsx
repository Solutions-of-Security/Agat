import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { EvalRubricCriterion, KnowledgeCollection } from "../types";
import { Icon } from "./Icon";

interface DatasetExampleDraft {
  name: string;
  input: string;
  referenceOutput: string;
  requiredTerms: string;
  forbiddenTerms: string;
  knowledgeCollectionIds: string[];
}

export interface DatasetDraft {
  datasetId: string | null;
  name: string;
  description: string;
  changeNote: string;
  rubric: EvalRubricCriterion[];
  examples: DatasetExampleDraft[];
}

export const emptyExample = (): DatasetExampleDraft => ({
  name: "",
  input: "",
  referenceOutput: "",
  requiredTerms: "",
  forbiddenTerms: "",
  knowledgeCollectionIds: [],
});

export const emptyDataset = (): DatasetDraft => ({
  datasetId: null,
  name: "",
  description: "",
  changeNote: "",
  rubric: [],
  examples: [emptyExample()],
});

interface Props {
  draft: DatasetDraft;
  collections: KnowledgeCollection[];
  busy: boolean;
  continueAfterSave: boolean;
  onChange: (draft: DatasetDraft) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onClose: () => void;
}

export function EvalDatasetForm({ draft, collections, busy, continueAfterSave, onChange, onSubmit, onClose }: Props) {
  const [extra, setExtra] = useState(Boolean(draft.rubric.length));
  const [rowIds, setRowIds] = useState(() => draft.examples.map((_, i) => i));
  const [nextId, setNextId] = useState(rowIds.length);
  const pendingFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (pendingFocus.current) document.getElementById(pendingFocus.current)?.focus();
    pendingFocus.current = null;
  }, [rowIds, draft.rubric.length]);
  const patch = (values: Partial<DatasetDraft>) => onChange({ ...draft, ...values });

  function updateExample(index: number, values: Partial<DatasetExampleDraft>) {
    patch({ examples: draft.examples.map((example, i) => (i === index ? { ...example, ...values } : example)) });
  }

  function updateRule(index: number, values: Partial<EvalRubricCriterion>) {
    patch({ rubric: draft.rubric.map((rule, i) => (i === index ? { ...rule, ...values } : rule)) });
  }

  function addExample() {
    setRowIds([...rowIds, nextId]);
    setNextId(nextId + 1);
    patch({ examples: [...draft.examples, emptyExample()] });
    pendingFocus.current = "eval-example-" + nextId;
  }

  function addRule() {
    let n = draft.rubric.length + 1;
    const ids = new Set(draft.rubric.map(({ id }) => id.toLowerCase()));
    while (ids.has("criterion_" + n)) n++;
    patch({ rubric: [...draft.rubric, { id: "criterion_" + n, label: "", description: "", weight: 1 }] });
    pendingFocus.current = "eval-rule-" + draft.rubric.length;
  }

  return (
    <form className="eval-form eval-dataset-form" onSubmit={onSubmit}>
      <label className="field">
        <span>Название</span>
        <input
          required
          disabled={Boolean(draft.datasetId)}
          maxLength={120}
          value={draft.name}
          onChange={(event) => patch({ name: event.target.value })}
        />
      </label>
      {draft.examples.map((example, index) => (
        <article className="example-editor" key={rowIds[index]} aria-label={`Пример ${index + 1}`}>
          <header>
            <strong>Запрос к агенту{draft.examples.length > 1 ? ` · пример ${index + 1}` : ""}</strong>
            {draft.examples.length > 1 && (
              <button
                type="button"
                aria-label={`Удалить пример ${index + 1}`}
                onClick={() => {
                  patch({ examples: draft.examples.filter((_, i) => i !== index) });
                  setRowIds(rowIds.filter((_, i) => i !== index));
                }}
              >
                <Icon name="trash" size={16} />
              </button>
            )}
          </header>
          <textarea
            required
            rows={3}
            maxLength={100_000}
            data-autofocus={index === 0 ? "" : undefined}
            id={"eval-example-" + rowIds[index]}
            aria-label={`Запрос к агенту · пример ${index + 1}`}
            placeholder="Например, выдели три главные темы отзывов"
            value={example.input}
            onChange={(event) => updateExample(index, { input: event.target.value })}
          />
          <div className="eval-form__grid">
            <label className="field">
              <span>Что должно быть в ответе</span>
              <input
                aria-label="Что должно быть в ответе. Обязательные фразы через запятую"
                placeholder="Фразы через запятую"
                value={example.requiredTerms}
                onChange={(event) => updateExample(index, { requiredTerms: event.target.value })}
              />
            </label>
            <label className="field">
              <span>Чего в ответе быть не должно</span>
              <input
                aria-label="Чего в ответе быть не должно. Запрещённые фразы через запятую"
                placeholder="Фразы через запятую"
                value={example.forbiddenTerms}
                onChange={(event) => updateExample(index, { forbiddenTerms: event.target.value })}
              />
            </label>
          </div>
          <details className="example-options">
            <summary>
              Эталон, название{collections.length ? " и знания" : ""}
              {example.knowledgeCollectionIds.length ? ` · ${example.knowledgeCollectionIds.length}` : ""}
            </summary>
            <label className="field">
              <span>Эталонный ответ</span>
              <textarea
                rows={3}
                maxLength={100_000}
                value={example.referenceOutput}
                onChange={(event) => updateExample(index, { referenceOutput: event.target.value })}
              />
            </label>
            <label className="field">
              <span>Название примера</span>
              <input
                placeholder={`Пример ${index + 1}`}
                maxLength={120}
                value={example.name}
                onChange={(event) => updateExample(index, { name: event.target.value })}
              />
            </label>
            {collections.length > 0 && (
              <div className="example-editor__collections">
                <span>Коллекции знаний</span>
                {collections.map((collection) => (
                  <label key={collection.id}>
                    <input
                      type="checkbox"
                      checked={example.knowledgeCollectionIds.includes(collection.id)}
                      onChange={(event) =>
                        updateExample(index, {
                          knowledgeCollectionIds: event.target.checked
                            ? [...example.knowledgeCollectionIds, collection.id]
                            : example.knowledgeCollectionIds.filter((id) => id !== collection.id),
                        })
                      }
                    />
                    {collection.name}
                  </label>
                ))}
              </div>
            )}
          </details>
        </article>
      ))}
      <div className="eval-dataset-actions">
        {draft.examples.length < 200 ? (
          <button type="button" className="button button--secondary" onClick={addExample}>
            <Icon name="plus" size={16} />
            Добавить пример
          </button>
        ) : (
          <span>Добавлено 200 примеров</span>
        )}
        <button
          className="eval-dataset-options"
          type="button"
          aria-expanded={extra}
          aria-controls="eval-dataset-extra"
          onClick={(event) => {
            const invalid = event.currentTarget.form?.querySelector<HTMLInputElement>(
              "#eval-dataset-extra input:invalid",
            );
            if (extra && invalid) {
              invalid.reportValidity();
              return;
            }
            setExtra(!extra);
          }}
        >
          Описание и критерии{draft.rubric.length ? ` · ${draft.rubric.length}` : ""}
          <Icon name={extra ? "up" : "down"} size={16} />
        </button>
      </div>
      <div id="eval-dataset-extra" className="eval-dataset-extra" hidden={!extra}>
        <label className="field">
          <span>Описание</span>
          <input
            maxLength={2_000}
            value={draft.description}
            onChange={(event) => patch({ description: event.target.value })}
          />
        </label>
        <label className="field">
          <span>Комментарий версии</span>
          <input
            maxLength={1_000}
            value={draft.changeNote}
            onChange={(event) => patch({ changeNote: event.target.value })}
          />
        </label>
        <section className="eval-form-section">
          <header>
            <div>
              <strong>Критерии ручной оценки</strong>
              <small>От 0 до 100 с учётом веса</small>
            </div>
            {draft.rubric.length < 20 && (
              <button type="button" onClick={addRule}>
                <Icon name="plus" size={16} />
                Критерий
              </button>
            )}
          </header>
          {draft.rubric.map((rule, index) => (
            <div className="rubric-row" key={index}>
              <input
                aria-label="ID критерия"
                placeholder="ID"
                maxLength={64}
                value={rule.id}
                onChange={(event) => updateRule(index, { id: event.target.value })}
              />
              <input
                required
                id={"eval-rule-" + index}
                aria-label="Название критерия"
                placeholder="Название"
                maxLength={120}
                value={rule.label}
                onInvalid={() => setExtra(true)}
                onChange={(event) => updateRule(index, { label: event.target.value })}
              />
              <input
                aria-label="Описание критерия"
                placeholder="Описание"
                maxLength={1_000}
                value={rule.description}
                onChange={(event) => updateRule(index, { description: event.target.value })}
              />
              <input
                aria-label="Вес критерия"
                type="number"
                min={0.001}
                max={100}
                step={0.001}
                value={rule.weight}
                onInvalid={() => setExtra(true)}
                onChange={(event) => updateRule(index, { weight: Number(event.target.value) })}
              />
              <button
                type="button"
                aria-label="Удалить критерий"
                onClick={() => patch({ rubric: draft.rubric.filter((_, i) => i !== index) })}
              >
                <Icon name="trash" size={16} />
              </button>
            </div>
          ))}
        </section>
      </div>
      <div className="dialog-actions">
        <button className="button button--secondary" type="button" onClick={onClose} disabled={busy}>
          Отмена
        </button>
        <button className="button button--primary" type="submit" disabled={busy}>
          {continueAfterSave ? "Сохранить и продолжить" : "Сохранить набор"}
        </button>
      </div>
    </form>
  );
}
