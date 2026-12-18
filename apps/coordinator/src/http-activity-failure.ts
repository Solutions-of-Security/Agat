export const httpTestMissingKey = "Тест HTTP-шага остановлен. Нет сохранённого ключа повтора. До нового запуска проверьте запись в целевой системе.";

// Older workers appended the destination's response or a transport exception
// to the failure. Only keep a known category or an HTTP status code.
export function httpActivityFailureMessage(value: string): string {
  const response = /^(?:WebToolError: )?HTTP-шаг получил ([345][0-9]{2})(?=$|:|\s)/u.exec(value);
  if (response) return "HTTP-шаг получил " + response[1];
  if (value === "HTTP-шаг не дождался ответа" || /^(?:TimeoutError|Timeout)(?:$|[ :])/u.test(value)
      || /^URLError: <urlopen error (?:\[Errno [0-9]+\] )?(?:timed out|timeout)>$/iu.test(value)) {
    return "HTTP-шаг не дождался ответа";
  }
  if (value === "Ошибка соединения HTTP-шага" || /^(?:URLError|Connection\w*Error):/u.test(value)) {
    return "Ошибка соединения HTTP-шага";
  }
  if (value === "Проверьте настройки HTTP-шага" || value.startsWith("WebToolError: ")) {
    return "Проверьте настройки HTTP-шага";
  }
  return "Результат HTTP-шага не подтверждён";
}
