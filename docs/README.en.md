# Agat

[![CI](https://github.com/Solutions-of-Security/Agat/actions/workflows/ci.yml/badge.svg)](https://github.com/Solutions-of-Security/Agat/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](../LICENSE)

**Run AI agents and visual workflows on your own infrastructure, with local models, human approvals and execution history.**

[Русский](./README.md) · [Documentation](./index.md) · [Releases](https://github.com/Solutions-of-Security/Agat/releases) · [Contributing](./CONTRIBUTING.md)

![Agat agent directory with roles, model selection and readiness](./design/2026-09-workspace/agents-desktop.png)

Agat connects local model servers, distributed workers and a web interface. Use it
to summarize documents, query a local knowledge base, or build a workflow requiring
human approval. Inference runs through Ollama, LM Studio, vLLM or llama.cpp.
Web search and external tools require separate configuration.

**1.7.0 is a public preview**, published as a GitHub prerelease. SQLite and one
coordinator are the local defaults. PostgreSQL, Temporal, OIDC, MCP/A2A and native
mobile workers need separate configuration and validation. The version number
does not establish production readiness. [Release notes](./releases/1.7.0.md)
and the [roadmap](./roadmap.md) are currently in Russian.

## Try the latest changes on `main`

- [Clean text and files locally](./data-sanitization.md). Scanned PDFs support offline OCR in English and Russian. Check the result against the original before sharing a file.
- [Start processes from the CLI or an MCP client](./programmatic-access.md). Each request uses the caller’s project and permissions.
- [Control which models may handle a request](./request-data-routing/README.md). The optional `sensitive-v1` policy checks the prompt, files and retrieved context. It is off by default. Test on synthetic examples before enabling it. See the [validation results and limits](./request-data-routing/validation.md).

See the guides for [project model connections](./model-connections.md), [chat](./chat-bots.md), [isolated Git patches](./developer-workspace.md), [the report pilot](./report-pilot.md) and [A2A drafts](./a2a-agent.md).

Back up existing data before upgrading. PostgreSQL requires [schema version 45](./postgresql-migration-job-runtime-role.md) even with routing disabled. The linked guides are in Russian.

## Quick start

Install Git, **Node.js 24**, **Python 3.10+** and [Ollama](https://ollama.com/download).
Keep Ollama running. Memory requirements depend on the model and context size.
The commands below use `main`. To reproduce the 1.7.0 preview, replace `--branch main` with `--branch v1.7.0`.

Use a password manager to generate a random enrollment token for this local installation.
Set the same `AGAT_ENROLLMENT_TOKEN` environment variable in both terminals.
The coordinator and worker read it from the environment. Keep its value out of shell history.

```bash
git clone --branch main https://github.com/Solutions-of-Security/Agat.git
cd Agat
npm ci
npm run build
AGAT_ENROLLMENT_TOKEN="${AGAT_ENROLLMENT_TOKEN:?Set AGAT_ENROLLMENT_TOKEN in this terminal}" npm start
```

From the same directory in another terminal:

```bash
ollama pull llama3.2:latest
AGAT_ENROLLMENT_TOKEN="${AGAT_ENROLLMENT_TOKEN:?Set AGAT_ENROLLMENT_TOKEN in this terminal}" python3 workers/agat_worker.py \
  --credentials "$HOME/.config/agat/preview/worker.json" \
  --models llama3.2:latest \
  --no-web
```

The `--credentials` path keeps this demo worker separate from your other installations.
Reuse the same file for the same database. Choose a different path for a fresh database.
Keep the file private because it contains the worker token.

Open **http://127.0.0.1:8787**. The UI currently uses Russian labels:

1. Open **Создание → Агенты → Новый агент** (Create → Agents → New agent).
2. Enter `First assistant` as the name, `Summarize a note` as the role, and
   `Summarize the input in three bullet points. Preserve all numbers. Do not invent facts.` as the instruction.
3. Select `llama3.2:latest` and leave the single-agent runtime selected. Click **Создать агента**.
4. Click the agent's play button. Name the run and enter:
   `The team received 12 requests. Nine are complete. Three need approval by Friday.`
5. Continue through **Далее: цепочка** and **Далее: проверка**, then click **Запустить**.
6. The default approval gate shows **Требует решения**. Review the input and click
   **Разрешить продолжение** (Allow continuation).
7. Open the completed result. Check that it preserves 12 received, nine completed and three awaiting approval.

The local profile listens on loopback.
Configure separate secrets and HTTPS before exposing it to a network.
See [Docker Compose](./local-docker.md) and [other model servers](./getting-started.md).

## Development and support

Run `npm run dev:api` and `npm run dev:web` in separate terminals. Before a PR:
`npm run typecheck`, `npm test`, `npm run build` and `npm run docs:check`.
See the [contribution guide](./CONTRIBUTING.md) for browser and integration tests.

Report bugs through [Issues](https://github.com/Solutions-of-Security/Agat/issues).
Report vulnerabilities privately using [GitHub's form](https://github.com/Solutions-of-Security/Agat/security/advisories/new).
Licensed under [Apache-2.0](../LICENSE); see [NOTICE](../NOTICE).
