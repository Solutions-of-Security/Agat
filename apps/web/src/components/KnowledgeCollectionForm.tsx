import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { CreateKnowledgeCollectionRequest } from "../types";
import { Icon } from "./Icon";

interface Props {
  models: string[];
  busy: boolean;
  creating: boolean;
  onCreate: (input: CreateKnowledgeCollectionRequest, onRejected: (message: string) => void) => void;
  onClose: () => void;
}

const defaultSize = 1_200;
const defaultOverlap = 160;
const defaultTopK = 6;

export function KnowledgeCollectionForm({ models, busy, creating, onCreate, onClose }: Props) {
  const id = useId();
  const settings = useRef<HTMLDetailsElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);
  // A node refresh may change the list while a draft is open. Keep the
  // model the user saw, including when the advanced inputs are collapsed.
  const [model, setModel] = useState(() => models[0] ?? "embeddinggemma");
  const [size, setSize] = useState(String(defaultSize));
  const overlapLimit = Math.min(1_000, Math.max(0, Number(size || defaultSize) - 1));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    setError(null);
    onCreate({
      name: String(data.get("name") ?? "").trim(),
      description: String(data.get("description") ?? "").trim(),
      embeddingModel: model.trim(),
      ...(size ? { chunkSize: Number(size) } : {}),
      chunkOverlap: Number(data.get("chunkOverlap") || defaultOverlap),
      topK: Number(data.get("topK") || defaultTopK),
    }, setError);
  }

  return (
    <form className="knowledge-form knowledge-create" aria-labelledby={id + "-title"} onSubmit={submit}>
      <header>
        <div>
          <strong id={id + "-title"}>Новая коллекция</strong>
          <small>Модель поиска <b>{model.trim() || "не выбрана"}</b>. После индексации сменить её нельзя.</small>
        </div>
        <button className="icon-button" type="button" onClick={onClose} disabled={busy} aria-label="Закрыть"><Icon name="close" /></button>
      </header>
      <div className="knowledge-create__main">
        <label className="field"><span>Название</span>
          <input name="name" required pattern=".*\S.*" maxLength={120} autoFocus disabled={busy} placeholder="Например, отчёты отдела" />
        </label>
        <label className="field"><span>Описание</span>
          <textarea name="description" rows={2} maxLength={1_000} disabled={busy} placeholder="Какие документы здесь собраны" />
        </label>
      </div>
      <details className="knowledge-create__settings knowledge-form__advanced" ref={settings} onInvalidCapture={() => {
        // Reveal invalid inputs before the browser tries to focus them.
        if (settings.current) settings.current.open = true;
      }}>
        <summary><Icon name="chevron" size={16} />Настройки поиска</summary>
        <div className="knowledge-create__fields">
          <label className="field"><span>Модель для поиска</span>
            <input name="embeddingModel" required pattern=".*\S.*" maxLength={200} value={model} disabled={busy}
              onChange={event => setModel(event.target.value)} list={id + "-models"} aria-describedby={id + "-model"} />
          </label>
          <label className="field"><span>Размер фрагмента</span>
            <input name="chunkSize" type="number" min={400} max={4_000} value={size} disabled={busy}
              onChange={event => setSize(event.target.value)} placeholder="1 200" aria-describedby={id + "-size"} />
          </label>
          <label className="field"><span>Перекрытие</span>
            <input name="chunkOverlap" type="number" min={0} max={overlapLimit} defaultValue={defaultOverlap}
              disabled={busy} placeholder="160" aria-describedby={id + "-size"} />
          </label>
          <label className="field"><span>Top K</span>
            <input name="topK" type="number" min={1} max={20} defaultValue={defaultTopK} disabled={busy}
              placeholder="6" aria-describedby={id + "-top"} />
          </label>
        </div>
        <small id={id + "-model"}>Для индексации нужен узел с выбранной моделью.</small>
        <small id={id + "-size"}>Размер и перекрытие указаны в единицах UTF-16. Перекрытие должно быть меньше размера фрагмента.
          Для EmbeddingGemma каждый фрагмент дополнительно ограничен 2 040 байтами UTF-8.</small>
        <small id={id + "-top"}>Top K ограничивает число фрагментов в результатах поиска.</small>
        <datalist id={id + "-models"}>{models.map(option => <option value={option} key={option} />)}</datalist>
      </details>
      {error && <p className="knowledge-create__error" ref={errorRef} tabIndex={-1} role="alert">{error}</p>}
      <footer><button className="button button--primary" type="submit" disabled={busy}>{creating ? "Создаём…" : "Создать коллекцию"}</button></footer>
    </form>
  );
}
