import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { useModalFocus } from "../hooks/useModalFocus";
import { matchesSearch, searchTerms } from "../searchText";
import type { ProcessNodeType } from "../types";
import { Icon, type IconName } from "./Icon";

export interface ProcessNodeTool {
  type: ProcessNodeType;
  label: string;
  description: string;
  category: "trigger" | "agent" | "data" | "flow" | "output";
  icon: IconName;
  keywords: string[];
}

export const processNodeTools: ProcessNodeTool[] = [
  {
    type: "start",
    label: "Старт",
    description: "Получить данные от ручного запуска или триггера",
    category: "trigger",
    icon: "play",
    keywords: ["начало", "manual", "trigger"],
  },
  {
    type: "signal",
    label: "Ожидание события",
    description: "Остановить поток до адресного внешнего события",
    category: "trigger",
    icon: "network",
    keywords: ["signal", "event", "callback", "корреляция"],
  },
  {
    type: "agent",
    label: "Агент",
    description: "Выполнить задачу выбранным агентом",
    category: "agent",
    icon: "agents",
    keywords: ["модель", "llm", "worker", "исполнитель", "ии"],
  },
  {
    type: "http",
    label: "HTTP-запрос",
    description: "Получить или отправить данные во внешнюю систему",
    category: "data",
    icon: "terminal",
    keywords: ["api", "rest", "webhook", "request", "вебхук", "отправить"],
  },
  {
    type: "transform",
    label: "Преобразование",
    description: "Собрать новый текст из входа и JSON",
    category: "data",
    icon: "layers",
    keywords: ["template", "set", "map", "json", "собрать", "склеить", "привести"],
  },
  {
    type: "data_sanitization",
    label: "Санитизация данных",
    description: "Обезличить вход процесса или результат шага",
    category: "data",
    icon: "shield",
    keywords: ["санитизация", "обезличить", "деперсонализация", "декоммерциализация", "sanitize", "privacy"],
  },
  {
    type: "wait",
    label: "Ожидание",
    description: "Продолжить процесс через заданное время",
    category: "flow",
    icon: "clock",
    keywords: ["delay", "sleep", "timer", "пауза", "таймер", "задержка"],
  },
  {
    type: "approval",
    label: "Подтверждение",
    description: "Получить решение или дополнительные данные через форму",
    category: "flow",
    icon: "shield",
    keywords: ["human", "approve", "gate", "форма", "ввод", "согласование", "дополнить"],
  },
  {
    type: "condition",
    label: "Условие",
    description: "Разделить поток на ветки «да» и «нет»",
    category: "flow",
    icon: "diamond",
    keywords: ["if", "ветка", "branch", "если", "вариант", "развилка"],
  },
  {
    type: "loop",
    label: "Цикл",
    description: "Повторять фрагмент с безопасным лимитом",
    category: "flow",
    icon: "repeat",
    keywords: ["повтор", "loop", "итерация"],
  },
  {
    type: "parallel_fork",
    label: "Параллельные ветки",
    description: "Запустить несколько веток одновременно",
    category: "flow",
    icon: "network",
    keywords: ["fork", "parallel", "gateway", "разделить"],
  },
  {
    type: "parallel_join",
    label: "Объединение веток",
    description: "Дождаться завершения всех параллельных веток",
    category: "flow",
    icon: "diamond",
    keywords: ["join", "parallel", "gateway", "объединить"],
  },
  {
    type: "subprocess",
    label: "Вложенный процесс",
    description: "Вызвать опубликованную версию другого процесса",
    category: "flow",
    icon: "workflow",
    keywords: ["subprocess", "call activity", "шаблон", "вложенный"],
  },
  {
    type: "artifact",
    label: "Артефакт",
    description: "Сохранить результат процесса в файл",
    category: "output",
    icon: "box",
    keywords: ["file", "save", "result", "output", "файл", "скачать", "выгрузка"],
  },
  {
    type: "end",
    label: "Завершение",
    description: "Закончить выбранную ветку процесса",
    category: "flow",
    icon: "close",
    keywords: ["конец", "stop", "finish"],
  },
];

const categoryLabels: Record<ProcessNodeTool["category"], string> = {
  trigger: "Триггеры",
  agent: "Агенты",
  data: "Данные и интеграции",
  flow: "Управление потоком",
  output: "Результаты",
};

export interface InsertionPointProps {
  choices: { id: string; label: string }[];
  value: string | null;
  onChange: (value: string | null) => void;
}

export function InsertionPointField({ choices, value, onChange }: InsertionPointProps) {
  if (!choices.length) return null;
  return (
    <label className="process-insertion">
      Место вставки
      <select value={value ?? ""} onChange={(event) => onChange(event.target.value || null)}>
        {choices.map(({ id, label }) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
        <option value="">Отдельный шаг без связей</option>
      </select>
    </label>
  );
}

interface ProcessNodePickerProps {
  open: boolean;
  position: { x: number; y: number } | null;
  excludedTypes?: ProcessNodeType[];
  insertAfter?: string;
  insertion?: InsertionPointProps;
  onSelect: (type: ProcessNodeType) => void;
  onClose: () => void;
}

export function ProcessNodePicker({
  open,
  position,
  excludedTypes = [],
  insertAfter,
  insertion,
  onSelect,
  onClose,
}: ProcessNodePickerProps) {
  const [query, setQuery] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const visible = open && Boolean(position);

  useModalFocus(visible, dialogRef, onClose);
  useLayoutEffect(() => {
    if (visible) setQuery("");
  }, [visible]);

  const excluded = useMemo(() => new Set(excludedTypes), [excludedTypes]);
  const terms = searchTerms(query);
  const filtered = processNodeTools.filter(
    (tool) =>
      !excluded.has(tool.type) && matchesSearch([tool.label, tool.description, ...tool.keywords].join(" "), terms),
  );

  if (!open || !position) return null;

  const style = {
    left: Math.min(Math.max(12, position.x), Math.max(12, window.innerWidth - 348)),
    top: Math.min(Math.max(12, position.y), Math.max(12, window.innerHeight - 532)),
  };

  return (
    <dialog
      ref={dialogRef}
      className="process-node-picker"
      style={style}
      aria-label="Добавление шага"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          onClose();
      }}
    >
      <header>
        {insertion ? (
          <InsertionPointField {...insertion} />
        ) : (
          insertAfter && <p className="process-node-picker__after">После шага «{insertAfter}»</p>
        )}
        <div className="process-node-picker__search">
          <Icon name="search" size={16} />
          <input
            data-autofocus
            value={query}
            placeholder="Найти шаг…"
            aria-label="Поиск шага"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && terms.length && filtered[0])
                onSelect(filtered[0].type);
            }}
          />
          <button className="icon-button" type="button" aria-label="Закрыть каталог шагов" onClick={onClose}>
            <Icon name="close" size={17} />
          </button>
        </div>
      </header>
      <div className="process-node-picker__body">
        {filtered.length === 0 ? (
          <div className="process-node-picker__empty">Шаги не найдены</div>
        ) : (
          (["trigger", "agent", "data", "flow", "output"] as const).map((category) => {
            const tools = filtered.filter((tool) => tool.category === category);
            if (tools.length === 0) return null;
            return (
              <div className="process-node-picker__group" key={category}>
                <h3>{categoryLabels[category]}</h3>
                {tools.map((tool) => (
                  <button type="button" key={tool.type} onClick={() => onSelect(tool.type)}>
                    <span className={`process-node-picker__icon process-node-picker__icon--${tool.type}`}>
                      <Icon name={tool.icon} size={18} />
                    </span>
                    <span>
                      <strong>{tool.label}</strong>
                      <small>{tool.description}</small>
                    </span>
                    <Icon name="chevron" size={14} />
                  </button>
                ))}
              </div>
            );
          })
        )}
      </div>
    </dialog>
  );
}
