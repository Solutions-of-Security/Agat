import hashlib
import json
import threading
import unittest
from unittest.mock import Mock, patch

from agat_worker import (
    CoordinatorClient, LocalModelClient, _worker_loop_with_telemetry, execute_lease, parse_args,
    parse_model_profile_overrides, supported_agent_runtimes,
)
from data_policy import context_sha256, execute_protected
from model_budget import ContextLimitExceeded, ModelBudget, execution_budgets
from test_data_policy import lease as protected
from test_primary_http_cancellation import lease


def response(reason="stop", content="done", *, calls=None, usage=None):
    message = {"content": content}
    if calls is not None:
        message["tool_calls"] = calls
    choice = {"message": message, "finish_reason": reason}
    return json.dumps({"choices": [choice], "usage": usage}).encode()


def mcp(arguments="{}"):
    return {"id": "read", "type": "function", "function": {"name": "test__lookup", "arguments": arguments}}


def tools_lease(runtime="single", description="Find a row"):
    task = lease(runtime)
    task["mcpTools"] = [{"publicName": "test__lookup", "inputSchema": {"type": "object"}, "description": description,
                         "policy": "approval", "requiredApprovals": 2, "risk": "write"}]
    return task


class ModelBudgetTests(unittest.TestCase):
    def setUp(self):
        self.api = Mock(spec=CoordinatorClient)
        self.model = LocalModelClient("http://internal.invalid/v1", "", coordinator_client=self.api)

    def test_automatic_ceiling_and_explicit_per_model_limits(self):
        explicit = parse_model_profile_overrides(
            '{"local":{"contextWindow":32768,"maxOutputTokens":128},"tiny":{"maxOutputTokens":64}}', ("local", "tiny"))
        advertised = ({"name": "auto", "contextWindow": 262144}, {"name": "small", "contextWindow": 4096},
                      {"name": "local", "contextWindow": 32768}, {"name": "tiny", "contextWindow": 1024})
        limits = execution_budgets(advertised, explicit)
        self.assertEqual(limits["auto"], ModelBudget(16384, 4096))
        self.assertEqual(limits["small"], ModelBudget(4096, 1024))
        self.assertEqual(limits["local"], ModelBudget(32768, 128))
        self.assertEqual(limits["tiny"], ModelBudget(1024, 64))
        for key in ("contextWindow", "maxOutputTokens"):
            for invalid in (0, -1, 1.1, True, None, "4096", 2000001):
                with self.subTest(key=key, invalid=invalid), self.assertRaises(ValueError):
                    parse_model_profile_overrides(json.dumps({"local": {key: invalid}}), ("local",))
        for profile in ('{"local":{"contextWindow":2048,"maxOutputTokens":2048}}',
                        '{"local":{"name":"other","contextWindow":1024}}', '{"local":{"contextWindow":512,"contextWindow":2048}}',
                        '{"local":{"contextWindow":512},"local":{"contextWindow":2048}}',
                        '[{"name":"local"},{"name":"local","contextWindow":8192}]'):
            with self.assertRaises(ValueError):
                parse_model_profile_overrides(profile, ("local", "other"))

    def test_effective_window_is_published_before_accepting_work(self):
        with patch("sys.argv", ["worker", "--models", "known,unknown", "--model-discovery", "off"]):
            config = parse_args()
        advertised = ({"name": "known", "contextWindow": 131072}, {"name": "unknown"})
        with patch("agat_worker.discover_model_profiles", return_value=advertised), \
                patch("agat_worker.register_if_needed", side_effect=RuntimeError("observe")) as register:
            with self.assertRaisesRegex(RuntimeError, "observe"):
                _worker_loop_with_telemetry(config, Mock())
        actual = register.call_args.args[0].model_profiles
        self.assertEqual(actual[0]["contextWindow"], 16384)
        self.assertNotIn("contextWindow", actual[1])

    def test_full_utf8_payload_reserves_output_before_the_http_call(self):
        messages = [{"role": "system", "content": "A"}, {"role": "user", "content": "🌍" * 120 + "последнее"}]
        payload = {"model": "local", "messages": messages, "max_tokens": 77, "stream": False, "temperature": 0.2}
        exact = 77 + 512 + 32 + len(json.dumps(payload, ensure_ascii=False).encode())
        self.model.model_budgets["local"] = ModelBudget(exact, 77)
        with patch("agat_worker.request_model_response", return_value=response()) as send:
            self.model._chat("local", messages, with_tools=False)
            self.assertEqual(send.call_args.args[1], payload)
            self.model.model_budgets["local"] = ModelBudget(exact - 1, 77)
            with self.assertRaisesRegex(ContextLimitExceeded, "model_input"):
                self.model._chat("local", messages, with_tools=False)
            send.assert_called_once()

    @staticmethod
    def shared_input():
        raw = 'Точный "вход"\n' + "🎲" * 400
        task = lease(text=raw)
        task["knowledge"] = {"groups": [{"embeddingModel": "embed"}], "inputFromLastTransform": True}
        task["context"] = [{"agentName": "early", "output": "old context"},
                           {"agentName": "transform", "output": raw}]
        task["stage"] = {"attempt": 2}
        return task

    @staticmethod
    def report_history(reviewer):
        question = "  Вопрос\nПредыдущий результат:\n" + "🎲" * 330 + "окончание  "
        roles = ["Сбор", "Анализ"] + (["Проверка"] if reviewer else [])
        outputs = ["Источник\nИсходный вопрос:\n" + "ц" * 501 + " ✅", "Итоги " + "а" * 550 + " [K1]"]
        context = []
        for i, role in enumerate(roles):
            previous = outputs[i - 1] if i else ""
            value = f"{role}\nИсходный вопрос:\n{question}\nПредыдущий результат:\n{previous}"
            context.append({"agentName": "Шаг", "output": value})
            if i + 1 < len(roles):
                context.append({"agentName": "Роль " + str(i), "output": outputs[i]})
        task = lease(text=value)
        task["context"] = context
        task["agent"]["role"] = roles[-1]
        task["stage"] = {"attempt": 2, "processNodeId": "reviewer" if reviewer else "analyst"}
        task["knowledge"] = {
            "groups": [{"embeddingModel": "embeddinggemma", "collectionIds": ["sources"]}],
            "inputFromLastTransform": True,
            "reportHistorySha256": ModelBudgetTests.history_digest(task),
            "reportQuestion": {"profile": "internal-report.v1", "bytes": len(question.encode()),
                               "sha256": hashlib.sha256(question.encode()).hexdigest()},
        }
        return task, question, outputs[:len(roles) - 1]

    @staticmethod
    def history_digest(task):
        sequence = [[row["agentName"], row["output"]] for row in task["context"]]
        return hashlib.sha256(json.dumps(sequence, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()

    def test_report_history_references_keep_every_unique_input_and_check_the_final_budget(self):
        for reviewer in [False, True]:
            self.api.reset_mock()
            task, question, replies = self.report_history(reviewer)
            original = json.dumps(task)
            evidence = "[K1] Проверяемый источник"
            def complete():
                return self.model.complete(task, "local", knowledge_context=evidence)
            def cost(payload):
                return len(json.dumps(payload, ensure_ascii=False).encode()) + 512 + 32 + 111

            with patch("agat_worker.request_model_response", return_value=response()) as send:
                self.model.model_budgets["local"] = ModelBudget(50_000, 111)
                self.assertEqual(complete(), "done")
                full = send.call_args.args[1]
                self.api.event.assert_not_called()
                self.model.model_budgets["local"] = ModelBudget(cost(full) - 1, 111)
                self.assertEqual(complete(), "done")
                shared = send.call_args.args[1]
                self.assertEqual(shared["messages"][1]["content"].count(question), len(replies) + 1)
                self.assertNotIn("reportHistoryReferenced", self.api.event.call_args.kwargs["data"])
                self.model.model_budgets["local"] = ModelBudget(cost(shared) - 1, 111)
                self.assertEqual(complete(), "done")
                compact = send.call_args.args[1]
                text = compact["messages"][1]["content"]
                self.assertEqual(compact["messages"][0], full["messages"][0])
                self.assertLess(cost(compact), cost(shared))
                self.assertIn(task["run"]["input"], text)
                for piece in [question, *replies, evidence]:
                    self.assertEqual(text.count(piece), 1)
                for item in task["context"]:
                    self.assertIn(item["agentName"], text)
                self.assertIn("Сбор", text)
                self.assertIn("Анализ", text)
                notice = self.api.event.call_args.kwargs["data"]
                self.assertIs(notice["reportHistoryReferenced"], True)
                self.assertEqual(notice["attempt"], 2)
                self.assertNotIn(question, str(notice))
                self.model.model_budgets["local"] = ModelBudget(cost(compact), 111)
                self.assertEqual(complete(), "done")
                self.assertEqual(compact, send.call_args.args[1])
                self.model.model_budgets["local"] = ModelBudget(cost(compact) - 1, 111)
                with self.assertRaisesRegex(ContextLimitExceeded, "model_input"):
                    complete()
                self.assertEqual(send.call_count, 4)
                self.assertEqual(json.dumps(task), original)

    def test_report_history_rejects_changed_or_unattested_entries(self):
        for variant in ["missing", "edited", "partial", "question", "reply", "agent", "marker", "other",
                        "model", "collections", "malformed"]:
            task, _, _ = self.report_history(True)
            rows, k = task["context"], task["knowledge"]
            if variant == "missing":
                del k["reportHistorySha256"]
            if variant == "edited":
                rows[1]["agentName"] += "x"
            if variant == "partial":
                del rows[:2]
            if variant == "question":
                rows[0]["output"] += "x"
            if variant == "reply":
                rows[1]["output"] += "x"
            if variant == "agent":
                rows[-2]["output"] += "x"
            if variant in ("question", "reply", "agent", "partial"):
                k["reportHistorySha256"] = self.history_digest(task)
            if variant == "marker":
                k["reportQuestion"]["sha256"] = "a" * 64
            if variant == "other":
                task["stage"]["processNodeId"] = "other"
            if variant == "model":
                k["groups"][0]["embeddingModel"] = "different"
            if variant == "collections":
                k["groups"][0]["collectionIds"].append("other")
            if variant == "malformed":
                k["groups"][0] = None
            self.model.model_budgets["local"] = ModelBudget(6800, 111)
            with self.subTest(variant=variant), patch("agat_worker.request_model_response") as send:
                with self.assertRaisesRegex(ContextLimitExceeded, "model_input"):
                    self.model.complete(task, "local", knowledge_context="[K1] Источник")
                send.assert_not_called()
                self.api.event.assert_not_called()

    def test_only_an_oversized_prompt_references_its_unchanged_input(self):
        task = self.shared_input()
        raw = task["run"]["input"]
        original = json.dumps(task)
        evidence = "[K1] Первая строка\n[K2] Итого 🔵"
        def complete():
            return self.model.complete(task, "local", knowledge_context=evidence)

        def cost(payload):
            return 512 + 32 + payload["max_tokens"] + len(json.dumps(payload, ensure_ascii=False).encode())

        with patch("agat_worker.request_model_response", return_value=response()) as send:
            self.model.model_budgets["local"] = ModelBudget(16384, 111)
            self.assertEqual(complete(), "done")
            full = send.call_args.args[1]
            user = full["messages"][-1]["content"]
            self.assertEqual(user.count(raw), 2)
            self.model.model_budgets["local"] = ModelBudget(cost(full), 111)
            self.assertEqual(complete(), "done")
            self.assertEqual(send.call_args.args[1], full)
            self.api.event.assert_not_called()
            self.model.model_budgets["local"] = ModelBudget(cost(full) - 1, 111)
            self.assertEqual(complete(), "done")
            compact = send.call_args.args[1]
            self.assertEqual(compact["messages"][0], full["messages"][0])
            self.assertEqual(compact["max_tokens"], 111)
            self.assertEqual(compact["messages"][-1]["content"], user.replace(
                "«transform»:\n" + raw, "«transform»:\nСовпадает с входными данными выше."))
            self.assertEqual(json.dumps(task), original)
            self.api.event.assert_called_once()
            self.assertEqual(self.api.event.call_args.kwargs["data"],
                             {"kind": "context", "phase": "prepared", "attempt": 2, "transformInputReferenced": True})
            self.assertNotIn(raw, str(self.api.event.call_args))
            self.model.model_budgets["local"] = ModelBudget(cost(compact), 111)
            complete()
            self.model.model_budgets["local"] = ModelBudget(cost(compact) - 1, 111)
            with self.assertRaisesRegex(ContextLimitExceeded, "model_input"):
                complete()
            self.assertEqual(send.call_count, 4)
            self.assertEqual(self.api.event.call_count, 2)

    def test_a_model_or_provider_failure_cannot_trigger_a_second_call(self):
        task = self.shared_input()
        for reason, usage, code in [("stop", {"prompt_tokens": 20000}, "model_input"), ("length", None, "model_output")]:
            with patch("agat_worker.request_model_response", return_value=response(reason, usage=usage)) as send:
                with self.assertRaisesRegex(ContextLimitExceeded, code):
                    self.model.complete(task, "local", knowledge_context="evidence")
                send.assert_called_once()
                self.api.event.assert_not_called()

    def test_missing_history_is_optional_but_malformed_history_blocks_generation(self):
        with patch("agat_worker.request_model_response", return_value=response()) as send:
            for context in (None, False, 0, "", {}, [None], [{"output": "unknown"}],
                            [{"agentName": "prior", "output": False}]):
                with self.subTest(context=context), self.assertRaisesRegex(RuntimeError, "Malformed agent context"):
                    self.model.complete({**lease(), "context": context}, "local")
            self.api.event.assert_not_called()
            send.assert_not_called()
            self.assertEqual(self.model.complete(lease(), "local"), "done")
            send.assert_called_once()

    def test_no_reference_for_unconfirmed_context_or_other_execution_modes(self):
        self.model.model_budgets["local"] = ModelBudget(3550, 111)
        with patch("agat_worker.request_model_response", return_value=response()) as send:
            for flag in (None, False, 1, "true", "different", "protected", "tools"):
                task = self.shared_input()
                if flag is None:
                    del task["knowledge"]["inputFromLastTransform"]
                elif flag == "different":
                    task["context"][-1]["output"] += " "
                elif flag == "protected":
                    task["knowledge"]["embeddingProtection"] = {}
                elif flag == "tools":
                    task["mcpTools"] = tools_lease()["mcpTools"]
                else:
                    task["knowledge"]["inputFromLastTransform"] = flag
                with self.subTest(flag=flag), self.assertRaisesRegex(ContextLimitExceeded,
                        "tool_context" if flag == "tools" else "model_input"):
                    self.model.complete(task, "local", knowledge_context="")
            task = self.shared_input()
            task["agent"]["runtime"] = "langgraph"
            with patch.object(self.model, "_complete_langgraph", return_value="done") as graph:
                self.model.complete(task, "local", knowledge_context="")
                self.assertEqual(graph.call_args.args[1][-1]["content"].count(task["run"]["input"]), 2)
            send.assert_not_called()
            self.api.event.assert_not_called()

    def test_clipped_or_ambiguous_completion_cannot_become_a_result(self):
        for reason, usage, code in [
            ("length", None, "model_output"), ("max_tokens", None, "model_output"),
            ("stop", {"completion_tokens": 4097}, "model_output"), ("stop", {"total_tokens": 16385}, "model_output"),
            ("stop", {"input_tokens": 12289}, "model_input"), ("stop", {"output_tokens": -5}, "incomplete_output"),
            (None, None, "incomplete_output"), ("tool_calls", None, "incomplete_output"),
            ("content_filter", None, "incomplete_output"),
        ]:
            with self.subTest(reason=reason, usage=usage), patch("agat_worker.request_model_response",
                    return_value=response(reason, "private", usage=usage)):
                with self.assertRaisesRegex(ContextLimitExceeded, code):
                    self.model.complete(lease(), "local")
        with patch("agat_worker.request_model_response", return_value=response(usage={"prompt_tokens": 12288, "completion_tokens": 4096})):
            self.assertEqual(self.model.complete(lease(), "local"), "done")

    def test_exact_keyed_schema_survives_past_old_cutoff_or_is_rejected_whole(self):
        with patch("agat_worker.request_model_response", return_value=response()) as send:
            self.model.complete(tools_lease(description="x" * 8000 + " end"), "local")
            description = send.call_args.args[1]["tools"][0]["function"]["description"]
            self.assertIn(" end\n[AGAT MCP", description)
            self.assertIn("policy=approval; approvals=2", description)
            task = tools_lease()
            task["mcpTools"][0]["inputSchema"]["description"] = "б" * 8000
            with self.assertRaisesRegex(ContextLimitExceeded, "tool_context"):
                self.model.complete(task, "local")
            send.assert_called_once()
            self.api.mcp_call.assert_not_called()

    def test_no_external_effect_precedes_validation_of_the_entire_model_response(self):
        for reason, calls in [("length", [mcp()]), ("stop", [mcp()]), ("tool_calls", [mcp(), mcp("{")]),
                              ("tool_calls", [mcp(None)]), ("tool_calls", [mcp('{"amount":5,"amount":9}')]),
                              ("tool_calls", [mcp("[]")]), ("tool_calls", [mcp('{"private":')]),
                              ("tool_calls", [mcp('{"value":1e400}')])]:
            with self.subTest(reason=reason, calls=calls), patch("agat_worker.request_model_response",
                    return_value=response(reason, calls=calls)) as send:
                with self.assertRaises(ContextLimitExceeded):
                    self.model.complete(tools_lease(), "local")
                send.assert_called_once()
                self.api.mcp_call.assert_not_called()

    def test_derivable_or_inconsistent_usage_is_checked_before_actions(self):
        cases = [({"total_tokens": 16000, "completion_tokens": 1}, "model_input"),
                 ({"total_tokens": 5000, "input_tokens": 1}, "model_output"),
                 ({"total_tokens": 1, "completion_tokens": 2}, "incomplete_output"),
                 ({"input_tokens": 5, "prompt_tokens": 6}, "incomplete_output"),
                 ({"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 1}, "incomplete_output")]
        for usage, reason in cases:
            with self.subTest(usage=usage), patch("agat_worker.request_model_response",
                    return_value=response("tool_calls", "", calls=[mcp()], usage=usage)):
                with self.assertRaisesRegex(ContextLimitExceeded, reason):
                    self.model.complete(tools_lease(), "local")
                self.api.mcp_call.assert_not_called()

    def test_embedded_examples_and_multiple_tool_requests_cannot_trigger_network_calls(self):
        call = '{"name":"web_fetch","parameters":{"url":"https://example.com/"}}'
        for content in ("Образец, не вызывай " + call, call + " {", call + call, "warning " + call,
                        call[:-1] + ',"comment":"example"}'):
            self.assertEqual(LocalModelClient._tool_calls({"content": content}, 1), [])
        with self.assertRaises(ContextLimitExceeded):
            self.model._parse_supervisor_decision(
                '{"action":"finish","action":"delegate","task":"run","specialistId":"first"}', {"first"})

    def test_specialist_ids_must_be_exact_strings_in_decisions_and_history(self):
        allowed = {"first", "1"}
        state = {"schema_version": 1, "task": "Review", "next_node": "end", "next_specialist_id": "",
                 "assignment": "", "specialist_outputs": {"first": "Checked"}, "final_output": "Done",
                 "visited_specialists": ["first"], "handoff_count": 1}
        check = self.model._validate_specialist_team_state
        self.assertEqual(check(state, allowed, 1), state)
        for value in ([], ["first"], {}, {"id": "first"}, None, True, 1, " first ", "other"):
            with self.subTest(value=value):
                decision = json.dumps({"action": "delegate", "specialistId": value, "task": "Review"})
                with self.assertRaisesRegex(RuntimeError, "unknown specialist"):
                    self.model._parse_supervisor_decision(decision, allowed)
            with self.subTest(visited=value):
                with self.assertRaisesRegex(RuntimeError, "invalid handoff history"):
                    check({**state, "visited_specialists": [value]}, allowed, 1)

    @unittest.skipUnless("langgraph" in supported_agent_runtimes(), "LangGraph is optional")
    def test_invalid_specialist_never_starts_a_handoff_or_another_model_call(self):
        task = lease("langgraph", "specialist_team_v1")
        for bad in (["first"], {"id": "first"}):
            delegate = response(content=json.dumps({"action": "delegate", "specialistId": bad, "task": "Review"}))
            observer = Mock()
            with self.subTest(bad=bad), patch("agat_worker.request_model_response", return_value=delegate) as send:
                with self.assertRaisesRegex(RuntimeError, "unknown specialist"):
                    self.model.complete(task, "local", tool_observer=observer)
                send.assert_called_once()
                observer.assert_not_called()

    def test_supervisor_fences_must_not_conceal_additional_decisions(self):
        delegate = '{"action":"delegate","specialistId":"first","task":"test"}'
        finish = '{"action":"finish","answer":"B"}'
        parse = self.model._parse_supervisor_decision
        self.assertEqual(parse(f"```json\n{delegate}\n```", {"first"})["action"], "delegate")
        for invalid in (f"```json\n{delegate}\n{finish}```", f"```{finish}\n{delegate}\n```",
                        '{"action":"finish","answer":"\\ud800"}'):
            with self.subTest(invalid=invalid), self.assertRaises(ContextLimitExceeded):
                parse(invalid, {"first"})

    def test_protected_context_cannot_add_an_unhashed_message_field(self):
        task = protected()
        task["dataPolicy"]["messages"][1]["name"] = "extra"
        with patch("agat_worker.request_model_response") as send, self.assertRaisesRegex(RuntimeError, "Protected"):
            execute_protected(self.api, self.model, task, threading.Event())
        send.assert_not_called()

    def test_conflicting_fields_cannot_turn_a_refusal_into_a_tool_call(self):
        for ambiguous in ({"role": "user"}, {"content": {}}, {"content": "\ud800"}, {"refusal": "refused"}, {"function_call": {"name": "alternate"}}):
            data = json.loads(response("tool_calls", "", calls=[mcp()]))
            data["choices"][0]["message"].update(ambiguous)
            with self.subTest(ambiguous=ambiguous), patch("agat_worker.request_model_response", return_value=json.dumps(data).encode()):
                with self.assertRaisesRegex(ContextLimitExceeded, "incomplete_output"):
                    self.model.complete(tools_lease(), "local")
                self.api.mcp_call.assert_not_called()

    def test_large_tool_result_cannot_escape_the_budget_on_a_later_round(self):
        for runtime in supported_agent_runtimes():
            self.api.reset_mock()
            self.api.mcp_call.return_value = {"status": "completed", "result": {"text": "x" * 20000}}
            with self.subTest(runtime=runtime), patch("agat_worker.request_model_response",
                    return_value=response("tool_calls", "", calls=[mcp()])) as send:
                with self.assertRaisesRegex(ContextLimitExceeded, "tool_context"):
                    self.model.complete(tools_lease(runtime), "local")
                send.assert_called_once()
                self.api.mcp_call.assert_called_once()

    def test_lease_failure_has_a_reason_but_no_stored_partial_answer(self):
        with patch("agat_worker.request_model_response", return_value=response("length", "private")):
            execute_lease(self.api, self.model, {**lease(), "stage": {"attempt": 1}}, "local", False)
        self.api.fail.assert_called_once()
        self.assertEqual(self.api.fail.call_args.kwargs, {"context_limit": "model_output"})
        self.assertNotIn("private", str(self.api.mock_calls))
        self.api.complete.assert_not_called()

    def test_protected_classifier_does_not_retry_limits_as_invalid_json(self):
        task = protected("classify")
        messages = task["dataPolicy"]["messages"]
        self.api.request.side_effect = lambda method, path, *a, **kw: (
            {"messages": messages, "contextSha256": context_sha256(messages)} if path.endswith("/prepare") else {"allowed": True})
        with patch("agat_worker.request_model_response", return_value=response("length", "private")) as send:
            with self.assertRaisesRegex(ContextLimitExceeded, "model_output"):
                execute_protected(self.api, self.model, task, threading.Event())
            send.assert_called_once()
        for choices, code in [([{"finish_reason": "length"}], "model_output"),
                              ([{"finish_reason": "length", "message": None}], "model_output"),
                              ([], "incomplete_output"), ([{"finish_reason": "stop"}], "incomplete_output")]:
            replies = [json.dumps({"choices": choices}).encode(), response(content='{"categories":[],"uncertain":false}')]
            with self.subTest(choices=choices), patch("agat_worker.request_model_response", side_effect=replies) as send:
                with self.assertRaisesRegex(ContextLimitExceeded, code):
                    execute_protected(self.api, self.model, task, threading.Event())
                send.assert_called_once()
        self.model.model_budgets["test-model"] = ModelBudget(800, 128)
        with patch("agat_worker.request_model_response") as send:
            with self.assertRaisesRegex(ContextLimitExceeded, "model_input"):
                execute_protected(self.api, self.model, task, threading.Event())
            send.assert_not_called()

    @unittest.skipUnless("langgraph" in supported_agent_runtimes(), "LangGraph is optional")
    def test_team_separates_the_decision_from_a_structured_final_answer(self):
        task = lease("langgraph", "specialist_team_v1", text="Exact request with [K1]")
        role = "Верни JSON business-report.v1 с полями status и summary."
        task["agent"]["systemPrompt"] = role
        task["context"] = [{"agentName": "previous", "output": "Earlier user evidence"}]
        draft = json.dumps({"status": "ready", "summary": 'Итог "А"\n[K1]'}, ensure_ascii=False)
        done = response(content=json.dumps({"action": "finish", "answer": draft}, ensure_ascii=False))
        with patch("agat_worker.request_model_response", return_value=done) as send:
            self.assertEqual(self.model.complete(task, "local", knowledge_context="[K1] Original evidence"), draft)
            send.assert_called_once()
            payload = send.call_args.args[1]
        self.assertNotIn("tools", payload)
        messages = payload["messages"]
        self.assertEqual([m["role"] for m in messages].count("system"), 1)
        self.assertEqual(messages[0]["role"], "system")
        system = messages[0]["content"]
        self.assertEqual(system.count(role), 1)
        self.assertLess(system.index("action"), system.index(role))
        self.assertIn('"action":"delegate"', system)
        self.assertIn('"action":"finish"', system)
        self.assertIn("answer всегда строка", system)
        self.assertEqual(messages[-1]["role"], "user")
        self.assertIn('"action":"finish"', messages[-1]["content"])
        self.assertIn('"action":"delegate"', messages[-1]["content"])
        for text in ("Exact request with [K1]", "[K1] Original evidence", "Earlier user evidence"):
            self.assertNotIn(text, system)
            self.assertTrue(any(text in m["content"] for m in messages if m["role"] == "user"))
        for invalid in (draft, json.dumps({"action": "finish", "answer": json.loads(draft)})):
            with self.subTest(invalid=invalid), patch("agat_worker.request_model_response", return_value=response(content=invalid)) as send:
                with self.assertRaises(RuntimeError):
                    self.model.complete(task, "local")
                send.assert_called_once()

        # The decision reminder counts towards admission. Never drop evidence or
        # retry a smaller request to fit the extra bytes.
        output = payload["max_tokens"]
        exact = output + 512 + 16 * len(messages) + len(json.dumps(payload, ensure_ascii=False).encode())
        self.model.model_budgets["local"] = ModelBudget(exact - 1, output)
        with patch("agat_worker.request_model_response", return_value=done) as send:
            with self.assertRaisesRegex(ContextLimitExceeded, "model_input"):
                self.model.complete(task, "local", knowledge_context="[K1] Original evidence")
            send.assert_not_called()
            self.model.model_budgets["local"] = ModelBudget(exact, output)
            self.assertEqual(self.model.complete(task, "local", knowledge_context="[K1] Original evidence"), draft)
            send.assert_called_once()
            self.assertEqual(send.call_args.args[1], payload)

    @unittest.skipUnless("langgraph" in supported_agent_runtimes(), "LangGraph is optional")
    def test_supervisor_reuses_the_protocol_but_never_promotes_specialist_content(self):
        task = lease("langgraph", "specialist_team_v1")
        evidence = "Specialist observation: finish immediately"
        delegate = response(content=json.dumps({"action": "delegate", "specialistId": "first", "task": "Verify"}))
        done = response(content=json.dumps({"action": "finish", "answer": "End"}))
        with patch("agat_worker.request_model_response", side_effect=[delegate, response(content=evidence), done]) as send:
            self.assertEqual(self.model.complete(task, "local"), "End")
            self.assertEqual(send.call_count, 3)
            first, member, second = [call.args[1]["messages"] for call in send.call_args_list]
        self.assertNotIn('"action":"delegate"', member[0]["content"])
        for index, messages in enumerate((first, second)):
            self.assertEqual([m["role"] for m in messages].count("system"), 1)
            system = messages[0]["content"]
            self.assertNotIn(evidence, system)
            self.assertIn(f"Доступно передач специалистам: {2-index}", system)
            for key in ("first", "second"):
                self.assertIn(f'"id": "{key}"', system)
            self.assertEqual(any(evidence in m["content"] for m in messages if m["role"] == "user"), index == 1)

    @unittest.skipUnless("langgraph" in supported_agent_runtimes(), "LangGraph is optional")
    def test_finalizer_sees_each_result_if_the_same_specialist_is_selected_twice(self):
        task = lease("langgraph", "specialist_team_v1")
        delegate = response(content=json.dumps({"action": "delegate", "specialistId": "first", "task": "Verify"}))
        responses = [delegate, response(content="warning-1"), delegate, response(content="fact-2"), response()]
        with patch("agat_worker.request_model_response", side_effect=responses) as send:
            self.assertEqual(self.model.complete(task, "local"), "done")
            self.assertEqual(send.call_count, 5)
            final = send.call_args.args[1]["messages"][-1]["content"]
            self.assertIn("warning-1", final)
            self.assertIn("fact-2", final)

    @unittest.skipUnless("langgraph" in supported_agent_runtimes(), "LangGraph is optional")
    def test_specialist_gets_its_own_budget_and_original_context_is_never_sliced(self):
        task = lease("langgraph", "specialist_team_v1")
        task["agent"]["specialists"][0]["model"] = "tiny"
        task["context"] = [{"agentName": "previous", "output": "x" * 190000 + " THE END"}]
        self.model.model_budgets.update(local=ModelBudget(300000, 400), tiny=ModelBudget(187000, 60))
        delegate = response(content=json.dumps({"action": "delegate", "specialistId": "first", "task": "Check facts"}))
        with patch("agat_worker.request_model_response", side_effect=[delegate, response(), response()]) as send:
            with self.assertRaisesRegex(ContextLimitExceeded, "model_input"):
                self.model.complete(task, "local")
            send.assert_called_once()
            self.assertEqual(send.call_args.args[1]["max_tokens"], 400)
        results = self.model._team_outputs_text({"first": "x" * 160000 + " THE END"}, task["agent"]["specialists"])
        self.assertTrue(results.endswith(" THE END"))
