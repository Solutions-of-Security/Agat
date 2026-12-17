import io
import json
import os
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import Mock, patch

from agat_worker import CoordinatorClient, LocalModelClient, execute_knowledge_lease, execute_lease, parse_args
from model_budget import ContextLimitExceeded, EmbeddingBudget, parse_embedding_profiles


class EmbeddingBudgetTests(unittest.TestCase):
    def setUp(self):
        self.coordinator = Mock(spec=CoordinatorClient)
        self.send = Mock()
        self.client = LocalModelClient(
            "http://127.0.0.1:11434/v1", "", coordinator_client=self.coordinator, embedding_request=self.send,
            embedding_budgets={"small": EmbeddingBudget.for_model("small", 18)},
        )

    def test_configuration_requires_declared_exact_names_and_integer_windows(self):
        raw = '{"small":{"contextWindow":18}}'
        with patch.dict(os.environ, {"AGAT_EMBEDDING_PROFILES_JSON":raw}), \
                patch("sys.argv", ["worker","--models","writer","--embedding-models","small,embeddinggemma:latest"]):
            config = parse_args()
        self.assertEqual(config.embedding_budgets["small"].window, 18)
        self.assertEqual(config.embedding_budgets["embeddinggemma:latest"].window, 2048)
        self.assertEqual(EmbeddingBudget.for_model("provider/EmbeddingGemma:300m").window, 2048)
        self.assertEqual(EmbeddingBudget.for_model("local").window, 8192)
        for value in [None, [], {}, 0, True, "18", 18.0, 8, 2_000_001]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                parse_embedding_profiles(json.dumps({"small":{"contextWindow":value}}), ("small",))
        for body in ['{', '[]', '42', '{"small":2}', '{"unknown":{"contextWindow":30}}',
                     '{"small":{"ContextWindow":20}}', '{"small":{"contextWindow":32,"other":"x"}}',
                     '{"small":{"contextWindow":18,"contextWindow":19}}',
                     '{"small":{"contextWindow":18},"sm\\u0061ll":{"contextWindow":19}}',
                     '{"embeddinggemma":{"contextWindow":2049}}']:
            with self.subTest(body=body), self.assertRaises(ValueError):
                parse_embedding_profiles(body, ("small","embeddinggemma"))

    def test_each_input_is_checked_in_utf8_before_authorization_or_send(self):
        valid = ["я" * 5, "🙂🙂ab", "x" * 10, '"\n' * 5] * 8
        self.send.return_value = json.dumps({"data":[{"index":i,"embedding":[i+1,1]} for i in range(32)]}).encode()
        self.assertEqual(self.client.embed("small",valid)[-1], [32,1])
        self.assertEqual(self.send.call_args.args[1], {"model":"small","input":valid})
        self.send.reset_mock()
        for end in ["я"*5+"a","🙂🙂abc","x"*11,"bad\ud800"]:
            with self.subTest(end=end), self.assertRaisesRegex(ContextLimitExceeded, "embedding_input"):
                self.client.embed("small",valid[:-1] + [end])
        self.send.assert_not_called()
        self.coordinator.request.assert_not_called()

    def test_second_model_rejects_before_first_search_or_generation(self):
        groups = [{"collectionIds":[name], "embeddingModel":name, "topK":2} for name in ["wide","small"]]
        lease = {"leaseId":"query", "run":{"input":"private", "name":"Example"}, "context":[{"output":"XX"}],
                 "knowledge":{"groups":groups}, "stage":{"attempt":1}, "agent":{"name":"Editor"}}
        with patch.object(self.client,"_chat") as chat:
            execute_lease(self.coordinator, self.client, lease, "test", False)
        self.send.assert_not_called()
        self.coordinator.knowledge_search.assert_not_called()
        chat.assert_not_called()
        self.coordinator.fail.assert_called_once()
        self.assertEqual(self.coordinator.fail.call_args.kwargs, {"context_limit":"embedding_input"})
        self.assertNotIn("private",str(self.coordinator.fail.call_args))

    def test_indexing_sends_neither_partial_batch_nor_protected_text(self):
        for protected, dry in [(False,False),(True,False),(False,True)]:
            self.coordinator.reset_mock()
            lease = {"leaseId":"index", "collection":{"embeddingModel":"small"}, "document":{"name":"Synthetic"},
                     "chunks":[{"id":"fits","content":"я"*5},{"id":"large","content":"private-text"}]}
            if protected:
                lease["dataPolicy"] = {"version":1, "model":"small", "endpoint":self.client.base_url}
            out = io.StringIO()
            with self.subTest(protected=protected,dry=dry), redirect_stdout(out), redirect_stderr(out), \
                    patch("agat_worker.request_embedding_response") as isolated:
                execute_knowledge_lease(self.coordinator,self.client,lease,dry)
                self.send.assert_not_called()
                isolated.assert_not_called()
                self.coordinator.request.assert_not_called()
                self.coordinator.knowledge_complete.assert_not_called()
                self.coordinator.knowledge_fail.assert_called_once()
                self.assertEqual(self.coordinator.knowledge_fail.call_args.kwargs, {"context_limit":"embedding_input"})
                self.assertNotIn("private-text", out.getvalue() + str(self.coordinator.knowledge_fail.call_args))

    def test_worker_failure_body_is_backward_compatible(self):
        with patch.object(CoordinatorClient,"request",return_value={"retrying":False}) as send:
            api = CoordinatorClient("http://unused.invalid","")
            api.knowledge_fail("fixture","temporary")
            self.assertEqual(send.call_args.args[-1], {"error":"temporary"})
            api.knowledge_fail("fixture","failure",context_limit="embedding_input")
            self.assertEqual(send.call_args.args[-1], {"error":"failure","contextLimit":"embedding_input"})
