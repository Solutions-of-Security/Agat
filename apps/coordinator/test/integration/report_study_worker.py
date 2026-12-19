"""On-demand local experiment only. Keep full generation history and fix the retrieval query."""

import json
import re
import sys
from pathlib import Path
from unittest.mock import patch


def fixed_query(lease, requests):
    knowledge = lease["knowledge"]
    history = lease["context"]
    if (not history or lease.get("dataPolicy") or lease.get("mcpTools")
            or knowledge.get("embeddingProtection") or knowledge.get("memory")
            or len(knowledge["groups"]) != 1 or knowledge["groups"][0]["embeddingModel"] != "embeddinggemma"
            or lease["stage"]["processNodeId"] not in ("researcher", "analyst", "reviewer")):
        raise ValueError("Expected the isolated study profile")
    # Only the first coordinator transform identifies the task. Text generated
    # by later roles cannot supply or replace the original request.
    matches = [text for text in requests if text in history[0]["output"]]
    if len(matches) != 1 or matches[0] not in lease["run"]["input"]:
        raise ValueError("Unverified study query")
    query = matches[0]
    if not query or query.strip() != query or len(query.encode("utf-8")) > 2040:
        raise ValueError("Study input exceeds the embedding budget")
    return {**lease, "run": {**lease["run"], "input": query}, "context": []}


def check_profiles(profiles, embedding_budgets):
    search = (embedding_budgets or {}).get("embeddinggemma")
    if not search or search.window != 2048 or search.api != "openai":
        raise ValueError("Expected 2040 bytes for the study retrieval query")
    limits = {p["name"]: (p.get("contextWindow"), p.get("maxOutputTokens")) for p in profiles}
    if len(profiles) != 2 or limits != {"qwen3:8b": (32768, 4096), "study-rules:v1": (32768, 4096)}:
        raise ValueError("Expected both pinned study budgets")


def main():
    sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "workers"))
    import agat_worker as worker

    requests = json.loads(Path(sys.argv.pop(1)).read_text(encoding="utf-8"))
    if (not isinstance(requests, list) or len(requests) != 40
            or not all(isinstance(q, str) for q in requests) or len(set(requests)) != 40):
        raise ValueError("Expected exactly 40 different synthetic requests")
    config = worker.parse_args()
    local = r"http://127\.0\.0\.1:[1-9][0-9]{0,4}"
    if (not re.fullmatch(local, config.coordinator_url) or not re.fullmatch(local + "/v1", config.model_base_url)
            or config.web_enabled or config.dry_run or config.model_discovery != "off"
            or config.concurrency != 1 or config.models != ("qwen3:8b", "study-rules:v1")
            or config.embedding_models != ("embeddinggemma",)):
        raise ValueError("Expected a single worker in the local study")
    check_profiles(config.model_profiles, config.embedding_budgets)
    original = worker.LocalModelClient.retrieve_knowledge

    def retrieve(client, lease, **kwargs):
        return original(client, fixed_query(lease, requests), **kwargs)

    # This test process alone uses the adapter. Model messages are still
    # built by the worker from the unmodified lease.
    with patch.object(worker.LocalModelClient, "retrieve_knowledge", retrieve):
        return worker.worker_loop(config)


if __name__ == "__main__":
    raise SystemExit(main())
