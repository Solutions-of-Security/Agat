import copy
import hashlib
import unittest
from unittest.mock import Mock, patch

from agat_worker import ApiError, ContextLimitExceeded, CoordinatorClient, LocalModelClient, execute_lease
from embedding_http import HttpResponseError
from model_budget import EmbeddingBudget
from data_policy import protected_context


def memory(text):
    return {"kind": "working", "content": text}


def hit(index, size=10):
    return {"marker": f"K{index}", "content": "x" * size, "provenance": {"documentName": "doc"}}


class ContextLimitTests(unittest.TestCase):
    def setUp(self):
        self.coordinator = Mock(spec=CoordinatorClient)
        self.coordinator.knowledge_search.return_value = {"hits": []}
        self.model = LocalModelClient("http://unused.invalid/v1", "", coordinator_client=self.coordinator)
        self.model.embed = Mock(return_value=[[1, 2]])
        self.group = {"embeddingModel": "embed", "collectionIds": ["docs"], "topK": 1}
        self.knowledge = {"groups": [self.group], "memory": []}
        self.lease = {"leaseId": "fixture", "run": {"input": "q", "name": "run"}, "agent": {"name": "guide"},
                      "stage": {"attempt": 1}, "knowledge": self.knowledge}

    def retrieve(self):
        return self.model.retrieve_knowledge(self.lease)

    def report_stage(self, question="Вопрос 🍎", previous="д" * 1100):
        self.group["embeddingModel"] = "embeddinggemma"
        self.knowledge.update(inputFromLastTransform=True, reportQuestion={
            "profile": "internal-report.v1", "bytes": len(question.encode()),
            "sha256": hashlib.sha256(question.encode()).hexdigest(),
        })
        self.lease["agent"].update(role="Анализ", runtime="single")
        self.lease["stage"].update(processNodeId="analyst")
        value = f"Анализ\nИсходный вопрос:\n{question}\nПредыдущий результат:\n{previous}"
        self.lease["run"]["input"] = value
        self.lease["context"] = [{"output": "Ранее"}, {"output": previous}, {"output": value}]

    def test_v1_report_overflow_uses_the_whole_original_question_for_retrieval_only(self):
        question = "Сопоставь 🍎\nПредыдущий результат:\nвторой вопрос\nконец"
        self.report_stage(question)
        before = copy.deepcopy(self.lease)
        self.retrieve()
        self.assertEqual(self.model.embed.call_args.args[1], [question])
        self.assertEqual(self.lease, before)
        self.assertIn("выбран", self.coordinator.event.call_args.args[1])
        data = self.coordinator.event.call_args.kwargs["data"]
        self.assertEqual(data["reportQuestionSha256"], hashlib.sha256(question.encode()).hexdigest())
        self.assertEqual(data["attempt"], 1)
        self.assertNotIn(question, str(data))
        self.assertNotIn("дд", str(data))

    def test_v1_report_keeps_the_existing_query_when_it_fits(self):
        self.report_stage(previous="кратко")
        self.retrieve()
        self.assertEqual(self.model.embed.call_args.args[1], [
            self.lease["run"]["input"] + "\n\nРанее\n\nкратко"])
        self.coordinator.event.assert_not_called()

    def test_v1_report_refuses_invalid_bindings_and_an_oversized_original(self):
        self.report_stage()
        template = copy.deepcopy(self.lease)
        for change in ["missing", "profile", "hash", "size", "shape", "format", "role", "model", "tools", "protected",
                       "guard", "scope", "groups", "transform", "mismatch", "runtime", "source", "large", "empty"]:
            self.lease = copy.deepcopy(template)
            self.knowledge = k = self.lease["knowledge"]
            m = k["reportQuestion"]
            g = k["groups"][0]
            if change == "missing":
                del k["reportQuestion"]
            elif change == "profile":
                m["profile"] = "internal-report.v2"
            elif change == "hash":
                m["sha256"] = "0" * 64
            elif change == "size":
                m["bytes"] = True
            elif change == "shape":
                m["raw"] = "other"
            elif change == "format":
                self.lease["run"]["input"] = self.lease["run"]["input"].replace("Предыдущий", "Другой")
                self.lease["context"][-1]["output"] = self.lease["run"]["input"]
            elif change == "role":
                self.lease["stage"]["processNodeId"] = "other"
            elif change == "model":
                g["embeddingModel"] = "another"
                self.model.embedding_budgets["another"] = EmbeddingBudget(2048)
            elif change == "tools":
                self.lease["mcpTools"] = [{}]
            elif change == "protected":
                self.lease["dataPolicy"] = {"version": 1}
            elif change == "guard":
                k["embeddingProtection"] = {"models": ["embeddinggemma"]}
            elif change == "scope":
                g["collectionIds"].append("different")
            elif change == "groups":
                k["groups"].append(copy.deepcopy(g))
            elif change == "transform":
                k["inputFromLastTransform"] = False
            elif change == "mismatch":
                self.lease["context"][-1]["output"] = "other"
            elif change == "runtime":
                self.lease["agent"]["runtime"] = "langgraph"
            elif change == "source":
                self.lease["agent"]["role"] = "Автор"
            elif change in ("large", "empty"):
                self.group = g
                self.report_stage(question="я" * 1021 if change == "large" else "")
            with self.subTest(change=change), self.assertRaises(ContextLimitExceeded) as failure:
                self.retrieve()
            self.assertEqual(failure.exception.code, "embedding_input")
        self.model.embed.assert_not_called()
        self.coordinator.knowledge_search.assert_not_called()
        self.coordinator.event.assert_not_called()

    def test_v1_report_does_not_retry_failed_embedding_requests(self):
        self.report_stage()
        self.model.embed.side_effect = ContextLimitExceeded("embedding_input")
        with self.assertRaises(ContextLimitExceeded):
            self.retrieve()
        self.model.embed.assert_called_once()
        self.coordinator.knowledge_search.assert_not_called()

    def test_memory_is_preserved_including_last_character_and_all_wrappers(self):
        self.knowledge["memory"] = [memory("🌍" * 9999 + "OK")]
        self.assertTrue(self.retrieve().endswith("🌍" * 9999 + "OK"))
        self.knowledge["memory"] = [memory("x" * 500)] * 40
        self.knowledge["memoryLimited"] = True
        result = self.retrieve()
        self.assertIn("часть доступной памяти", result)
        self.assertIn("[M40]", result)
        self.assertEqual(result.count("x" * 500), 40)

    def test_invalid_selection_is_rejected_before_any_embedding(self):
        for entries in ([memory("🌍" * 10000 + "X")], [memory("x")] * 41, [memory("x" * 20000), memory("y")]):
            self.knowledge["memory"] = entries
            with self.assertRaisesRegex(ContextLimitExceeded, "memory"):
                self.retrieve()
        self.knowledge["memory"] = []
        self.knowledge["groups"] = [self.group] * 9
        with self.assertRaisesRegex(ContextLimitExceeded, "retrieval_groups"):
            self.retrieve()
        for invalid in (None, "2", True, 21, 0):
            self.knowledge["groups"] = [self.group, {**self.group, "topK": invalid}]
            with self.assertRaisesRegex(RuntimeError, "invalid retrieval"):
                self.retrieve()
        self.model.embed.assert_not_called()
        self.coordinator.knowledge_search.assert_not_called()

    def test_query_counts_prior_results_and_separators_and_rejects_the_next_character(self):
        # Isolate the retrieval limit from the per-model admission check.
        self.model.embedding_budgets["embed"] = EmbeddingBudget.for_model("embed", 65_536)
        self.lease["context"] = [{"output": "x" * 49997}]
        self.retrieve()
        self.assertEqual(self.model.embed.call_args.args[1], ["q\n\n" + "x" * 49997])
        self.lease["context"][0]["output"] += "Y"
        with self.assertRaisesRegex(ContextLimitExceeded, "retrieval_query"):
            self.retrieve()
        self.model.embed.assert_called_once()

    def test_verified_transform_input_is_embedded_once_but_both_copies_reach_chat(self):
        text = "я" * 700
        self.group["embeddingModel"] = "embeddinggemma"
        self.lease["run"]["input"] = text
        self.lease["agent"]["systemPrompt"] = "Compare"
        self.lease["context"] = [{"agentName": "older", "output": "other"},
                                 {"agentName": "transform", "output": text}]
        self.knowledge["inputFromLastTransform"] = True
        with patch.object(self.model, "_chat", return_value={"content": "done"}) as chat:
            self.assertEqual(self.model.complete(self.lease, "local"), "done")
        self.assertEqual(self.model.embed.call_args.args[1], [text + "\n\nother"])
        message = chat.call_args.args[1][1]["content"]
        self.assertEqual(message.count(text), 2)
        self.assertIn("other", message)
        self.assertEqual(self.lease["context"][-1]["output"], text)

    def test_only_a_certified_exact_final_copy_changes_the_query(self):
        for flag, last, expected in [
            (True, "q", "q\n\nq\n\nother"),
            (True, "Q", "q\n\nq\n\nother\n\nQ"),
            (True, "q ", "q\n\nq\n\nother\n\nq"),
            (False, "q", "q\n\nq\n\nother\n\nq"),
            (1, "q", "q\n\nq\n\nother\n\nq"),
        ]:
            with self.subTest(flag=flag, last=last):
                self.knowledge["inputFromLastTransform"] = flag
                self.lease["context"] = [{"output": "q"}, {"output": "other"}, {"output": last}]
                self.retrieve()
                self.assertEqual(self.model.embed.call_args.args[1], [expected])

    def test_transform_alias_never_changes_protected_or_legacy_requests(self):
        self.lease["context"] = [{"output": "q"}]
        self.retrieve()
        self.assertEqual(self.model.embed.call_args.args[1], ["q\n\nq"])
        self.knowledge["inputFromLastTransform"] = True
        self.lease["dataPolicy"] = {"version": 1}
        self.retrieve()
        self.assertEqual(self.model.embed.call_args.args[1], ["q\n\nq"])
        del self.lease["dataPolicy"]
        self.knowledge["embeddingProtection"] = {"models": ["other"]}
        self.retrieve()
        self.assertEqual(self.model.embed.call_args.args[1], ["q\n\nq"])

    def test_duplicate_does_not_bypass_context_or_model_limits(self):
        self.knowledge["inputFromLastTransform"] = True
        self.group["embeddingModel"] = "embeddinggemma"
        for text, code in [("x" * 25000, "retrieval_query"), ("я" * 1021, "embedding_input")]:
            self.lease["run"]["input"] = text
            self.lease["context"] = [{"output": text}]
            with self.assertRaisesRegex(ContextLimitExceeded, code):
                self.retrieve()
        self.lease["context"] = [{"output": None}]
        with self.assertRaisesRegex(RuntimeError, "Malformed retrieval query output"):
            self.retrieve()
        self.model.embed.assert_not_called()
        self.coordinator.knowledge_search.assert_not_called()

    def test_retrieved_text_cannot_be_silently_replaced_or_dropped(self):
        self.coordinator.knowledge_search.return_value = {"hits": [hit(7, 8000)]}
        self.assertIn("[K7] doc\n" + "x" * 8000, self.retrieve())
        for hits in ([hit(1, 8001)], [hit(i, 8000) for i in range(1, 8)], [hit(i) for i in range(1, 22)]):
            self.coordinator.knowledge_search.return_value = {"hits": hits}
            with self.assertRaisesRegex(ContextLimitExceeded, "retrieval_hits"):
                self.retrieve()
        for invalid in (None, {}, hit(1), hit(0), hit(2, 0), {**hit(2), "marker": "K2 private"}):
            self.coordinator.knowledge_search.return_value = {"hits": [hit(1), invalid]}
            with self.assertRaisesRegex(RuntimeError, "evidence|malformed"):
                self.retrieve()

    def test_exact_hit_boundary_includes_separators_and_source_metadata(self):
        hits = [hit(i, 3700) for i in range(1, 14)]
        for item in hits:
            item["provenance"].update(sourceUri="agat://file", extraction={"emptyPageCount": 1})
        self.coordinator.knowledge_search.return_value = {"hits": hits}
        # Measure identical wrappers once with a short last hit.
        hits[-1]["content"] = "x"
        wrappers_and_others = len(self.retrieve().split("\n\n", 1)[1]) - 1
        remaining = 50_000 - wrappers_and_others
        self.assertIn(remaining, range(1, 4000))
        hits[-1]["content"] = "y" * remaining
        self.assertTrue(self.retrieve().endswith("y" * remaining))
        hits[-1]["content"] += "z"
        with self.assertRaisesRegex(ContextLimitExceeded, "retrieval_hits"):
            self.retrieve()

    def test_only_structured_candidate_overflow_is_a_terminal_search_failure(self):
        api = CoordinatorClient("http://unused.invalid", "test")
        api.node_token = "test"
        for status, reason, terminal in [(400, "retrieval_candidates", True), (400, "memory", False),
                                         (400, None, False), (503, "retrieval_candidates", False)]:
            body = '{"error":"private","contextLimit":"' + str(reason) + '"}' if reason else '{"error":"private"}'
            error = HttpResponseError(status, body, "Knowledge")
            with self.subTest(status=status, reason=reason), patch("agat_worker.request_knowledge_response", side_effect=error):
                with self.assertRaises(ContextLimitExceeded if terminal else ApiError) as raised:
                    api.knowledge_search("lease", [])
                if terminal:
                    self.assertEqual(raised.exception.code, "retrieval_candidates")
                    self.assertNotIn("private", str(raised.exception))

    def test_context_failure_reports_only_the_code_and_never_calls_chat(self):
        self.lease["run"]["input"] = "private" * 10000
        with patch.object(self.model, "_chat") as chat:
            execute_lease(self.coordinator, self.model, self.lease, "test", False)
        self.model.embed.assert_not_called()
        chat.assert_not_called()
        self.coordinator.complete.assert_not_called()
        self.coordinator.fail.assert_called_once()
        self.assertNotIn("private", str(self.coordinator.fail.call_args))
        self.assertEqual(self.coordinator.fail.call_args.kwargs, {"context_limit": "retrieval_query"})
        with patch.object(CoordinatorClient, "request") as send:
            CoordinatorClient("http://unused.invalid", "").fail("fixture", "failure", context_limit="retrieval_query")
            self.assertEqual(send.call_args.args[-1], {"error": "failure", "contextLimit": "retrieval_query"})

    def test_protected_boundary_passes_only_an_allowlisted_code(self):
        self.lease["dataPolicy"] = {"version": 1, "model": "test", "endpoint": self.model.base_url}
        self.lease["run"]["input"] = "private" * 10000
        with self.assertRaisesRegex(ContextLimitExceeded, "^Context limit exceeded: retrieval_query$"):
            with protected_context(self.model, self.lease):
                self.retrieve()
        with self.assertRaisesRegex(RuntimeError, "^Protected execution failed$"):
            with protected_context(self.model, self.lease):
                raise ContextLimitExceeded("private")
