#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Entry point for the vendored official HaS text CLI.

The official code (XuanwuSkill/has-anonymizer v1.0.3, MIT-0) is vendored verbatim
under ./has_text_official/has_text/. This file does NOT re-implement any HaS
behaviour. It only substitutes the model transport:

  * official CLI contract, parser, commands, prompts, chunking, Tool-Pair,
    Mapping Merge, Model-Split, restore (Tool-Seek / Model-Seek) are used as-is
    via has_text.has_text:main(argv);
  * the official on-demand local llama-server manager is replaced by a shim
    that connects to the HaS OpenAI-compatible endpoint configured in the
    environment (HAS_ANONYMIZER_BASE_URL, default http://127.0.0.1:8080/v1);
  * the client is a subclass of the official HaSClient that only adds the
    request options that runtime needs (temperature, max_tokens per prompt
    kind, timeout).

Usage (identical to `has text ...`, with an optional leading `text` namespace):

  has_text.py hide --type "人名" --type "电话号码" --text "..." --mapping-output map.json
  has_text.py restore --mapping map.json --text "<人名[1].个人.姓名> 的手机号是 ..."
  has_text.py scan --type "人名" --file report.txt

Environment:
  HAS_ANONYMIZER_BASE_URL      endpoint base (default http://127.0.0.1:8080/v1)
  HAS_ANONYMIZER_TEMPERATURE   sampling temperature (default 0)
  HAS_ANONYMIZER_TIMEOUT       per-request timeout in seconds (default 180)
  (legacy HAS_PRIVACY_* names are still accepted as fallbacks)
"""
from __future__ import annotations

from contextlib import contextmanager
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
OFFICIAL_ROOT = HERE / "has_text_official"
# Insert at position 0 so the vendored `has_text` package wins over this file
# (which shares its name) when the script directory is on sys.path.
if str(OFFICIAL_ROOT) not in sys.path:
    sys.path.insert(0, str(OFFICIAL_ROOT))

from has_text.client import ContextOverflowError, HaSClient  # noqa: E402
from has_text import server_runtime  # noqa: E402

DEFAULT_BASE_URL = "http://127.0.0.1:8080/v1"
NER_PROMPT_PREFIX = "Recognize the following entity types in the text."


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw and name.startswith("HAS_ANONYMIZER_"):
        raw = os.environ.get("HAS_PRIVACY_" + name[len("HAS_ANONYMIZER_"):], "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        return default


def _normalize_base_url(raw: str) -> str:
    base = (raw or DEFAULT_BASE_URL).strip().rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3]
    return base


def _is_ner_call(messages) -> bool:
    return (
        isinstance(messages, list)
        and len(messages) == 1
        and isinstance(messages[0], dict)
        and isinstance(messages[0].get("content"), str)
        and messages[0]["content"].startswith(NER_PROMPT_PREFIX)
    )


class FlmClient(HaSClient):
    """Official HaSClient speaking to the configured OpenAI-compatible endpoint.

    Only the transport differs from the official client: base URL from env,
    sampling temperature, a max_tokens cap for runtimes that need one and a
    request timeout. Response handling (truncation -> ContextOverflowError,
    HTTP error messages, tokenizer) mirrors the official client.
    """

    def __init__(self, server_url: str | None = None):
        base_url = os.environ.get("HAS_ANONYMIZER_BASE_URL") or os.environ.get("HAS_PRIVACY_BASE_URL") or DEFAULT_BASE_URL
        super().__init__(_normalize_base_url(base_url))
        self._temperature = _env_float("HAS_ANONYMIZER_TEMPERATURE", 0.0)
        self._timeout = _env_float("HAS_ANONYMIZER_TIMEOUT", 180.0)

    def chat(self, messages):
        url = f"{self.base_url}/v1/chat/completions"
        payload = {
            "messages": messages,
            "temperature": self._temperature,
            # Some OpenAI-compatible runtimes (e.g. FLM's qwen3:0.6b) do not
            # reliably stop the NER prompt on their own; the official
            # llama-server setup implies a bounded reply too. NER gets a tighter
            # bound because its JSON list is small.
            "max_tokens": 2048 if _is_ner_call(messages) else 8192,
        }
        try:
            resp = self._session.post(url, json=payload, timeout=self._timeout)
        except self._requests.Timeout as exc:
            raise RuntimeError(
                f"HaS endpoint timed out after {self._timeout}s at {self.base_url}: {exc}"
            ) from exc
        except self._requests.ConnectionError as exc:
            raise RuntimeError(
                f"Cannot connect to HaS endpoint at {self.base_url}: {exc}"
            ) from exc

        if resp.status_code == 400:
            try:
                err = resp.json().get("error", {})
            except Exception:
                err = {}
            if err.get("type") == "exceed_context_size_error":
                raise ContextOverflowError(
                    f"Prompt ({err.get('n_prompt_tokens', '?')} tokens) exceeds "
                    f"context window ({err.get('n_ctx', '?')} tokens)",
                    prompt_tokens=err.get("n_prompt_tokens", 0),
                    ctx_size=err.get("n_ctx", 0),
                )

        try:
            resp.raise_for_status()
        except self._requests.HTTPError as exc:
            body = ""
            try:
                body = exc.response.text
            except Exception:
                pass
            raise RuntimeError(
                f"HaS endpoint returned {exc.response.status_code}: {body[:1000]}"
            ) from exc

        data = resp.json()
        choice = data["choices"][0]

        if choice.get("finish_reason") == "length":
            usage = data.get("usage", {})
            raise ContextOverflowError(
                "Output truncated: context full "
                f"(prompt {usage.get('prompt_tokens', '?')} + "
                f"completion {usage.get('completion_tokens', '?')} = "
                f"{usage.get('total_tokens', '?')} tokens)",
                prompt_tokens=usage.get("prompt_tokens", 0),
                ctx_size=usage.get("total_tokens", 0),
            )

        return choice["message"]["content"]


class _FlmLease:
    """Server-lease substitute: no process is started or stopped."""

    server_url = None
    started_pid = None
    log_path = None

    def create_client(self) -> FlmClient:
        return FlmClient()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


@contextmanager
def _acquire_server(server_url=None, *, required_slots=1, context_per_slot=None, **kwargs):
    yield _FlmLease()


def _install_transport() -> None:
    """Point the official command handlers at the configured endpoint."""
    server_runtime.acquire_server = _acquire_server


def _emit_error(code: str, message: str) -> None:
    import json

    print(json.dumps({"schema_version": "1", "error": {"code": code, "message": message}},
                     ensure_ascii=False, separators=(",", ":")))


def main(argv=None) -> None:
    args = list(sys.argv[1:] if argv is None else argv)
    # `has text ...` and the direct `has-text ...` forms are both accepted.
    if args and args[0] == "text":
        args = args[1:]
    elif args and args[0] == "image":
        _emit_error(
            "unsupported_namespace",
            "This entry point only provides the HaS text namespace; use the official "
            "has image CLI for image scanning and masking.",
        )
        sys.exit(1)

    _install_transport()
    from has_text.has_text import main as official_main

    official_main(args)


if __name__ == "__main__":
    main()
