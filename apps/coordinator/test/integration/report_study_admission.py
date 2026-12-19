"""Verify private study admission without sending requests to a model."""

import copy
import json
import sys
from pathlib import Path
from unittest.mock import Mock, patch

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
sys.path.insert(0, str(here.parents[3] / "workers"))

from agat_worker import LocalModelClient
from model_budget import EmbeddingBudget, ModelBudget
from report_study_worker import check_profiles, fixed_query


def reply(content):
    return json.dumps({"choices": [{"message": {"content": content}, "finish_reason": "stop"}]}).encode()


def check():
    data = json.load(sys.stdin)
    study = data["study"]
    profiles = [{"name": name, "contextWindow": study["contextWindow"], "maxOutputTokens": study["maxOutputTokens"]}
                for name in ("qwen3:8b", "study-rules:v1")]
    search = {"embeddinggemma": EmbeddingBudget.for_model("embeddinggemma")}
    check_profiles(profiles, search)
    for altered in [None, {}, {"embeddinggemma": EmbeddingBudget(720)}, {"embeddinggemma": EmbeddingBudget(2048, "ollama")}]:
        try:
            check_profiles(profiles, altered)
        except ValueError:
            continue
        raise AssertionError("Changed embedding budget or API")
    for bad in [[], profiles[:1], [profiles[0], {**profiles[1], "contextWindow": 16384}]]:
        try:
            check_profiles(bad, search)
        except ValueError:
            continue
        raise AssertionError("Changed or missing budget")
    calls = 0
    for item in data["probes"]:
        lease = item["lease"]
        model = lease["agent"]["model"]
        original = copy.deepcopy(lease)
        query = fixed_query(lease, data["requests"])
        assert query["run"]["input"] == item["input"]
        coordinator = Mock()
        coordinator.knowledge_search.return_value = item["retrieval"]
        client = LocalModelClient("http://127.0.0.1:12345/v1", "", coordinator_client=coordinator,
                                  model_budgets={model: ModelBudget.from_profile(study)})
        with patch.object(client, "embed", return_value=[[1, 0]]) as embed:
            evidence = client.retrieve_knowledge(query)
            embed.assert_called_once()
            assert embed.call_args.args == ("embeddinggemma", [item["input"]])
        assert lease == original
        answers = [reply("x")]
        if item["arm"] == "team":
            member = lease["agent"]["specialists"][0]["id"]
            answers = [reply(json.dumps({"action": "delegate", "specialistId": member, "task": "Сверь строки"})),
                       reply("x"), reply("x")]
        with patch("agat_worker.request_model_response", side_effect=answers) as generate:
            assert client.complete(lease, model, knowledge_context=evidence) == "x"
            assert generate.call_count == len(answers)
            calls += generate.call_count
            for index, request in enumerate(generate.call_args_list):
                messages = request.args[1]["messages"]
                hint = "Маркеры найденных ячеек"
                containing = [m for m in messages if hint in m["content"]]
                specialist = item["arm"] == "team" and index == 1
                expected = "tableCitations" in item["retrieval"] and not specialist
                assert len(containing) == int(expected)
                if expected:
                    message = containing[0]
                    assert message["role"] == "user"
                    assert message["content"].index(hint) < message["content"].index("Локальная база знаний:")
                    assert message["content"].endswith(str(evidence))
                assert request.args[1]["max_tokens"] == study["maxOutputTokens"]
                assert item["input"] in "\n".join(m["content"] for m in request.args[1]["messages"])
    print(f"{len(data['probes'])} searches, {calls} budget checks")


if __name__ == "__main__":
    check()
