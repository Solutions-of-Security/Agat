# Process Builder 1.2

Релиз 1.2 расширяет исполняемый граф АГАТ параллельными ветками, внешними событиями, subprocess, версионированием и saga-компенсациями. SQLite остаётся доменным источником истины, Temporal — durable-владельцем ожиданий и расписаний, а agent/HTTP/compensation activity выполняются через существующую lease-очередь workers.

## Гарантии runtime

- опубликованный graph snapshot неизменяем и закрепляется в каждом instance;
- один execution token проходит обычную ветку, `parallel_fork` создаёт отдельный token на каждую исходящую связь;
- парный `parallel_join` продолжает родительский token только после прибытия всех веток;
- порядок объединённого output определяется порядком исходящих fork-edges, а не скоростью workers;
- signal wait, subprocess link, join arrivals и compensation stack сохраняются в SQLite;
- Temporal Workflow не выполняет I/O и не интерпретирует пользовательский graph: он будит идемпотентный coordinator tick и остаётся replay-safe;
- embedded subprocess использует закреплённую версию дочернего процесса, а его события будят корневой Temporal owner и не создают второй источник durable state;
- failure/cancel родителя атомарно закрывает его signal waits и execution tokens, отсоединяет активные subprocess links и каскадно отменяет embedded children; запоздалый signal или child completion не может возобновить terminal instance;
- при рестарте coordinator состояние восстанавливается из сохранённых tokens, waits, links и stages.

## Новые узлы

| Узел | Конфигурация | Семантика |
|---|---|---|
| `parallel_fork` | без config | Запускает 2–16 `default`-веток с разными target |
| `parallel_join` | `forkId` | Ждёт все tokens одного конкретного fork и объединяет output |
| `signal` | `signalName`, `signalCorrelationKey`, `signalTimeoutSeconds` | Переходит в `waiting_external` до прямого API-вызова или signal webhook |
| `subprocess` | `subprocessProcessId`, `subprocessVersion`, `subprocessInputTemplate` | Запускает опубликованный дочерний процесс и ждёт terminal status |

Join output — JSON-массив в стабильном порядке:

```json
[
  { "branch": "fork-left", "output": "left result" },
  { "branch": "fork-right", "output": "right result" }
]
```

`forkId` обязателен. При публикации backend проверяет ровно один парный join, число входов join, достижимость join из каждой ветки, отсутствие обходного пути к end, уникальные targets и общий предел 200 nodes/400 edges. Runtime дополнительно проверяет происхождение token и не объединяет ветку другого fork.

Signal name соответствует `^[A-Za-z][A-Za-z0-9_.-]{0,127}$`. Correlation key строится безопасным шаблоном и ограничен 1000 символами. Timeout `0` означает бессрочное ожидание; положительное значение ограничено одним годом. Payload становится `lastOutput` и ограничен 900 000 символами.

Subprocess version закрепляется при публикации родителя. Самовызов, циклическая цепочка и глубина больше восьми отклоняются. Дочерний instance наследует project, priority, destination, artifact path и knowledge snapshot родителя.

## Шаблоны процессов

Процесс можно отметить `isTemplate: true`. Новый процесс с `templateId` получает независимую копию последней опубликованной версии шаблона; если публикаций ещё нет — текущего draft. Последующие изменения шаблона не меняют созданные процессы.

```http
POST /api/v1/processes
Content-Type: application/json

{
  "name": "Онбординг клиента",
  "description": "Копия утверждённого шаблона",
  "templateId": "template-process-id"
}
```

## Triggers

### Temporal Schedule

Один process поддерживает один управляемый Temporal Schedule трёх видов. Для всех видов действуют `overlap: SKIP`, catch-up window пять минут и pause-on-failure.

Interval:

```http
PUT /api/v1/processes/:id/schedule
Content-Type: application/json

{
  "input": "Собери отчёт",
  "kind": "interval",
  "everySeconds": 3600,
  "timezone": "UTC",
  "priority": 50,
  "paused": false,
  "knowledgeCollectionIds": []
}
```

Cron:

```json
{
  "input": "Собери утренний отчёт",
  "kind": "cron",
  "cronExpression": "0 8 * * MON-FRI",
  "timezone": "Europe/Moscow",
  "priority": 60,
  "paused": false,
  "knowledgeCollectionIds": []
}
```

Calendar:

```json
{
  "input": "Закрой операционный день",
  "kind": "calendar",
  "calendar": {
    "minute": 30,
    "hour": [9, 18],
    "dayOfWeek": ["MONDAY", "FRIDAY"]
  },
  "timezone": "Europe/Moscow",
  "priority": 50,
  "paused": false,
  "knowledgeCollectionIds": []
}
```

Timezone проверяется как IANA name. Calendar принимает bounded поля Temporal `second`, `minute`, `hour`, `dayOfMonth`, `month`, `year`, `dayOfWeek`, диапазоны и шаги. Перед чтением, изменением, ручным запуском или удалением coordinator сверяет `processId/projectId` в Schedule action и не захватывает коллизионный schedule другого владельца. Расписания доступны только при `processRuntime.mode=temporal`; database runtime отвечает `503`.

### Webhooks

Designer/admin создаёт `start` или `signal` webhook. Bearer token возвращается только при создании и rotation; в SQLite хранится SHA-256. Webhook project-scoped, но публичный invocation аутентифицируется самим token до раскрытия process metadata.

```http
POST /api/v1/process-webhooks/:webhookId
Authorization: Bearer <one-time-token>
Content-Type: application/json
Idempotency-Key: source-event-42

{ "input": "Новый заказ 42", "priority": 70 }
```

`start` обязательно требует `Idempotency-Key` до 200 символов; итоговый process input ограничен 100 000 символами независимо от того, передана строка или JSON. Повтор с той же парой webhook/key возвращает тот же instance и не создаёт второй запуск. Receipt сохраняется при rotation token. Если запуск Temporal временно не принят, повтор идемпотентно запускает тот же instance.

Signal webhook:

```json
{
  "instanceId": "optional-instance-id",
  "correlationKey": "order-42",
  "payload": { "approved": true }
}
```

Signal можно доставить и через OIDC API:

```http
POST /api/v1/processes/:processId/signals/order.confirmed
Content-Type: application/json

{
  "instanceId": "optional-instance-id",
  "correlationKey": "order-42",
  "payload": { "approved": true }
}
```

Без `instanceId` выбирается самое раннее подходящее ожидание. Response сообщает `delivered` и `instanceIds`; отсутствие ожидающего signal не считается повторным side effect. Доставка проверяет непрошедший timeout, активный instance и всё ещё ожидающий stage. При failure/cancel wait помечается `cancelled`, поэтому поздний callback возвращает `delivered: false` и не меняет terminal state.

## Идемпотентные HTTP side effects и compensation

Для каждого non-GET HTTP-шага coordinator добавляет настраиваемый header, по умолчанию `Idempotency-Key`:

```text
agat-<sha256(instanceId:nodeId:visit)>
```

Проверка отдельного HTTP-узла в редакторе тоже выполняет настоящий
запрос. Для неё вместо `instanceId` используется идентификатор тестового
запуска, а номер посещения равен 1. Повторное нажатие создаёт отдельный
запуск с новым ключом. Используйте тестовую систему. Для GET координатор
не добавляет заголовок.

При тайм-ауте или истечении аренды повтор того же этапа использует
сохранённый ключ. Имена HTTP-заголовков сравниваются без учёта регистра.
При выдаче задания координатор оставляет один заголовок с ключом из этапа,
даже если в старом задании есть другой вариант написания или после
ротации у выбранных реквизитов появилось совпадающее имя. Это правило
действует и для обратной операции. Выберите для ключа отдельное имя.
При совпадении значение из реквизитов в этот заголовок не попадёт.

Перед обновлением остановите выдачу новых запросов и дождитесь завершения
текущих. Сверьте с получателем запросы без ответа и запросы с совпадающими
именами заголовков. В старых версиях получатель мог увидеть другое значение.
При совместной работе старых и новых версий единый ключ не гарантирован.
Старый тест узла без сохранённого ключа или имени заголовка остановится
при выдаче, если метод отличается от GET. Сверьте предыдущие попытки
до создания нового теста.

См. [действия при сбое](./processes.md#если-http-шаг-не-завершился).
Воркер не читает тело ответа HTTP с ошибкой от обработчика HTTPError.
При записи нового отказа через failLease координатор сохраняет только
допустимую категорию или код HTTP, даже если старый воркер прислал
подробности ответа. Обновление не переписывает историю и локальные
журналы старых воркеров. Успешные ответы по-прежнему входят в данные
процесса. При истечении срока нескольких заданий в одной группе
координатор пропускает уже прерванные ветки. Если в PostgreSQL несколько
реплик одновременно обрабатывают истечение аренд, над этапами процессов
одного проекта в этот момент работает одна транзакция. Проверка других
просроченных этапов процессов этого проекта может отложиться до следующего
опроса. Пока остаются такие этапы, уже ожидающие в очереди шаги других
процессов этого проекта тоже ждут. См. [порядок работы реплик](./postgresql-state-store-design.md).
Гарантия требует обновления всех координаторов. Она не отменяет запросы,
которые получатель уже мог обработать.

Список выданных заданий доступен с правом чтения запуска в текущем
проекте через `GET /api/v1/runs/:id/http-actions`. Ответ содержит
`actions` по убыванию позиции этапа. Передайте `nextBefore` в параметре
`before` для продолжения. При `null` следующей страницы нет.
Максимум 20 действий на странице. Каждое содержит `stageId`, `kind`
(`http` или `compensation`), `method`, `key`, `attempts`, `startedAt`
и `outcome`. Поле `receipt` содержит квитанцию сверки либо `null`.
Статус `executing` означает активную аренду этапа,
`retry_pending` означает ожидание повторной выдачи после ошибки. В обоих
случаях исход операции у получателя неизвестен. После истечения срока
аренды до обработки координатором показывается `unknown`. Для завершённых шагов
`response_received` означает сохранение ответа, `unknown` указывает,
что ответ не сохранён. Для старых
записей метод, ключ и время могут быть `null`. Обычные GET исключены,
обратная операция учитывается при любом методе. Данные запроса, ответа
и реквизиты в результат не включены. Повторяющийся или некорректный
`before` возвращает 400. Чужой запуск, защищённые данные и недоступный
этап продолжения дают 404 в рамках авторизованного проекта.

### Запись сверки HTTP

После окончания запуска оператор или администратор может выполнить
`POST /api/v1/http-actions/:stageId/reconcile`. В локальном режиме
решение требует личной учётной записи с правом `approve`. Идентификаторы
берутся из запуска и истории HTTP. Принимаются только три поля.

```json
{
  "runId": "8227c482-7c22-4b35-b547-0f53697ac846",
  "outcome": "applied",
  "evidence": "target_log"
}
```

Значение `applied` означает подтверждённое выполнение операции,
`not_applied` означает подтверждённое отсутствие выполнения. Источник
`target_log` соответствует журналу получателя, `system_owner` — ответу
владельца. Для неизвестного исхода решение не отправляют.

Для подтверждения записи и последующего чтения карточка принимает только
полный ответ 200 без перенаправления. При обновлении нескольких реплик
обновите координаторы перед клиентом. Ответ прежней версии без поля
`receipt` не позволяет надёжно определить наличие сверки.

В ответе 200 возвращаются `runId`, `stageId` и `receipt` с полями
`outcome`, `evidence`, `actor`, `recordedAt`. Повтор того же запроса
от того же субъекта возвращает первую квитанцию. Другая сверка или
незавершённый запуск дают 409. Неизвестный или невыданный этап,
обычный GET и несоответствие идентификаторов дают 404. Лишние и
повторяющиеся поля отклоняются с кодом 400. Квитанция хранится в
событии `http.action.reconciled`. Она не изменяет ответ приложения,
не подменяет результат этапа и не вызывает новых операций.

### Проверка у получателя

Если запрос мог дойти до получателя, проверьте его журнал по ключу.
Новое посещение узла в цикле получает другой номер, а повтор в режиме
`live` создаёт новый экземпляр процесса. В обоих случаях ключ будет
другим. Повтор в режиме `safe` не отправляет HTTP-запрос заново.

HTTP node может иметь compensation request с отдельными URL, method, headers, body, timeout и credential. Compensation ставится на saga stack только после подтверждённого успешного source call; её шаблон получает фактический source output. При failure/reject/cancel зарегистрированные действия выполняются в обратном порядке. Ключ compensation стабилен и равен `<source-key>-compensate`. Ошибка одной compensation фиксируется, после чего runtime пытается выполнить оставшиеся; исходный terminal status остаётся `failed` или `cancelled`.

Это не делает произвольный upstream транзакционным: принимающая система должна дедуплицировать ключ и реализовывать корректную обратную операцию.

## Version diff и replay instance

```text
GET  /api/v1/processes/:id/versions/:version
GET  /api/v1/processes/:id/diff?from=1&to=draft
POST /api/v1/process-instances/:instanceId/replay
```

Diff сравнивает process metadata, nodes/config и edges и возвращает структурные entries `node_added`, `node_removed`, `node_changed`, `edge_added`, `edge_removed`, `metadata_changed`.

Replay разрешён только для terminal instance и всегда использует точную исходную published version, input, result destination, artifact path и knowledge collection IDs:

```json
{ "mode": "safe", "priority": 50 }
```

- `safe` повторно использует записанные результаты HTTP/subprocess по node visit и не выполняет эти side effects;
- `live` выполняет их заново с новыми idempotency keys;
- agent, transform, condition, loop и artifact проходят обычный runtime path;
- replay хранит `replayOfInstanceId` и `replayMode` в instance/trace.

При `safe` координатор сопоставляет путь от корня через все развилки,
тип шага, узел и номер посещения в этой ветке. Порядок учитывает
и незавершённые посещения. При изменении порядка сигналов другая ветка
не получает чужой ответ. Если у одного родителя повторяется та же ветка
развилки и её нельзя однозначно сопоставить, повтор останавливается.
Этапы прерванных соседних веток получают статус `cancelled`. Ответ
компенсации исключён из поиска. Если на нужном посещении нет сохранённого ответа завершённого
шага, повтор останавливается со статусом `failed`. HTTP-запрос и новый
дочерний процесс не создаются. Если предыдущий этап уже выполнен, его
результат остаётся в истории, а ошибка относится к недоступному шагу.

В `process.instance.replayed` сохраняются режим, `sourceInstanceId`,
`sourceRunId`, `replayInstanceId` и `replayRunId`. Для найденного ответа
событие `process.replay.side_effect_reused` указывает на `sourceStageId`
и `visit` с нумерацией от 1. При остановке `stage.failed` содержит
`replayMissingResult` со значением `http` или `subprocess`, номер
посещения и `sourceStageId` либо `null`, если такого посещения не было.

## BPMN 2.0 import/export

```text
POST /api/v1/processes/import/bpmn?name=...&description=...&template=true
GET  /api/v1/processes/:id/export/bpmn?version=draft
```

Import принимает `application/xml`, `text/xml` или `application/bpmn+xml`, максимум 1 MiB, ровно один BPMN `process` и создаёт новый draft. DTD и entity declarations запрещены. Поддерживается интеграционное подмножество:

| BPMN element | Узел АГАТ |
|---|---|
| `startEvent`, `endEvent` | `start`, `end` |
| `serviceTask`, `task` | безопасный draft `http` |
| `scriptTask` | `transform` |
| `userTask` | `approval` |
| `exclusiveGateway` | `condition` |
| diverging/converging `parallelGateway` | `parallel_fork` / `parallel_join` |
| timer/signal `intermediateCatchEvent` | `wait` / `signal` |
| `callActivity` | `subprocess` |

Exporter пишет стандартные namespaces, NCName-safe BPMN IDs, sequence flows, gateway direction, BPMN DI coordinates и `agat:id/type/config/branch` extensions для lossless round-trip исходных внутренних IDs. При импорте чужого BPMN gateway direction и fork/join pairing выводятся из топологии, когда соответствие однозначно. Неподдерживаемые элементы не исполняются; итоговый draft обязан пройти обычную backend-валидацию перед публикацией. АГАТ не заявляет поддержку полной BPMN execution semantics.

## Состояние и аудит

В 1.2 добавлены состояния `waiting_external` и `compensating`. Instance DTO содержит `activeNodes`, `pendingSignals`, `compensations`, replay metadata и embedded subprocess data. События `process.parallel.*`, `process.signal.*`, `process.subprocess.*`, `process.webhook.*`, `process.compensation.*` и `process.instance.replayed` входят в существующий project-scoped audit trace.

SQLite schema version — `15`. Новые durable tables: `process_tokens`, `process_join_arrivals`, `process_signal_waits`, `process_subprocess_links`, `process_compensations`, `process_webhooks`, `process_webhook_receipts`; legacy active instances получают root token при миграции.

## Операторская проверка

Перед production rollout:

1. Опубликуйте subprocess до родителя и проверьте pinned version в inspector.
2. Убедитесь, что fork имеет один парный join и все ветки доходят до него.
3. Проверьте timezone и `nextActionTimes` Schedule.
4. Сохраните webhook token в secret manager и проверьте retry с одним `Idempotency-Key`.
5. Подтвердите дедупликацию source/compensation keys на тестовом upstream.
6. Выполните safe replay terminal instance и убедитесь, что HTTP endpoint не был вызван повторно.
7. Экспортируйте опубликованную версию в BPMN, импортируйте как новый draft и опубликуйте только после review diff.

Базовая модель редактора: [Визуальные процессы и циклы](./processes.md). HTTP-контракты: [API](./api.md#процессы). Durable boundary и восстановление: [Production Temporal runtime](./production-durable-runtime.md) и [Операции](./operations.md#восстановление-durable-process).
