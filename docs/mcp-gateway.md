# MCP gateway и risk policy

АГАТ 1.5 подключает внешние и изолированные инструменты через центральный MCP gateway. Coordinator является единственным MCP client/host: endpoint, executable profile и credentials никогда не передаются worker-узлам, а модель получает только схемы инструментов, разрешённых для текущего проекта и lease. Базовый gateway 0.5 дополнен risk tiers, immutable policy-as-code, preview diff, distinct four-eyes approvals, scoped credentials, глобальным emergency deny и одноразовыми WASI/OCI sandbox Jobs.

Реализация использует официальный TypeScript SDK `@modelcontextprotocol/client` 2.x и закрепляет ревизию протокола `2026-07-28`. Эта ревизия использует stateless core, request-scoped Streamable HTTP, `Mcp-Method`/`Mcp-Name`, cache hints и усиленную authorization model. Источники: [анонс MCP 2026-07-28](https://blog.modelcontextprotocol.io/posts/2026-07-28/), [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools), [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization), [официальный TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).

## Контур выполнения

```mermaid
sequenceDiagram
    participant M as Local model
    participant W as Worker
    participant C as Coordinator / MCP host
    participant O1 as Approver 1
    participant O2 as Approver 2
    participant S as MCP server

    C->>S: tools/list через Streamable HTTP
    S-->>C: catalog + ttlMs/cacheScope
    C->>C: risk + legacy floor + versioned policy
    C-->>W: lease + только allow/approval tool schemas
    W-->>M: OpenAI-compatible function definitions
    M->>W: tool_call
    W->>C: lease-scoped call + clientCallId
    alt policy = allow
        C->>S: tools/call
    else policy = approval
        C-->>W: waiting_approval
        C-->>O1: redacted preview + policy version
        O1->>C: approve 1/N
        opt critical/destructive
            C-->>O2: waiting 1/2
            O2->>C: approve 2/2 (другой OIDC sub)
        end
        C->>C: final policy/lease/kill-switch check
        C->>S: tools/call
    else reject/deny/expired
        C-->>W: rejected/error
    end
    S-->>C: result
    C->>C: encrypt result + hash/size audit
    C-->>W: result
    W-->>M: tool result
```

## Состав инструментов в задании

Координатор передаёт воркеру список разрешённых инструментов. В одной транзакции
с выдачей задания он сохраняет в `stages.mcp_lease_json` идентификатор аренды
и контрольную сумму каждого определения. Входят ID сервера, адрес, протокол,
транспорт, исполняемый профиль, ID и версия реквизитов, имена, описание, заголовок,
входная и выходная схемы, аннотации и класс риска. Контрольные суммы недоступны
через интерфейс задания и трассировку. Полные старые определения по ним
восстановить невозможно.

- Переименование сервера и порядок ключей объекта JSON на допуск не влияют.
- Изменение определения, адреса или версии реквизитов требует новой выдачи.
  Сохранение реквизитов под новым названием тоже меняет их версию.
- Добавленный после выдачи инструмент недоступен. Совпадающие публичные имена
  на нескольких доступных серверах исключаются из выдачи до устранения конфликта.
- Координатор проверяет условия повторно перед согласованием и выполнением.
  Запрет вступает в силу сразу. Снизить число необходимых голосов для уже
  выданного задания ослаблением политики нельзя.
- Для старого задания без привязки доступ закрыт. При обновлении соблюдайте
  [порядок перехода на схему 42](./postgresql-migration-job-runtime-role.md#обновление-с-версии-41).

## Повтор цепочки агентов

При повторе задания из «Запусков» координатор выдаёт только разрешённые
для чтения инструменты с классом `read`. Класс зависит от доверия к
аннотациям сервера. Команда записи не становится чтением из-за признака
идемпотентности. Команды с неизвестным классом и удаление также исключены.

Правило проверяется при выдаче задания, регистрации вызова, согласовании
и перед отправкой. Это касается и аренды, выданной до обновления.
Если запрос ещё ожидал согласования, отказ отражается в событии
`mcp.call.replay_blocked`. Перед самой отправкой причину сохраняет
`mcp.call.execution_blocked`. Требования политики к чтению сохраняются.
[История повтора](./observability-replay-evals.md#безопасный-replay)
связывает новую попытку с источником. У уже отправленной команды может
быть результат даже при потере ответа.

Ограничение на чтение действует и для [безопасного повтора процесса](./processes.md#безопасный-повтор-процесса).
При наличии обязательных инструментов доступ к чтению проверяется
до постановки в очередь и при выдаче задания.

## Повтор запроса

Ключ вызова — пара `leaseId` и `clientCallId`. Владелец действующей аренды
может повторить POST с прежними `publicName` и `arguments`, если не получил
ответ. Координатор заново проверяет доступность инструмента для этой
попытки. Совпадающий запрос возвращает тот же `callId` и текущее состояние,
включая результат завершённого вызова. Срок согласования сохраняется.
При одновременном обращении к двум репликам только одна из них создаёт
запись и получает право начать исполнение. Пока идёт запрос к инструменту,
повтор возвращает HTTP 202. Зная `callId`, запрашивайте состояние через GET.

При другом имени или других аргументах API возвращает
`409 MCP_CALL_CONFLICT`. Сравниваются полные расшифрованные аргументы,
включая поля, скрытые в журнале. Порядок полей объекта и служебный
`traceparent` на сравнение не влияют. Порядок элементов массива, типы
и значения важны. При конфликте проверьте исходный запрос. Подмена
идентификатора может привести к повторному внешнему действию.

Гарантия действует в пределах одной аренды. Если связь с внешним сервисом
оборвалась после отправки действия, сверьте результат с владельцем сервиса
до нового запуска. Повтор POST не восстанавливает потерянный внешний ответ.

## Policy model

Аннотации MCP считаются недоверенными по умолчанию. Переключатель **Доверять annotations** допустим только для сервера, чей владелец, транспорт и процесс публикации проверены оператором.

| Сигнал trusted server | Risk |
|---|---|
| `destructiveHint=true` | `destructive` |
| `readOnlyHint=true` | `read` |
| `idempotentHint=true` без read-only | `write` |
| Нет однозначного сигнала или annotations не trusted | `unknown` |

Сначала server default и явная per-tool policy формируют совместимую legacy-границу. Затем активная project-scoped policy-as-code назначает tier/effect/число approvals. Legacy `deny` остаётся жёстким запретом, legacy `approval` — минимум одним подтверждением. Глобальный emergency deny применяется последним.

| Risk | Базовый tier | Базовый effect | Approvals |
|---|---|---|---:|
| `read` | `low` | `allow` | 0 |
| `write` | `elevated` | `approval` | 1 |
| `unknown` | `high` | `approval` | 1 |
| `destructive` | `critical` | `approval` | 2 |

Любой `tier=critical` и любой `risk=destructive` можно только запретить либо провести через два подтверждения разных OIDC-субъектов. Ни server override, ни policy rule не могут ослабить этот инвариант. Полный JSON-контракт, порядок rules и модель публикации: [Risk-tier approvals и emergency deny](./mcp-risk-tier-approvals.md).

## Policy preview и immutable версии

`admin/designer` сначала выполняет preview кандидата по текущим catalog tools, получает before/after effective decisions и SHA-256, затем активирует документ с `baseSha256`. Изменение активной policy между этими операциями отклоняет публикацию. Версии project-scoped и immutable; audit сохраняет actor, hash и summary diff.

Ожидающий call проверяется по актуальной policy при каждом approval. Перед фактическим upstream `tools/call` coordinator ещё раз проверяет policy, число distinct approvals, lease, доступность server/tool и глобальный kill switch. Ужесточение policy не оставляет старому call ранее выданное право.

## Добавление сервера

1. Создайте credentials в разделе процессов или из кнопки **Credentials** на MCP-странице. Поддерживаются Bearer API key и произвольный HTTP header; для production выберите MCP scope и ограничьте namespaces, tool patterns, risks, catalog injection и срок действия.
2. Откройте **MCP** → **MCP-сервер**.
3. Укажите уникальные в проекте название и namespace.
4. Укажите Streamable HTTP endpoint. HTTPS обязателен; HTTP включается отдельным флагом только для контролируемой локальной сети.
5. Оставьте default policy `deny` для первичной проверки.
6. Синхронизируйте каталог, изучите tools и назначьте per-tool policy.

Namespace преобразует upstream tool в OpenAI-compatible public name. Например, `find/customer` сервера `crm` получает стабильное имя вида `crm__find_customer_<hash>`. Это исключает коллизии между серверами и не меняет upstream `tools/call` name.

### Isolated transport

`admin` может вместо HTTP выбрать один из статических catalog transports:

- `wasi` — зашифрованный bounded WebAssembly module, Wasmtime fuel, без preopened filesystem и network capability;
- `container` — OCI image только по полному digest, exec-array, read-only/non-root Job и exact public-IP/TCP egress allowlist.

Оба транспорта создают ровно один catalog tool из admin-reviewed schema/annotations и проходят тот же policy/approval path. Module и ephemeral scoped credential монтируются через one-shot Kubernetes Secret; profile bytes не возвращаются API. Полный контракт, CNI fail-closed gate и runtime variables: [Изолированное выполнение MCP tools](./isolated-tool-execution.md).

## Approval и lease

Approval создаётся непосредственно перед upstream side effect. Worker продолжает renew lease каждые 45 секунд и опрашивает состояние вызова; стандартный предел ожидания — 690 секунд, то есть больше server-side approval TTL и максимального upstream timeout. Coordinator не выполнит approval, если lease уже завершён, потерян или истёк. Если worker прекращает ждать раньше из-за пользовательской настройки, он атомарно отменяет ещё не подтверждённый вызов. Завершить lease при уже выполняющемся MCP-вызове coordinator не разрешает.

Для critical/destructive первый approver оставляет call в `waiting_approval` со счётчиком `1/2`; второй distinct OIDC `sub` переводит его в `executing`. Один субъект не может проголосовать повторно, смена display name это не обходит, а `reject` терминален. Поэтому legacy local mode с единственным субъектом `local-admin` не предназначен для критических approvals.

Operator preview содержит redacted arguments и безопасный diff. Для контрактов с `before/after` или `current/desired` это операции верхнего уровня `add/remove/replace`; для прочих — ограниченный `invoke` snapshot. Preview отражает намерение вызова, а не подтверждённое состояние внешней системы.

Автоматический повтор этапа блокируется после начала вызова с риском `write`, `destructive` или `unknown`, в том числе при истечении срока выполнения. Это защищает от повторного внешнего эффекта, когда upstream успел выполнить операцию, но ответ потерялся. Для бизнес-критичных write tools всё равно нужен upstream idempotency key; gateway не может доказать семантическую идемпотентность чужого сервера.

## Статус внешней записи

В карточке завершённого, остановленного или неудачного запуска откройте
«Внешние действия MCP». Раздел появляется для возможных записей,
даже если шлюз уже выключен. Оператор сверяет название инструмента,
номер этапа, время начала по UTC и идентификатор вызова с журналом целевой системы.
Этот идентификатор относится к Агату. Внешняя система может использовать
собственный номер операции.

| В карточке | Значение | Действие |
| --- | --- | --- |
| Ожидается ответ | Агат начал выполнение | Обновите статусы, не отправляя команду повторно |
| Ответ получен | Агат сохранил ответ инструмента | Проверьте фактический результат в целевой системе |
| Исход неизвестен | Выполнение завершилось ошибкой или истёк срок уже начатой попытки | До новой отправки сверьте запись с владельцем системы |

Ожидание согласования, отказ до отправки и операции чтения исключены.
Кнопка «Повторить проверку» после ошибки связи заново читает историю.
Если данных для сверки мало, передайте владельцу системы идентификаторы
запуска и вызова. Не включайте в обращение секреты и содержимое запроса.

`GET /api/v1/runs/:id/mcp-actions` доступен по праву чтения запуска в его
проекте. В режиме `legacy` при заданном токене администратора он нужен
и при локальном доступе. При отсутствии токена откройте подтверждение
доступа кнопкой «Повторить проверку». Источником служат сохранённые вызовы, независимо от ограничения
журнала событий. В `actions` входит до 20 записей в порядке убывания времени
начала выполнения и идентификатора. Для согласованных вызовов
учитывается время допуска к исполнению. Поля каждой записи — `callId`, `stageId`,
`publicName`, `startedAt` и `outcome` (`executing`, `response_received` или
`unknown`), а также `receipt` с результатом [сверки](#сверка-результата-оператором)
или `null`, пока он не записан. Для следующей страницы передайте значение `nextBefore` как
`before`. Значение `null` означает конец списка. Неверный формат курсора
даёт HTTP 400. Доступ к чужому проекту запрещён (HTTP 403). В доступном
проекте для неизвестного или защищённого запуска и курсора из другой
истории возвращается HTTP 404.

## Сверка результата оператором

В карточке запуска найдите вызов по номеру и времени UTC. Дождитесь
окончания запуска и попытки записи. Проверьте действие в журнале целевой
системы или получите подтверждение её владельца. Отсутствия ответа
или временного отсутствия строки недостаточно для вывода об отказе.
Если команда ещё может завершиться, выберите «Отложить».

В «Сверить результат» выберите «Запись выполнена» или «Запись не выполнена»
и укажите основание. Проверьте вызов и сохраните сверку. Оба поля обязательны.
Первое подтверждение остаётся в истории. Для исправления ошибочной сверки
обратитесь к владельцу процесса с номерами запуска и вызова.
Не отправляйте команду заново для проверки. Агат не исправляет внешние
данные, не продолжает запуск и не выдаёт новых прав. Состояние вызова
до сверки остаётся доступно рядом с решением.

Сохранить может оператор или администратор проекта. В [локальном режиме](./local-identities.md) нужен субъект типа `user`
с правом `approve`. В браузере используют персональный ключ, для API
также подходит ключ API пользователя с тем же правом. При OIDC проверьте,
что роли оператора и администратора выдаются только доверенным участникам
проекта. Проверка роли сама по себе не различает человека и сервис в IdP.
Прочитать результат могут участники проекта с доступом к запуску.
Имена и время в квитанции относятся к оператору и моменту сохранения.
В однопользовательском режиме учётная запись общая.

При потере ответа используйте «Проверить запись». Если одновременно пришли
разные решения, перечитайте первое. Квитанция, событие аудита и их связь
с вызовом читаются из сохранённого события `mcp.call.reconciled` текущего
запуска и этапа. Событие содержит исходное состояние вызова, идентификаторы
вызова и оператора, результат и основание. Выключенный шлюз не препятствует
проверке. [Контракт API](./api.md#сохранение-сверки-mcp) не принимает
комментарии, копии журналов, ключи или аргументы инструмента.

## Данные и audit

Schema migration v18 сохраняет в SQLite:

- `mcp_servers` — project-scoped connection, encrypted sandbox profile и redacted catalog metadata;
- `mcp_tool_policies` — явные per-tool overrides;
- `mcp_tool_calls` — lifecycle, transport/profile hash, risk tier, immutable policy snapshot, preview diff, decision, result hash и timestamps;
- `mcp_tool_call_approvals` — distinct решения по OIDC subject;
- `mcp_policy_versions` — immutable project-scoped JSON policy и SHA-256;
- `credentials.scope_json` и `settings.mcp_emergency_deny` — credential boundary и persisted global switch.

Credentials, полные arguments и полный result шифруются AES-256-GCM тем же operator key `AGAT_CREDENTIALS_KEY`. Overview и events получают только ограниченный preview: чувствительные ключи (`token`, `secret`, `password`, `authorization`, `credential`, `apiKey`) редактируются; result представлен SHA-256 и размером. Полный result возвращается только аутентифицированному worker, которому принадлежит lease. OTel span дополняется tier, required approvals, policy version/hash, но не secret или полным payload.

## Scoped credentials

Scope `project` сохранён для совместимости. Scope `mcp` fail-closed проверяет точный namespace при binding, tool glob/risk/expiry перед secret injection и флаг `allowCatalog` при `tools/list`. MCP-scoped credential нельзя использовать в HTTP process step. Внешний token всё равно должен иметь минимальные upstream IAM-права; gateway scope не делает широкополномочный token узким на стороне MCP server.

## Emergency deny

Persisted switch глобален для coordinator и доступен только `admin`. Включение с обязательной причиной отклоняет все ожидающие calls во всех проектах, запрещает новые/stale-lease calls и срабатывает в final preflight. Catalog и audit остаются доступны. Уже отправленный upstream request отозвать нельзя; UI показывает число `executing` calls для ручного разбора. Отключение не возобновляет ранее отклонённые calls. Runbook: [аварийная блокировка MCP](./operations.md#аварийная-блокировка-mcp).

## Сетевые ограничения

- только HTTP(S) endpoint без embedded username/password и URL fragment;
- secret/token/password/authorization query-параметры endpoint отклоняются;
- HTTPS по умолчанию; HTTP требует `allowInsecureHttp=true`;
- redirect запрещён;
- request timeout и максимальный размер ответа применяются к JSON и SSE stream;
- bearer/header credentials добавляет только coordinator;
- transport-owned headers (`Mcp-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, session/content routing) нельзя переопределить через credentials;
- interactive OAuth и token passthrough не поддерживаются;
- произвольный host `stdio`/subprocess не поддерживается; native execution разрешён только через admin-managed digest-pinned Kubernetes Job;
- isolated egress отделён от coordinator egress и требует exact-IP NetworkPolicy; native container fail-closed без подтверждённого CNI enforcement.

MCP endpoint является доверенной operator configuration и может указывать на внутренний сервис. Для hard multi-tenant deployment дополнительно ограничьте egress coordinator через NetworkPolicy/firewall и отдельные project gateways.

## Конфигурация

| Переменная | Default | Назначение |
|---|---:|---|
| `AGAT_MCP_ENABLED` | `true` | Включает API, каталог и proxy |
| `AGAT_MCP_REFRESH_SECONDS` | `30` | Частота поиска каталогов с истёкшим TTL |
| `AGAT_MCP_REQUEST_TIMEOUT_SECONDS` | `60` | Таймаут одного upstream request |
| `AGAT_MCP_MAX_RESPONSE_BYTES` | `4194304` | Лимит полного MCP response stream |
| `AGAT_MCP_APPROVAL_TTL_SECONDS` | `600` | Срок жизни запроса решения в coordinator |
| `AGAT_MCP_APPROVAL_TIMEOUT_SECONDS` | `690` | Сколько worker ждёт approval; значение по умолчанию превышает server TTL и максимальный upstream timeout |

Sandbox variables и runtime contract вынесены в [отдельный runbook](./isolated-tool-execution.md#конфигурация).

## Проверка каталога

Координатор публикует каталог после получения последней страницы. Повтор курсора,
уведомление об изменении списка во время чтения, исключение части инструментов
библиотекой, некорректный UTF-8 и превышение общего лимита ответа прерывают обновление.
Для всех страниц действует кратчайший срок хранения в пределах 30 секунд и суток.
Если хотя бы одна страница не разрешает общий кэш, весь результат получает
`cacheScope: private`. Сервер хранит фактическое время истечения отдельно от
настроенного TTL, который нужен при отсутствии подсказки от источника.

У каждого инструмента должны быть уникальное имя и входная JSON Schema с
`type: "object"`. Координатор проверяет структуру схемы по метасхеме 2020-12
по умолчанию, также распознаёт 2019-09 и Draft 7. Описание ограничено 8 000 единицами
UTF-16, заголовок — 200. Слишком длинное описание отклоняет каталог целиком.
Если ограничение нарушено, исправьте определение у источника и выберите
**Синхронизировать**.

Для HTTP-инструментов задавайте `x-mcp-header` только у полей типа `string`,
`integer` или `boolean`. Поля типа `number` можно передавать в теле запроса
без этой аннотации. Если в сохранённом каталоге есть неподдерживаемое объявление
заголовка, исправьте схему у источника и повторно синхронизируйте каталог.

При ошибке последнее проверенное содержимое остаётся видимым для разбора.
Новые задания и вызовы приостанавливаются для этого сервера до успешной
синхронизации. При замене ключа HTTP или изменении его передачи при чтении
каталога сохранённый список сбрасывается. Ранее сохранённые HTTP-каталоги
без отметки о полноте проходят повторное чтение до выдачи. Фоновый опрос
обрабатывает до десяти серверов за проход, возвращаясь к ошибкам по времени
последней попытки. Для [изолированных профилей](./isolated-tool-execution.md#проверка-старого-профиля)
может понадобиться ручная сверка.

Редактор передаёт `settingsRevision` из карточки как `expectedSettingsRevision`
в PATCH. Если другой оператор уже изменил настройки, ответ будет
`409 MCP_SETTINGS_CONFLICT`. Скопируйте свои изменения из оставшейся открытой
формы, закройте её и откройте заново, чтобы сверить с новой версией.
Интеграциям с PATCH стоит передавать ту же ревизию. Без неё остаётся
только проверка на изменения во время самого запроса.

## Текущие границы

- только `tools/list` и `tools/call`; resources/prompts пока не проксируются;
- только закреплённая современная ревизия `2026-07-28`, без silent downgrade;
- `input_required` не выполняется автоматически: интерактивные elicitation/sampling flows отклоняются;
- schema передаётся model server как OpenAI-compatible function definition; выбранная модель должна поддерживать tool calling;
- реплики с общей PostgreSQL могут одновременно запросить каталог. Условная запись отклоняет устаревший ответ. Координация единственного опроса для всех реплик пока отсутствует.

Эти ограничения намеренные: MCP-контур даёт управляемые tools без появления удалённого shell, неявной OAuth-сессии или второго источника durable state.
