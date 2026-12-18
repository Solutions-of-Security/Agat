# PostgreSQL migration Job и DDL-free runtime

## Решение и граница

DDL-free boundary введена schema v21 и сохраняется в текущей schema v45. PostgreSQL schema применяется только отдельной migration Job. Coordinator runtime больше не выполняет `CREATE`, `ALTER`, policy/trigger installation или grants при startup: он подключается DDL-free system role, проверяет immutable catalog manifest, privilege boundary и успешный connection admission marker, затем выполняет только application DML.

Этот этап сам по себе не объявляет локальный PostgreSQL multi-AZ. Следующий этап добавил отдельный [managed PostgreSQL resilience contract](./managed-postgresql-resilience.md), не меняя migration/runtime role boundary.

## Обновление с версии 44

Схема 45 (`agat-memory-history-v45`) сохраняет область, сроки и текст существующей
[памяти](./memory-lifecycle.md). В `memory_entries` добавлены три поля.
У старых записей `entry_version = 1`, `lineage_id IS NULL` и
`writer_ref = 'legacy'`. Началом цепочки служит собственный идентификатор
первой записи. Новый индекс допускает одну действующую запись на цепочку
в проекте. В `memory_entry_history` сохраняются метаданные закрытых версий
без текста или его хеша. Доступ ограничен проектом через RLS.

1. Остановите выдачу работ. Дождитесь завершения активных операций,
   сверьте внешние действия и остановите все реплики. Сохраните холодную
   копию, ключ шифрования и образ координатора со схемой 44.
2. Выполните штатную задачу миграции PostgreSQL и дождитесь `passed`
   для 45. Предусмотрите время на добавление ограничений и построение
   индекса по активным записям. SQLite обновляется при открытии. Перед
   переносом между СУБД [подготовьте копию](./sqlite-postgresql-migration.md#подготовка-sqlite-schema).
3. До начала работы проверьте прежнюю область и срок нескольких записей,
   число записей и отсутствие новых предпочтений. На чистой миграции
   история закрытых версий пуста. В копии без новых записей все авторы
   имеют отметку `legacy`.
4. Для возврата [восстановите базу 44 и соответствующее приложение](./compose-ha-recovery.md).
   До выдачи работ сверьте исправления, отзывы и удаления после снимка.
   Старый снимок может содержать уже отозванный текст. Не открывайте к
   нему доступ без применения этих изменений.

## Обновление с версии 43

Схема 44 (`agat-process-intent-v44`) добавляет журнал [команд управления](./process-intent.md)
`process_intent_commands`. В нём хранятся субъект, ключ команды, хеш запроса,
версии, исход, граница применения и зашифрованное состояние. Доступ через
RLS требует совпадения проекта, экземпляра процесса и его этапа. При удалении
запуска удаляется и журнал. До первой команды у экземпляра нет записей.
Два составных внешних ключа связывают экземпляр и этап с одним запуском
даже у системной роли. На время миграции учтите создание уникальных индексов
по `(id, run_id)` в `process_instances` и `stages` под блокировкой и место
для них. SQLite создаёт журнал в режиме `STRICT`. В обеих СУБД верхняя
граница номера версии равна 2 147 483 647.

1. Завершите приём новых заданий, дождитесь завершения активных действий,
   сверьте внешние эффекты и остановите все реплики. Сохраните холодную
   копию базы, ключ шифрования и сборку приложения. Для PostgreSQL выполните
   штатную задачу миграции. При обновлении до текущей версии дождитесь `passed` для 45. SQLite обновляется
   при открытии. Для переноса между СУБД [подготовьте копию](./sqlite-postgresql-migration.md#подготовка-sqlite-schema).
2. Проверьте историю запусков и прежние контрольные точки. На чистом
   обновлении `SELECT count(*) FROM process_intent_commands` под ролью
   обслуживания возвращает ноль до первого запроса управления.
3. Для возврата [восстановите базу 43 и соответствующее приложение](./compose-ha-recovery.md).
   Изменения после резервирования в эту копию не входят. До возобновления
   выдачи отдельно сверьте остановленные этапы, уточнения и уже отправленные
   запросы. Старый координатор не учитывает паузы из более новой базы.

## Обновление с версии 42

Схема 43 (`agat-stage-checkpoint-v43`) добавляет `stage_checkpoints`.
Ключ совпадает с ID этапа. Удаление этапа удаляет запись. На PostgreSQL
доступ ограничен проектом запуска через RLS. Отдельное хранилище или
служба восстановления не нужны. Содержимое относится к данным проекта.
Не публикуйте дампы этой таблицы в журнале событий или в диагностике.

1. Остановите выдачу новых работ и дождитесь завершения активных операций.
   Сверьте незавершённые внешние вызовы. Остановите реплики, сохраните
   холодную копию БД и соответствующую версию приложения.
2. Выполните штатное задание миграции и дождитесь допуска `passed`
   для версии 45. Для SQLite [подготовьте копию](./sqlite-postgresql-migration.md#подготовка-sqlite-schema)
   с параметром `schemaOnly: true` и проверьте `PRAGMA user_version`.
   Этапы из схемы 42 сохраняют исходную историю и начинают без контрольной точки.
3. Восстановление [проверяется на двух копиях](./compose-ha-recovery.md).
   При возврате к схеме 42 восстановите предыдущую базу и приложение
   до включения записи. Не меняйте номер схемы вручную. Сохраните отдельно
   все изменения после перехода, если работа уже возобновилась.

Версия формата состояния хранится отдельно от номера схемы. Нулевая
редакция не содержит результата. Последующие редакции привязаны к попытке,
аренде и хешу контекста. Миграция сама по себе не восстанавливает ход
исполнения. Ручной повтор создаёт новый этап со своим идентификатором.

## Индекс истории внешних действий в схеме 42

Для [просмотра записей MCP](./mcp-gateway.md#статус-внешней-записи)
добавлен частичный индекс `idx_mcp_actions_run` по проекту, запуску,
времени начала выполнения и идентификатору вызова. Набор полей и формат данных
схемы 42 при добавлении индекса не менялись. Сборка схемы 42 читает
также допущенную ранее базу 42 без индекса. На большой истории в этом случае запрос
может просматривать все вызовы проекта.

Для установки индекса запланируйте окно обслуживания, сделайте резервную
копию и повторно выполните штатную задачу миграции с проверкой допуска.
Создание индекса удерживает блокировку записи в таблицу вызовов.
Задача пересчитает манифест и снова проверит допуск. Ручное создание
индекса изменит манифест и заблокирует запуск координатора.
Проверить наличие можно в `pg_indexes` для текущей схемы.
SQLite создаёт индекс при открытии базы, если в истории уже есть
поля `run_id` и `started_at`.

## Обновление с версии 41

В схеме 42 (`agat-mcp-lease-v42`) у этапа есть поле `stages.mcp_lease_json`.
При выдаче задания оно фиксирует идентификатор попытки, контрольные суммы
разрешённых инструментов и нижнюю границу согласований. Старые этапы получают
`NULL`. Восстановить первоначальный список из текущего каталога невозможно.
Поэтому старое задание не сможет вызвать инструмент даже после синхронизации.
Завершённые результаты и история согласований сохраняются.

1. Остановите поступление новых работ и дождитесь завершения активных
   заданий. Проверьте вызовы MCP в состояниях `waiting_approval` и `executing`.
   При неопределённом результате внешнего действия сначала сверьте результат
   у исполнителя, чтобы повтор не создал второй эффект.
2. Остановите прежние реплики и обработчики. Сохраните согласованную копию
   базы, артефактов и используемой конфигурации. Не обслуживайте один контур
   координаторами разных версий. Для Docker Desktop используйте
   [штатное обновление с перерывом](./kubernetes-docker-desktop.md).
3. Выполните отдельную миграцию PostgreSQL и дождитесь `passed` для схемы 45.
   Для SQLite откройте [копию в режиме подготовки схемы](./sqlite-postgresql-migration.md#подготовка-sqlite-schema).
   После обновления запустите только совместимые реплики и дождитесь
   [проверки каталогов](./mcp-gateway.md#проверка-каталога).
4. Сверьте историю, проверьте выдачу нового задания и доступность его
   инструментов. При откате до возобновления записи верните резервную копию
   вместе с прежними бинарными файлами. Если за время работы новой версии
   появились данные, сначала сохраните и согласуйте их перенос. Не понижайте
   маркер версии вручную.

## Обновление с версии 40

Схема 41 с контрактом `agat-project-names-v41` разрешает одинаковые
названия процессов и реквизитов в разных проектах. В пределах проекта
продолжают работать индексы `idx_processes_project_name_ci` и
`idx_credentials_project_name_ci`. Реквизиты и ссылки на них сохраняют ID.
Права на проект проверяются как прежде.

1. Сохраните согласованную копию и остановите записывающие процессы.
   В PostgreSQL остановите реплики и запустите штатную migration Job.
   Она снимает ограничения `processes_name_key` и `credentials_name_key`
   под блокировкой. При переходе сразу на текущую версию дождитесь статуса допуска `passed` для версии 45.
2. При работе с SQLite [откройте копию в режиме `schemaOnly: true`](./sqlite-postgresql-migration.md#подготовка-sqlite-schema).
   Если есть старые ограничения, Агат в одной транзакции заменит родительские
   таблицы и проверит внешние ключи. Выделите место для копии таблиц,
   индексов и журнала. При ошибке переноса изучите схему на копии.
   Нештатные ограничения или изменённый индекс могут остановить миграцию.
   Не удаляйте их без проверки назначения и сохранения данных.
3. Сверьте версии и экземпляры процессов, состояние согласований,
   ссылки MCP на реквизиты и доступ к этим реквизитам в исходном проекте.
   На тестовой копии создайте одноимённые записи в двух проектах
   и убедитесь, что в одном проекте повторное создание отклоняется.
4. Для отката до начала записи восстановите предыдущую копию вместе
   с прежним приложением. После появления новых данных сначала сохраните
   их отдельно и согласуйте перенос. На старой схеме межпроектные
   совпадения названий нарушат глобальное ограничение.

## Обновление с версии 39

Схема 40 с контрактом `agat-report-usage-receipts-v40` добавляет журнал
[`product_usage_events`](./product-usage-events.md#серверный-журнал).
Старая история запусков сохраняется. В `report_pilot_runs` добавляется
`submission_id` для сверки отправки из браузера. У прежних квитанций
значение остаётся `NULL`. Журнал начинает работу без записей.
Факты начала и открытия задним числом не создаются.

До обновления сохраните согласованную копию, остановите реплики и выполните
штатную миграцию. Проверьте admission и привилегии обеих ролей.
Для таблицы журнала у runtime и tenant есть чтение и вставка.
Обновление и удаление запрещены. Политика RLS ограничивает tenant
выбранным проектом. Граница отката — резервная копия с предыдущей схемой.
На всех репликах настройте одинаковую выборку и ключ до начала наблюдения.

## Обновление с версии 38

Схема 39 с контрактом `agat-approval-history-v39` добавляет частичный индекс
`idx_approval_decisions_project` для [журнала согласований](./api.md#журнал-решений).
В него входят только события `approval.decision.recorded`, упорядоченные внутри
проекта по номеру. Данные решений не переписываются. Для большой установки
проверьте время построения индекса на копии до окна обслуживания. Как и при
других обновлениях схемы, остановите реплики перед запуском задания миграции.
При откате восстановите согласованную резервную копию предыдущей версии.

## AS-IS

В 1.7 каждая coordinator replica на startup брала advisory lock и запускала idempotent DDL под `agat_system`. Роль одновременно владела schema, имела `CREATE`, `BYPASSRLS` и application DML. Lock сериализовал bootstrap, но compromise runtime credential давал ownership/DDL, а replica×pool demand не сверялся с database/role limits до rollout.

## Release TO-BE

| Роль / identity | Где доступна | Разрешено | Запрещено |
|---|---|---|---|
| database admin | versioned role-bootstrap Job | создать/изменить три роли, передать ownership | coordinator Deployment, workers |
| `agat_migrator` | schema Job и offline state migrator | schema ownership, `CREATE`, `BYPASSRLS`, transactional DDL/backfill/grants | runtime pods; `SUPERUSER`, `CREATEDB`, `CREATEROLE`, replication, database `CREATE` |
| `agat_system` | coordinator и admission probe | bounded DML/sequence use, `BYPASSRLS`, read-only schema marker | schema/database/temp `CREATE`, object ownership, `TRUNCATE`, `REFERENCES`, `TRIGGER`, marker mutation |
| `agat_tenant` | request-scoped coordinator pool и admission probe | exact RLS-governed project DML, three global read-only tables | `BYPASSRLS`, elevated membership, schema metadata и global mutation |

Owner rights в PostgreSQL нельзя отнять обычным `REVOKE`, поэтому schema и все objects принадлежат `agat_migrator`, а не runtime role. `agat_system` остаётся trusted cross-project system identity для scheduler/admin paths; HTTP project paths продолжают использовать отдельную FORCE RLS tenant role.

## Source register

| Источник | Версия / дата проверки | Claim scope |
|---|---|---|
| `apps/coordinator/src/postgres-schema-migrator.ts` | текущая schema v45 | exclusive migration, runtime validation, admission finalize |
| `apps/coordinator/src/postgres-admission.ts` | report schema v1 | connection budget и bounded read-only load probe |
| `apps/coordinator/src/postgres-worker.ts` | pg 8.23 bridge | фактическая role/ownership validation до первого query |
| `deploy/k8s/docker-desktop/coordinator-postgres-migration.yaml` | Job v25 | admin bootstrap и schema/admission Jobs |
| [PostgreSQL 17 role attributes](https://www.postgresql.org/docs/17/role-attributes.html) | проверено 2026-08-30 | `BYPASSRLS`, elevated attributes и `CONNECTION LIMIT` |
| [PostgreSQL 17 privileges](https://www.postgresql.org/docs/17/ddl-priv.html) | проверено 2026-08-30 | ownership, `CREATE`, DML и default `PUBLIC` privileges |
| [PostgreSQL 17 connections](https://www.postgresql.org/docs/17/runtime-config-connection.html) | проверено 2026-08-30 | `max_connections`, reserved и superuser-reserved slots |
| [PostgreSQL 17 `REASSIGN OWNED`](https://www.postgresql.org/docs/17/sql-reassign-owned.html) | проверено 2026-08-30 | versioned ownership transfer в текущей database |

## Выбор

| Вариант | Security boundary | Rollout | Решение |
|---|---|---|---|
| оставить startup DDL с advisory lock | runtime credential остаётся owner | просто, но каждая replica может менять schema | отклонён |
| внешний generic migration framework | можно разделить роли | отдельный rewrite текущего SQLite-compatible DDL и backfills | допустим после v21 при росте migration chain |
| отдельная Job поверх того же versioned schema builder | migrator owner, runtime только validate/DML | минимальный переход, единый schema contract | выбран |

Решение пересматривается, если следующую migration нельзя безопасно сделать идемпотентной в одной transaction, если нужен online expand/contract между несовместимыми releases или synchronous bridge становится bottleneck migration window. Тогда DDL выделяется в standalone ordered migration package без возврата DDL в runtime.

## Transaction и schema contract

1. Role-bootstrap Job выполняет role changes, ownership transfer, database/schema revokes и grants в одной transaction.
2. Schema Job берёт отдельный session advisory gate на весь workflow и проверяет отсутствие `ready` coordinator с heartbeat моложе трёх минут.
3. `agat_migrator` берёт `pg_advisory_xact_lock(867530901)` и применяет весь DDL/backfill/grant contract в одной transaction.
4. В `agat_schema_migrations` записываются версия `45`, контракт `agat-memory-history-v45` и SHA-256 манифеста. Статус допуска меняется на `pending`.
5. Новый runtime connection доказывает отсутствие `CREATE`/ownership/elevated membership, exact DML boundary, validated constraints и совпадение catalog manifest.
6. Admission probe проверяет capacity и выполняет read-only load; только успешный report hash переводит marker в `passed`.
7. Финальная runtime validation перечитывает marker. Coordinator startup и Kubernetes init container fail-closed до `passed`.

Catalog manifest включает columns/defaults, constraints/validation, indexes, non-internal triggers, RLS flags/policies и application functions, включая artifact delete outbox trigger. Out-of-band DDL меняет SHA-256 и блокирует startup. Marker недоступен tenant role и доступен runtime только на `SELECT`.

## Connection admission

Для двух pools на replica план вычисляется так:

```text
usable = max_connections - superuser_reserved_connections - reserved_connections
admitted = floor(usable × budgetPercent / 100)
available = admitted - currentClientBackends - externalReserve
planned = expectedReplicas × poolMax × 2
```

Gate требует `planned <= available`, а каждый role `CONNECTION LIMIT` должен вместить `expectedReplicas × poolMax`. Роли Agat не могут наследовать `pg_use_reserved_connections`: эти slots остаются emergency reserve.

После budget check probe одновременно открывает bounded runtime/tenant connections и выполняет `SELECT 1` до deadline. Успех требует zero connect/query errors, minimum operation count и p99 не выше configured threshold. Один локальный результат не является production SLO: test повторяют на managed endpoint с production-sized replica/pool parameters.

Основные параметры:

| Environment | Default | Contract |
|---|---:|---|
| `AGAT_POSTGRES_EXPECTED_REPLICAS` | `2` | planned coordinator replicas |
| `AGAT_POSTGRES_POOL_MAX` | `4` | общий max connections на роль одной replica; при [isolated retrieval](./local-rag-and-memory.md) делится между main и retrieval pools |
| `AGAT_POSTGRES_CONNECTION_BUDGET_PERCENT` | `80` | доля non-reserved slots, допустимая для gate |
| `AGAT_POSTGRES_EXTERNAL_CONNECTION_RESERVE` | `5` | дополнительный operational headroom |
| `AGAT_POSTGRES_ADMISSION_CONCURRENCY` | planned, max 128 | фактический read-only probe |
| `AGAT_POSTGRES_ADMISSION_DURATION_MS` | `5000` | 0.5–300 seconds |
| `AGAT_POSTGRES_ADMISSION_P99_MS` | `250` | release-specific threshold, не SLO |
| `AGAT_POSTGRES_ADMISSION_MIN_OPERATIONS` | max(100, planned×10) | защита от пустого/слишком короткого probe |
| `AGAT_POSTGRES_ADMISSION_REPORT_PATH` | unset | optional atomic mode-0600 JSON evidence |

## Standalone runbook

Runtime replicas и writers должны быть остановлены. Три URLs указывают на одну database и используют разные password credentials; production endpoint требует TLS `verify-full`.

```bash
export AGAT_POSTGRES_MIGRATION_URL='postgresql://agat_migrator@db.example/agat'
export AGAT_POSTGRES_URL='postgresql://agat_system@db.example/agat'
export AGAT_POSTGRES_TENANT_URL='postgresql://agat_tenant@db.example/agat'
export AGAT_POSTGRES_SSL_MODE='verify-full'
export AGAT_POSTGRES_CA_CERT_PATH='/run/secrets/postgres-ca.pem'
export AGAT_POSTGRES_EXPECTED_REPLICAS='3'
export AGAT_POSTGRES_POOL_MAX='6'
export AGAT_POSTGRES_ADMISSION_REPORT_PATH='/secure/evidence/postgres-admission.json'

npm run fleet:migrate-schema
```

`fleet:migrate-schema` выполняет DDL, обе runtime validations, admission load и marker finalize как один release gate. `fleet:admit-postgres` повторяет read-only capacity/load probe, но сознательно не меняет schema marker; его используют для load rehearsal и новой replica topology.

## Kubernetes и Compose

`npm run k8s:up` для существующего контура сначала уменьшает число реплик до нуля, ждёт удаления подов координатора и удаляет предыдущие задания. Во временной копии Deployment число реплик остаётся нулевым до завершения миграции. Порядок запуска следующий.

1. `agat-artifact-store-bootstrap-v25` создаёт local bucket и включает versioning;
2. `agat-postgres-role-bootstrap-v25` с admin Secret;
3. `agat-postgres-schema-v25` только с migration/runtime/tenant URLs;
4. init-контейнер координатора проверяет последнюю по номеру запись `agat_schema_migrations`. Для schema v45 нужны контракт `agat-memory-history-v45` и `admission_status=passed`. Суффикс v25 относится к имени задания Kubernetes. Более новая схема или чужой контракт с тем же номером блокируют и запуск, и миграцию. Повторное выполнение задания с текущим контрактом допустимо.
5. затем обычный rollout coordinator replicas.

Migration/admin credentials не попадают в coordinator Deployment. PostgreSQL NetworkPolicy разрешает database traffic только coordinator и database-migration pods. Полный admission JSON находится в `/tmp/postgres-admission.json` Job pod и должен быть экспортирован в change evidence до следующего rerun; marker и Job log сохраняют его SHA-256.

## Локальный PostgreSQL в Compose

Профиль Compose `ha` запускает один PostgreSQL и один координатор. Для проверки обновления нужны Docker Compose v2 с поддержкой `--wait` и Bash. Профиль приложения для этого стенда — `single-user` с оператором `legacy`. Выбор `production-ha` потребует отдельной настройки входа и Temporal.

1. Выделите отдельный проект Compose. Сохраните в его `.env` постоянные `COMPOSE_PROJECT_NAME`, `AGAT_STATE_STORE_DRIVER=postgresql`, токены и ключ шифрования из [инструкции запуска](./getting-started.md). При обновлении оставьте прежние имя проекта, тома и ключ шифрования. Проверьте, что переменные оболочки не переопределяют их. Запускайте только одно обновление за раз.
2. Для PostgreSQL по умолчанию включены подпись выпуска воркера, проверка происхождения и аттестация среды. Задайте в `.env` три [набора открытых ключей](./worker-supply-chain-attestation.md#конфигурация) — `AGAT_WORKER_RELEASE_PUBLIC_KEYS`, `AGAT_WORKER_PROVENANCE_PUBLIC_KEYS`, `AGAT_WORKER_RUNTIME_ATTESTATION_PUBLIC_KEYS`. Каждый — JSON-объект с идентификаторами ключей и значениями Ed25519, например в формате SPKI DER в base64. Оберните объект в одинарные кавычки для Compose. Используйте разные ключи для каждой из трёх задач. На одноразовом стенде без воркеров можно использовать три отдельных тестовых открытых ключа. Такой запуск проверяет только координатор и БД.
3. Локальные пароли в Compose рассчитаны на изолированную разработку. При замене задайте согласованные пароли и URL ролей мигратора, системы и проекта для одной базы `postgres:5432/agat` с ролями `agat_migrator`, `agat_system` и `agat_tenant` соответственно. Скрипт отклоняет другой адрес, роль или дополнительные параметры URL до остановки сервиса. Учитывайте кодирование специальных символов в URL. Для уже созданного тома смена переменной окружения сама по себе пароль администратора базы не меняет.
4. До обновления остановите приём новых заданий, завершите активные работы и сохраните [проверенную резервную копию с инструкцией возврата версии](./compose-ha-recovery.md). Если координатор использует SQLite или в томе остался `/data/agat.db`, сначала выполните [отдельный перенос данных](./sqlite-postgresql-migration.md). Сохраните исходный том отдельно. Не удаляйте его для обхода проверки.

Из корня выбранной версии выполните одну команду

```bash
bash scripts/compose-ha-up.sh
```

Скрипт собирает оба образа, проверяет конфигурацию координатора, том и параметры миграции до остановки старого сервиса. Затем ждёт доступности PostgreSQL по TCP, применяет роли и запускает мигратор. Сверяет версию, контракт и SHA-256 отчёта, запускает координатор и сравнивает ответ `/api/v1/health` с этим отчётом. Успех заканчивается строкой `Координатор готов`. Сохраните напечатанный идентификатор отчёта. Полный файл отчёта из одноразового контейнера при выходе удаляется.

Если проверка после запуска не прошла, скрипт останавливает координатор. При ошибке Docker или прерывании проверьте `docker compose --profile ha ps -a` и убедитесь, что до восстановления нет активных координаторов. После исправления причины повторите всю команду. Не запускайте общий `docker compose up` для обновления этого профиля. Он может пересоздать координатор до миграции, а без закреплённого драйвера вернёт SQLite. Воркеры подключайте отдельно после [проверки доверия](./worker-supply-chain-attestation.md).

## Failure semantics и recovery

| Failure | Состояние | Recovery |
|---|---|---|
| active coordinator heartbeat | DDL не начинается | scale runtime to zero, дождаться/зафиксировать stop, повторить Job |
| role-bootstrap statement | transaction rollback | исправить admin/ownership condition и rerun versioned Job |
| DDL/backfill/grant | schema transaction rollback | устранить ошибку; idempotent rerun под тем же advisory lock |
| catalog/grant validation | runtime не стартует | сравнить catalog с release, исправлять только migration role |
| connection budget | load не начинается, marker `pending` | уменьшить replicas/pools или увеличить подтверждённую capacity; rerun |
| load errors/p99/min operations | marker `pending` | сохранить report, диагностировать endpoint/pool/latency, rerun |
| process lost после DDL commit до marker pass | текущая schema v45, admission `pending` | безопасно rerun всей Job; coordinator остаётся заблокирован |
| out-of-band DDL после pass | manifest mismatch | incident, diff catalog, утверждённая migration; не обновлять hash вручную |

## Операции и NFR

- **Availability:** schema Job является maintenance plateau и требует zero active coordinators; это не online expand/contract.
- **Consistency:** DDL/backfills/grants и marker reset атомарны; admission pass фиксируется под тем же advisory lock отдельной короткой transaction.
- **Security:** URL/пароли не выводятся; full report не содержит URLs; runtime startup проверяет actual roles/ownership и отсутствие database `TEMPORARY`, а не usernames configuration.
- **Capacity:** gate учитывает system и tenant pool каждого replica, оба PostgreSQL reserved classes, live client backends и explicit external reserve.
- **Observability:** health возвращает schema version/contract, admission status, report hash и checked-at; Job stdout содержит bounded summary.
- **Ownership:** Database/SRE владеет admin bootstrap/capacity; release owner — Job/version; security owner — role/grant review; incident commander — drift/unknown rollout outcome.

## Риски и открытые вопросы

| ID | Риск | Контроль | Exit / owner |
|---|---|---|---|
| DBR-01 | migration credential позволяет менять все cell data/schema | scoped Job Secret, scale-zero, audit/change record | external secret manager + short-lived credential / Security+DBA |
| DBR-02 | p99 smoke не моделирует business workload | conservative pool budget, separate production load test | approved workload profile / SRE+Application |
| DBR-03 | one-transaction DDL может держать locks | zero runtime, statement deadline, rollback | expand/contract package при online migration / Release owner |
| DBR-04 | Job pod report ephemeral | hash в marker/log, обязательный evidence export | centralized evidence sink / SRE |
| DBR-05 | local role bootstrap использует admin | admin только versioned Job, не Deployment | managed provider/IaC role provisioning / DBA |

## Acceptance evidence

```bash
npm run typecheck --workspace @agat/coordinator
node --import tsx --test apps/coordinator/test/postgres-admission.test.ts

AGAT_POSTGRES_MIGRATION_URL='postgresql://agat_migrator@127.0.0.1:55435/agat' \
AGAT_POSTGRES_URL='postgresql://agat_system@127.0.0.1:55435/agat' \
AGAT_TEST_POSTGRES_URL='postgresql://agat_system@127.0.0.1:55435/agat' \
AGAT_POSTGRES_TENANT_URL='postgresql://agat_tenant@127.0.0.1:55435/agat' \
AGAT_TEST_POSTGRES_TENANT_URL='postgresql://agat_tenant@127.0.0.1:55435/agat' \
node --import tsx --test apps/coordinator/test/fleet-ha-postgres.integration.test.ts

kubectl kustomize deploy/k8s/docker-desktop >/dev/null
```

Disposable PostgreSQL acceptance обязана подтвердить: successful schema/admission report, runtime `CREATE TABLE` denial, active-replica migration denial, catalog-drift startup denial, FORCE RLS cross-project negative test и multi-replica quota serialization.

Schema 35 добавляет [историю решений отчёта](./report-result-decisions.md). Для `business_report_decisions` и `business_report_rework_tasks` startup требует SELECT/INSERT и отсутствие UPDATE/DELETE у system/tenant runtime; остальные application tables сохраняют прежний DML contract. DDL privileges не расширяются.
