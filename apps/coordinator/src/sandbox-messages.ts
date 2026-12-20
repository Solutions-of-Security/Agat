// Only fixed local diagnostics are eligible for storage and display.
export const sandboxText = {
  disabled: "Изолированное выполнение tools выключено",
  enforcement: "Container sandbox заблокирован: CNI enforcement NetworkPolicy не подтверждён оператором",
  stdioUnavailable: "MCP STDIO требует доступный OCI executor и проверенный NetworkPolicy",
  noReply: "Нет результата MCP STDIO",
  unconfigured: "Sandbox executor не настроен",
  identity: "Kubernetes не подтвердил идентификатор объекта sandbox",
  incompleteList: "Не получен полный список Pod sandbox",
  replaced: "Sandbox Job был заменён",
  failed: "Sandbox Job завершился с ошибкой",
  ambiguous: "Невозможно подтвердить единственный результат Sandbox Job",
  source: "Не подтверждён единственный успешный Pod задания sandbox",
  deadline: "Sandbox Job не завершился в установленный срок",
  apiTimeout: "Истёк срок запроса sandbox к Kubernetes API",
  changed: "Источник результата sandbox изменился при чтении",
  missing: "Не получен полный результат sandbox",
  outputLimit: "Sandbox output превышает лимит байтов",
  invalidJson: "Sandbox tool должен вывести ровно одно корректное значение JSON в UTF-8",
  namespace: "AGAT_SANDBOX_NAMESPACE не является Kubernetes namespace",
  image: "AGAT_SANDBOX_WASI_IMAGE не настроен",
  runtime: "AGAT_SANDBOX_RUNTIME_CLASS некорректен",
  account: "Coordinator не запущен с Kubernetes service account для sandbox",
  argumentsLimit: "Аргументы sandbox превышают 128 КиБ. Задание не отправлено.",
  credentialLimit: "Реквизиты sandbox превышают 128 КиБ. Задание не отправлено.",
} as const;

export const bridgeCatalogText = {
  definition: "Проверьте описание, входную и выходную схемы, аннотации. Задайте определение изолированного инструмента заново.",
  changed: "MCP STDIO отключён или профиль изменён",
  protocol: "MCP STDIO не подтвердил версию протокола и схему",
  directCall: "Мост MCP STDIO не подтвердил прямой вызов. Обновите образ и повторите проверку.",
  probe: "Не настроен контроль MCP STDIO",
  credentials: "Credentials не разрешены для MCP STDIO",
} as const;

export const isolatedCallText = {
  revoked: "После отправки задания MCP доступ отозван. Результат выполнения неизвестен.",
  input: "Аргументы MCP STDIO не соответствуют схеме",
  context: "Некорректный контекст MCP STDIO",
  response: "Повреждённый результат MCP STDIO",
  receipt: "Не подтверждены commit и результат тестов",
  preview: "Не подтверждены состав снимка Git или содержимое предварительного просмотра",
  edits: "Проверенный патч не соответствует предложенным правкам",
  secret: "Sandbox invocation не помещается в безопасный лимит Kubernetes Secret",
  before: "Изолированный вызов MCP заблокирован до отправки задания.",
} as const;
