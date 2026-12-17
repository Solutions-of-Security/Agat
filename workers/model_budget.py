"""Preflight and terminal checks for each OpenAI-compatible worker call."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any


DEFAULT_CONTEXT_WINDOW = 16_384
MAX_CONTEXT_WINDOW = 2_000_000
MAX_OUTPUT_TOKENS = 32_768


class ContextLimitExceeded(RuntimeError):
    """Only bounded reason codes may cross the protected execution boundary."""

    CODES = frozenset({
        "retrieval_groups", "retrieval_candidates", "retrieval_query", "retrieval_hits", "memory", "embedding_input",
        "model_input", "tool_context", "model_output", "incomplete_output",
    })

    def __init__(self, code: str) -> None:
        if code not in self.CODES:
            raise ValueError("Unknown context limit")
        self.code = code
        super().__init__(f"Context limit exceeded: {code}")


@dataclass(frozen=True)
class ModelBudget:
    window: int
    output: int

    @classmethod
    def from_profile(cls, profile: dict[str, Any]) -> ModelBudget:
        window = profile.get("contextWindow", DEFAULT_CONTEXT_WINDOW)
        if type(window) is not int or not 1 <= window <= MAX_CONTEXT_WINDOW:
            raise ValueError("Invalid contextWindow")
        output = profile.get("maxOutputTokens", max(1, min(4096, window // 4)))
        if type(output) is not int or not 1 <= output <= MAX_OUTPUT_TOKENS or output >= window:
            raise ValueError("Invalid maxOutputTokens for contextWindow")
        return cls(window, output)

    def check_input(self, payload: dict[str, Any]) -> None:
        # Charge a full token per UTF-8 byte of request JSON, plus template headroom.
        # This is a local admission policy. Only the provider knows its tokenizer.
        messages = payload["messages"]
        tools = payload.get("tools", [])
        try:
            wire = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except (ValueError, TypeError, RecursionError):
            raise ContextLimitExceeded("model_input") from None
        estimate = len(wire) + 512 + 16 * (len(messages) + len(tools))
        if estimate + self.output > self.window:
            includes_tools = bool(tools) or any(
                item.get("role") == "tool" or item.get("tool_calls") for item in messages
            )
            raise ContextLimitExceeded("tool_context" if includes_tools else "model_input")

    def checked_response(self, result: Any, *, tools: bool) -> tuple[dict[str, Any], dict[str, Any]]:
        # Check termination before interpreting text as an instruction or dispatching a tool.
        choices = result.get("choices") if isinstance(result, dict) else None
        if not isinstance(choices, list) or len(choices) != 1 or not isinstance(choices[0], dict):
            raise ContextLimitExceeded("incomplete_output")
        choice = choices[0]
        reason = choice.get("finish_reason")
        if reason in ("length", "max_tokens"):
            raise ContextLimitExceeded("model_output")
        message = choice.get("message")
        if (not isinstance(message, dict) or message.get("role", "assistant") != "assistant"
                or message.get("refusal") not in (None, "") or message.get("function_call") is not None
                or choice.get("delta") is not None or result.get("error") is not None):
            raise ContextLimitExceeded("incomplete_output")
        try:
            json.dumps(message, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except (ValueError, TypeError, RecursionError):
            raise ContextLimitExceeded("incomplete_output") from None
        content = message.get("content")
        calls = message.get("tool_calls")
        if calls is not None and calls != []:
            if (not tools or not isinstance(calls, list) or len(calls) != 1 or reason != "tool_calls"
                    or (content is not None and not isinstance(content, str))):
                raise ContextLimitExceeded("incomplete_output")
        elif reason != "stop" or not isinstance(content, str) or not content.strip():
            raise ContextLimitExceeded("incomplete_output")
        usage = result.get("usage")
        if usage is not None and not isinstance(usage, dict):
            raise ContextLimitExceeded("incomplete_output")
        usage = usage or {}
        for key in ("prompt_tokens", "input_tokens", "completion_tokens", "output_tokens", "total_tokens"):
            value = usage.get(key)
            if value is None:
                continue
            if type(value) is not int or value < 0:
                raise ContextLimitExceeded("incomplete_output")

        def count(first: str, second: str) -> int | None:
            values = {usage[key] for key in (first, second) if usage.get(key) is not None}
            if len(values) > 1:
                raise ContextLimitExceeded("incomplete_output")
            return next(iter(values), None)

        prompt = count("prompt_tokens", "input_tokens")
        completion = count("completion_tokens", "output_tokens")
        total = usage.get("total_tokens")
        if total is not None:
            if total > self.window:
                raise ContextLimitExceeded("model_output")
            if prompt is not None and completion is not None and prompt + completion != total:
                raise ContextLimitExceeded("incomplete_output")
            if prompt is None and completion is not None:
                prompt = total - completion
            if completion is None and prompt is not None:
                completion = total - prompt
            if (prompt is not None and prompt < 0) or (completion is not None and completion < 0):
                raise ContextLimitExceeded("incomplete_output")
        if prompt is not None and prompt + self.output > self.window:
            raise ContextLimitExceeded("model_input")
        if completion is not None and completion > self.output:
            raise ContextLimitExceeded("model_output")
        return message, {"prompt_tokens": prompt, "completion_tokens": completion}


# Conservative defaults for the OpenAI-compatible endpoint. A profile is
# per input, not a sum over all rows in the batch. Never slice evidence.
DEFAULT_EMBEDDING_WINDOW = 8_192
EMBEDDING_SPECIAL_TOKENS = 8


@dataclass(frozen=True)
class EmbeddingBudget:
    window: int
    api: str = "openai"

    @classmethod
    def for_model(cls, model: str, window: int | None = None, *, api: str = "openai") -> EmbeddingBudget:
        if api not in ("openai", "ollama"):
            raise ValueError("Embedding api must be openai or ollama")
        family = model.rsplit("/", 1)[-1].partition(":")[0].casefold()
        known_limit = 2048 if family == "embeddinggemma" else None
        limit = window if window is not None else known_limit or DEFAULT_EMBEDDING_WINDOW
        if (type(limit) is not int or not EMBEDDING_SPECIAL_TOKENS < limit <= MAX_CONTEXT_WINDOW
                or (known_limit is not None and limit > known_limit)):
            raise ValueError("Invalid embedding contextWindow for model")
        return cls(limit, api)

    def check_inputs(self, inputs: list[str]) -> None:
        for value in inputs:
            try:
                size = len(value.encode("utf-8"))
            except UnicodeEncodeError:
                raise ContextLimitExceeded("embedding_input") from None
            if size + EMBEDDING_SPECIAL_TOKENS > self.window:
                raise ContextLimitExceeded("embedding_input")


def parse_embedding_profiles(raw: str, models: tuple[str, ...]) -> dict[str, EmbeddingBudget]:
    def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        values = dict(pairs)
        if len(values) != len(pairs):
            raise ValueError("Duplicate field in AGAT_EMBEDDING_PROFILES_JSON")
        return values

    try:
        mapping = json.loads(raw, object_pairs_hook=unique) if raw.strip() else {}
    except (json.JSONDecodeError, RecursionError) as error:
        raise ValueError("Invalid AGAT_EMBEDDING_PROFILES_JSON") from error
    if not isinstance(mapping, dict) or not set(mapping).issubset(models):
        raise ValueError("AGAT_EMBEDDING_PROFILES_JSON must map declared embedding models to profiles")
    result: dict[str, EmbeddingBudget] = {}
    for model in models:
        if model not in mapping:
            result[model] = EmbeddingBudget.for_model(model)
            continue
        profile = mapping[model]
        if (not isinstance(profile, dict) or set(profile) - {"contextWindow", "api"}
                or type(profile.get("contextWindow")) is not int):
            raise ValueError("Embedding profile requires integer contextWindow and optional api")
        result[model] = EmbeddingBudget.for_model(model, profile["contextWindow"], api=profile.get("api", "openai"))
    return result


def execution_budgets(
    advertised: tuple[dict[str, Any], ...], configured: tuple[dict[str, Any], ...],
) -> dict[str, ModelBudget]:
    # A discovered architectural maximum may exceed the live deployment window.
    # Larger local caps must be explicitly selected by the operator.
    explicit = {p["name"]: p for p in configured}
    result = {}
    for profile in advertised:
        name = profile["name"]
        effective = dict(explicit.get(name, {}))
        if "contextWindow" not in effective and profile.get("contextWindow"):
            effective["contextWindow"] = min(DEFAULT_CONTEXT_WINDOW, profile["contextWindow"])
        result[name] = ModelBudget.from_profile(effective)
    return result
