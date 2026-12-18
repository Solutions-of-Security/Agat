# Production hardening durable runtime

Этот документ фиксирует Temporal hardening релиза 1.0. Локальный `temporal server start-dev` остаётся удобным профилем разработки; production-профиль fail-closed требует TLS, аутентификацию, immutable build ID и Worker Deployment Versioning. Ограничение single-coordinator из 1.0 снято PostgreSQL Fleet/HA backend в 1.7, но HA state store имеет отдельные production gates в [Fleet и HA 1.7](./fleet-ha-1.7.md).

## Что изменилось

- сохранённые histories реальных выполнений проходят replay в CI против текущего workflow bundle;
- coordinator и worker поддерживают Temporal Cloud и защищённый self-hosted endpoint;
- новые worker builds раскатываются через `canary → ramp → current`, а не заменой task queue;
- долгоживущий process workflow по умолчанию закреплён за совместимой версией worker;
- изменение процесса отправляется как подтверждаемая Workflow Update; старые histories получают совместимый Signal fallback;
- интервальные Temporal Schedules запускают parent workflow, который создаёт экземпляр в coordinator и вызывает отдельный child process workflow;
- на момент 1.0 PostgreSQL был только спроектирован и fail-closed; реализованный 1.7 adapter описан отдельно.

Официальная модель Worker Deployment Versioning и ограничения версий описаны в [Temporal Worker Versioning](https://docs.temporal.io/production-deployment/worker-deployments/worker-versioning). Для self-hosted установки нужны как минимум Temporal Server 1.29.1, Temporal CLI 1.4.1 и TypeScript SDK 1.12; АГАТ использует SDK 1.24.0 по файлу зависимостей.

## Профили подключения

| Профиль | `AGAT_TEMPORAL_TARGET` | TLS | Аутентификация | Versioning |
|---|---|---:|---|---:|
| Локальная разработка | `local` | необязателен | внутренний token coordinator↔activity | выключен по умолчанию |
| Temporal Cloud | `cloud` | обязателен | `AGAT_TEMPORAL_API_KEY` | обязателен |
| Production self-hosted | `self-hosted` | обязателен | bearer API key через auth gateway или mTLS cert/key | обязателен |

Одинаковые параметры подключения должны быть заданы coordinator и Temporal worker. TLS-файлы монтируются read-only и передаются путями, а не содержимым в environment.

```bash
export AGAT_TEMPORAL_ENABLED=true
export AGAT_TEMPORAL_TARGET=cloud
export AGAT_TEMPORAL_ADDRESS=REGION.PROVIDER.api.temporal.io:7233
export AGAT_TEMPORAL_NAMESPACE=NAMESPACE.ACCOUNT
export AGAT_TEMPORAL_TASK_QUEUE=agat-processes-v1
export AGAT_TEMPORAL_TLS=true
export AGAT_TEMPORAL_API_KEY='secret-from-runtime-store'
export AGAT_TEMPORAL_INTERNAL_TOKEN='independent-random-secret'

export AGAT_TEMPORAL_VERSIONING_ENABLED=true
export AGAT_TEMPORAL_DEPLOYMENT_NAME=agat-processes
export AGAT_TEMPORAL_BUILD_ID="git-${GIT_COMMIT_SHA}"
export AGAT_TEMPORAL_DEPLOYMENT_RING=canary
export AGAT_TEMPORAL_VERSIONING_BEHAVIOR=PINNED
```

`AGAT_TEMPORAL_API_KEY` не попадает в health snapshot или rollout command line. Не используйте один secret одновременно для Temporal API и внутреннего Activity API.

### Self-hosted mTLS

```bash
export AGAT_TEMPORAL_TARGET=self-hosted
export AGAT_TEMPORAL_ADDRESS=temporal.internal.example:7233
export AGAT_TEMPORAL_TLS=true
export AGAT_TEMPORAL_CA_CERT_PATH=/run/secrets/temporal/ca.pem
export AGAT_TEMPORAL_CLIENT_CERT_PATH=/run/secrets/temporal/client.pem
export AGAT_TEMPORAL_CLIENT_KEY_PATH=/run/secrets/temporal/client-key.pem
export AGAT_TEMPORAL_SERVER_NAME_OVERRIDE=temporal.internal.example
```

Cert и key задаются только парой. Любой production target без TLS, credentials, versioning или явного build ID завершает процесс при старте. `local-dev` запрещён как production build ID.

## Worker deployment rings

Build ID должен быть неизменяемым идентификатором образа: Git SHA или digest, но не `latest`, имя ветки или номер mutable tag. Все экземпляры одного build используют одинаковые `deploymentName`, `buildId`, workflow bundle и activities.

1. До публикации образа выполнить полный gate:

   ```bash
   npm run typecheck
   npm test
   npm run build
   ```

2. Запустить canary worker с новым build ID и `AGAT_TEMPORAL_DEPLOYMENT_RING=canary`.
3. Проверить регистрацию версии:

   ```bash
   AGAT_TEMPORAL_BUILD_ID=git-abc123 npm run temporal:version
   npm run temporal:status
   ```

4. Направить 5% новых совместимых executions на canary:

   ```bash
   AGAT_TEMPORAL_BUILD_ID=git-abc123 \
   AGAT_TEMPORAL_RAMP_PERCENTAGE=5 \
   npm run temporal:ramp
   ```

5. Сравнить error/retry rates, Workflow Task latency, Activity latency и coordinator `5xx`. Увеличивать процент следует отдельными наблюдаемыми шагами.
6. Сделать версию current только после успешного ramp:

   ```bash
   AGAT_TEMPORAL_BUILD_ID=git-abc123 npm run temporal:promote
   ```

7. Старый worker не удаляется, пока его pinned executions не завершились или безопасно не сделали Continue-As-New. Статус deployment проверяется до scale-to-zero.

Rollout-скрипт использует текущие команды `temporal worker deployment` и принимает те же TLS-параметры, что runtime. Скрипт требует установленный Temporal CLI; локальный Kubernetes-профиль намеренно работает без Worker Versioning.

### Rollback

Остановить ramp, снова назначить последнюю исправную версию current и оставить оба worker build доступными. Не переписывать history и не переиспользовать build ID для другого workflow bundle. Если несовместимый код уже обработал Workflow Task, сначала подтвердить replay на этой history, затем выпускать исправленный новый build.

## Replay gate

`npm run test:temporal` компилирует production workflow bundle и проигрывает каждую JSON history из `apps/temporal-worker/test/fixtures`. Fixture должна быть реальной history, экспортированной после исполнения workflow, а не вручную составленным списком событий.

```bash
temporal workflow show \
  --workflow-id agat-process-FIXTURE_ID \
  --namespace agat \
  --output json > history.json
```

Перед добавлением fixture нужно удалить payloads с персональными данными и secrets, обернуть history полями `workflowId`, `description`, `history`, а затем локально выполнить `npm run test:temporal`. Любая nondeterministic несовместимость останавливает CI.

Минимальный fixture-set для релиза содержит:

- обычное успешное завершение `agatProcessWorkflow`;
- ожидание состояния, acknowledged `processChangedV1` Update и последующее завершение;
- scheduled parent с Activity и child workflow command;
- при изменении control flow — history каждой затронутой старой ветки.

## Updates, Signals и Schedules

`processChangedV1` — подтверждаемая Update: coordinator дожидается принятия workflow и получает revision acknowledgement. Для executions, начатых до 1.0, coordinator повторяет уведомление старым `processChanged` Signal. Fallback нужен только для совместимости и не является причиной постоянно сохранять старый handler в новых API-клиентах.

Schedule API:

| Метод | Endpoint | Роли | Результат |
|---|---|---|---|
| `GET` | `/api/v1/processes/:id/schedule` | read roles | состояние и следующие запуски |
| `PUT` | `/api/v1/processes/:id/schedule` | admin, designer | создать или заменить интервальное расписание, cron или календарь |
| `DELETE` | `/api/v1/processes/:id/schedule` | admin, designer | удалить schedule |
| `POST` | `/api/v1/processes/:id/schedule/trigger` | admin, designer, operator | запросить ручной запуск с политикой `SKIP` |

Интервал задаётся от 60 секунд до одного года. Для календаря и cron
укажите часовой пояс. Правило `SKIP` пропускает срабатывание, если
предыдущий запуск ещё продолжается. Окно выполнения пропущенных
запусков составляет пять минут. Настроена пауза при отказе workflow.

### Ближайший запуск в интерфейсе

На вкладке «Триггеры» дата следующего автоматического запуска приведена
к сохранённому часовому поясу. Указаны зона и смещение относительно UTC.
Например, 25 января в 23:15 UTC соответствует 26 января в 02:15 по Минску.
При неизвестной браузеру зоне показывается UTC с пояснением.
На паузе расчётное время из ответа Temporal не считается будущим запуском.

«Обновить статус» перечитывает расписание, сохраняя незавершённые изменения
формы. При недоступности сервиса повторите чтение после восстановления
связи. Редактирование откроется после успешного чтения или подтверждения
отсутствия расписания. Список вебхуков загружается и обновляется отдельно. Если перед запуском вы изменили форму, сохраните нужные параметры
или верните исходные. «Запустить сейчас» обращается к сохранённому
расписанию. Принятый запрос ещё не означает, что работа выполнена.
За результатом перейдите на вкладку «Выполнения».

### Сохранение из двух вкладок

После чтения Агат передаёт в `PUT /api/v1/processes/:id/schedule` поле
`expectedEditVersion`. Значение `null` означает создание отсутствующего
расписания. Для изменения передаётся строка `editVersion` из последнего
ответа. Передавать это значение в workflow или хранить его как признак
успешного запуска не нужно. Версия редактирования учитывает и паузу.
Если поле отсутствует, сохранён прежний режим создания или замены для
старых интеграций. Для защиты от устаревших форм обновите все реплики
координатора и браузер. Если сервер не передаёт версию существующего
расписания, новая форма блокирует запись.

При несовпадении версии запись отклоняется с HTTP 409. «Обновить статус»
показывает актуальное задание и правило рядом с вашей формой. Перенесите
правки либо отмените их. При переносе сохраняются текущие приоритет,
коллекции и поля, которые вы не меняли. Периодичность и правило считаются
одним полем. Если оба оператора изменили одно поле, в форме останется ваше
значение. Проверьте результат и сохраните его отдельным действием.
После чужого удаления прежде чем заново создать расписание, явно выберите
подготовку нового. Перенос и подготовка не отправляют запрос на запись.

При удалении и создании расписания с тем же ID токен Temporal может
повториться. Поэтому все реплики Агата с общей базой на время записи
или удаления занимают один ключ для этого процесса. Другие процессы
не блокируются. В базе остаётся только случайный идентификатор
владельца и отметка времени. Ключ удаляется при завершении операции.
После аварии другая реплика может занять ключ через 30 секунд.
Срок для новой записи ограничен двадцатью секундами с начала захвата.
Задержка ответа БД входит в этот срок. При неопределённом исходе ключ
до истечения срока не снимается. Это ограниченная по времени защита
для реплик Агата с одной базой. Она не гарантирует порядок при произвольно
позднем исполнении принятого сервером запроса или прямой работе в Temporal.
Транзакция базы на время сетевого запроса не удерживается.
Если параметр версии передан строкой, он сверяется до проверки
источников и повторно после получения права записи.

Во время замены и смены паузы координатор передаёт токен последнего
чтения Temporal. После записи он заново сверяет редакцию и состояние.
Ожидание каждого чтения ограничено двумя секундами, записи пятью,
а ожидание PUT в браузере двадцатью. Если ответ потерялся, перед
повторной попыткой прочитайте статус. Сам тайм-аут не доказывает отказ.
Изменять нужно через Агат. Обновление из стороннего клиента без проверки
версии, удаление и команда «Запустить сейчас» в этот контракт PUT не входят.

### Результат и пропуски расписания

В разделе «По расписанию» нажмите «Обновить статус». Проверяйте три
показателя отдельно.

- **Последняя доставка в Temporal** показывает назначенное и фактическое
  время начала и состояние родительского workflow. В историю попадают
  и действия «Запустить сейчас». Источник отдельной доставки неизвестен.
  Ручная проверка не подтверждает автоматическое срабатывание в срок.
  Успех родителя ещё не означает, что
  процесс подготовил результат.
- **Последний подтверждённый результат** ведёт к последнему по времени
  завершения подходящему запуску из недавней истории Temporal. Действуют
  [условия проверки готовности](./scenario-preflight.md#доставка-по-расписанию).
  Например, при изменении задания результат прежней редакции не подходит.
  После сбоя новой попытки здесь может остаться ссылка на более ранний
  успешный запуск. Если в обзоре появилась другая версия процесса, ссылка
  скрывается до обновления статуса. Переход в текущей вкладке с несохранёнными
  правками требует подтверждения. Для более старых запусков используйте «Выполнения».
- **За всё время** показывает число запусков расписания, пропуски из-за
  пересечения с незавершённой работой и пропуски из-за истечения окна
  наверстывания. Счётчики общие для всех редакций этого расписания.
  Они не содержат времени пропуска. Даты на паузе в эти две причины
  не входят. После удаления и повторного создания история начинается заново.

Для времени используется сохранённый часовой пояс, при невозможности
его применить указан UTC. Напрямую API возвращает `delivery` с полями
`started`, `skippedOverlap`, `missedWindow`, `latest` и отдельно
`lastVerified` с `runId`, `completedAt` и `version` либо `null`, если подтверждения
нет. Когда результат проверить не удалось, поле `lastVerified` отсутствует.
Просмотр статуса не запускает процесс. Принятие ручного запроса
не гарантирует начало ещё одного запуска при политике `SKIP`.

### Проверка календаря по времени

[Интеграционный тест](../apps/coordinator/test/temporal-schedule-delivery.integration.test.ts)
сверяет оба сохранённых момента времени в зоне `Europe/Minsk` с отдельной
очередью на временном сервере Temporal. В первой точке расписание
на паузе. После неё нет ни запущенных workflow, ни экземпляров.
При возобновлении через `PUT` ближайший момент должен совпасть
со второй точкой календаря. Тест ждёт её без вызова ручного запуска.

При появлении экземпляра тест снова приостанавливает расписание.
У единственного срабатывания проверяются запланированное время,
идентификаторы родительского workflow и его исполнения, завершение
дочернего процесса и связь проверки готовности с экземпляром и запуском.
При потере ответа после завершения процесса отдельная проверка удерживает
родительский workflow в работе. Повторный ручной запуск увеличивает число
пропусков из-за пересечения без создания второго экземпляра. После
прерывания родителя подтверждённого результата нет. При очистке тест
удаляет расписание. Это проверка простого процесса без модели,
в однопользовательском профиле на SQLite. Для версий с локальными
пользователями автоматический запуск по-прежнему требует отдельной
служебной идентичности.

Проверку можно выполнить из корня проекта при установленном Docker
и зависимостях Node.js.

```sh
AGAT_TEST_TEMPORAL_STATE_STORE=sqlite AGAT_TEST_TEMPORAL_FIXTURE_ONLY=true npm run fleet:test-temporal-rag -- --test-name-pattern='Temporal calendar skips'
```

В выводе должна присутствовать успешная проверка
`Temporal calendar skips a paused time and delivers a resumed run through the actual schedule`.
Успех загрузки остальных тестовых файлов сам по себе этого не подтверждает.

### Входящее событие и перезапуск воркера

[Интеграционный тест](../apps/coordinator/test/temporal-webhook-delivery.integration.test.ts)
проверяет приём события через HTTP и [поиск по ключу](./api.md#поиск-запуска-по-событию).
Запустите из корня проекта с установленным Docker.

```sh
AGAT_TEST_TEMPORAL_STATE_STORE=sqlite AGAT_TEST_TEMPORAL_FIXTURE_ONLY=true npm run fleet:test-temporal-rag -- --test-name-pattern='Temporal webhook keeps'
```

Проверьте, что в выводе есть успешный сценарий
`Temporal webhook keeps one run across a dropped start response, worker loss and signal retries`.
Остальные файлы при этом фильтре могут считаться загруженными без исполнения сценариев.

1. Прокси получает HTTP 201 от Агата и обрывает соединение до передачи
   ответа отправителю. По ключу события находится запуск в ожидании сигнала.
2. После первого успешного обращения воркера к координатору тест завершает
   процесс воркера через `SIGKILL`. Повтор с прежним ключом находит тот же
   экземпляр. Сигнал приходит дважды. Приложение завершает процесс один раз.
   Подтверждения участия Temporal в завершении ещё нет.
3. Другой воркер продолжает работу из той же очереди. Проверяются ID
   исполнения, завершение workflow, подтверждение по обеим квитанциям
   и проверка готовности. Повтор после завершения не создаёт нового запуска.
   История воспроизводится на текущем пакете кода workflow.

Это технический сценарий со встроенным HTTP-клиентом, координатором
в однопользовательском режиме, SQLite, временным Temporal и двумя
последовательно запущенными процессами воркера. Проверка на целевой
установке с реальной системой отправителя остаётся отдельным шагом.

### Процесс по расписанию

```mermaid
flowchart LR
  S["Temporal Schedule"] --> P["agatScheduledProcessWorkflow"]
  P --> A["Activity: создать instance в coordinator"]
  A --> C["Child: agatProcessWorkflow"]
  C --> T["Activity ticks и durable waits"]
```

Parent использует `REQUEST_CANCEL`: его отмена запрашивает отмену child, но состояние бизнес-процесса всё равно сверяется через coordinator. Schedule хранит только ограниченный input и project-scoped collection IDs; секреты в args запрещены.

Подробнее о Temporal Client, Workflow handles и Updates: [Temporal TypeScript Client](https://docs.temporal.io/develop/typescript/client/temporal-client).

## Capacity и shutdown

Worker имеет явные границы:

- `AGAT_TEMPORAL_MAX_WORKFLOW_TASKS` — 20 по умолчанию;
- `AGAT_TEMPORAL_MAX_ACTIVITY_TASKS` — 8;
- `AGAT_TEMPORAL_SHUTDOWN_GRACE_SECONDS` — 30;
- `AGAT_TEMPORAL_WORKER_ID` — стабильная операционная identity; по умолчанию строится из deployment/build/host/pid;
- `AGAT_TEMPORAL_METRICS_ADDRESS` — отдельный metrics listener.

При rollout сначала прекратить подачу новых задач, дождаться graceful shutdown и только затем завершать pod. Нельзя одновременно останавливать все worker builds с pinned executions.

## Границы на момент релиза 1.0 и текущий статус

- SQLite и один coordinator были production-ограничением 1.0; этот backend по-прежнему допускает только одну replica.
- Temporal обеспечивает durable orchestration, но не превращает любой application state store в распределённую БД.
- Встроенный Docker Desktop Temporal и `start-dev` не являются production deployment.
- PostgreSQL driver реализован в 1.7 и допускает несколько coordinator replicas. Production всё ещё требует multi-AZ/PITR, restore/failover/load evidence, DDL-free runtime role и migration procedure: [PostgreSQL state-store](./postgresql-state-store-design.md).

## Приёмка

- [x] production transport отклоняет неполный TLS/auth config;
- [x] worker требует immutable version и deployment versioning;
- [x] canary/ramp/promote/status автоматизированы;
- [x] replay fixtures выполняются в обычном `npm test` и CI;
- [x] Workflow Update подтверждается, Signal fallback сохраняет старые executions;
- [x] interval Schedule создаёт parent и отдельный child workflow;
- [x] SQLite/one-coordinator boundary 1.0 была явно сохранена;
- [x] PostgreSQL activation оставалась заблокирована до реализации и была заменена проверенным 1.7 backend без dual-write.
