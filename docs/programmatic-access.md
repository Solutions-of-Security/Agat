# Вызов Agat через CLI, MCP и API

Agat принимает программные вызовы от пользователя или сервисной учётной записи
с теми же ролями и проектами, что и веб-интерфейс. CLI и входящий MCP используют
REST API coordinator. Проверка прав остаётся на backend при каждом запросе.
Архитектурное решение описано в [ADR-024](./adr-024-programmatic-access.md).

## Подключение и роли

- В профиле с [Keycloak](./identity-and-gateway.md) используйте access token от
  `agat-web` после входа по Authorization Code с PKCE. Сервисный confidential
  client должен выдавать роли Agat, `agat_projects` и audience из `AGAT_OIDC_CLIENT_ID`.
- В профиле `AGAT_AUTH_MODE=local` передайте индивидуальный API credential как
  bearer. Coordinator пересекает актуальные роли и проекты с grants и scopes
  самого credential. Правила выдачи описаны в [локальных идентичностях](./local-identities.md).

Получение и обновление токенов выполняются отдельно от CLI и MCP.

Проверку пяти ролей с локальным Keycloak можно повторить командой
`npm run test:keycloak --workspace @agat/coordinator`. Результаты и условия
прогона описаны в [руководстве по интеграционным проверкам](./integration-ci.md).

Предпочтительно передавать путь к файлу access token, доступному только владельцу
(`chmod 600`). Клиент перечитывает файл перед каждым HTTP-запросом: внешний
процесс обновления токена может заменить его без перезапуска MCP. Также
поддерживается `AGAT_ACCESS_TOKEN`; аргумента с самим секретом в CLI нет.

| Операции | admin | designer | operator | viewer | auditor |
| --- | --- | --- | --- | --- | --- |
| Состояние, списки, результаты, trace, ожидающие согласования | да | да | да | да | да |
| Запуск, replay и отмена задач/процессов | да | да | да | — | — |
| Создание агентов, редактирование и публикация процессов | да | да | — | — | — |
| Решения stage/MCP approval | да | — | да | — | — |
| Экспорт базы знаний | да | да | — | — | да |
| Создание проектов и изменение scheduler | да | — | — | — | — |

Роли объединяются. В OIDC `X-Agat-Project-Id` должен входить в `agat_projects`,
если у пользователя отсутствует `admin`. В режиме `local` проект должен быть
разрешён пользователю и ключу. Чужой ID в активном проекте возвращает `404`,
выбор недоступного проекта возвращает `403`. Backend повторяет проверку на
каждой операции, в том числе после чтения каталога.

В legacy-режиме программный каталог и чувствительные действия требуют
`X-Agat-Admin-Token`, когда настроен `AGAT_ADMIN_TOKEN`. Локальный режим без
этого токена действует в пределах legacy loopback профиля.

## CLI

Из корня репозитория после установки Node.js 24:

```bash
npm ci
npm run build

export AGAT_URL=https://agat.example
export AGAT_PROJECT_ID=research
export AGAT_ACCESS_TOKEN_FILE=/absolute/path/to/access-token

npm run --silent agat -- capabilities
npm run --silent agat -- agents list
npm run --silent agat -- run --agent AGENT_ID --input @input.txt --name "Проверка документа"
npm run --silent agat -- runs get RUN_ID
npm run --silent agat -- processes list
npm run --silent agat -- processes start PROCESS_ID --data '{"input":"Подготовить отчёт"}'
npm run --silent agat -- instances get INSTANCE_ID
```

`agat` также доступен как workspace executable через `npx --no-install agat`
после сборки. В режиме разработки используйте `npm run --silent agat:dev -- …`.
Прямой entry point: `node apps/coordinator/dist/cli.js`.

`--url`, `--project`, `--token-file`, `--timeout` переопределяют переменные
окружения. `AGAT_CLIENT_TIMEOUT_MS` задаёт таймаут одного запроса, по умолчанию
30 секунд, диапазон 100–300000 мс. Для legacy-режима предусмотрены
`AGAT_ADMIN_TOKEN_FILE`, `--admin-token-file` и `AGAT_ADMIN_TOKEN`. Bearer имеет
приоритет над legacy-переменными окружения; явно смешивать два вида credentials
нельзя. Удалённый URL требует HTTPS; HTTP разрешён для loopback. URL может
включать префикс reverse proxy, но не credentials, query или fragment.

Основные ресурсы: `agents`, `runs`, `processes`, `instances`, `approvals`,
`projects`, `templates`, `knowledge`, `fleet`. Точные действия, пути, роли и
`inputSchema` возвращает `capabilities`. Именованный вызов имеет форму:

```bash
node apps/coordinator/dist/cli.js call runs.create --data @operation.json
```

`operation.json`:

```json
{
  "body": {
    "name": "Разбор документа",
    "input": "Текст документа",
    "agentIds": ["AGENT_ID"]
  }
}
```

Для команд вида `processes start PROCESS_ID --data …` CLI сам оборачивает JSON
в `body`, а ID — в `id`. `--data @file.json` читает JSON из файла, `--data -`
читает stdin. `--input @file.txt` читает текст задачи. Для именованных команд передавайте объект JSON. Явный `null` считается ошибкой аргументов. Команда `run` требует
явных `--agent` и `--input`; несколько `--agent` задают цепочку.

Для версии процесса с [политикой sensitive-v1](./request-data-routing/README.md)
можно добавить в тело запуска `inputIsPublic` и `dataCategories`. Например,
`{"input":"Учебный пример","version":1,"inputIsPublic":false,"dataCategories":["commercial"]}`
ограничивает выбор внутренними моделями с нужным допуском. Публичность
охватывает также загруженные файлы. Для обычных версий исключите оба поля.

Для запуска `processes.start` можно передать текст, файлы или оба вида данных.
Например, `agat processes start PROCESS_ID --data @start.json` принимает файл `start.json`
с таким содержимым.

```json
{"files":[{"name":"source.txt","contentBase64":"SGVsbG8="}]}
```

В MCP передайте тот же объект в `body` инструмента `agat_processes_start` вместе с
аргументом `id`. Допускается до 20 файлов суммарным размером до 5 МиБ до кодирования.
Для долгого распознавания PDF можно увеличить таймаут клиента через `--timeout 150000`.
После таймаута проверьте список запусков перед повторной отправкой.

JSON dashboard API, для которого нет именованной команды, доступен через `api`:

```bash
node apps/coordinator/dist/cli.js api GET /deployment
node apps/coordinator/dist/cli.js api POST /knowledge/collections --data @collection.json
node apps/coordinator/dist/cli.js api GET /openapi.json
```

Путь задаётся относительно `/api/v1`; допускается и полный путь с этим
префиксом. Произвольные URL, custom headers, worker/enrollment/internal API
недоступны. Бинарные загрузки, BPMN XML и SSE используйте через обычный HTTP API;
команда `api` работает с JSON. Доступны в том числе `/deployment`, решения и экспорт отчётов через `/artifacts/:id/…` и задачи `/report-rework-tasks/:id`. Ответ клиента ограничен 8 МиБ.

Успешный JSON выводится в stdout; ошибки в формате `{"error":…}` — в stderr.
Коды выхода: `0` — успех, `2` — аргументы/конфигурация, `3` — аутентификация,
`4` — запрет доступа, `5` — объект не найден, `1` — остальные ошибки.

### Публикация проверенного черновика

Проектировщик и администратор могут [сверить ревизию](./api.md#процессы)
перед сохранением и публикацией. Сначала обновите **все** реплики
координатора. Старые версии игнорируют новое поле. Именованные команды
проверяют поддержку поля через `capabilities` и при её отсутствии
останавливаются с `UNSUPPORTED_OPERATION`. Проверка одной реплики
не гарантирует, что запрос на запись попадёт на такую же версию.
При прямом вызове `agat api` или `agat_api` этой проверки поля нет.

1. Получите процесс командой `agat processes get PROCESS_ID`. Проверьте
   `draftGraph` и сохраните `draftRevision` вместе с этой копией.
2. Если меняете процесс, подготовьте `edit.json` с полями `name`,
   `description`, `graph` (из отредактированного `draftGraph`),
   `isTemplate` и `expectedDraftRevision` (из шага 1).
   Выполните `agat processes update PROCESS_ID --data @edit.json`.
3. Для публикации возьмите `draftRevision` из ответа на сохранение,
   а без изменений — из шага 1. В `publish.json` положите один объект
   `{"expectedDraftRevision":"РЕВИЗИЯ"}`, заменив `РЕВИЗИЯ` на полученные
   64 символа. Выполните `agat processes publish PROCESS_ID --data @publish.json`.

У инструментов `agat_processes_update` и `agat_processes_publish`
тот же JSON передаётся в `body`, рядом с `id` процесса. При конфликте
проверьте код `PROCESS_DRAFT_CONFLICT` и статус 409. Сопоставьте обе копии,
перенесите нужные правки и повторно проверьте граф. Автоматическая замена
ревизии и повтор прежней команды могут затереть работу коллеги.

Совместимый вызов `agat processes publish PROCESS_ID` или MCP с одним `id`
публикует текущий черновик без сравнения. Если тело именованной команды
публикации передано, оно должно содержать ревизию. Пустой объект и
`null` вызовут ошибку.

## Входящий MCP

Команда `agat mcp` запускает MCP-сервер по **stdio**. Он подключается к локальному
или удалённому coordinator через API. Пример конфигурации MCP-клиента:

```json
{
  "mcpServers": {
    "agat": {
      "command": "node",
      "args": ["/absolute/path/to/Agat/apps/coordinator/dist/cli.js", "mcp"],
      "env": {
        "AGAT_URL": "https://agat.example",
        "AGAT_PROJECT_ID": "research",
        "AGAT_ACCESS_TOKEN_FILE": "/absolute/path/to/access-token"
      }
    }
  }
}
```

Запускайте прямой Node entry point: служебные сообщения `npm run` могут нарушить
stdio-протокол. Сервер использует официальный `@modelcontextprotocol/server`
2.0.0 и поддерживает legacy handshake и протокол `2026-07-28`.

Именованные инструменты: `agat_agents_list`, `agat_runs_create`, `agat_runs_get`,
`agat_processes_start`, `agat_instances_get`, `agat_approvals_list`,
`agat_approvals_decide` и остальные операции каталога. Точки и дефисы в имени
операции заменяются на `_`, добавляется префикс `agat_`. Аргументы соответствуют
`inputSchema`: например, `{"id":"PROCESS_ID","body":{"input":"Задача"}}`.

`tools/list` каждый раз получает текущие права и показывает разрешённые
именованные инструменты. Универсальный инструмент `agat_api` принимает
`method`, `path`, необязательный `body` и позволяет обращаться к остальному
JSON dashboard API. Его доступность не означает права на любой метод: например,
`viewer` получит `403` при `POST /runs`. У инструмента нет аргументов для
credentials, роли, заголовков или проекта; они фиксируются конфигурацией процесса.
Токен проверяется backend и при прямом вызове скрытого именованного инструмента.
Ошибки выполнения возвращаются с `isError: true` и кодом/HTTP status.

Входящий MCP отличается от [MCP gateway](./mcp-gateway.md), который позволяет
агентам Agat обращаться к внешним инструментам. Включение входящего MCP не
включает outbound MCP, не меняет sandbox policy и не снимает four-eyes approvals.
Удалённый Streamable HTTP MCP endpoint в coordinator этим изменением не добавлен;
для удалённого Agat используется stdio bridge с HTTPS API.

## REST API и контракт

Полный справочник: [HTTP API](./api.md). Программный контур добавляет:

| Метод и путь | Ответ |
| --- | --- |
| `GET /api/v1/capabilities` | `schemaVersion: 1`, `subject`, активный `projectId`, роли и доступные именованные операции |
| `GET /api/v1/openapi.json` | OpenAPI 3.1 для именованных операций, отфильтрованный по ролям |
| `GET /api/v1/runs` | `{ "runs": […] }`, до 100 записей в порядке dashboard |
| `GET /api/v1/approvals` | `{ "approvals": […] }`, ожидающие stage/MCP approvals активного проекта |

OpenAPI строится из того же каталога, что CLI и MCP. Это контракт именованного
контура вызова; остальные dashboard endpoints описаны в полном справочнике.
Новые endpoints используют `Cache-Control: no-store`; каталоги не содержат
токенов или секретов. В legacy-режиме discovery и OpenAPI требуют admin token,
если он настроен, чтобы не объявлять полномочия неподтверждённому клиенту.

```bash
curl --fail-with-body https://agat.example/api/v1/runs \
  -H "Authorization: Bearer ${AGAT_ACCESS_TOKEN}" \
  -H 'X-Agat-Project-Id: research' \
  -H 'Content-Type: application/json' \
  --data @run.json
```

`run.json` содержит обычное тело REST: `name`, `input`, `agentIds`, без обёртки
`body`. Для получения результата используйте `GET /api/v1/runs/RUN_ID`, для
процесса — `GET /api/v1/process-instances/INSTANCE_ID`.

## Выполнение, ошибки и повторные вызовы

Создание задачи или запуск процесса возвращает устойчивый ID сразу; завершение
HTTP/MCP-запроса не означает завершения LLM. Статус и сохранённый результат
находятся в существующем state store. CLI/MCP не создают отдельной очереди,
базы или runtime; сохраняются проверки readiness, Temporal и политики данных.

Клиент не повторяет мутации автоматически. Обычные `POST /runs` и ручной
`/processes/:id/start` не обещают дедупликацию: повтор может создать вторую задачу.
После таймаута, разрыва соединения или ответа с неизвестным результатом сначала
проверьте списки/статус. Для существующего webhook/scheduled-start контракта
используются его отдельные правила идемпотентности.

Отмена MCP-запроса прерывает ожидание HTTP, но уже принятая задача может продолжать
работать. Для её остановки нужен отдельный авторизованный `runs.cancel` или
`instances.cancel`. Read-запросы можно повторять после устранения ошибки.
`401` требует обновления токена, `403` — проверки назначения ролей/проекта,
`409` — устранения конфликта/readiness, `503` — проверки зависимости и статуса задачи.

Результаты LLM, документы, входные данные и экспорт Knowledge имеют прежнюю
чувствительность. Стандартный stdout MCP содержит только протокол; транспортные
ошибки не выводят URL с секретами или заголовки. Серверные события и approval
audit создаются существующими обработчиками от подтверждённого subject.

## Проверки и эксплуатация

Новые проверки входят в обычный `npm run test:coordinator`:

```bash
node --import tsx --test apps/coordinator/test/api-client.test.ts \
  apps/coordinator/test/programmatic-access-http.test.ts \
  apps/coordinator/test/programmatic-clients.test.ts
```

Покрыты все пять ролей на реальном HTTP backend, запреты прямых вызовов,
поддельные role/admin headers, изоляция проектов, истёкший токен, CLI subprocess,
MCP subprocess с legacy и современным протоколом, смена роли через token file,
process approval, запрет произвольного URL/redirect и отсутствие автоматического retry.
Эти тесты не требуют модели; качество LLM и production OIDC/HA проверяются
существующими отдельными процедурами.

Новых сетевых портов и таблиц нет. Обновление поставляется обычной сборкой
coordinator; откат CLI/MCP заключается в возврате предыдущей сборки и отключении
команды MCP у клиента. Версии ролей, схемы state store и настроек runtime не меняются.

Отдельный набор с реальным Keycloak проверяет пять ролей через все три канала,
выбор проекта, обращение к чужим объектам и привязку согласования к `sub`.
Команда и условия успеха описаны в [интеграционных проверках](./integration-ci.md).
