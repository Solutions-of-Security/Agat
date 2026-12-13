import type { ProcessSanitizationConfig } from "../types";

export function ProcessSanitizationEditor({ value, onChange }: {
  value?: ProcessSanitizationConfig; onChange: (config: ProcessSanitizationConfig) => void;
}) {
  const config: ProcessSanitizationConfig = { source: "input", format: "text", personal: true, commercial: true,
    personalDictionary: "", commercialDictionary: "", ...value };
  const update = (patch: Partial<ProcessSanitizationConfig>) => onChange({ ...config, ...patch });
  return <>
    <label className="field"><span>Источник санитизации</span>
      <select value={config.source} onChange={event => update({ source: event.target.value as ProcessSanitizationConfig["source"] })}>
        <option value="input">Вход процесса</option><option value="last_output">Результат предыдущего шага</option>
      </select>
    </label>
    <label className="field"><span>Формат данных</span>
      <select value={config.format} onChange={event => update({ format: event.target.value as ProcessSanitizationConfig["format"] })}>
        <option value="text">Текст / Markdown</option><option value="json">JSON</option><option value="csv">CSV</option><option value="tsv">TSV</option>
      </select>
    </label>
    <label className="approval-toggle process-approval-toggle"><input type="checkbox" checked={config.personal} onChange={event => update({ personal: event.target.checked })} /><span>Деперсонализация</span></label>
    <label className="approval-toggle process-approval-toggle"><input type="checkbox" checked={config.commercial} onChange={event => update({ commercial: event.target.checked })} /><span>Декоммерциализация</span></label>
    {!config.personal && !config.commercial ? <p role="alert">Выберите хотя бы один режим обработки.</p> : null}
    <label className="field"><span>Имена людей и варианты написания</span>
      <textarea rows={3} maxLength={20_000} value={config.personalDictionary} placeholder="Иван Петров | И. Петров"
        onChange={event => update({ personalDictionary: event.target.value })} />
    </label>
    <label className="field"><span>Компании, бренды и проекты</span>
      <textarea rows={3} maxLength={20_000} value={config.commercialDictionary} placeholder="ООО «Пример» | Пример"
        onChange={event => update({ commercialDictionary: event.target.value })} />
    </label>
    <p className="muted">Одна сущность на строку, варианты через |. До 100 сущностей. Словарь сохраняется в версии процесса.</p>
    <p className="muted">Шаг передаёт очищенные данные дальше и очищает вход для шаблонов. После него агенты получают текущий результат без истории предыдущих шагов. Исходный ввод и прежние результаты остаются в журнале.</p>
    <p className="muted">До 100 000 символов. При ошибке процесс остановится. Проверьте результат во вкладке «Тест»: автоматические правила могут пропустить косвенные признаки. Санитизация не делает данные публичными.</p>
  </>;
}
