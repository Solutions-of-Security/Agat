import { useEffect, useRef, type FormEvent } from "react";
import type { ModelRegistry, ModelArchiveChange } from "../types";
import { useActionDialog } from "./ActionDialog";
import { useModelEditContext } from "./model-edit-context";

type Model = ModelRegistry["connections"][number];
type Props = {
  model: Model;
  locked: boolean;
  change: (change: ModelArchiveChange, check: () => void) => void;
};

export function ArchiveButton({model,locked,change}: Props) {
  const request = useActionDialog();
  const check = useModelEditContext();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function requestArchive() {
    if (pending.current || locked) return;
    const controller = new AbortController();
    pending.current = controller;
    try {
      const decision = await request({
        signal: controller.signal,
        title: "Переместить подключение в архив?",
        description: model.local ? "АГАТ перестанет отправлять новые запросы. Текущий запрос может завершиться."
          : "АГАТ перестанет отправлять новые запросы. Поставщик может списать плату за запросы, которые уже получил.",
        subject: model.name + " · версия " + model.revision,
        subjectLabel: "Подключение модели",
        impact: model.provider === "a2a" ? "Регистрация агента A2A и его ключ останутся без изменений."
          : model.hasKey ? "АГАТ удалит ключ из подключения. Для отзыва ключа обратитесь к поставщику."
          : "В этом подключении нет сохранённого ключа.",
        recovery: "Назначения, история и расходы сохранятся. " + (model.hasKey
          ? "Для восстановления понадобится ключ. " + (model.enabled ? "Чтобы сохранить ключ, выберите «Отключить»." : "Чтобы сохранить ключ, оставьте модель отключённой.")
          : "Восстановить подключение можно в этом списке."),
        confirmLabel: "Переместить в архив", tone: "danger",
      });
      if (decision.confirmed && !controller.signal.aborted) change({restore:false}, check);
    } finally { pending.current = null; }
  }
  return <button className="button button--secondary" type="button" disabled={locked} onClick={()=>void requestArchive()}>
    В архив
  </button>;
}

export function RestoreModel({model,locked,change,close}: Props & {close: () => void}) {
  const check = useModelEditContext();
  const requiresKey = model.archive?.requiresKey;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked) return;
    const form = event.currentTarget;
    const apiKey = requiresKey ? String(new FormData(form).get("key") ?? "").trim() : undefined;
    form.reset();
    change({restore:true,apiKey},check);
  }
  return <form className="connection-form connection-edit" aria-label={"Восстановление модели " + model.name}
    onSubmit={submit} autoComplete="off">
    <p>Версия {model.revision} в архиве. Модель снова станет доступна назначенным агентам.
      {!model.local && " Для внешних запусков потребуется новое согласие."}
      {model.provider==="a2a" && " Проверьте, что связанный агент A2A включён."}</p>
    {requiresKey && <p>Получатель запросов — <bdi>{model.recipient}</bdi></p>}
    {requiresKey && <label className="field"><span>Ключ для восстановления</span>
      <input name="key" type="password" autoComplete="new-password" minLength={8} maxLength={4096}
        pattern="[!-~]+" required disabled={locked}/></label>}
    <div className="connection-actions">
      <button type="submit" className="button button--primary" disabled={locked}>Восстановить и включить</button>
      <button type="button" className="button button--secondary" disabled={locked} onClick={close}>Отмена</button>
    </div>
  </form>;
}
