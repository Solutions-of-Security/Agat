# Интеграционные проверки CI

`verify` запускает Keycloak и два сценария Temporal с RAG в отдельных заданиях
GitHub Actions. Задание `required` завершается успешно только после прохождения
контрольных заданий и используется в правилах защиты `main`. Матрица использует
временные контейнеры и тестовые данные.

Локально выполните `npm run typecheck`. Координатор проверяет исходный
код, затем по `apps/coordinator/tsconfig.recovery.json` проверяет тесты
восстановления, PostgreSQL, поручений и обмена A2A вместе с их общими
тестовыми данными. Для этого шага базы и процессы Temporal не нужны.
Запуск самих интеграционных проверок описан ниже.

| Задание | Что должно пройти |
| --- | --- |
| Keycloak CLI, MCP and API roles | 19 тестов без пропусков, включая пять ролей × три канала и изоляцию двух проектов |
| integration (temporal-rag) | Не менее 37 тестов без пропусков. Настоящий Temporal, SQLite, Python workers и тестовые ответы LLM/embeddings |
| integration (temporal-postgres-rag) | Не менее 16 тестов без пропусков. Настоящие Temporal и PostgreSQL, restricted runtime roles и оба embedding транспорта |
| MLX integration (Metal) | Все три проверки на GPU с `decider-2b`. Отдельный workflow защищённой ветки `main` |

## Keycloak

Задание Ubuntu запускает закреплённую версию Keycloak из профиля Agat. Fixture
импортирует клиент `agat-web` и mapper `agat_projects`, создаёт временных
пользователей и получает access tokens через Authorization Code с PKCE S256.
Coordinator проверяет подпись по JWKS. CLI и MCP запускаются из собранных файлов.
Проверки подтверждают разрешения, запреты и запись Keycloak `sub` в аудит
согласований. Токены, контейнер и временные файлы удаляются при завершении.

Из корня репозитория с установленными зависимостями и запущенным Docker:

```bash
npm run test:keycloak --workspace @agat/coordinator
```

Этот сценарий использует прямой HTTP к coordinator. Для внешнего gateway, TLS
и корпоративного IdP действуют проверки соответствующих профилей развёртывания.

## Temporal и RAG

CI выбирает тесты с тестовым inference-сервером. Они проверяют восстановление
воркеров и coordinator, повтор activity, отмену, provenance и replay. В Ubuntu
задачи с настоящим Ollama отделены от этого набора. Для них используйте штатный
[локальный real-model launcher](../scripts/run-temporal-real-rag.py) с Docker и
моделями на совместимом macOS. Репортёр CI завершает процесс с ошибкой, если число
прошедших тестов упало ниже минимума или есть сбои, отмены и пропуски.

В профиле SQLite [восемь случаев восстановления этапа](./stage-recovery.md#проверка-потери-подтверждения)
дополнительно используют настоящий LangGraph и замену процесса. Для
этих тестов установите зависимости в отдельное окружение Python.

Для локального запуска того же набора выберите `temporal-rag` или
`temporal-postgres-rag` и соответствующее минимальное число тестов:

```bash
python3 -m pip install --requirement workers/requirements.txt
AGAT_TEST_TEMPORAL_FIXTURE_ONLY=true AGAT_CI_MIN_PASSED_TESTS=37 \
  npm run fleet:test-temporal-rag -- \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=./scripts/ci/require-test-results.mjs --test-reporter-destination=stderr
```

## MLX на Apple Silicon

Workflow [Decision runtime on MLX](../.github/workflows/decision-mlx.yml)
запускает Metal-пробы, скачивает закреплённую ревизию `Mapika/decider-2b`,
сверяет хеши файлов и строит тестовую калибровку из 12 синтетических примеров.
После скачивания модель и калибровка используются офлайн. Три теста проверяют
selected head, повторные запросы, HTTP inference и отказ вне области калибровки.
Калибровка предназначена для инженерной проверки интерфейса.

Зарегистрируйте отдельный runner с Apple Silicon и доступом к Metal в группе
организации `agat-mlx`. Ограничьте доступ к группе репозиторием Agat и workflow
`Solutions-of-Security/Agat/.github/workflows/decision-mlx.yml@refs/heads/main`.
На runner нужны macOS 15 или новее, место для модели размером около 4 ГБ и
окружения Python, а также память для реального inference. После регистрации
запустите workflow вручную на `main`. Переменная репозитория
`AGAT_MLX_CI_ENABLED=true` включает автоматические запуски при изменении MLX
runtime или его тестов на `main`. Ограничения доступа описаны в
[документации GitHub](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/manage-access).

Для локального запуска установите `decision_runtime/requirements-mlx.txt` и
выполните команду на Apple Silicon. С уже скачанным `decider-2b` можно передать
путь к проверенному манифесту:

```bash
bash scripts/test-decision-mlx.sh .local-models/decisions/decider-2b.json
```
