import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import type { DirectoryEntry } from "../lib/connectionDirectory";
import { checkedStatus, type LocalStatus, type StatusCode } from "../lib/connectionStatus";

const messages: Record<StatusCode,string> = {
  configured:"В проверенных настройках препятствий нет.",
  disabled:"Подключение отключено. Проверьте его настройки.",
  archived:"Модель в архиве. Перед использованием восстановите подключение.",
  "channel-disabled":"Канал отключён на координаторе.",
  "direct-denied":"В проекте запрещены прямые обращения к агентам A2A.",
  "project-denied":"В проекте запрещена передача внешним моделям. Проверьте настройку «Внешние модели».",
  "invalid-settings":"Проверьте параметры подключения и сохраните их заново.",
  "binding-unavailable":"Проверьте регистрацию агента, навык и версию его карточки.",
  "input-unavailable":"Подходящего формата сообщения нет. Сверьте форматы агента и разрешение на передачу файлов.",
  "oidc-required":"Для обмена токена войдите через OIDC.",
  "endpoint-blocked":"Адрес запрещён настройками координатора. Сверьте адрес и список разрешённых получателей.",
  "key-missing":"Для модели нужно сохранить ключ поставщика.",
  "policy-unknown":"Не удалось подтвердить правила доступа к MCP. Проверьте ограничения проекта и общий запрет.",
  "mcp-http-denied":"Проект запретил обращения к серверам MCP по HTTP. Разрешение можно проверить в разделе инструментов.",
  "emergency-deny":"Вызовы инструментов остановлены общим запретом MCP.",
  "sandbox-unavailable":"Проверьте изоляцию инструментов и сетевую политику.",
  "catalog-pending":"Каталог ещё не синхронизирован. Обновите его в разделе инструментов.",
  "catalog-failed":"Синхронизация завершилась ошибкой. Проверьте сервер и обновите каталог.",
  "catalog-invalid":"Не удалось подтвердить описания и схемы инструментов. Сверьте каталог.",
  "catalog-expired":"Срок действия каталога истёк. Обновите его в разделе инструментов.",
  "catalog-empty":"Каталог пуст. Проверьте доступ к инструментам.",
};
const date = new Intl.DateTimeFormat("ru-RU",{dateStyle:"short",timeStyle:"medium"});
function stamp(iso:string) {
  return <time dateTime={iso} title={iso}>{date.format(new Date(iso))}</time>;
}

type Result = LocalStatus | "changed" | "pending" | "error";

export function ConnectionStatus({entry,unavailable}: {
  entry: DirectoryEntry; unavailable: (status:number)=>void;
}) {
  const [result,setResult] = useState<Result>();
  const pending = useRef<AbortController | null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);

  async function check() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setResult("pending");
    try {
      const data = await api.connectionStatus(entry.kind,entry.id,controller.signal);
      if (!controller.signal.aborted) setResult(checkedStatus(data,entry));
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && [401,403,404].includes(reason.status)) unavailable(reason.status);
      else setResult("error");
    } finally {
      pending.current = null;
    }
  }

  return <section className="connection-check" aria-labelledby="connection-check-label">
    <header>
      <h4 id="connection-check-label">Проверка настроек</h4>
      <button type="button" className="button button--secondary" onClick={check}
        aria-disabled={result==="pending"}>{result && result!=="pending" ? "Проверить ещё раз" : "Проверить"}</button>
    </header>
    <p>Только на координаторе. Доступность сервиса и действие ключей не проверяются.</p>
    <div role="status" aria-atomic="true" data-state={result==="pending" ? "pending" :
      typeof result==="object" && result.code==="configured" ? "configured" : "attention"}>
      {result==="pending" ? "Проверяем настройки…"
        : result==="error" ? "Не удалось проверить настройки. Повторите попытку."
        : result==="changed" ? "Данные подключения изменились. Нажмите «Обновить список» и откройте подключение заново."
        : result && <>
          <strong>{messages[result.code]}</strong>
          <div>Проверено {stamp(result.checkedAt)}</div>
          {result.lastSyncAt && <div>Синхронизация {stamp(result.lastSyncAt)}</div>}
          {result.catalogExpiresAt && <div>Срок действия каталога до {stamp(result.catalogExpiresAt)}</div>}
        </>}
    </div>
  </section>;
}
