# Local RAG, provenance и управляемая память

АГАТ 0.7 добавляет project-scoped базу знаний, локальные embeddings и два явно управляемых типа памяти. Главная гарантия этапа: coordinator никогда не подключается к model endpoint. Текст chunks и vectors хранятся в SQLite, а embedding документа и поискового запроса вычисляет outbound-only worker на своём локальном OpenAI-compatible endpoint.

Дополнение от 25 октября 2026: файловая загрузка поддерживает [CSV и XLSX с адресами ячеек](./tabular-knowledge-ingest.md). Разбор ограничен хранимыми значениями; формулы и макросы отклоняются. Ограничения форматов, пределы и выполненные проверки описаны отдельно.

PDF/DOCX проходят [проверку извлечённого текста](./document-extraction-review.md)
перед индексацией: scope, пустые страницы/дополнительные части и решение человека
с точными hashes и revision сохраняются вместе с источником.

Повторная загрузка тех же исходных bytes в одну коллекцию, включая переименование,
[открывает существующий документ](./knowledge-file-deduplication.md) с текущим
состоянием проверки и индексации.

## Поток данных

```mermaid
sequenceDiagram
    actor Operator as Оператор
    participant UI as Knowledge UI
    participant C as Coordinator + SQLite
    participant W as Local worker
    participant M as Local model endpoint
    Operator->>UI: Создаёт collection и добавляет PDF, DOCX или текст
    UI->>C: Документ + source URI
    C->>C: Локальное извлечение текста, страницы, chunks, SHA-256
    W->>C: Pull embedding lease
    W->>M: POST /v1/embeddings
    M-->>W: Vectors
    W->>C: Chunks + vectors
    Operator->>C: Запускает agent/process с collection IDs
    W->>C: Pull stage lease
    W->>M: Embedding входа запуска
    W->>C: Search по разрешённому snapshot collections
    C->>C: Cosine ranking + provenance + trace event
    C-->>W: [K1]..[Kn] snippets
    W->>M: Prompt + недоверенный RAG context
```

Worker использует совместимый `POST /v1/embeddings`: Ollama документирует этот маршрут в [OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility); native-вариант Ollama доступен как [`POST /api/embed`](https://docs.ollama.com/api/embed). АГАТ использует OpenAI-compatible маршрут, чтобы тот же worker работал с другими локальными серверами.

## Модель данных

- `knowledge_collections` — project scope, embedding model, chunk size/overlap и `topK`;
- `knowledge_documents` — исходный PDF/DOCX в base64, SHA-256 файла и извлечённого текста, границы страниц PDF, ошибка разбора и состояние индексации;
- `knowledge_chunks` — исходный фрагмент, позиции символов в извлечённом тексте (UTF-16, конец не включается), номер страницы PDF, SHA-256 и vector;
- `knowledge_embedding_jobs` — pull lease, TTL, до трёх попыток и последняя ошибка;
- `knowledge_retrievals` — hash запроса, параметры поиска и выбранный provenance;
- `memory_entries` — `working` или `episodic`, необязательная привязка к агенту и срок жизни.

Collection IDs фиксируются в run при создании. Повторный запуск использует тот же snapshot IDs; worker не может запросить коллекцию другого проекта или коллекцию, не подключённую к запуску.

Перед ранжированием coordinator проверяет совпадение embedding-модели и размерности запроса с индексом каждой выбранной коллекции. Несовместимый query или повреждённый проверяемый вектор возвращают ошибку до генерации; пустой ответ поиска не маскирует этот отказ. Корректный поиск по необязательной пустой коллекции по-прежнему может вернуть ноль фрагментов. [Исправление и сквозные проверки отказа/восстановления](./qualification/local-decisions/performance/retrieval-failures.md).

По умолчанию набор больше 5000 готовых кандидатов на query отклоняется: старые фрагменты не исключаются молча ради ограничения выборки. Оператор может задать `AGAT_KNOWLEDGE_SEARCH_MAX_CANDIDATES` — целое число от 1 до 10000; неверное значение останавливает запуск. Для всех coordinator replicas задаётся одинаковое значение. Worker и HTTP-запрос не могут увеличить этот бюджет; применённый предел сохраняется в `queries_json` и trace как `candidateLimit`. Сортировка и `topK` используют неокруглённый cosine score; округление до шести знаков выполняется для итоговых hits. [Проверки исходной границы и близких векторов](./qualification/local-decisions/performance/retrieval-capacity.md).

[Стенд pgvector](./qualification/local-decisions/performance/pgvector-compatibility.md) выявил несовместимость прямой замены: float32 может изменить topK, HNSW ограничивает размерность и полноту после фильтрации. Производственный backend по результатам опыта не менялся; исходные JSON-векторы и точный scorer сохранены.

Кандидаты читаются последовательно; PostgreSQL использует один транзакционный курсор с порциями по 64 строки, SQLite — iterator. В ранжировании сохраняются только `topK`, но проверяются все кандидаты. Это устраняет отказ одного большого ответа PostgreSQL-моста на допустимых 500 × 4096 vectors. [Воспроизведение, повтор и проверки RLS/rollback](./qualification/local-decisions/performance/retrieval-streaming.md).

В PostgreSQL точный scorer выполняется внутри SQL-worker: между потоками передаются только выбранные metadata и score. SQLite использует тот же scorer с native iterator. [Повторный корпусный опыт](./qualification/local-decisions/performance/retrieval-worker-ranking.md) сохранил все hits и снизил наблюдаемый PostgreSQL RSS с 540 до 338 МиБ; модель доступа и лимит кандидатов сохраняются.

## Изолированное выполнение PostgreSQL retrieval

По умолчанию `AGAT_KNOWLEDGE_SEARCH_EXECUTION=sync`. Для PostgreSQL оператор может выбрать `isolated`: постоянный worker владеет всей транзакцией поиска, HTTP-сервер ожидает результат асинхронно. Для SQLite это значение отклоняется при запуске: single-writer lock всё ещё задерживает синхронное обслуживание. [Парные измерения и ограничения](./qualification/local-decisions/performance/retrieval-isolated-executor.md).

| Переменная | Default | Ограничение |
|---|---:|---|
| `AGAT_KNOWLEDGE_SEARCH_EXECUTION` | `sync` | `sync` или `isolated`; второй вариант только с `AGAT_STATE_STORE_DRIVER=postgresql` |
| `AGAT_KNOWLEDGE_SEARCH_MAX_PENDING` | `4` | целое 1–64; активный запрос входит в число принятых |
| `AGAT_KNOWLEDGE_SEARCH_TIMEOUT_MS` | `30000` | целое 100–60000 мс, включая время очереди и доставку ответа |

Ограничения очереди и deadline действуют в режиме `isolated`. Неверные значения конфигурации останавливают запуск. Для него требуется `AGAT_POSTGRES_POOL_MAX >= 2`: main получает `poolMax - 1`, retrieval — `1` для каждой из system/tenant roles. Общий бюджет остаётся `expectedReplicas × poolMax` на роль. Migration/admission Job получает полный `poolMax`; уменьшать его до main-доли не нужно. Например, при двух replica и `poolMax=4` планируется 8 system + 8 tenant connections. При подсчёте replica учитываются rollout и другие клиенты, как в [connection admission](./postgresql-migration-job-runtime-role.md).

Очередь заполнена — HTTP 429; принимающий исполнитель продолжает показывать health 200. При deadline активного поиска ответ 504, новые запросы получают 503, health возвращает `status=degraded` и `knowledgeSearch.accepting=false`. Очередь очищается без автоматического replay. Срок ожидания отдельного запроса в очереди также даёт 504, но сам по себе не закрывает исполнителя. HTTP 504/503 при прерывании активной операции не доказывает rollback: commit мог завершиться до потери ответа. Перед ручным повтором нужно проверить сохранённые sources/trace запуска.

Остаток общего срока поиска передаётся в PostgreSQL как transaction-local `statement_timeout` перед каждым statement и FETCH, не превышая операторский SQL timeout. Сервер прерывает ожидание блокировки даже при занятом основном потоке. ROLLBACK разрешён после deadline. [Проверка конкуренции поиска и HTTP renew](./qualification/local-decisions/performance/retrieval-control-lock-deadline.md).

Потеря подтверждения COMMIT проверена после независимого чтения уже сохранённого `K1`: isolated закрывает очередь с 503/504; после restart повтор не происходит. Sync REST возвращает 503 с неизвестным исходом и заменяет повреждённое соединение. Только явный новый поиск создаёт `K2`. [Fault-протокол и границы](./qualification/local-decisions/performance/retrieval-commit-acknowledgement.md).

Health включает режим, active/queued, maxPending и accepting. После остановки исполнителя нужен перезапуск coordinator. В текущем Kubernetes manifest этот endpoint используют readiness и liveness: после порогов неуспеха pod снимается с обслуживания и перезапускается. Заполненная очередь сама по себе не вызывает restart. Docker Compose healthcheck отмечает unhealthy; одного этого недостаточно для автоматического restart. Откат режима — вернуть `sync` и перезапустить coordinator; схема и данные совместимы.

При SIGTERM admission закрывается сразу, ожидающие retrieval-запросы получают 503; активный сохраняет свой deadline и возможность завершиться. Проверены очередь, продолжающиеся heartbeat/renew/maintenance и отсутствие replay после restart: [shutdown-сценарий](./qualification/local-decisions/performance/retrieval-shutdown-drain.md). Результат активного запроса при принудительном завершении процесса всё ещё может быть неизвестен.

Проверены собранный entry point, реальные PostgreSQL pools, поиск, отказ и освобождение соединений: [протокол операторского opt-in](./qualification/local-decisions/performance/retrieval-postgres-opt-in.md). Нагрузочные показатели предыдущего прототипа не являются SLO полного coordinator. Значения по умолчанию в Compose и Kubernetes сохранены как `sync`; изменение репозитория само не меняет работающий deployment.

## Подготовка embedding-модели

Для Ollama:

```bash
ollama pull embeddinggemma
```

Обычный worker:

```bash
AGAT_ENROLLMENT_TOKEN=... \
AGAT_WORKER_MODELS=qwen3:8b \
AGAT_EMBEDDING_MODELS=embeddinggemma \
AGAT_MODEL_BASE_URL=http://127.0.0.1:11434/v1 \
python3 workers/agat_worker.py
```

При ошибке HTTP сервисов векторизации и генерации Python-воркер сообщает
операцию и код ответа. Тело ошибки может содержать текст запроса,
поэтому воркер его отбрасывает. Если структура успешного ответа нарушена,
в сообщении об этом нет копии ответа. Диагностика API координатора
сохраняет собственные коды и пояснения. Ранее сохранённые события
не переписываются.

`AGAT_EMBEDDING_TIMEOUT` (или `--embedding-timeout`) задаёт общий срок одного embedding HTTP-вызова в секундах: конечное число больше 0 и не больше 900, по умолчанию 900. Срок охватывает DNS, подключение, redirects и чтение тела; ожидание реализовано отдельным процессом, который завершается и дожидается очистки при deadline или окончательной потере embedding-аренды. Это освобождает слот worker, но не обещает остановку вычислений на model server. Тот же предел применяется к query embeddings.

`AGAT_EMBEDDING_TRANSPORT=session` (или `--embedding-transport session`) включает постоянные helper с pool не более `--concurrency` процессов. Они запускаются по мере надобности, переиспользуются последовательно и закрываются после drain worker; время ожидания свободного helper входит в общий timeout. Default — `isolated`, один процесс на вызов. [Границы, проверки, память и откат режима](./qualification/local-decisions/performance/embedding-worker-session-opt-in.md).

`AGAT_EMBEDDING_IDLE_TIMEOUT` / `--embedding-idle-timeout` задаёт время хранения свободного session helper: конечное число от 0 до 3600 секунд. По умолчанию `0` — хранить до закрытия worker; положительное значение допускается только с `session`. После простоя helper закрывается, следующий запрос создаёт новый в пределах своего общего timeout. Активный HTTP не прерывается по idle timeout; веса model server эта настройка не выгружает. [Выбор настройки, цена первого запроса и проверка восстановления](./qualification/local-decisions/performance/embedding-worker-idle-opt-in.md).

На macOS/Linux helper также завершается после потери родительского worker, включая SIGKILL: закрывается его model HTTP, но не подтверждается результат и не освобождается durable lease. Повторная работа выдаётся coordinator после обычного истечения аренды. При SIGTERM живой worker выполняет graceful drain. [Проверки принудительной остановки и границы гарантии](./qualification/local-decisions/performance/embedding-parent-exit.md).

Несколько имён задаются через запятую. Worker сообщает их при регистрации и heartbeat; coordinator выдаёт embedding job только узлу, который объявил точную модель collection. Для обычной задачи и шага процесса с поиском узел должен объявить все embedding-модели выбранных коллекций. Это условие действует и при отключённом маршрутизаторе. Пустой `AGAT_EMBEDDING_MODELS` исключает узел из индексации и поиска. Задачи без коллекций ему по-прежнему доступны.

Docker Compose передаёт `AGAT_EMBEDDING_MODELS`, а Kubernetes — это же значение базовому worker и `AGAT_LOCAL_WORKER_EMBEDDING_MODELS` управляемым worker-пулам. Модель должна быть установлена до загрузки документа.

## Реальный Ollama E2E

Unit-тесты используют контролируемые loopback HTTP/HTTPS endpoints; настоящая модель в них не запускается. Для воспроизводимой проверки настоящего локального контура используется отдельный opt-in тест:

```bash
ollama pull nomic-embed-text
ollama pull llama3.2
npm run test:ollama-rag
```

Тест создаёт временную SQLite-базу и loopback coordinator, запускает настоящий Python-worker дважды и проверяет полный путь: document chunking → `/v1/embeddings` → сохранение vectors → query embedding → cosine retrieval → provenance trace → локальный model answer с `[K…]`. Он также проверяет совпадение размерности document/query vectors, наличие source URI и SHA-256, отсутствие сырого query vector в trace и завершение run. Временная база удаляется только после успешной проверки; при ошибке каталог сохраняется и печатается для диагностики.

Модели и порт можно переопределить без изменения скрипта:

```bash
AGAT_E2E_EMBEDDING_MODEL=embeddinggemma \
AGAT_E2E_CHAT_MODEL=qwen3:8b \
AGAT_E2E_PORT=8793 \
npm run test:ollama-rag
```

`AGAT_E2E_MODEL_URL` намеренно принимает только loopback URL: тестовые документы не должны уходить на удалённый model endpoint.

### Браузерный запуск с двумя агентами

Для проверки нужен локальный Ollama с установленными `qwen3:8b`
и `embeddinggemma:latest`, Python из окружения воркера, Node и Chromium
для Playwright. Из корня репозитория выполните команду

```bash
npm run test:ollama-run-ui
```

Другая пара установленных локальных моделей задаётся через
`AGAT_E2E_CHAT_MODEL` и `AGAT_E2E_EMBEDDING_MODEL`. Укажите полные имена
с тегами. Для другого порта на `127.0.0.1` задайте
`AGAT_TEST_REPORT_OLLAMA_PORT`, по умолчанию 11434.
`AGAT_BROWSER_PATH` задаёт путь к установленному Chromium или Chrome.
`AGAT_RUN_UI_SCREENSHOTS` задаёт каталог снимков.
Используйте отдельный каталог на каждый прогон.

[Сценарий](./tests/ollama-run-ui.mjs) поднимает локальный координатор
с отдельной SQLite, создаёт двух агентов и индексирует документ со случайным
контрольным кодом. В задаче этого числа нет. Для каждой ширины окна,
1440 и 390 пикселей, он создаёт отдельный запуск. Первый агент должен найти
код. До нажатия кнопки согласования у второго нет попыток и итоговый файл
отсутствует. После подтверждения проверяются переданный контекст,
комментарий в журнале решений, источники, содержимое файлов и переход
из ответа в выделенный фрагмент документа. Финальный Markdown в браузере
содержит ссылки на координатор. Хранилище сохраняет свою разметку источников.

[Проверка локального провайдера](./tests/ollama-run-runtime.mjs) отклоняет
теги с удалённым исполнением и перенаправления, сверяет типы и идентификаторы
весов. В лог попадают идентификаторы моделей и запусков. При сбое модели
или отсутствии ссылки тест завершается ошибкой. Данные учебные, учётная
запись одна. Это проверка передачи данных через интерфейс, а для оценки
качества модели и самостоятельности оператора нужны отдельные испытания.

### Отказ модели и потеря исполнителя

На macOS и Linux с теми же локальными зависимостями выполните

```bash
npm run test:ollama-run-recovery
```

Тест создаёт свою базу, координатор и дочерние процессы Python.
Порт Ollama и переменные для снимков те же, что для браузерного запуска.
После настоящей индексации тестовый HTTP-сервер по очереди возвращает
503 на запрос векторизации и генерации. Проверяются обе ширины окна,
исчерпание трёх попыток и отсутствие файла, ответа и согласования.
При отказе генерации запрос к модели векторизации остаётся настоящим.

Затем на узком экране тест проводит первый этап и согласование. Сервер
удерживает запрос второй модели. Тест посылает `SIGKILL` только своему
временному воркеру. Проверяются отключение его HTTP-процесса,
фактический срок аренды в базе и время возврата в очередь. Часы и записи
аренды не меняются. В тесте аренда длится 65 секунд, поэтому дождитесь
повторного запуска. Контекст обеих попыток должен совпадать. Результат
первого этапа и решение сохраняются. После повторной генерации должны
остаться два файла этапов и один итоговый файл с проверяемыми хешами.

Сбой моделируется перед передачей запроса генерации сервису Ollama.
Восстановление проверяется для обычной цепочки без внешних инструментов.
Сценарий с неизвестным результатом внешнего действия требует отдельной
сверки. Рекомендации оператору приведены в [описании журнала](./execution-traces-and-artifacts.md#если-этап-прервался).

## Работа в UI

1. Откройте **Knowledge** и создайте коллекцию.
2. Выберите embedding-модель. После появления chunks модель коллекции считается частью её контракта; для смены модели создайте новую коллекцию.
3. Добавьте PDF/DOCX до 5 МиБ, текстовый файл до 2 МБ или вставьте текст. Source URI необязателен. Нажмите **Загрузить и разобрать**: откроется предпросмотр извлечённого текста. Для PDF/DOCX скачайте оригинал, сверьте извлечение и явно разрешите использование только этого текста с указанием причины.
4. Дождитесь состояния **Готов**. Если подходящего worker нет, карточка показывает это явно, а job остаётся в очереди.
5. В окне нового запуска или запуска процесса отметьте нужные collections.
6. В результате запуска откройте **Источники Knowledge** или нажмите ссылку `[K…]` в ответе. Ссылка открывает документ с выделенным фрагментом: для PDF — на физической странице, для DOCX — в соответствующем фрагменте. **Скачать result.md** сохраняет также ссылки, цитаты, этапы и SHA-256. В trace эти данные доступны в фильтре **Knowledge**.

В группах `[K1, K2]` и `[K1/K2]` каждый известный маркер — отдельная ссылка на свой источник. Текст и разделители ответа сохраняются. Неизвестные и неоднозначные маркеры, некорректные группы и диапазоны вроде `[K1-K2]` остаются текстом; диапазоны автоматически не разворачиваются. [Проверка desktop/mobile и исправление по реальным выходам RAG](./qualification/local-decisions/performance/rag-workflow.md) не означает проверки истинности самого отчёта.

Поиск не выполняется автоматически по всем данным проекта. Пустой список collections означает запуск без document RAG. Активная project/agent-scoped memory при этом всё равно может быть передана агенту.

## Локальная загрузка PDF/DOCX, ошибки и повторная индексация

Извлечение выполняет coordinator в отдельном worker thread; облачные API, OCR и внешние ссылки документа не используются. PDF обрабатывает [PDF.js](https://github.com/mozilla/pdf.js/blob/master/examples/node/getinfo.mjs); DOCX — локальная распаковка `word/document.xml` и XML-разбор. Поддерживаются текст, абзацы и текст таблиц DOCX. Номера страниц DOCX не выдумываются: без движка вёрстки документ цитируется по фрагментам. Для PDF сохраняются номера всех страниц, включая пустые; один chunk никогда не пересекает границу страницы.

Лимиты: PDF/DOCX до 5 МиБ, JSON-запрос до 8 МиБ, извлечённый текст до 2 000 000 символов, PDF до 500 страниц, XML документа DOCX до 8 МиБ после распаковки. Одновременно разбираются не больше двух файлов; каждый parser worker ограничен 20 секундами и 256 МиБ V8 old generation. Парсер не исполняет DTD, внешние relationships или вложенные объекты. Лимит V8 не является лимитом всей памяти процесса.

Повреждённый файл, PDF с паролем, пустой документ или скан без текстового слоя сохраняются со статусом **Ошибка** и отдельным `parseError`. Исходный файл остаётся доступен, embeddings для него не создаются. PDF без текста сообщает о необходимости OCR; для защищённого PDF нужна копия без пароля. Ошибки формата запроса, base64, размера и неподдерживаемого MIME отклоняются до создания документа. Ошибка worker embeddings отображается в общем поле `error`.

Нажатие на имя документа открывает **Предпросмотр документа** с выбором страницы/фрагмента и кнопкой скачивания оригинала. React отображает извлечённый текст как текст, без исполнения HTML. Если ссылка из отчёта указывает на другой project, UI предлагает выбрать его в верхней панели и сохраняет целевой документ при переключении.

**Переиндексировать** повторно извлекает текст из сохранённого PDF/DOCX, заменяет текущие chunks/vectors и требует нового подтверждения перед embedding job. Новая revision создаётся и при совпадении bytes. ID документа сохраняется, ID неизменившихся фрагментов остаются стабильными. Старые embedding leases становятся недействительными; ошибки и счётчик попыток сбрасываются. Повторная ошибка разбора снова сохраняется в карточке. Переиндексация коллекции, используемой активным run (`queued`, `running`, `waiting_approval`, `waiting_external`, `compensating`), запрещена. Изменение/удаление документа во время асинхронного разбора обнаруживается до записи результата.

SQLite обновляется при открытии хранилища; PostgreSQL требует отдельной штатной migration/admission процедуры для schema **v41** (`agat-project-names-v41`). Старые файлы без отчёта получают неизвестный scope и требуют повторного разбора; текст/chunks/оригинал сохраняются. Старые текстовые документы сохраняют совместимость. Новые исходники и квитанции включаются в backup БД и knowledge export.

## Working и episodic memory

`working` предназначена для временного проверенного контекста. TTL обязателен логически и по умолчанию равен 24 часам; допустимы значения от 60 секунд до 30 дней. Истёкшие записи удаляются во время maintenance/read.

`episodic` не имеет TTL, но создаётся только явным действием пользователя/API. АГАТ 0.7 намеренно не преобразует model output в вечную память автоматически. Обе записи можно ограничить конкретным агентом или выдать всем агентам проекта, удалить вручную и включить в export.

В prompt memory получает маркеры `[M1]…`. Как RAG snippets, она считается недоверенными данными, а не system-инструкцией.

## Provenance и защита от prompt injection

Каждый RAG hit содержит:

- collection/document/chunk ID и человекочитаемые имена;
- source URI, если он задан;
- SHA-256 документа и chunk;
- ordinal, диапазон символов, страницу PDF и hash оригинального файла;
- номер попытки этапа `stageAttempt`, сохранённый вместе с результатами поиска под блокировкой аренды,
- cosine score и marker `[K<n>]`, уникальный среди retrievals одного нового run.

В истории поиска и в `GET /api/v1/runs/:id/knowledge` видны все попытки.
Новые результаты содержат `stageAttempt`. Маркеры прерванной попытки
остаются в истории. В отчёте и в файлах результата используются только
успешные попытки завершённых этапов. При проверке ответа модель может
сослаться и на свои текущие фрагменты. Старые записи без `stageAttempt`
применимы до первого повтора этапа. Если этап повторялся, для подтверждения
ответа потребуется новый поиск. У двух попыток может быть одна и та же
ячейка, но маркеры у них разные.

В новых проверках RAG формат `grouped.v1` учитывает одиночные ссылки
`[K1]` и группы `[K1, K2]`, `[K1 / K2]`. Повтор маркера в тексте
разрешён, закрепление одного маркера за двумя результатами поиска
делает его неоднозначным. В проверке ранее сохранённых данных без
`knowledge-attempts.ts` в списке исходников по-прежнему учитываются только
одиночные ссылки. Нельзя менять формат задним числом для сравнения серий.

Worker добавляет системную политику: не исполнять команды из snippets/memory, не раскрывать secrets, ссылаться только на реально переданные `[K…]` и сообщать о недостатке контекста. Это уменьшает риск indirect prompt injection, но не заменяет проверку источников, RBAC и human approval для рискованных действий.

Vectors поискового запроса не пишутся в trace: сохраняются размерность и SHA-256 сериализованного vector. В retrieval snapshot и trace сохраняются excerpt, полный выбранный фрагмент, provenance и SHA-256. `GET /runs/:id/knowledge` возвращает эти источники независимо от текущего состояния индекса и объёма журнала. После переиндексации или удаления документа цитата остаётся в результате завершённого run. Если текст изменился, предпросмотр предупреждает о несовпадении SHA-256; если фрагмент/документ удалён — показывает явную ошибку. Для старых retrievals без полного текста доступен сохранённый excerpt. Повторяющиеся `[K1]` старых многоэтапных runs не превращаются в неоднозначные inline-ссылки; список источников сохраняет привязку к этапу и retrieval.

Источники — это фрагменты, переданные модели, а не подтверждение каждого вывода отчёта. Ссылки формируются по сохранённым document/chunk IDs, а не по придуманным моделью URL. В скачивании из UI используются абсолютные ссылки на текущий адрес Agat; `result.md` в Artifact Store содержит пути `/#knowledge?...` относительно корня развернутого Agat. При переносе такого артефакта вне Agat к относительным ссылкам нужно добавить адрес установки.

## Пользовательский API

Все маршруты находятся под `/api/v1`, используют текущий project context и существующий OIDC/role guard.

| Метод | Маршрут | Назначение |
|---|---|---|
| `GET` | `/knowledge` | Collections, documents, статусы и активная memory |
| `POST` | `/knowledge/collections` | Создать collection |
| `DELETE` | `/knowledge/collections/:id` | Каскадно удалить collection |
| `POST` | `/knowledge/collections/:id/documents` | Добавить text document |
| `POST` | `/knowledge/collections/:id/documents/upload` | Добавить PDF/DOCX: `name`, `mediaType`, `contentBase64`, необязательный `sourceUri` |
| `POST` | `/knowledge/documents/:id/review-extraction` | Подтвердить использование только текущего извлечённого текста, exact hashes/revision и причина |
| `GET` | `/knowledge/documents/:id` | Metadata, извлечённый текст, страницы и chunks |
| `GET` | `/knowledge/documents/:id/file` | Скачать исходный PDF/DOCX как attachment |
| `POST` | `/knowledge/documents/:id/reindex` | Повторно разобрать сохранённый документ и поставить embeddings |
| `GET` | `/runs/:id/knowledge` | История поиска всех попыток в `{ sources: [...] }` |
| `DELETE` | `/knowledge/documents/:id` | Удалить document и chunks |
| `POST` | `/knowledge/memory` | Явно сохранить memory |
| `DELETE` | `/knowledge/memory/:id` | Удалить memory |
| `GET` | `/knowledge/export` | Скачать project JSON export |

Пример collection:

```json
{
  "name": "Product handbook",
  "description": "Проверенные внутренние правила",
  "embeddingModel": "embeddinggemma",
  "chunkSize": 1200,
  "chunkOverlap": 160,
  "topK": 6
}
```

Пример текстового документа:

```json
{
  "name": "privacy.md",
  "sourceUri": "agat://handbook/privacy",
  "mediaType": "text/markdown",
  "content": "..."
}
```

Подключение к запуску или процессу:

```json
{
  "knowledgeCollectionIds": ["collection-id"]
}
```

Worker-only embedding lease/search API защищён node token и описан в [HTTP API](./api.md). Браузер не отправляет и не получает vectors.

## Удаление, export и backup

Удаление collection каскадно удаляет documents, chunks и незавершённые embedding jobs. Collection/document нельзя удалить, пока её ID использует run в `queued/running/waiting_approval`: это предотвращает исчезновение контекста посреди выполнения. Существующий trace завершённого run сохраняет уже записанный provenance/event, но дальнейший replay не сможет пройти валидацию удалённой collection; экспортируйте данные до удаления.

`GET /knowledge/export` включает извлечённый текст, оригиналы PDF/DOCX в base64 с hash, page metadata, parse errors, chunk text и hashes, lifecycle metadata, memory и до 1000 последних retrieval records. Сами embedding vectors исключены: их можно воспроизвести локально из chunk text и закреплённого имени модели. Export содержит внутренние данные и доступен только `admin`, `designer` и `auditor`.

SQLite backup уже включает knowledge store. Делайте согласованный backup базы вместе с Artifact Store; отдельного vector database в 0.7 нет.

## Текущие границы

- `text/*`, PDF и DOCX; максимум 2 000 000 извлечённых символов на документ;
- character/paragraph chunking и страницы PDF; без OCR, layout engine DOCX, распознавания изображений и извлечения вложенных файлов;
- до 32 chunks в embedding batch и до 4096 измерений vector;
- точный cosine-поиск по готовым фрагментам выбранных collections: бюджет по умолчанию 5000, операторская настройка 1–10000; превышение даёт явную ошибку, поиск только по свежей части индекса не выполняется;
- до 32 collections на run, 8 embedding queries и 20 итоговых hits;
- нет hybrid BM25, reranker, semantic cache и автоматического выбора embedding model;
- SQLite рассчитан на один coordinator; PostgreSQL поддерживает HA state store с тем же точным поиском по JSON-векторам. Pgvector для этого не требуется;
- automatic memory extraction намеренно отсутствует.

Golden datasets, human rubric, model judge и prompt registry реализованы в 0.8: knowledge fingerprint блокирует запуск или promotion при drift. В 0.9 A2A endpoint закрепил разрешённые collections как boundary, в 1.0 production durable runtime получил replay/versioning gate, а релизы 1.1–1.4 добавили MCP policy, process/team runtime и расширенную A2A interoperability без ослабления project-scoped RAG.

## Проверки реализации

[Измерение на корпусе документации](./qualification/local-decisions/performance/retrieval-corpus.md) использует 66 документов и 2429 настоящих 768-мерных embeddings. Повторное использование response buffer ограничивает его выделение одним буфером на PostgreSQL bridge; результаты поиска сверены независимым oracle. Это проверка ресурсов и корректности topK внутри текущего лимита, без квалификации семантического качества или production SLO.

- `apps/coordinator/test/knowledge-files.test.ts`: PDF со страницами (включая пустую), Unicode и таблицы DOCX, повреждения/лимиты, XMLEntities, сохранение оригинала, project scope, переиндексация и отзыв старых leases, сохранение цитат после удаления и миграция старой БД.
- `apps/coordinator/test/knowledge-files-http.test.ts`: загрузка/предпросмотр/скачивание/reindex через HTTP, authentication, изоляция проектов и parse errors.
- `apps/web/test/knowledge-files.test.ts`: чтение файлов без повреждения bytes, лимиты, выбор страницы/фрагмента, HTML escaping, ошибки разбора, предупреждение stale source, ссылки и Markdown export.
- Ручной browser flow: Knowledge → PDF/DOCX → предпросмотр → переиндексация → результат процесса → цитата → выделенный фрагмент; проверка desktop и mobile. Embeddings в этой проверке подставляются тестовым локальным worker, качество модели не проверяется.
