# Версии пакета внутреннего отчёта

`internal-report` поддерживает четыре версии. [Учебная v1](./internal-report-pack.md)
работает со встроенными примерами. Версии v2, v3 и v4 используют коллекции проекта.
В v2 задачи выполняют три роли, в экспериментальных v3 и v4 один агент отвечает
за весь отчёт. В v4 координатор сверяет расчёт с ячейками таблицы.
Сохранение результата требует решения человека. См.
[порядок пилота](./report-pilot.md) и [проверки на локальной модели](./report-pilot-trials.md).

## Контракт release

`getInternalReportPack()` по умолчанию возвращает неизменённую v1. Её manifest
SHA-256 — `65cd83ca1606b39d7ab9206520304fd3ec416b00e0c0d3653dddf066847213a7`.
`getProcessPackReleases()` возвращает v4, v3, v2 и v1. Каждое чтение создаёт отдельную копию.
SHA-256 v2 сохранён как `159d010ebdca27b6cbc305d9129fe988b23cf148147dfae44af7dc202b8146c0`.
Manifest v2 содержит `solution-pack.v1`, определения трёх ролей, граф с placeholders,
полные input/output schemas, tools/knowledge requirements, policy, execution
profile и обязательные evaluation/human acceptance gates. SHA покрывает всё это
содержимое. Secrets, scopes и содержимое пользовательских документов в manifest
не входят.

V2 сохраняет трёхролевой `single/tool_loop_v1` baseline с тремя итерациями на роль.
Он явно `unqualified`: выбор single/chain/team требует повторных EVAL-103 trials.
Установка сохраняет выбранную модель, ID коллекций и опубликованную версию
процесса. Определения агентов остаются обычными редактируемыми объектами проекта;
точный effective prompt/runtime закрепляет execution snapshot каждого запуска.
Редактирование агентов не восстанавливается переключением release и требует новой
квалификации. История установки описывает созданную конфигурацию, а не обещает
отменить пользовательские изменения.

SHA-256 v3 закреплён как `72c4dd3f449bd28818685e50911dd511a50c72cd50d9e528b916c73ad4ba6de8`.
В v3 идентификатор профиля — `internal-report.single.v1`. Один шаг агента
`reviewer` получает исходный вопрос, требования и выбранные источники.
Роль задаёт порядок операндов и единицы измерения. Проверка по контракту
`business-report.v1`, ручное согласование и сохранение Markdown остались теми же.
При нехватке данных ожидается `insufficient`, пустой массив расчётов и объяснение.
Нельзя считать техническую проверку подтверждением истинности утверждений.

SHA-256 v4 закреплён как `b80a1d508db8e0b6db35bafd46622c80e47b8180013d9ca5af659ca6f77dc09e`.
Профиль `internal-report.table.v1` принимает только `report-request.v3`
для [сравнения двух периодов в CSV или XLSX](./report-pilot.md#сравнение-по-таблице-в-v4).
Адреса двух проверенных значений попадают в квитанцию, черновик и Markdown.
Сохранённое в манифесте v4 ограничение описывает доступные модели фрагменты
на момент выпуска. С 17 декабря координатор отдельно проверяет полные
таблицы на дубликаты при завершении этапа и перед сохранением отчёта.
Формат входа, инструкция агента и SHA-256 манифеста остались прежними.
Перед испытаниями обновите все реплики координатора и проверьте их сборки.
Старая квитанция или один только хеш манифеста не подтверждают проверку
всей подборки.

## Документы и результат v2, v3 и v4

1. Загрузить разрешённые документы через общий раздел **Знания**. Используется тот
   же API, parser, original bytes, provenance, preview и indexing, включая
   [CSV/XLSX](./tabular-knowledge-ingest.md).
2. Выбрать 1–20 разных существующих коллекций текущего проекта. Все три версии работают
   с исходными документами без создания учебных копий. Коллекции закрепляются как обязательные
   в опубликованном графе; embeddings/model/worker readiness проверяет общий USE-002.
3. В v2 и v3 передать [report-request.v1](./business-input-contracts.md) с вопросом, периодом
   и требованиями. Для проверки меток в v3 передать `report-request.v2` с
   [обязательными названиями из источника](./report-pilot.md#проверка-меток-в-v3).
   Для v4 передать [задание с параметрами таблицы](./examples/report-pilot-2026-12-13/table-request.json).
   Ошибка в структуре входных данных останавливает запрос до создания запуска.
4. Проверяющий возвращает [business-report.v1](./business-output-contracts.md).
   Неверные числа/ссылки, invalid JSON и `insufficient` не проходят к согласованию
   или итоговому артефакту. Проверка арифметики не доказывает истинность операндов.
5. После решения человека сохраняется [проверяемый Markdown](./validated-report-markdown.md).
   Источники повторно проверяются после ожидания решения. Внешние MCP-инструменты
   запрещены, частичный старт не разрешён. До согласования итогового файла нет.

## Установка и запуск через интерфейс

1. Открыть **Процессы → Новый процесс → Готовый пакет** или
   `#processes?packId=internal-report`. Холодный проект предлагает v2; проект с
   установленным pack открывает активную версию. V1 доступна в выборе **Версия пакета**.
2. Для v2, v3 или v4 выбрать коллекции в **Документы для отчёта**. Пустой выбор не разрешает
   установку. **Добавить документы** открывает общий раздел знаний; **Обновить
   список источников** перечитывает коллекции, установки и readiness.
3. Проверить модель, правила и **Изменения относительно активной версии**. В
   раскрываемых деталях доступны точные значения до/после. Установить пакет:
   установка следующего release сохраняет прежнюю активную версию.
4. Выполнить recovery из **Готовности сценария**. Отсутствие модели, embeddings
   или runtime показывается отдельно от качества результата. Источники и модель
   установленного release доступны для просмотра; повтор не меняет bindings.
5. Для update нажать **Переключить на v2**, для rollback выбрать v1 и нажать
   **Вернуться к v1**. Server повторяет preflight/CAS. Старый ответ для другой
   версии, модели или набора источников не разрешает действие.
6. Заполнить **Вопрос для отчёта**, **Период документов** и необязательные
   **Требования к отчёту** по одному на строку. До 20 разных требований;
   превышение лимитов не обрезается. Весь payload ограничен 100 000 UTF-8 bytes.
   Без вопроса/периода запуск недоступен. Для v1 сохраняется учебный пример.
7. Выберите выполнение сразу или ожидание в очереди. Активный пакет также доступен
   в разделе **Запуски → Отчёты**. Задания по активному пакету проходят через
   `report-tasks`. Обычный запуск по неактивной версии остаётся вне пилота.
8. После проверки человеком открыть результат, выбрать форматированный вид и
   перейти по источнику к точному выделенному фрагменту. В **Истории установок**
   сохраняются version, model, manifest SHA, время и ссылка на process version.

Начальная загрузка catalog/knowledge/history выполняется параллельно. Preview
закрепляется за ключом version/digest/model/source IDs/attempt; смена выбора
отменяет прежний запрос. Ошибка или незавершённый preview не разрешают запуск или
переключение. Reload восстанавливает активный release и server bindings.

## API установки и переключения

| Запрос | Поведение |
| --- | --- |
| `GET /api/v1/process-packs` | Совместимый `packs` с v1, поле `releases` с v4/v3/v2/v1 и установкой каждой версии, отдельный `activeInstallation` |
| `POST /api/v1/process-packs/internal-report/preflight` | `{version, manifestSha256, model, knowledgeCollectionIds?}`; read-only общий preflight, `activeInstallation` и `changes` с before/after |
| `POST /api/v1/process-packs/internal-report/install` | То же тело; первая установка release `201, created=true`, повтор `200, created=false`; решение о создании принимается под project lock |
| `GET /api/v1/process-packs/internal-report/history` | Exact manifests и записи установок проекта, отдельно активная запись |
| `POST /api/v1/process-packs/internal-report/activate` | `{version, manifestSha256, expectedActiveManifestSha256}`; CAS переключение на уже установленный release, общий preflight повторяется |

Для v1 `knowledgeCollectionIds` не передаются. Для v2, v3 и v4 они обязательны.
Установка отклоняет чужие и удалённые коллекции, а также неизвестные параметры.
Установленная версия фиксирует модель и bindings: повтор с другой конфигурацией
не перезаписывает объекты. Настройку собственного процесса выполняют через обычный
редактор и новую публикацию.

В холодном проекте первая установка становится активной. При существующей активной
версии установка следующей создаёт отдельные ресурсы и историю, сохраняя активный
указатель. Для update затем вызывают `activate` с текущим digest; для rollback — тот
же endpoint с прежней версией. Изменившийся активный digest требует нового просмотра
diff. Повтор уже выполненного переключения идемпотентен. Runtime outage, отсутствующие
модели и незавершённые embeddings остаются видимыми blockers; переключение не
разрешает старт в обход preflight. Зависимости, блокирующие даже очередь, запрещают
переключение.

`changes` сравнивает bundled release definitions и настройки установки с активной
версией, включая роли, schemas, граф, tools/policy/profile/eval и source bindings.
Это не diff локальных пользовательских черновиков. Для новой учебной коллекции v1
ID ещё неизвестен до install, поэтому соответствующий `after` равен `null`;
для уже установленной цели возвращаются точные ID.

Install/activate требуют `admin`/`designer`; чтение — существующие READ_ROLES.
Они не запускают модель, не выдают права или credentials, не изменяют active instances,
прежние графы, drafts, run snapshots и результаты. Новая версия всегда запускается
с закреплёнными `processId/processVersion`, а не с произвольной последней публикацией.

## Хранение, миграция и recovery

Schema v31 добавляет `process_pack_history` с ключом `(project_id, pack_id, version)`.
Приложение только добавляет записи, не заменяет прежние manifests. При чтении истории
пересчитывается SHA содержимого manifest. `process_pack_installations` сохраняет
прежний ключ и служит активным указателем. Обе таблицы имеют PostgreSQL tenant RLS.

Старая v1 без строки истории видна read-only из прежней записи установки. Перед
изменением указателя она атомарно сохраняется в историю с исходным digest и IDs.
Роли/процесс/история создаются в одной transaction; конфликт имён или исчезнувшая
коллекция оставляют прежнее состояние. Повтор после restart возвращает прежние IDs.
PostgreSQL сериализует install/activate блокировкой строки проекта, включая запросы
разных coordinator replicas. События `process.pack.installed` и
`process.pack.activated` сохраняют версии/digests/resource IDs без документов.

Перед запуском нового PostgreSQL runtime нужно применить текущую
[отдельную schema/admission Job](./postgresql-migration-job-runtime-role.md).
Изменения схемы выполняются отдельным заданием. Для этой версии требуется схема 44.
SQLite обновляет schema существующим transactional initializer. Offline state
migrator переносит новую таблицу вместе с прежними process IDs/manifests.

История и compare-before-switch выбраны по практикам
[versioned rollout/rollback Kubernetes](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/).
Проверка exact digest и явных параметров опирается на
[SLSA verification guidance](https://slsa.dev/spec/v1.2/verifying-artifacts).
Это применение отдельных принципов, а не заявление SLSA qualification.

## Проверки этапа

- Целевая регрессия контракта, preflight, Markdown и v1/v2 проходит на настоящем
  SQLite/coordinator HTTP; worker outputs и embeddings в этих тестах синтетические.
- Изолированный PostgreSQL 17: четыре одновременных install через два настоящих
  coordinator-процесса создают один release и только один HTTP 201. Проверены
  повтор, update/rollback history и отрицательный tenant RLS.
- Реальный SQLite → PostgreSQL import/verify сохраняет manifest SHA и process ID;
  rehearsal rollback возвращает bootstrap baseline.
- Проверены atomic failure после создания ролей, legacy history без writes при GET,
  restart, stale activation, чужие/удалённые sources, invalid input/result,
  `insufficient`, approval и точные SHA скачиваемого Markdown.
- UI v1/v2 проверен в production build Chromium на `127.0.0.1`, 1440×1100 и
  390×844: cold empty sources, binary CSV upload через общий API, выбор коллекции,
  diff/install, update/rollback, обязательный период, запрос, approval, файл,
  keyboard citation с точным highlight и восстановление выбора после reload.
  Page identity, meaningful content, overlay, console errors/warnings и геометрия
  проверены; desktop/mobile screenshots просмотрены. Browser plugin not available,
  использован репозиторный Playwright. Реальные модели, OIDC tenant и устройства
  этой браузерной проверкой не квалифицируются.
- UI path входит в обязательный browser CI; screenshots сохраняются в системный
  temp или `AGAT_PACK_UI_SCREENSHOTS`, затем загружаются как CI artifact.

Браузерная проверка выявила две timing-ошибки: queued native `close` закрывал
повторно открытый New Process dialog, а stale overview сбрасывал deep link только
что созданного run. Controlled dialog использует `open` и `cancel`; programmatic
`close` не является новой пользовательской командой. Переход к новому run ждёт
refresh. Поведение проверено повторно. Основания —
[React: dialog synchronization](https://react.dev/learn/synchronizing-with-effects)
и [HTML Standard: queued close event](https://html.spec.whatwg.org/multipage/interactive-elements.html#the-dialog-element).

Локальный технический PASS и удалённые CI gates фиксируются отдельно в
[журнале реализации](./implementation-progress-2026-10-25.md). Этот этап не закрывает
RUN-101, SAFE-101, полноценный SP-003 lifecycle или реальный пилот.
Следующий инкремент добавляет [экспорт DOCX/PDF](./business-report-office-export.md)
из сохранённого проверенного отчёта.
