# Запуск и подключение устройств

## Требования

- Node.js 22.13+;
- Python 3.10+ на машинах-воркерах;
- `workers/requirements.txt` для LangGraph и OpenTelemetry; `single` без OTel работает без установки Python-пакетов;
- локальный OpenAI-совместимый model server;
- Docker 24+ только для контейнерного сценария.

Для Kubernetes-сценария нужен включённый встроенный кластер Docker Desktop. Полный запуск одной командой описан в [отдельном руководстве](./kubernetes-docker-desktop.md).

## Локальная разработка

Терминал 1:

```bash
npm install
npm run dev:api
```

Терминал 2:

```bash
npm run dev:web
```

Vite откроет панель на `http://127.0.0.1:5173` и проксирует `/api` на coordinator.

Чистый live-режим используется по умолчанию. Демонстрационные узлы и запуски включаются только явно:

```bash
AGAT_SEED_DEMO=true npm run dev:api
```

При открытии существующей базы с `AGAT_SEED_DEMO=false` coordinator удалит только известные fixtures старой версии (`demo-*` и три связанных запуска), не затрагивая пользовательские данные.

## Production-сборка без Docker

```bash
npm install
npm run build
AGAT_DB_PATH=./data/agat.db \
AGAT_ARTIFACTS_DIR=./data/artifacts \
AGAT_ENROLLMENT_TOKEN="$(openssl rand -hex 32)" \
AGAT_ADMIN_TOKEN="$(openssl rand -hex 32)" \
AGAT_A2A_PUBLIC_BASE_URL=http://127.0.0.1:8787 \
npm start
```

Если coordinator слушает адрес, отличный от loopback, оба токена обязательны. Публикуйте его только за HTTPS reverse proxy или внутри защищённой overlay-сети.

Этот вариант по умолчанию использует SQLite и поддерживает ровно один coordinator. PostgreSQL Fleet/HA backend 1.7 настраивается отдельными system/tenant URLs; production всё равно требует managed multi-AZ database, TLS, backup/restore и несколько process replicas. См. [Fleet и HA 1.7](./fleet-ha-1.7.md) и [production durable runtime](./production-durable-runtime.md).

## Docker Compose

Создайте `.env` рядом с `docker-compose.yml`:

```dotenv
AGAT_ADMIN_TOKEN=<64 hex символа>
AGAT_ENROLLMENT_TOKEN=<другие 64 hex символа>
AGAT_CREDENTIALS_KEY=<отдельные 64 hex символа>
AGAT_SEARCH_SECRET=<ещё 64 hex символа>
AGAT_SEED_DEMO=false
AGAT_A2A_ENABLED=true
AGAT_A2A_PUBLIC_BASE_URL=http://127.0.0.1:8787
AGAT_A2A_OUTBOUND_ENABLED=true
AGAT_A2A_ALLOW_LOOPBACK_OUTBOUND=false
AGAT_A2A_OUTBOUND_TIMEOUT_SECONDS=15
AGAT_A2A_MAX_RESPONSE_BYTES=1048576
```

Сгенерировать значения:

```bash
openssl rand -hex 32
openssl rand -hex 32
openssl rand -hex 32
openssl rand -hex 32
```

Запуск coordinator:

```bash
docker compose up -d --build coordinator
```

По умолчанию порт привязан только к `127.0.0.1:8787`. Для доступа из сети поставьте перед ним HTTPS reverse proxy или измените bind осознанно.

Именованный volume `agat-data` одновременно хранит `/data/agat.db` и `/data/artifacts`. При создании запуска выберите «Журнал + Artifact Store» и, при необходимости, относительный каталог. Результаты с любого worker будут централизованно доступны в карточке запуска.

Для локальной проверки PostgreSQL backend и Fleet API используйте профиль `ha`:

```bash
AGAT_STATE_STORE_DRIVER=postgresql \
docker compose --profile ha up -d --build coordinator postgres
```

Он поднимает один локальный PostgreSQL и не является production HA. Password defaults предназначены только для loopback development; production задаёт отдельные `AGAT_POSTGRES_SYSTEM_PASSWORD`/`AGAT_POSTGRES_TENANT_PASSWORD`, remote TLS и secret manager. Compose не переносит существующий SQLite volume автоматически.

Запуск контейнерного воркера, который обращается к Ollama на host:

```bash
AGAT_WORKER_NAME=gpu-box-01 \
AGAT_WORKER_MODELS=qwen3:8b \
AGAT_EMBEDDING_MODELS=embeddinggemma \
docker compose --profile worker up -d --build
```

Настройки embedding-транспорта передаются контейнеру через `.env` или environment команды Compose:

```dotenv
AGAT_EMBEDDING_TRANSPORT=session
AGAT_EMBEDDING_TIMEOUT=45
AGAT_EMBEDDING_IDLE_TIMEOUT=30
```

Это пример opt-in, не рекомендуемый SLO. Defaults — `isolated`, `900`, `0`: отдельный helper на вызов, общий deadline 900 секунд, idle retirement выключен. В режиме `session` положительный idle timeout освобождает простаивающие helper; размер пула ограничен `AGAT_WORKER_CONCURRENCY`. Deadline должен быть конечным числом `0 < value <= 900`, idle timeout — `0…3600` секунд. Положительный idle timeout с `isolated` отклоняется при старте.

После изменения примените конфигурацию к worker:

```bash
docker compose --profile worker up -d --no-deps worker
```

`docker compose restart` не обновляет environment контейнера. Для отключения idle retirement задайте `AGAT_EMBEDDING_IDLE_TIMEOUT=0`; для возврата исходного поведения также задайте `AGAT_EMBEDDING_TRANSPORT=isolated`. Для systemd те же переменные задаются в `/etc/agat/worker.env` и применяются перезапуском сервиса. [Проверка передачи параметров и ограничения](./qualification/local-decisions/performance/embedding-deployment-settings.md).

## Ollama

АГАТ использует OpenAI-compatible endpoint Ollama, описанный в [официальной документации](https://docs.ollama.com/api/openai-compatibility).

```bash
ollama pull qwen3:8b
ollama pull embeddinggemma
ollama serve
```

В другом терминале:

```bash
AGAT_COORDINATOR_URL=http://127.0.0.1:8787 \
AGAT_ENROLLMENT_TOKEN=agat-local-enrollment \
AGAT_WORKER_NAME=studio-mac \
AGAT_WORKER_MODELS=qwen3:8b \
AGAT_EMBEDDING_MODELS=embeddinggemma \
AGAT_MODEL_BASE_URL=http://127.0.0.1:11434/v1 \
AGAT_WORKER_CONCURRENCY=1 \
python3 workers/agat_worker.py
```

Чтобы этот worker принимал агентов с runtime `langgraph` или экспортировал OpenTelemetry, один раз установите закреплённые зависимости:

```bash
python3 -m pip install --requirement workers/requirements.txt
```

Без неё worker объявит только `single` и scheduler не выдаст ему несовместимый stage.

`AGAT_MODEL_API_KEY=ollama` используется по умолчанию: Ollama требует поле, но локально его не проверяет.

По умолчанию worker один раз читает native Ollama `/api/tags` и `/api/show`, публикует context/capabilities/size и затем накапливает throughput по реальным запускам. VRAM, power и доверенный quality score задаются оператором. Полный список параметров и строгий rollout: [Model Router и hardware benchmarks](./model-router.md).

`AGAT_EMBEDDING_MODELS` — отдельный allowlist локальных моделей для Local RAG. Worker вызывает их через `/v1/embeddings`; coordinator к model endpoint не подключается. Создание collections, provenance, память и ограничения описаны в [руководстве Local RAG](./local-rag-and-memory.md).

## LM Studio, vLLM и llama.cpp

Меняется только base URL и имя модели:

```bash
AGAT_MODEL_BASE_URL=http://127.0.0.1:1234/v1 \
AGAT_MODEL_API_KEY=lm-studio \
AGAT_MODEL_DISCOVERY=off \
AGAT_WORKER_MODELS=my-local-model \
python3 workers/agat_worker.py
```

Укажите ровно то имя модели, которое принимает `/v1/chat/completions` выбранного server.

## Удалённая машина

1. Опубликуйте coordinator как `https://agat.internal.example`.
2. Разрешите машине исходящий TCP/443 к этому адресу.
3. Из одной версии Agat скопируйте в общий каталог все файлы `workers/*.py`, кроме `test_*.py`. Точка входа импортирует соседние модули даже при выключенных функциях. Проверьте комплект командой `python3 -B agat_worker.py --help` из каталога установки. Для LangGraph или OpenTelemetry установите зависимости из `workers/requirements.txt` в окружение того же интерпретатора.
4. Передайте enrollment token через защищённый secret channel.
5. Запустите worker с `AGAT_COORDINATOR_URL=https://agat.internal.example`.

Входящий порт на worker и публикация Ollama не нужны.

### Постоянная работа на Linux

```bash
sudo useradd --system --home-dir /var/lib/agat --shell /usr/sbin/nologin agat
sudo install -d -o root -g root -m 0755 /opt/agat
sudo install -d -o root -g root -m 0750 /etc/agat
sudo install -d -o agat -g agat -m 0700 /var/lib/agat
for module in workers/*.py; do
  case "$module" in workers/test_*.py) continue ;; esac
  sudo install -o root -g root -m 0644 "$module" /opt/agat/
done
sudo -u agat /usr/bin/python3 -B /opt/agat/agat_worker.py --help
sudo install -m 0644 workers/agat-worker.service /etc/systemd/system/agat-worker.service
```

Если пользователь `agat` уже существует, пропустите первую команду. Продолжайте установку, только если справка открылась без ошибок импорта. Сервис запускается через `/usr/bin/python3`. Если вы установили зависимости в виртуальное окружение, укажите путь к его интерпретатору и в проверке, и в `ExecStart` службы.

Файл `/etc/agat/worker.env`:

```dotenv
AGAT_COORDINATOR_URL=https://agat.internal.example
AGAT_ENROLLMENT_TOKEN=<secret>
AGAT_WORKER_NAME=gpu-box-01
AGAT_WORKER_MODELS=qwen3:8b
AGAT_EMBEDDING_MODELS=embeddinggemma
AGAT_MODEL_BASE_URL=http://127.0.0.1:11434/v1
AGAT_MODEL_API_KEY=ollama
AGAT_MODEL_DISCOVERY=auto
AGAT_WORKER_CONCURRENCY=1
AGAT_WORKER_VRAM_MB=24576
AGAT_WORKER_POWER_WATTS=320
AGAT_WORKER_CREDENTIALS=/var/lib/agat/worker.json
```

Для web-доступа добавьте локальный/общий SearXNG и параметры `AGAT_WEB_ENABLED=true`, `AGAT_WEB_SEARCH_URL=...`. Отдельное руководство: [web-доступ локальных агентов](./web-access.md).

```bash
sudo chmod 0600 /etc/agat/worker.env
sudo systemctl daemon-reload
sudo systemctl enable --now agat-worker
```

## Подключение MCP tools

MCP client работает в coordinator, поэтому удалённому worker не нужен сетевой доступ к MCP server и не передаются upstream secrets. После запуска:

1. откройте раздел **MCP**;
2. при необходимости создайте Bearer/header credentials;
3. добавьте HTTPS Streamable HTTP endpoint с default policy `deny`;
4. синхронизируйте каталог;
5. назначьте `allow`, `approval` или `deny` каждому нужному tool.

HTTP endpoint разрешается отдельным флагом только для контролируемой локальной сети. Для production ограничьте исходящий трафик coordinator и не включайте доверие к annotations непроверенного server. Все параметры и lifecycle описаны в [руководстве MCP gateway](./mcp-gateway.md).

`admin` также может зарегистрировать один WASI module либо digest-pinned OCI tool. Они используют тот же catalog/risk/approval/kill-switch path, но запускаются одноразовым Kubernetes Job; обычный Docker Compose не исполняет их. Начинайте с WASI без filesystem/network capabilities. OCI требует проверенного enforcing CNI и `AGAT_SANDBOX_NETWORK_POLICY_ENFORCED=true`. Формат profile, guest/container contract и smoke test: [Изолированное выполнение MCP tools](./isolated-tool-execution.md).

Worker ожидает operator approval до `AGAT_MCP_APPROVAL_TIMEOUT_SECONDS=690`; его lease в это время продолжает продлеваться. Если worker прекращает ожидание раньше из-за пользовательского тайм-аута, он атомарно отменяет ещё не подтверждённый вызов.

## Публикация агента через A2A

1. Задайте точный внешний origin в `AGAT_A2A_PUBLIC_BASE_URL`. Для сетевого hostname разрешён только HTTPS.
2. Откройте раздел **A2A** и создайте endpoint для одного агента.
3. Выберите доступные этому endpoint knowledge collections, input/output MIME modes, SSE/push/files, approval и task limits.
4. Сохраните показанный один раз bearer token в secret manager и передайте доверенному A2A client.
5. Сначала проверьте Agent Card, затем `message:send` + polling и отдельно opt-in streaming/push/file boundaries.
6. Для outbound нажмите **Outbound peer**, задайте HTTPS Agent Card, skill и transport auth; начните с peer без side effects. Delegated OAuth token exchange настраивает только `admin`, предварительно проверив показанный token endpoint origin.

```dotenv
AGAT_A2A_ENABLED=true
AGAT_A2A_PUBLIC_BASE_URL=https://agat.internal.example
AGAT_A2A_OUTBOUND_ENABLED=true
AGAT_A2A_ALLOW_LOOPBACK_OUTBOUND=false
AGAT_A2A_OUTBOUND_TIMEOUT_SECONDS=15
AGAT_A2A_MAX_RESPONSE_BYTES=1048576
```

Endpoint token не заменяет OIDC/dashboard token и не даёт доступа к `/api/v1`. Delegated peer требует OIDC: local-admin mode не имеет user token для RFC 8693, а его token endpoint получает dashboard bearer как `subject_token` и потому является admin-approved trust boundary. Production не должен включать loopback outbound. Примеры, protocol lifecycle, SSRF/secret policy и ограничения приведены в [руководстве A2A interoperability](./a2a-adapter.md).

## Смартфоны

Панель адаптирована под телефон и может быть установлена как PWA через меню браузера. PWA остаётся рекомендуемым control surface: запускать, подтверждать и наблюдать за агентами с телефона, не ожидая надёжного background inference от браузера.

Для on-device inference в 1.6 добавлены нативные клиенты:

- Android foreground service с pinned llama.cpp, Vulkan/CPU, Play Integrity и managed GGUF;
- iOS app с Core ML/Metal, App Attest и opportunistic `BGProcessingTask`.

Они выключены, пока оператор не настроит HTTPS attestation broker и точные application IDs. Оба принимают только `single/tool_loop_v1` agent stages без MCP/HTTP/embedding side effects, хранят отдельный device credential в OS storage и поддерживают admin remote wipe. Сборка, enrollment и ограничения ОС описаны в [Native edge worker 1.6](./native-edge-worker.md).

Python worker через Termux остаётся development/compatibility вариантом без hardware-attested identity и native remote-wipe lifecycle; не подменяйте им production edge client.

## Сквозной тест без модели

Создайте запуск в панели, затем выполните команду по одному разу на каждый этап:

```bash
AGAT_ENROLLMENT_TOKEN=agat-local-enrollment \
python3 workers/agat_worker.py --once --dry-run
```

В панели должны последовательно появиться `Сборщик`, `Аналитик`, `Редактор`, а итоговый статус — `Завершён`.
