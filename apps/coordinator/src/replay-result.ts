// The executions list can display these public explanations without exposing
// a provider response or an arbitrary error stored on an instance.
export const missingReplayResult = {
  http: "Безопасный повтор остановлен. Не удалось однозначно сопоставить сохранённый ответ с этим HTTP-шагом. Повторный запрос не отправлен. Проверьте результат в целевой системе.",
  subprocess: "Безопасный повтор остановлен. Не удалось однозначно сопоставить результат дочернего процесса с этим шагом. Дочерний процесс не запущен заново. Проверьте исходное выполнение.",
} as const;
