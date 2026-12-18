import io
import socket
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import Mock, patch

from agat_worker import CoordinatorClient, execute_lease


class HttpActivityFailureTests(unittest.TestCase):
    def test_worker_reports_public_failure_without_upstream_details(self) -> None:
        url = "https://example.test/orders?reference=private-id"
        lease = {
            "leaseId": "lease", "run": {"name": "order"}, "stage": {"attempt": 1}, "agent": {"name": "HTTP"},
            "activity": {"kind": "http", "request": {"method": "POST", "url": url, "body": "private-order"}},
        }
        body = io.BytesIO(b"private-response")
        for error, expected in [
            (urllib.error.HTTPError(url, 503, "private-title", {}, body), "HTTP-шаг получил 503"),
            (TimeoutError("private-detail"), "HTTP-шаг не дождался ответа"),
            (urllib.error.URLError(TimeoutError("private-detail")), "HTTP-шаг не дождался ответа"),
            (urllib.error.URLError("private-detail"), "Ошибка соединения HTTP-шага"),
            (ValueError("private-detail"), "Результат HTTP-шага не подтверждён"),
        ]:
            with self.subTest(error=type(error).__name__):
                client = Mock(spec=CoordinatorClient)
                model = Mock(web_toolbox=None)
                log = io.StringIO()
                with patch("web_tools.socket.getaddrinfo") as resolve, patch("web_tools.urllib.request.build_opener") as opener:
                    resolve.return_value = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
                    opener.return_value.open.side_effect = error
                    with redirect_stdout(log), redirect_stderr(log):
                        execute_lease(client, model, lease, "unused", False)
                client.complete.assert_not_called()
                client.fail.assert_called_once()
                self.assertNotIn("private", log.getvalue())
                self.assertNotIn("private", str(client.method_calls))
                client.fail.assert_called_with("lease", expected)
        self.assertTrue(body.closed)
