from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import copy
import json
import threading
import unittest
from unittest.mock import Mock, patch

import agat_worker
from agat_worker import LocalModelClient
from data_policy import context_sha256, execute_protected, protected_context
from embedding_http import request_model_response


MESSAGES = [{"role": "system", "content": "Отвечай по данным."}, {"role": "user", "content": "Объясни радугу 🌈"}]


def lease(phase="answer"):
    return {"leaseId": "test-lease", "agent": {"runtime": "single"}, "run": {"input": "Радуга"},
            "knowledge": {"groups": [], "memory": []}, "mcpTools": [],
            "dataPolicy": {"version": 1, "phase": phase, "model": "test-model", "endpoint": "http://internal.invalid/v1",
                           "messages": copy.deepcopy(MESSAGES), "contextSha256": context_sha256(MESSAGES)}}


class ProtectedWorkerTests(unittest.TestCase):
    def setUp(self):
        self.coordinator = Mock()
        self.coordinator.request.return_value = {"allowed": True}
        self.client = LocalModelClient("http://internal.invalid/v1", "", coordinator_client=self.coordinator)
        self.response = json.dumps({"choices": [{"finish_reason": "stop", "message": {"content": "Готово"}}]}).encode()

    def test_response_sends_only_frozen_messages_and_no_tools_with_redirects_disabled(self):
        with patch.object(agat_worker, "request_model_response", return_value=self.response) as http:
            result = execute_protected(self.coordinator, self.client, lease(), threading.Event())
        self.assertEqual(result, "Готово")
        payload = http.call_args.args[1]
        self.assertEqual(payload["messages"], MESSAGES)
        self.assertNotIn("tools", payload)
        self.assertFalse(http.call_args.kwargs["allow_redirects"])
        self.assertEqual(self.coordinator.request.call_args.args[1], "/api/v1/leases/test-lease/data/authorize")
        self.assertEqual(self.coordinator.request.call_args.args[2]["contextSha256"], context_sha256(MESSAGES))

    def test_changed_context_endpoint_model_and_denied_authorization_never_send(self):
        for mutation in ("hash", "endpoint", "model", "denied", "tools", "memory", "team", "retrieval"):
            with self.subTest(mutation=mutation):
                task = lease()
                self.coordinator.request.return_value = {"allowed": mutation != "denied"}
                if mutation == "hash": task["dataPolicy"]["messages"][1]["content"] += "extra"
                if mutation == "endpoint": task["dataPolicy"]["endpoint"] = "http://outside.invalid/v1"
                if mutation == "model": task["dataPolicy"]["model"] = ""
                if mutation == "tools": task["mcpTools"] = [{"name": "web"}]
                if mutation == "memory": task["knowledge"]["memory"] = [{"content": "secret"}]
                if mutation == "team": task["agent"]["runtime"] = "langgraph"
                if mutation == "retrieval": task["knowledge"]["groups"] = [{"embeddingModel": "embed"}]
                with patch.object(agat_worker, "request_model_response") as http:
                    with self.assertRaises(RuntimeError): execute_protected(self.coordinator, self.client, task, threading.Event())
                    http.assert_not_called()

    def test_runtime_change_after_guard_is_checked_on_every_call(self):
        with patch.object(agat_worker, "request_model_response") as http:
            with self.assertRaises(RuntimeError):
                with protected_context(self.client, lease()):
                    self.client._chat("different-model", MESSAGES, with_tools=False)
            http.assert_not_called()

    def test_ambiguous_classifier_output_is_never_authenticated_as_public(self):
        self.coordinator.request.side_effect = lambda method, path, body: {
            "messages": MESSAGES, "contextSha256": context_sha256(MESSAGES),
        } if path.endswith("prepare") else {"allowed": True}
        for raw in (r'{"categories":["medical"],"categ\u006fries":[],"uncertain":false}',
                    '{"categories":[],"uncertain":true,"uncertain":false}',
                    '{"categories":[],"uncertain":false,"unexpected":true}'):
            response = json.dumps({"choices": [{"finish_reason": "stop", "message": {"content": raw}}]}).encode()
            with self.subTest(raw=raw), patch.object(self.client, "retrieve_knowledge"), \
                    patch.object(agat_worker, "request_model_response", return_value=response) as http:
                result = json.loads(execute_protected(self.coordinator, self.client, lease("classify"), threading.Event()))
                self.assertTrue(result["uncertain"])
                self.assertEqual(http.call_count, 2)

    def test_protected_model_calls_omit_trace_headers(self):
        with patch.object(self.client.telemetry, "inject") as inject, \
                patch.object(agat_worker, "request_model_response", return_value=self.response):
            execute_protected(self.coordinator, self.client, lease(), threading.Event())
        inject.assert_not_called()

    def test_classifier_exhaustion_becomes_unknown_without_exporting_provider_text(self):
        self.coordinator.request.side_effect = lambda method, path, body: {"messages": MESSAGES, "contextSha256": context_sha256(MESSAGES)} if path.endswith("prepare") else {"allowed": True}
        with patch.object(self.client, "retrieve_knowledge"), patch.object(agat_worker, "request_model_response", side_effect=RuntimeError("password=do-not-log")) as http:
            result = json.loads(execute_protected(self.coordinator, self.client, lease("classify"), threading.Event()))
        self.assertEqual(http.call_count, 2)
        self.assertTrue(result["uncertain"])
        self.assertEqual(result["categories"], [])
        self.assertNotIn("do-not-log", json.dumps(result))

    def test_classifier_checks_all_messages_and_rejects_unknown_category(self):
        self.coordinator.request.side_effect = lambda method, path, body: {"messages": MESSAGES, "contextSha256": context_sha256(MESSAGES)} if path.endswith("prepare") else {"allowed": True}
        invalid = json.dumps({"choices": [{"finish_reason": "stop", "message": {"content": '{"categories":["wrong"],"uncertain":false}'}}]}).encode()
        valid = json.dumps({"choices": [{"finish_reason": "stop", "message": {"content": '{"categories":["personal","medical"],"uncertain":false}'}}]}).encode()
        with patch.object(self.client, "retrieve_knowledge"), patch.object(agat_worker, "request_model_response", side_effect=[invalid, valid]) as http:
            result = json.loads(execute_protected(self.coordinator, self.client, lease("classify"), threading.Event()))
        self.assertEqual(result["categories"], ["personal", "medical"])
        self.assertEqual(http.call_args.args[1]["messages"][1]["content"],
                         json.dumps(MESSAGES, ensure_ascii=False, separators=(",", ":")))
        self.assertFalse(http.call_args.kwargs["allow_redirects"])

    def test_incomplete_rag_fails_before_classification(self):
        with patch.object(self.client, "retrieve_knowledge", side_effect=RuntimeError("private document")), patch.object(agat_worker, "request_model_response") as http:
            with self.assertRaisesRegex(RuntimeError, "Protected execution failed"):
                execute_protected(self.coordinator, self.client, lease("classify"), threading.Event())
            http.assert_not_called()
            self.coordinator.request.assert_not_called()

    def test_cancelled_request_never_calls_model(self):
        cancelled = threading.Event(); cancelled.set()
        with patch.object(agat_worker, "request_model_response") as http:
            with self.assertRaises(RuntimeError): execute_protected(self.coordinator, self.client, lease(), cancelled)
            http.assert_not_called()

    def test_embedding_guard_reauthorizes_and_disables_redirects(self):
        with patch.object(agat_worker, "request_embedding_response", return_value=b'{"data":[{"index":0,"embedding":[1,0]}]}') as http:
            with protected_context(self.client, lease("classify")):
                self.client.embed("embed", ["private input"])
        self.assertFalse(http.call_args.kwargs["allow_redirects"])
        self.assertEqual(self.coordinator.request.call_args.args[2]["kind"], "embedding")

    def test_redirect_does_not_reach_second_endpoint(self):
        calls = []
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_): pass
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                calls.append(self.path)
                self.send_response(307)
                self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/leak")
                self.send_header("Content-Length", "0")
                self.end_headers()
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        try:
            with self.assertRaises(RuntimeError):
                request_model_response(f"http://127.0.0.1:{server.server_port}/model", {"messages": MESSAGES}, {},
                                       timeout=3, cancelled=None, max_response_bytes=1024, max_error_bytes=1024, allow_redirects=False)
            self.assertEqual(calls, ["/model"])
        finally:
            server.shutdown(); server.server_close(); thread.join(2)


if __name__ == "__main__": unittest.main()
