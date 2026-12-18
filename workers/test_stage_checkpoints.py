"""Checkpoint v1 replay, model/tool budgets and exact acknowledgement."""
from copy import deepcopy
import json
from http.client import HTTPResponse
from io import BytesIO

import embedding_http
import threading
import time
import unittest
from unittest.mock import Mock, patch

from agat_worker import CoordinatorClient, LocalModelClient, execute_lease, supported_agent_runtimes
from model_budget import ModelBudget
from test_primary_http_cancellation import lease

TOOL = {"publicName": "crm__lookup", "risk": "read", "policy": "allow", "inputSchema": {"type": "object"}}
READ = {"kind": "read", "name": TOOL["publicName"], "callId": "real-call", "clientCallId": "m1",
        "arguments": {"id": "42"}, "result": {"text": "visible evidence"}}
CALL = {"role": "assistant", "content": "private intermediate", "reasoning": "private reasoning",
        "tool_calls": [{"id": "m1", "type": "function", "function": {"name": TOOL["publicName"],
                        "arguments": '{"id":"42"}'}}]}
FINISH = {"kind": "finish", "output": "ready answer"}
HANDOFF = {"kind": "handoff", "specialistId": "first", "output": "verified 1"}


def job(*operations, team=False, revision=None, rounds=2):
    item = lease("langgraph", "specialist_team_v1" if team else "tool_loop_v1")
    item["stage"] = {"id": "stage", "position": 1, "attempt": 2}
    item["run"]["id"] = "run"
    item["agent"]["id"] = "agent"
    item["agent"]["runtimeConfig"]["maxIterations"] = rounds
    if not team and not any(op.get("kind") == "finish" for op in operations):
        item["mcpTools"] = [deepcopy(TOOL)]
    item["checkpoint"] = {"version": 1, "revision": len(operations) if revision is None else revision,
                          "binding": "a" * 64, "operations": list(operations)}
    return item


def run(item, replies, configure=lambda _: None, url="http://127.0.0.1:1"):
    client = Mock()
    client.mcp_call.return_value = {"callId": READ["callId"], "status": "completed", "result": READ["result"]}
    configure(client)
    model = LocalModelClient(url, "test", coordinator_client=client)
    model._chat = Mock(side_effect=replies)
    execute_lease(client, model, item, "local", False)
    return client, model._chat


def assigned(*operations, revision=None, window=16_384):
    item = job(*operations, team=True, revision=2 * len(operations) if revision is None else revision)
    item["checkpoint"]["team"] = {
        "version": 1, "deadlineMs": time.time_ns() // 1_000_000 + 300_000, "tokenWindow": window,
    }
    return item


def run_assigned(item, *, edit=lambda x: x, usage=None, enabled=True, window=16_384,
                 url="http://127.0.0.1:1/v1", expire=False):
    """Use the real graph, client receipt decoder and model usage parser."""
    client = CoordinatorClient("http://127.0.0.1:1", node_token="local")
    client.checkpoint_capability = {"teamAssignments": 1, "processIntent": 1} if enabled else {}
    for name in ("event", "complete", "fail", "renew", "mcp_call"):
        setattr(client, name, Mock())
    client.complete.return_value = {}
    model = LocalModelClient(url, "", coordinator_client=client,
                             model_budgets={"local": ModelBudget.from_profile({"contextWindow": window})})
    terms = item["checkpoint"]["team"]
    trace, writes, calls = [], [], []

    def inference(_url, payload, _headers, **kwargs):
        calls.append((payload, kwargs))
        n = len(calls)
        trace.append("model")
        text = ['{"action":"delegate","specialistId":"first","task":"Check 1"}', "verified 1",
                '{"action":"finish","answer":"ready answer"}'][n-1]
        counts = usage if n == 2 and usage is not None else {"prompt_tokens": 120, "completion_tokens": 30}
        return json.dumps({"choices": [{"finish_reason": "stop", "message": {"content": text}}],
                           "usage": counts}).encode()

    def checkpoint(_url, body, _headers, **_kwargs):
        writes.append(body)
        trace.append(body["operation"]["kind"])
        receipt = {k: body[k] for k in ["version", "revision", "operationId"]}
        if trace[-1] == "assign":
            receipt["assignment"] = {"version": 1, "taskId": "a" * 64, "taskSha256": "b" * 64,
                                     "slot": (body["revision"] + 1) // 2, "attempt": item["stage"]["attempt"],
                                     "deadlineMs": terms["deadlineMs"], "reservedTokens": terms["tokenWindow"]}
            receipt = edit(receipt)
            if expire:
                now.return_value = terms["deadlineMs"] * 1_000_000
        return json.dumps(receipt).encode()

    initial = time.time_ns()
    with (patch("agat_worker.request_coordinator_response", side_effect=checkpoint),
          patch("agat_worker.request_model_response", side_effect=inference),
          patch("agat_worker.time.time_ns", return_value=initial) as now):
        execute_lease(client, model, item, "local", False)
    return client, trace, writes, calls


class Protocol(unittest.TestCase):
    def test_lease_eligibility_depends_on_confirmed_heartbeat(self):
        client = CoordinatorClient("http://127.0.0.1:1", node_token="test")
        client.request = Mock()
        client.lease()
        self.assertNotIn("stageCheckpoints", client.request.call_args.args[2])
        config = Mock(models=["local"], embedding_models=[], model_profiles=[], web_max_tool_rounds=4,
                      web_enabled=False, dry_run=False, release_identity=None)
        with (patch("agat_worker.collect_metrics", return_value={}),
              patch("agat_worker.worker_labels", return_value={}),
              patch("agat_worker.supported_agent_runtimes", return_value=["langgraph"]) as runtimes):
            for web, dry, enabled in [(False, False, True), (True, False, False), (False, True, False)]:
                config.web_enabled, config.dry_run = web, dry
                client.heartbeat(config)
                client.lease()
                body = client.request.call_args.args[2]
                self.assertEqual("stageCheckpoints" in body, enabled)
                if enabled:
                    self.assertEqual(body["stageCheckpoints"], {"version": 1, "fallbackModel": "local", "maxToolRounds": 4})
            config.team_assignments = True
            config.dry_run = False
            for url, allowed in [("http://127.0.0.1:8000/v1", True), ("http://[::1]/v1/", True),
                                 ("http://127.0.0.1.invalid/v1", False), ("https://service.test/v1", False)]:
                config.model_base_url = url
                client.heartbeat(config)
                client.lease()
                self.assertEqual("teamAssignments" in client.request.call_args.args[2]["stageCheckpoints"], allowed)
                self.assertEqual("processIntent" in client.request.call_args.args[2]["stageCheckpoints"], allowed)
            runtimes.return_value = ["single"]
            config.dry_run = False
            client.heartbeat(config)
            client.lease()
            self.assertNotIn("stageCheckpoints", client.request.call_args.args[2])

    def test_receipt_retries_only_exact_operation_and_rejects_ambiguity(self):
        client = CoordinatorClient("http://127.0.0.1:1", node_token="test")
        body = {"version": 1, "revision": 3, "operationId": "stage/3"}
        request = {**body, "binding": "a" * 64, "operation": FINISH}
        raw = json.dumps(body).encode()
        with patch("agat_worker.request_coordinator_response", side_effect=[RuntimeError("lost"), raw]) as send:
            client.save_checkpoint("lease", request, threading.Event())
            self.assertEqual(send.call_args_list[0], send.call_args_list[1])
            self.assertTrue(send.call_args.kwargs["checkpoint"])
        for bad in (b"{}", b'{"version":1,' + raw[1:], raw.replace(b'"version": 1', b'"version": true'),
                    raw.replace(b"stage/3", b"stage/4"), b"not json"):
            with patch("agat_worker.request_coordinator_response", return_value=bad) as send:
                with self.assertRaisesRegex(RuntimeError, "not acknowledged"):
                    client.save_checkpoint("lease", request, threading.Event())
                send.assert_called_once()
        stopped = threading.Event()
        stopped.set()
        with patch("agat_worker.request_coordinator_response") as send:
            with self.assertRaisesRegex(RuntimeError, "not acknowledged"):
                client.save_checkpoint("lease", request, stopped)
            send.assert_not_called()

    def test_http_checkpoint_receipt_requires_exact_complete_response(self):
        body = b'{"version":1,"revision":1,"operationId":"stage/1"}'
        request = {"url": "http://127.0.0.1:1/checkpoint", "headers": {}, "payload": {}, "timeout": 1,
                   "maxResponseBytes": 2048, "maxErrorBytes": 2048, "allowRedirects": False, "endpointName": "Checkpoint"}
        for status, extra, missing in [(202, "", 0), (206, "", 0), (200, "Content-Range: bytes 0-4/8\r\n", 0),
                                       (200, "", 8), (200, "", 0)]:
            wire = (f"HTTP/1.1 {status} Reply\r\nContent-Length: {len(body)+missing}\r\n{extra}\r\n").encode() + body
            sock = Mock()
            sock.makefile.return_value = BytesIO(wire)
            response = HTTPResponse(sock)
            response.begin()
            with patch("embedding_http.urllib.request.build_opener") as opener:
                opener.return_value.open.return_value = response
                if status == 200 and not extra and not missing:
                    self.assertEqual(embedding_http._fetch(request), body)
                else:
                    with self.assertRaises(RuntimeError):
                        embedding_http._fetch(request)

    def test_local_team_transport_uses_loopback_and_requires_one_complete_http_200(self):
        data = b'{"choices":[]}'
        base = "http://127.0.0.1:12345/v1"
        request = {"url": base + "/chat/completions", "headers": {}, "payload": {}, "timeout": 1,
                   "maxResponseBytes": 2048, "maxErrorBytes": 2048, "endpointName": "Model", "localTeam": True}
        # Preserve opener selection, including its environment-derived proxy
        # handlers. Intercept HTTP at the final boundary instead of connecting.
        for status, extra, missing in [(202, "", 0), (206, "Content-Range: bytes 0-4/8\r\n", 0),
                                       (200, "Content-Range: bytes 0-4/8\r\n", 0),
                                       (200, "Content-Length: 0\r\n", 0), (200, "", 8), (200, "", 0)]:
            wire = (f"HTTP/1.1 {status} Reply\r\nContent-Length: {len(data)+missing}\r\n{extra}\r\n").encode() + data
            sock = Mock()
            sock.makefile.return_value = BytesIO(wire)
            response = HTTPResponse(sock)
            response.begin()
            with (patch.dict("os.environ", {"http_proxy": "http://proxy.invalid:3128", "NO_PROXY": "", "no_proxy": ""}),
                  patch("embedding_http.urllib.request.proxy_bypass", return_value=False),
                  patch("embedding_http.urllib.request.HTTPHandler.http_open", return_value=response) as transport):
                if status == 200 and not extra and not missing:
                    self.assertEqual(embedding_http._fetch(request), data)
                else:
                    with self.assertRaises(RuntimeError):
                        embedding_http._fetch(request)
                transport.assert_called_once()
                req = transport.call_args.args[0]
                self.assertFalse(req.has_proxy())
                self.assertEqual(req.host, "127.0.0.1:12345")
        for url in ["http://127.0.0.1:0/v1", "http://[::1]:65536/v1", "http://localhost/v1",
                    "http://127.0.0.1@other.invalid/v1", base + "/extra"]:
            self.assertIsNone(embedding_http.local_model_origin(url))
            with patch("embedding_http.urllib.request.build_opener") as opener:
                with self.assertRaises(RuntimeError):
                    embedding_http._fetch({**request, "url": url + "/chat/completions"})
                opener.assert_not_called()

    def test_final_ready_has_no_inference_or_tools(self):
        for team in (True, False):
            client, chat = run(job(FINISH, revision=3, team=team), [])
            client.fail.assert_not_called()
            client.complete.assert_called_once()
            self.assertEqual(client.complete.call_args.args[1], FINISH["output"])
            client.save_checkpoint.assert_not_called()
            client.mcp_call.assert_not_called()
            chat.assert_not_called()
            self.assertNotIn("model_call", str(client.event.call_args_list))

    def test_invalid_history_stops_before_model(self):
        for item in (job(READ, revision=2), job(READ, READ), job({**READ, "name": "unknown"}),
                     job(HANDOFF), job(READ, team=True), job({**HANDOFF, "specialistId": "other"}, team=True),
                     job(FINISH, READ), job({**FINISH, "reasoning": "secret"}), job(FINISH, revision=0),
                     job(FINISH, revision=13, team=True), job(FINISH, revision=4),
                     job({**FINISH, "output": "x" * 200_001}, team=True), {**job(), "knowledge": {"memoryLimited": True}},
                     {**job(), "knowledge": {"memory": [{"content": "secret"}]}}):
            client, chat = run(item, [])
            client.fail.assert_called_once()
            client.complete.assert_not_called()
            chat.assert_not_called()
            self.assertNotIn("secret", str(client.fail.call_args))


@unittest.skipUnless("langgraph" in supported_agent_runtimes(), "requires LangGraph")
class GraphRecovery(unittest.TestCase):
    def test_assigned_work_persists_before_dispatch_and_reports_checked_usage(self):
        for previous in ([], [HANDOFF]):
            for local, limit, output in [(32768, 8192, 2048), (8192, 32768, 2048)]:
                client, trace, writes, calls = run_assigned(assigned(*previous, window=limit), window=local)
                client.fail.assert_not_called()
                client.complete.assert_called_once()
                client.mcp_call.assert_not_called()
                self.assertEqual(trace, ["model", "assign", "model", "result", "model", "finish"])
                start = len(previous) * 2 + 1
                self.assertEqual([w["operationId"] for w in writes], [f"stage/{i}" for i in range(start, start + 3)])
                self.assertEqual(writes[0]["operation"], {"kind": "assign", "specialistId": "first",
                                                          "attempt": 2, "goal": "Check 1"})
                self.assertEqual(writes[1]["operation"], {"kind": "result", "specialistId": "first", "attempt": 2,
                    "output": "verified 1", "tokens": 150, "taskId": "a" * 64, "taskSha256": "b" * 64})
                self.assertEqual(calls[1][0]["max_tokens"], output)
                self.assertEqual(calls[-1][0]["max_tokens"], ModelBudget.from_profile({"contextWindow": local}).output)
                for payload, options in calls:
                    self.assertNotIn("tools", payload)
                    self.assertFalse(options["allow_redirects"])
                    self.assertTrue(options["local_team"])
                    self.assertTrue(0 < options["timeout"] <= 300)

    def test_assignment_receipt_must_match_the_reserved_slot_before_inference(self):
        for change in [{"slot": True}, {"attempt": 1}, {"version": 1.0}, {"reservedTokens": 2},
                       {"deadlineMs": 1}, {"taskId": "?" * 64}, {"taskSha256": None}, {"extra": 3}]:
            with self.subTest(change=change):
                client, trace, _, _ = run_assigned(assigned(), edit=lambda r: {
                    **r, "assignment": {**r["assignment"], **change}})
                client.fail.assert_called_once()
                self.assertEqual(trace, ["model", "assign"])
        for edit in [lambda r: {}, lambda r: {**r, "assignment": None}, lambda r: {**r, "revision": 3},
                     lambda r: {**r, "unrecognized": "field"}, lambda r: {**r, "operationId": "other/1"}]:
            client, trace, _, _ = run_assigned(assigned(), edit=edit)
            client.fail.assert_called_once()
            self.assertEqual(trace, ["model", "assign"])

    def test_assignment_does_not_dispatch_after_deadline_or_accept_missing_usage(self):
        client, trace, _, _ = run_assigned(assigned(), expire=True)
        self.assertEqual(trace, ["model", "assign"])
        client.fail.assert_called_once()
        for usage in [{}, {"prompt_tokens": 1}, {"prompt_tokens": 0, "completion_tokens": 0},
                      {"prompt_tokens": 16384, "completion_tokens": 12}, {"prompt_tokens": True, "completion_tokens": 2}]:
            client, trace, _, _ = run_assigned(assigned(), usage=usage)
            self.assertEqual(trace, ["model", "assign", "model"])
            client.fail.assert_called_once()
            client.complete.assert_not_called()

    def test_incompatible_or_ambiguous_team_cannot_start(self):
        for item, options in [
            (assigned(), {"enabled": False}), (assigned(), {"url": "https://service.test/v1"}),
            (assigned(HANDOFF, revision=1), {}), (assigned(FINISH, revision=2), {}),
            (assigned(revision=1), {}), ({**assigned(), "mcpTools": [TOOL]}, {}),
        ]:
            client, trace, _, _ = run_assigned(item, **options)
            self.assertEqual(trace, [])
            client.fail.assert_called_once()
        for key, value in [("version", True), ("deadlineMs", 1), ("tokenWindow", 2_000_001), ("extra", 1)]:
            item = assigned()
            item["checkpoint"]["team"][key] = value
            client, trace, _, _ = run_assigned(item)
            self.assertEqual(trace, [])
            client.fail.assert_called_once()
        client, trace, _, _ = run_assigned(assigned(FINISH, revision=5))
        self.assertEqual(trace, [])
        client.complete.assert_called_once()

    def test_real_graph_restores_exact_read_prefix_without_model_or_tool_repetition(self):
        for rounds in (1, 2):
            original, calls = run(job(rounds=rounds), [deepcopy(CALL), {"content": FINISH["output"]}])
            original.fail.assert_not_called()
            original.mcp_call.assert_called_once()
            self.assertEqual(calls.call_count, 2)
            recorded = [call.args[1] for call in original.save_checkpoint.call_args_list]
            self.assertEqual([op["operation"] for op in recorded], [{"kind": "read", "callId": "real-call"}, FINISH])
            self.assertNotIn("private", str(recorded))
            restored, resumed = run(job(READ, rounds=rounds), [{"content": FINISH["output"]}])
            restored.fail.assert_not_called()
            restored.mcp_call.assert_not_called()
            resumed.assert_called_once()
            self.assertEqual(resumed.call_args, calls.call_args)
            self.assertNotIn("private", str(resumed.call_args))
            self.assertEqual(resumed.call_args.kwargs["with_tools"], rounds == 2)
            self.assertEqual(restored.save_checkpoint.call_args.args[1], recorded[-1])
            restored.complete.assert_called_once()

    def test_model_payload_is_stable_across_node_number_and_field_normalization(self):
        call = deepcopy(CALL)
        call["tool_calls"][0]["function"]["arguments"] = '{"price": 1.0, "items":[{"9":-0.0,"3":0.25}]}'
        restored = {**READ, "arguments": {"items": [{"3": 0.25, "9": 0}], "price": 1}}
        client, first = run(job(), [call, {"content": FINISH["output"]}])
        second_client, second = run(job(restored), [{"content": FINISH["output"]}])
        client.fail.assert_not_called()
        second_client.fail.assert_not_called()
        self.assertEqual(first.call_args, second.call_args)

    def test_duplicate_call_id_cannot_be_reused_to_dispatch_after_a_read(self):
        for restart in (True, False):
            for change in ("name", "args", "none"):
                item = job(READ) if restart else job()
                item["mcpTools"].append({**TOOL, "publicName": "crm__update", "risk": "write"})
                duplicate = deepcopy(CALL)
                if change == "name":
                    duplicate["tool_calls"][0]["function"]["name"] = "crm__update"
                if change == "args":
                    duplicate["tool_calls"][0]["function"]["arguments"] = '{"id":"other"}'
                sequence = [] if restart else [deepcopy(CALL)]
                client, chat = run(item, sequence + [duplicate, {"content": FINISH["output"]}])
                self.assertEqual(client.mcp_call.call_count, int(not restart))
                if change == "none":
                    client.fail.assert_not_called()
                    client.complete.assert_called_once()
                    self.assertIn("visible evidence", str(chat.call_args))
                else:
                    client.complete.assert_not_called()
                    self.assertIn("Conflicting tool invocation", str(client.fail.call_args))

    def test_unconfirmed_progress_stops_execution(self):
        def lose_ack(client):
            client.save_checkpoint.side_effect = RuntimeError("lost")
        client, chat = run(job(), [deepcopy(CALL), {"content": "must not execute"}], lose_ack)
        client.fail.assert_called_once()
        client.complete.assert_not_called()
        client.mcp_call.assert_called_once()
        chat.assert_called_once()

    def test_no_read_after_a_gap_is_claimed_as_a_prefix(self):
        def reject(client):
            client.mcp_call.side_effect = [
                {"callId": "skip", "status": "rejected"},
                {"callId": "second", "status": "completed", "result": READ["result"]},
            ]
        client, chat = run(job(), [deepcopy(CALL), deepcopy(CALL), {"content": FINISH["output"]}], reject)
        client.fail.assert_not_called()
        self.assertEqual(chat.call_count, 3)
        self.assertEqual(client.save_checkpoint.call_args.args[1]["operation"], FINISH)
        client.save_checkpoint.assert_called_once()

    def test_team_resumes_at_supervisor_and_never_refills_handoffs(self):
        replies = [
            {"content": '{"action":"delegate","specialistId":"first","task":"Check 1"}'},
            {"content": "verified 1"},
            {"content": '{"action":"delegate","specialistId":"first","task":"Check 2"}'},
            {"content": "verified 2"},
            {"content": FINISH["output"]},
        ]
        client, chat = run(job(team=True), deepcopy(replies))
        client.fail.assert_not_called()
        self.assertEqual(chat.call_count, 5)
        recorded = [call.args[1] for call in client.save_checkpoint.call_args_list]
        second = {**HANDOFF, "output": "verified 2"}
        self.assertEqual([op["operation"] for op in recorded], [HANDOFF, second, FINISH])
        for completed in [1, 2]:
            restored, resumed = run(job(*[HANDOFF, second][:completed], team=True), deepcopy(replies[completed * 2:]))
            restored.fail.assert_not_called()
            self.assertEqual(resumed.call_args_list, chat.call_args_list[completed * 2:])
            self.assertEqual([call.args[1] for call in restored.save_checkpoint.call_args_list], recorded[completed:])
            restored.complete.assert_called_once()


if __name__ == "__main__":
    unittest.main()
