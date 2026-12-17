import { useEffect, useRef, useState } from "react";
import { reportSample, reportSetupProgress } from "../reportSetup";
import type { KnowledgeCollection } from "../types";
import { Icon } from "./Icon";

type Props = {
  canDesign: boolean;
  allowExample: boolean;
  canStart: boolean;
  collections: KnowledgeCollection[];
  onlineNodes: number;
  onClose: () => void;
};

function Handoff({note}: {note: string}) {
  const [feedback, setFeedback] = useState<{note: string; message: string} | null>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(note);
      if (text.current?.value === note) setFeedback({note, message: "Текст скопирован."});
    } catch {
      if (text.current?.value !== note) return;
      text.current.focus();
      text.current.select();
      setFeedback({note, message: "Скопируйте выделенный текст вручную."});
    }
  }
  return <details className="report-setup__help">
    <summary>Передать вопрос администратору</summary>
    <p>Скопируйте описание и отправьте его по рабочему каналу. Агат ничего не отправит автоматически.</p>
    <textarea ref={text} aria-label="Описание для администратора" rows={6} readOnly value={note} />
    <button className="button button--secondary" type="button" onClick={() => void copy()}>Скопировать описание</button>
    <span role="status">{feedback?.note === note ? feedback.message : ""}</span>
  </details>;
}

function TableExample() {
  return <details className="report-setup__example">
    <summary>Попробовать на учебной таблице</summary>
    <p><strong>Используйте отдельный учебный проект.</strong> Если нужно, попросите администратора создать его. После установки v4 в этом проекте нельзя сменить модель или набор коллекций этой версии.</p>
    <p>В примере шесть строк без персональных данных. Загрузите файл в учебную коллекцию. Выберите v4 и только эту коллекцию. Если активна v1, после установки нажмите «Переключить на v4».</p>
    <a className="button button--secondary" download="requests.csv" href={"data:text/csv;charset=utf-8," + encodeURIComponent(reportSample)}>
      <Icon name="down" size={16} />Скачать пример CSV
    </a>
    <p>Для проверки спросите, как изменилось число заявок в бухгалтерии с января по февраль.</p>
    <dl>
      <div><dt>Лист</dt><dd>CSV</dd></div>
      <div><dt>Группа</dt><dd>Отдел · Бухгалтерия</dd></div>
      <div><dt>Периоды</dt><dd>Месяц · Январь → Февраль</dd></div>
      <div><dt>Показатель</dt><dd>Заявки · изменение в процентах</dd></div>
    </dl>
    <p>Ожидается рост на 25 % с 8 (C2) до 10 (C5). Строки «Итого» относятся ко всем отделам.</p>
  </details>;
}

export function ReportSetupDialog({allowExample, canDesign, canStart, collections, onlineNodes, onClose}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const {indexed, description, note} = reportSetupProgress(collections, canDesign, canStart, onlineNodes);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} className="run-dialog report-setup" aria-labelledby="report-setup-title" onCancel={onClose}>
    <div className="dialog-head">
      <div><h2 id="report-setup-title">Отчёты по документам</h2>
        <p>Подготовка локального пакета</p></div>
      <button type="button" className="icon-button" aria-label="Закрыть" onClick={onClose}><Icon name="close" /></button>
    </div>
    <div className="report-setup__body">
      <ol aria-label="Подготовка первого отчёта">
        <li aria-current={!indexed ? "step" : undefined}>
          <span aria-hidden="true">{indexed ? <Icon name="check" size={16} /> : 1}</span>
          <div><h3>Документы</h3><p>{canDesign ? description : indexed ? "В проекте есть проиндексированная коллекция." : "Попросите проектировщика проверить документы и их индексацию."}</p></div>
        </li>
        <li aria-current={indexed ? "step" : undefined}>
          <span aria-hidden="true">2</span>
          <div><h3>Пакет в «Процессах»</h3><p>{canDesign
            ? "Выберите версию для своих документов, коллекцию и локальную модель. Проверьте готовность. Если активна учебная v1, переключите версию после установки."
            : "Для установки и выбора активной версии нужен проектировщик или администратор. Передайте ему описание ниже."}</p></div>
        </li>
        <li><span aria-hidden="true">3</span>
          <div><h3>Вопрос и проверка</h3><p>{canStart
            ? "Вернитесь, когда версия для своих документов станет активной. Задайте вопрос и сверьте ссылки и расчёты в черновике."
            : "У вас нет права запуска задач. Когда версия станет активной, попросите оператора запустить отчёт и проверить черновик."}</p></div>
        </li>
      </ol>
      {onlineNodes === 0 ? <p className="report-setup__offline"><Icon name="warning" size={18} />Нет подключённых узлов. Для индексации и запуска нужен воркер с моделями.</p> : null}
      {canDesign && <div className="report-setup__actions">
        <a href="#knowledge" className={"button button--" + (indexed ? "secondary" : "primary")} onClick={onClose}>Открыть знания</a>
        <a href="#processes?packId=internal-report" className={"button button--" + (indexed ? "primary" : "secondary")} onClick={onClose}>Выбрать пакет</a>
      </div>}
      {canDesign && (allowExample ? <TableExample /> : <p>Для учебной таблицы выберите отдельный проект вне пилота.</p>)}
      <Handoff note={note} />
    </div>
  </dialog>;
}
