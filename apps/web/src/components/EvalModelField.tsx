import {useId} from "react";
import type {evalModelChoice} from "../lib/evalModels";

interface Props {
  judge?: boolean;
  value: string | null;
  choice: ReturnType<typeof evalModelChoice>;
  onChange: (model: string) => void;
  disabled?: boolean;
}

export function EvalModelField({judge, value, choice, onChange, disabled}: Props) {
  const hint = useId();
  const {bound, selected, choices, error, unavailable} = choice;
  const label = judge ? "Модель-судья" : "Модель";
  const showSelector = bound || choices.length > 0;
  return <div className="eval-model-field">
    {showSelector && <label className="field">
      <span>{judge ? "Источник оценки" : "Источник ответа"}</span>
      <select disabled={disabled} value={bound ? selected?.pin ?? "missing" : ""}
        aria-invalid={!!error} aria-describedby={bound || unavailable ? hint : undefined}
        onChange={event => onChange(event.target.value)}>
        <option value="">Модель воркера</option>
        {bound && !selected && <option value="missing" disabled>Выберите другое подключение</option>}
        {choices.map(c => <option key={c.pin} value={c.pin} disabled={!!unavailable}>
          {c.name} · {c.model} · версия {c.revision}
        </option>)}
      </select>
    </label>}
    {!bound && <label className="field">
      <span>{label}</span>
      <input value={value ?? ""} aria-label={label} list="eval-model-options" maxLength={200}
        placeholder={judge ? "Название модели" : "Автоматически"} disabled={disabled}
        onChange={event => onChange(event.target.value)} />
    </label>}
    {error ? <p id={hint} role="alert">{error}</p>
      : selected ? <small id={hint}>Локально · {selected.model} · версия {selected.revision}</small>
      : showSelector && unavailable ? <small id={hint}>{unavailable}</small> : null}
  </div>;
}
