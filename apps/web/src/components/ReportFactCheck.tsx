import { useId } from "react";
import type { ReportFactCheck } from "../../../coordinator/src/report-fact-check";
import "./ReportFactCheck.css";

const labels: Record<ReportFactCheck, string> = {
  no_error_found: "Ошибок не обнаружено",
  error_found: "Есть фактическая ошибка",
  inconclusive: "Проверить не удалось",
};
export type FactChoice = ReportFactCheck | "";

export function FactCheckPicker({value, disabled, onSelect}: {
  value: FactChoice;
  disabled: boolean;
  onSelect: (value: FactChoice) => void;
}) {
  const name = useId();
  const options: FactChoice[] = ["", "no_error_found", "error_found", "inconclusive"];
  return <fieldset className="report-check" disabled={disabled} aria-describedby={name+"-note"}>
    <legend>Проверка фактов (необязательно)</legend>
    <small id={name+"-note"}>Укажите результат своей сверки с источниками. Оценка относится только к этому решению.</small>
    {options.map(option => <label key={option}>
      <input type="radio" name={name} value={option} checked={value === option} onChange={() => onSelect(option)} />
      {option ? labels[option] : "Без оценки"}
    </label>)}
  </fieldset>;
}

export function FactCheckResult({value}: {value?: ReportFactCheck}) {
  if (!value) return null;
  return <p className="report-check-result">Проверка фактов — <strong>{labels[value]}</strong></p>;
}
