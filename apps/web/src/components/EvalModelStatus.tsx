export function EvalModelScore({score, historical}: {score: number | null; historical: boolean}) {
  const previous = historical && score !== null;
  return <div className={previous ? "eval-detail__score is-historical" : "eval-detail__score"}>
    <strong>{score ?? "N/A"}</strong>
    <small>{previous ? "Прежний балл" : "Балл из 100"}</small>
  </div>;
}

export function EvalModelNotice({candidate, judge, unverified, missingJudge, manual}: {
  candidate?: boolean;
  judge?: boolean;
  unverified?: boolean;
  missingJudge?: boolean;
  manual?: boolean;
}) {
  if (!candidate && !judge && !unverified && !missingJudge) return null;
  const mayReview = (judge || missingJudge) && !candidate && !unverified && manual;
  return <div className="eval-model-notice" role="alert">
    <strong>Инструкцию пока нельзя применить</strong>
    {unverified && <p>Исходный результат не подтверждён. Повторная оценка сохранится в истории.</p>}
    {candidate && <p>Изменилась версия или доступность подключения модели. Сверьте настройки подключения.</p>}
    {judge && <p>После проверки изменилась инструкция или подключение модели-судьи.</p>}
    {missingJudge && <p>Оценку судьи подтвердить не удалось. Причина указана рядом с ответом.</p>}
    {mayReview
      ? <p>Проверяющий может оценить ответы вручную. Можно также провести новый эксперимент с актуальными настройками судьи.</p>
      : <p>{candidate && !judge && !unverified && !missingJudge
          ? "Если доступ к прежней версии восстановлен, обновите страницу. Для другой версии проведите новый эксперимент."
          : "Для допуска нужен новый эксперимент."}</p>}
  </div>;
}
