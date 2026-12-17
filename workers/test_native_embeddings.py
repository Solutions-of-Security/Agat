import io
import json
import os
import threading
import unittest
from contextlib import contextmanager, nullcontext, redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import Mock, patch

from agat_worker import CoordinatorClient, LocalModelClient, execute_knowledge_lease, parse_args, worker_labels
from data_policy import protected_context
from embedding_http import local_ollama_embed_url
from embedding_transport import EmbeddingSessionPool
from model_budget import ContextLimitExceeded, EmbeddingBudget, parse_embedding_profiles


LIMIT = b'{"error":"the input length exceeds the context length"}'
PROFILES = {"local": EmbeddingBudget.for_model("local", 32, api="ollama")}


def answer(**overrides):
    return {"model": "local", "prompt_eval_count": 7, "embeddings": [[1.0, 0.5]], **overrides}


@contextmanager
def server():
    calls = []
    replies = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            calls.append((self.path, {}, {}))
            self.send_error(404)

        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, data, self.headers))
            status, value, headers = replies.pop(0) if replies else (500, {}, {})
            body = value if isinstance(value, bytes) else json.dumps(value).encode()
            self.send_response(status)
            for name, value in {"Content-Length": str(len(body)), "Content-Type": "application/json", **headers}.items():
                if value is not None:
                    self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as httpd:
        thread = threading.Thread(target=httpd.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{httpd.server_port}/v1", calls, replies
        finally:
            httpd.shutdown()
            thread.join(3)


class NativeEmbeddingTests(unittest.TestCase):
    def test_only_explicit_profiles_may_select_the_local_route(self):
        profile = '{"local":{"contextWindow":32,"api":"ollama"}}'
        self.assertEqual(parse_embedding_profiles(profile, ("local",)), PROFILES)
        for raw in ["", "{}", '{"local":{"contextWindow":32}}', '{"local":{"contextWindow":32,"api":"openai"}}']:
            self.assertEqual(parse_embedding_profiles(raw, ("local",))["local"].api, "openai")
        for api in ["OLLAMA", "native", "", None, True, 0, {}, []]:
            with self.subTest(api=api), self.assertRaises(ValueError):
                parse_embedding_profiles(json.dumps({"local": {"api": api, "contextWindow": 32}}), ("local",))
        for raw in ['{"local":{"api":"ollama"}}', '{"local":{"api":"openai","api":"ollama","contextWindow":32}}']:
            with self.assertRaises(ValueError):
                parse_embedding_profiles(raw, ("local",))
        for origin in ["http://127.0.0.1:11434", "http://[::1]:1080", "https://[::1]"]:
            for ending in ["/v1", "/v1/"]:
                self.assertEqual(local_ollama_embed_url(origin + ending), origin + "/api/embed")
        for url in ["http://localhost/v1", "https://example.invalid/v1", "http://127.0.0.1:0/v1",
                    "http://127.0.0.1:65536/v1", "http://127.0.0.1/base/v1", "http://127.0.0.1/v1//",
                    "http://a@127.0.0.1/v1", "http://127.0.0.1/v1?x", "http://127.0.0.1/v1#x",
                    "http://127.0.0.1/v1\n", "http://127.0.0.1", "http://127.0.0.1.invalid/v1"]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                LocalModelClient(url, "", embedding_budgets=PROFILES)
        with patch.dict(os.environ, {"AGAT_EMBEDDING_PROFILES_JSON": profile}), \
                patch("sys.argv", ["worker", "--models", "writer", "--embedding-models", "local",
                                   "--model-url", "http://other.invalid/v1"]), \
                redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            parse_args()

    def test_isolated_and_session_transport_send_exact_payload_without_forwarding_credentials(self):
        inputs = ["Текст", "🙂"]
        vectors = [[1, 2], [3, 4]]
        for session in [False, True]:
            with self.subTest(session=session), server() as (url, calls, replies), \
                    patch.dict(os.environ, {"no_proxy": "", "NO_PROXY": "",
                                            "http_proxy": "http://127.0.0.1:1", "HTTP_PROXY": "http://127.0.0.1:1"}), \
                    (EmbeddingSessionPool(1) if session else nullcontext()) as pool:
                client = LocalModelClient(url, "private-key", embedding_budgets=PROFILES,
                                          embedding_request=pool.request if pool else None, embedding_timeout=4)
                replies.append((200, answer(embeddings=vectors, prompt_eval_count=34), {}))
                self.assertEqual(client.embed("local", inputs), vectors)
                self.assertEqual(len(calls), 1)
                route, request, headers = calls[0]
                self.assertEqual(route, "/api/embed")
                self.assertIsNone(headers.get("Authorization"))
                self.assertIsNone(headers.get("traceparent"))
                self.assertEqual(request, {"model": "local", "input": inputs, "truncate": False, "options": {"num_ctx": 32}})
                self.assertIs(request["truncate"], False)
                with self.assertRaises(ContextLimitExceeded):
                    client.embed("local", inputs + ["я" * 13])
                self.assertEqual(len(calls), 1)

    def test_native_profile_never_advertises_protected_execution_even_with_legacy_labels(self):
        with patch.dict(os.environ, {"AGAT_WORKER_LABELS": "dataPolicy=sensitive-v1,team=example",
                                    "AGAT_EMBEDDING_PROFILES_JSON": '{"local":{"contextWindow":32,"api":"ollama"}}'}), \
                patch("sys.argv", ["worker", "--models", "writer", "--embedding-models", "other,local",
                                   "--model-url", "http://127.0.0.1:11434/v1"]):
            config = parse_args()
            self.assertNotIn("dataPolicy", worker_labels(config))
            self.assertEqual(worker_labels(config)["team"], "example")
            with patch.dict(os.environ, {"AGAT_EMBEDDING_PROFILES_JSON": ""}):
                self.assertEqual(worker_labels(parse_args())["dataPolicy"], "sensitive-v1")

    def test_protected_routes_are_checked_before_query_or_model_authorization(self):
        backend = Mock()
        coordinator = Mock(spec=CoordinatorClient)
        url = "http://127.0.0.1:11434/v1"
        client = LocalModelClient(url, "private-key", embedding_budgets=PROFILES, embedding_request=backend,
                                  coordinator_client=coordinator)
        policy = {"version": 1, "endpoint": url, "model": "local"}
        groups = [{"collectionIds": [name], "embeddingModel": name} for name in ["compatible", "local"]]
        lease = {"leaseId": "test", "run": {"input": "private text"}, "context": [], "knowledge": {
            "groups": groups, "embeddingProtection": {"models": ["local"], **policy}}}
        with patch("agat_worker.request_embedding_response") as isolated:
            with self.assertRaisesRegex(RuntimeError, "Protected execution failed"):
                with protected_context(client, {"leaseId": "test", "dataPolicy": policy}):
                    client.embed("local", ["private text"])
            with self.assertRaisesRegex(RuntimeError, "Protected embeddings"):
                client.retrieve_knowledge(lease)
            coordinator.request.assert_not_called()
            coordinator.knowledge_search.assert_not_called()
            backend.assert_not_called()
            isolated.assert_not_called()

class EmbeddingResponseTests(unittest.TestCase):
    def test_only_the_known_refusal_is_terminal_and_no_failure_triggers_fallback(self):
        for session in [False, True]:
            with self.subTest(session=session), server() as (url, calls, replies), \
                    (EmbeddingSessionPool(1) if session else nullcontext()) as pool:
                client = LocalModelClient(url, "", embedding_budgets=PROFILES, embedding_timeout=4,
                                          embedding_request=pool.request if pool else None)
                for status, value, headers, terminal in [
                    (400, LIMIT, {}, True),
                    (400, LIMIT + b"\n", {}, True),
                    (400, LIMIT + b"\x0b", {}, False),
                    (400, b"\x0c" + LIMIT, {}, False),
                    (400, LIMIT, {"Content-Length": str(len(LIMIT) + 20)}, False),
                    (400, LIMIT, {"Content-Range": "bytes 0-9/20"}, False),
                    (400, LIMIT + b"private-text", {}, False),
                    (400, {"error": "private-text"}, {}, False),
                    (503, LIMIT, {}, False),
                    (302, {}, {"Location": url + "/unexpected"}, False),
                    (206, answer(), {}, False),
                    (200, answer(), {"Content-Range": "bytes 0-9/20"}, False),
                    (200, answer(), {"Content-Length": "240"}, False),
                    (200, answer(), {"Transfer-Encoding": "gzip", "Content-Length": None}, False),
                    (200, answer(), {"Transfer-Encoding": "gzip"}, False),
                    (200, answer(model="private-text"), {}, False),
                ]:
                    before = len(calls)
                    replies.append((status, value, headers))
                    with self.subTest(status=status, headers=headers), self.assertRaises(RuntimeError) as caught:
                        client.embed("local", ["private-text"])
                    self.assertEqual(len(calls), before + 1)
                    self.assertEqual(calls[-1][0], "/api/embed")
                    self.assertNotIn("private-text", str(caught.exception))
                    self.assertEqual(isinstance(caught.exception, ContextLimitExceeded), terminal)
                    if terminal:
                        self.assertEqual(caught.exception.code, "embedding_input")
                replies.append((200, answer(), {}))
                self.assertEqual(client.embed("local", ["text"]), [[1, 0.5]])
                replies.append((400, LIMIT, {}))
                with self.assertRaisesRegex(RuntimeError, "HTTP 400") as compatible:
                    client.embed("compatible", ["text"])
                self.assertNotIsInstance(compatible.exception, ContextLimitExceeded)
                self.assertEqual(calls[-1][0], "/v1/embeddings")
                for field, invalid in [("complete", False), ("done", False), ("status", "incomplete"),
                                       ("status", "In Progress"), ("incomplete_details", {"reason": "partial"}),
                                       ("finish_reason", "length"), ("partial", True), ("truncated", True)]:
                    for level in ["item", "response"]:
                        output = {"data": [{"embedding": [1, 2]}]}
                        target = output["data"][0] if level == "item" else output
                        target[field] = invalid
                        replies.append((200, output, {}))
                        with self.subTest(level=level, field=field), self.assertRaisesRegex(RuntimeError, "Incomplete embedding"):
                            client.embed("compatible", ["text"])
                replies.append((200, {"status": 200, "done": True, "data": [{"complete": True, "embedding": [1]}]}, {}))
                self.assertEqual(client.embed("compatible", ["text"]), [[1.0]])

    def test_ambiguous_or_partial_vectors_are_never_used(self):
        send = Mock()
        client = LocalModelClient("http://127.0.0.1:11434/v1", "", embedding_budgets=PROFILES, embedding_request=send)
        for value in [
            {"data": [{"embedding": [1, 2]}]}, answer(model="other"), answer(truncated=True), answer(done=False),
            answer(prompt_eval_count=0), answer(prompt_eval_count=None), answer(prompt_eval_count=33),
            answer(prompt_eval_count=True), answer(prompt_eval_count=1.2), answer(error="private-text"),
            answer(embeddings=[]), answer(embeddings=[[0, 0]]), answer(embeddings=[[False, 0]]),
            answer(embeddings=[[float("inf")]]), answer(embeddings=[[10**500]]), answer(embeddings=[[1] * 4097]),
            b'{"model":"local","model":"local","prompt_eval_count":3,"embeddings":[[1]]}',
            b'{"model":"local","prompt_eval_count":3,"embeddings":[[1]],"embeddings":[[2]]}',
            b"private-text", b"\xff",
        ]:
            send.return_value = value if isinstance(value, bytes) else json.dumps(value).encode()
            with self.assertRaises(RuntimeError) as caught:
                client.embed("local", ["private-text"])
            self.assertNotIsInstance(caught.exception, ContextLimitExceeded)
            self.assertNotIn("private-text", str(caught.exception))
        send.return_value = json.dumps(answer(embeddings=[[1], [1, 2]])).encode()
        with self.assertRaisesRegex(RuntimeError, "invalid vector"):
            client.embed("local", ["a", "b"])

    def test_wrong_compatible_response_does_not_produce_an_index_either(self):
        send = Mock()
        client = LocalModelClient("http://127.0.0.1:11434/v1", "", embedding_budgets=PROFILES, embedding_request=send)
        for reply in [
            b'{"data":[{"embedding":[1]}],"partial":true}',
            b'{"data":[{"embedding":[1],"error":"private"}]}',
            b'{"data":[{"embedding":[1],"truncated":true}]}',
            b'{"data":[{"embedding":[1],"embedding":[2]}]}',
            b'{"data":[{"embedding":[1]}],"embeddings":[[2]]}',
        ]:
            send.return_value = reply
            with self.assertRaises(RuntimeError):
                client.embed("other", ["sample"])
        send.return_value = b'{"data":[{"embedding":[1],"index":0},{"embedding":[2]}]}'
        with self.assertRaisesRegex(RuntimeError, "inconsistent indices"):
            client.embed("other", ["a", "b"])

    def test_native_rejection_is_forwarded_as_a_safe_code(self):
        with server() as (url, calls, replies):
            client = LocalModelClient(url, "", embedding_budgets=PROFILES)
            coordinator = Mock(spec=CoordinatorClient)
            lease = {"leaseId": "index", "collection": {"embeddingModel": "local"},
                     "document": {"name": "Test"}, "chunks": [{"id": "item", "content": "private-text"}]}
            replies.append((400, LIMIT, {}))
            log = io.StringIO()
            with redirect_stderr(log), redirect_stdout(log):
                execute_knowledge_lease(coordinator, client, lease, False)
            self.assertEqual(len(calls), 1)
            coordinator.knowledge_complete.assert_not_called()
            coordinator.knowledge_fail.assert_called_once()
            self.assertEqual(coordinator.knowledge_fail.call_args.kwargs, {"context_limit": "embedding_input"})
            self.assertNotIn("private-text", log.getvalue() + str(coordinator.knowledge_fail.call_args))
