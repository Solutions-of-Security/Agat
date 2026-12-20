"""Observe one supervisor turn in an isolated synthetic report exercise."""

import hashlib
import json
from pathlib import Path
import sys
from unittest.mock import Mock, patch

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
sys.path.insert(0, str(here.parents[3] / "workers"))
import agat_worker as worker
from model_budget import ModelBudget, ContextLimitExceeded
from report_study_worker import fixed_query


class DecisionObserved(Exception):
    """Stop before a specialist can run or a malformed decision can be retried."""


def digest(content):
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def observe(data, content=None):
    port = data["port"]
    if content is None:
        if type(port) is not int or not 1024 <= port <= 65535:
            raise ValueError("Expected an isolated local model port")
    elif port is not None:
        raise ValueError("Unexpected model port for a control")
    origin = f"http://127.0.0.1:{port or 12345}/v1"
    lease, model = data["lease"], "qwen3:8b"
    if lease["agent"]["model"] != model or lease["agent"]["runtime"] != "langgraph":
        raise ValueError("Not the expected team")
    coordinator = Mock()
    coordinator.knowledge_search.return_value = data["retrieval"]
    client = worker.LocalModelClient(origin, "", coordinator_client=coordinator,
                                     model_budgets={model: ModelBudget.from_profile(data["study"])})
    # Feed the actual retrieval result from the same fixed-vector search.
    with patch.object(client, "embed", return_value=[[1, 0]]) as embed:
        evidence = client.retrieve_knowledge(fixed_query(lease, [data["input"]]))
        embed.assert_called_once_with("embeddinggemma", [data["input"]], cancelled=None)
    send = worker.request_model_response
    parse = client._parse_supervisor_decision
    result = {}

    def generate(url, payload, headers, **options):
        if result or url != origin + "/chat/completions" or "tools" in payload or "Authorization" in headers:
            raise AssertionError("Unexpected additional request, destination or capability")
        if (payload["model"] != model or payload["temperature"] != data["study"]["temperature"]
                or payload["max_tokens"] != data["study"]["maxOutputTokens"]):
            raise AssertionError("Changed model or budget")
        result["request"] = digest(json.dumps(payload, ensure_ascii=False, sort_keys=True, allow_nan=False))
        if content is None:
            # No proxy or redirects, even without a live lease heartbeat.
            options.update(local_team=True, allow_redirects=False)
            return send(url, payload, headers, **options)
        reason = "length" if isinstance(content, dict) else "stop"
        text = content["truncated"] if reason == "length" else content
        return json.dumps({"choices": [{"message": {"content": text}, "finish_reason": reason}]}).encode()

    def first_decision(text, allowed):
        result["response"] = digest(text)
        try:
            decision = parse(text, allowed)
        except TypeError:
            # Keep unexpected parser failures distinct from normal rejections.
            result["decision"] = "parser_type_error"
            raise DecisionObserved from None
        except RuntimeError:
            result["decision"] = "invalid"
            raise DecisionObserved from None
        result["decision"] = decision["action"]
        if decision["action"] == "delegate":
            raise DecisionObserved
        return decision

    with patch("agat_worker.request_model_response", side_effect=generate), \
            patch.object(client, "_parse_supervisor_decision", side_effect=first_decision):
        try:
            answer = client.complete(lease, model, knowledge_context=evidence)
        except DecisionObserved:
            if result["decision"] not in ("invalid", "delegate", "parser_type_error"):
                raise
        except ContextLimitExceeded as error:
            if "decision" in result or "request" not in result:
                raise
            result["decision"] = "no_decision"
            result["code"] = error.code
        else:
            if result["decision"] != "finish":
                raise AssertionError("No finish decision")
            # Only the parent validator receives this synthetic output.
            result["answer"] = answer
    return result


if __name__ == "__main__":
    data = json.load(sys.stdin)
    controls = data.get("controls")
    if controls is not None:
        rows = [observe(data, value) for value in controls]
    else:
        rows = [observe(data)]
    json.dump(rows, sys.stdout, ensure_ascii=True, allow_nan=False)
