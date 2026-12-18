"""Bounded worker HTTP in disposable owned processes."""
from __future__ import annotations

import http.client
import json
import math
import os
from pathlib import Path
import re
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request


def parent_watch_arguments() -> list[str]:
    # Unix changes PPID after reparenting; Windows retains the original number.
    return ["--parent-pid", str(os.getpid())] if os.name == "posix" else []


def watch_parent(arguments: list[str]) -> None:
    """Install a child-only Unix guard before accepting any model request.

    The expected PID comes from the spawning worker, not getppid() at startup:
    the owner may already have exited while this interpreter was importing.
    No preexec_fn runs in the multithreaded worker. Only this disposable helper
    exits on owner loss; it never signals another process or submits a result.
    """
    if not arguments:
        return
    if (os.name != "posix" or len(arguments) != 2 or arguments[0] != "--parent-pid"
            or not arguments[1].isascii() or not arguments[1].isdecimal()
            or len(arguments[1]) > 10 or not 0 < int(arguments[1]) <= 2**31 - 1):
        raise SystemExit("Invalid embedding helper parent binding")
    expected = int(arguments[1])
    if os.getppid() != expected:
        raise SystemExit("Embedding helper parent exited before startup")

    def guard() -> None:
        while os.getppid() == expected:
            time.sleep(0.05)
        # The owner cannot consume this response or reap the helper. Exit even
        # if urllib or stdout is blocked, closing only our private descriptors.
        # The adopting init/subreaper is responsible for collecting exit status.
        os._exit(1)

    threading.Thread(target=guard, name="embedding-parent-watch", daemon=True).start()


class EmbeddingInputRejected(RuntimeError):
    """A complete, exact context rejection from the native embedding API."""


def local_model_origin(base_url: str) -> str | None:
    # Do not reinterpret arbitrary compatible endpoints, credentials or path prefixes.
    match = re.fullmatch(r"(https?://(?:127\.0\.0\.1|\[::1\])(?::([1-9][0-9]{0,4}))?)/v1/?", base_url)
    return match[1] if match and (not match[2] or int(match[2]) <= 65535) else None


def local_ollama_embed_url(base_url: str) -> str:
    origin = local_model_origin(base_url)
    if not origin:
        raise ValueError("Ollama embeddings require a literal 127.0.0.1 or [::1] model URL ending in /v1")
    return origin + "/api/embed"


class HttpResponseError(RuntimeError):
    def __init__(self, status: int, detail: str, endpoint_name: str) -> None:
        # A provider can echo prompts, document text and credentials in its
        # error body. Only the coordinator API has structured error details.
        if endpoint_name in {"Embedding", "Model"}:
            detail = ""
        super().__init__(f"{endpoint_name} endpoint returned HTTP {status}" + (f": {detail[:1000]}" if detail else ""))
        self.status, self.detail = status, detail


def validate_timeout(timeout: float, *, endpoint_name: str = "Embedding") -> None:
    if (isinstance(timeout, bool) or not isinstance(timeout, (int, float))
            or not math.isfinite(timeout) or not 0 < timeout <= 900):
        raise ValueError(f"{endpoint_name} timeout must be finite, positive and at most 900 seconds")


def request_embedding_response(url: str, payload: dict, headers: dict[str, str], *, timeout: float,
                               cancelled: threading.Event | None, max_response_bytes: int,
                               max_error_bytes: int, allow_redirects: bool = True, native_ollama: bool = False) -> bytes:
    return _request_response(url, payload, headers, timeout=timeout, cancelled=cancelled,
                             max_response_bytes=max_response_bytes, max_error_bytes=max_error_bytes,
                             endpoint_name="Embedding", allow_redirects=allow_redirects, native_ollama=native_ollama)


def request_model_response(url: str, payload: dict, headers: dict[str, str], *, timeout: float,
                           cancelled: threading.Event | None, max_response_bytes: int,
                           max_error_bytes: int, allow_redirects: bool = True, local_team: bool = False) -> bytes:
    return _request_response(url, payload, headers, timeout=timeout, cancelled=cancelled,
                             max_response_bytes=max_response_bytes, max_error_bytes=max_error_bytes,
                             endpoint_name="Model", allow_redirects=allow_redirects and not local_team,
                             local_team=local_team)


def request_knowledge_response(url: str, payload: dict, headers: dict[str, str], *, timeout: float,
                               cancelled: threading.Event | None, max_response_bytes: int,
                               max_error_bytes: int) -> bytes:
    return _request_response(url, payload, headers, timeout=timeout, cancelled=cancelled,
                             max_response_bytes=max_response_bytes, max_error_bytes=max_error_bytes,
                             endpoint_name="Knowledge")


def request_coordinator_response(url: str, payload: dict, headers: dict[str, str], *, timeout: float,
                                cancelled: threading.Event | None, max_response_bytes: int,
                                max_error_bytes: int, checkpoint: bool = False) -> bytes:
    return _request_response(url, payload, headers, timeout=timeout, cancelled=cancelled,
                             max_response_bytes=max_response_bytes, max_error_bytes=max_error_bytes,
                             endpoint_name="Checkpoint" if checkpoint else "Coordinator", allow_redirects=not checkpoint)


def _request_response(url: str, payload: dict, headers: dict[str, str], *, timeout: float,
                      cancelled: threading.Event | None, max_response_bytes: int,
                      max_error_bytes: int, endpoint_name: str, allow_redirects: bool = True,
                      native_ollama: bool = False, local_team: bool = False) -> bytes:
    """Bound DNS, connect, redirects and response reads without orphaning a thread.

    Only the helper's private pipes are discarded on cancellation. No request is
    retried here, and disconnect does not promise cancellation of backend compute.
    """
    validate_timeout(timeout, endpoint_name=endpoint_name)
    deadline = time.monotonic() + timeout

    def check_deadline() -> None:
        if cancelled is not None and cancelled.is_set():
            raise RuntimeError(f"{endpoint_name} request cancelled")
        if time.monotonic() >= deadline:
            raise RuntimeError(f"{endpoint_name} endpoint exceeded its {timeout:g}s deadline")

    check_deadline()
    # Credentials and source text stay off the command line and filesystem.
    pending = json.dumps({"url": url, "payload": payload, "headers": headers,
                          "timeout": timeout, "maxResponseBytes": max_response_bytes,
                          "maxErrorBytes": max_error_bytes, "endpointName": endpoint_name, "allowRedirects": allow_redirects,
                          "nativeOllama": native_ollama, "localTeam": local_team}, ensure_ascii=False).encode("utf-8")
    check_deadline()
    with subprocess.Popen([sys.executable, "-u", str(Path(__file__).resolve()), *parent_watch_arguments()],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as process:
        try:
            while True:
                check_deadline()
                try:
                    output, _ = process.communicate(pending, timeout=min(0.05, max(0.001, deadline - time.monotonic())))
                except subprocess.TimeoutExpired:
                    # communicate retains partially written input and output.
                    pending = None
                    continue
                check_deadline()
                if native_ollama and process.returncode == 0 and output == b"L":
                    raise EmbeddingInputRejected()
                if process.returncode != 0 or output[:1] not in (b"S", b"E", b"H"):
                    raise RuntimeError(f"{endpoint_name} transport subprocess failed")
                if output[:1] == b"H":
                    error = json.loads(output[1:])
                    raise HttpResponseError(error["status"], error["detail"], endpoint_name)
                if output[:1] == b"E":
                    raise RuntimeError(output[1:].decode("utf-8", errors="replace"))
                return output[1:]
        finally:
            if process.poll() is None:
                # The helper owns no shared locks, queues, files or descendants.
                # Killing it closes even a DNS/TLS/header/body wait; reap it before
                # allowing the worker's lease slot to be reused.
                process.kill()
                process.communicate()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError("Protected model redirects are forbidden")


def _complete_embedding_body(headers, body: bytes) -> bool:
    if "Content-Range" in headers:
        return False
    lengths = headers.get_all("Content-Length") or []
    transfers = headers.get_all("Transfer-Encoding") or []
    if transfers:
        return not lengths and len(transfers) == 1 and transfers[0].lower() == "chunked"
    return not lengths or (len(lengths) == 1 and lengths[0].strip() == str(len(body)))


def _fetch(request: dict) -> bytes:
    endpoint_name = request.get("endpointName", "Embedding")
    native = endpoint_name == "Embedding" and request.get("nativeOllama") is True
    team = endpoint_name == "Model" and request.get("localTeam") is True
    if team:
        url = request["url"]
        origin = local_model_origin(url.removesuffix("/chat/completions"))
        if not origin or url != origin + "/v1/chat/completions":
            raise RuntimeError("Invalid local team model URL")
    if native:
        url = request["url"]
        if local_ollama_embed_url(url.removesuffix("/api/embed") + "/v1") != url:
            raise RuntimeError("Invalid local embedding endpoint")
        # The native API is a different route. Do not forward bearer or tracing
        # headers intended for the compatible API, even in a reused session.
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
    else:
        headers = request["headers"]
    http_request = urllib.request.Request(request["url"],
        data=json.dumps(request["payload"], ensure_ascii=False).encode("utf-8"),
        headers=headers, method="POST")
    try:
        if native or team:
            open_request = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect()).open
        else:
            open_request = urllib.request.urlopen if request.get("allowRedirects", True) else urllib.request.build_opener(_NoRedirect()).open
        with open_request(http_request, timeout=request["timeout"]) as response:
            strict = team or endpoint_name in {"Checkpoint", "Embedding"}
            if strict and response.status != 200:
                raise RuntimeError(f"Unexpected {endpoint_name.lower()} HTTP response")
            body = response.read(request["maxResponseBytes"] + 1)
            if len(body) > request["maxResponseBytes"]:
                raise RuntimeError(f"{endpoint_name} endpoint response exceeds {request['maxResponseBytes']} bytes")
            if strict and not _complete_embedding_body(response.headers, body):
                raise RuntimeError(f"Incomplete {endpoint_name.lower()} HTTP response")
        return body
    except urllib.error.HTTPError as error:
        with error:
            try:
                raw = error.read(request["maxErrorBytes"])
                # Only a complete, known refusal may suppress a retry. Never
                # propagate free-form provider errors through the subprocess.
                if (native and error.code == 400 and len(raw) < request["maxErrorBytes"]
                        and _complete_embedding_body(error.headers, raw)
                        and raw.strip(b" \t\r\n") == b'{"error":"the input length exceeds the context length"}'):
                    raise EmbeddingInputRejected() from None
                detail = raw.decode("utf-8", errors="replace")
            except (http.client.HTTPException, OSError, ValueError):
                if endpoint_name not in {"Embedding", "Model"}:
                    raise
                detail = ""  # Keep the known status even if the body broke in transit.
        raise HttpResponseError(error.code, detail, endpoint_name) from error
    except urllib.error.URLError as error:
        if endpoint_name in {"Embedding", "Model"}:
            # Keep stable diagnostics without interpolating arbitrary remote text.
            reason = ("CERTIFICATE_VERIFY_FAILED" if isinstance(error.reason, ssl.SSLCertVerificationError)
                      else "connection refused" if isinstance(error.reason, ConnectionRefusedError)
                      else "timeout" if isinstance(error.reason, TimeoutError) else "")
            raise RuntimeError(f"{endpoint_name} endpoint unavailable" + (f": {reason}" if reason else "")) from error
        raise RuntimeError(f"{endpoint_name} endpoint unavailable: {error.reason}") from error
    except (http.client.HTTPException, ValueError) as error:
        # BadStatusLine and malformed redirects can include untrusted bytes.
        if endpoint_name in {"Embedding", "Model"}:
            raise RuntimeError(f"Unexpected {endpoint_name.lower()} HTTP response") from error
        raise


def main() -> None:
    try:
        request = json.load(sys.stdin)
        output = b"S" + _fetch(request)
    except EmbeddingInputRejected:
        output = b"L"
    except HttpResponseError as error:
        # Keep the embedding/session string protocol stable. Primary tools need
        # the HTTP status without parsing a human-readable error message. Knowledge
        # requests also retain the bounded JSON error body for the coordinator API.
        output = (b"H" + json.dumps({"status": error.status, "detail": error.detail}).encode("utf-8")
                  if request.get("endpointName") in {"Model", "Knowledge", "Coordinator", "Checkpoint"}
                  else b"E" + str(error)[:1200].encode("utf-8", errors="replace"))
    except Exception as error:
        output = b"E" + str(error)[:1200].encode("utf-8", errors="replace")
    sys.stdout.buffer.write(output)
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    watch_parent(sys.argv[1:])
    main()
