"""Released-binary OMP fixtures. Synthetic key; loopback Responses only."""

import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import MagicMock

import pytest

from sandbox_runtime.harness.base import PromptLimits
from sandbox_runtime.harness.omp import OmpHarness, OmpHarnessConfig

MODEL = "openai/gpt-6-luna"


def _text(item):
    content = item.get("content")
    if isinstance(content, str):
        return content
    return " ".join(part.get("text", "") for part in content or [] if isinstance(part, dict))


def _output(body, index):
    """Answer a prompt ``CALL <tool> <json>`` with that call once, and any other with text."""
    items = body["input"]
    last = max(i for i, item in enumerate(items) if item.get("role") == "user")
    prompt = _text(items[last])
    answered = any(item.get("type") == "function_call_output" for item in items[last:])
    if "CALL " in prompt and not answered:
        name, arguments = prompt.split("CALL ", 1)[1].split(" ", 1)
        arguments, _ = json.JSONDecoder().raw_decode(arguments)
        return {
            "type": "function_call",
            "id": f"fc{index}",
            "call_id": f"c{index}",
            "name": name,
            "arguments": json.dumps(arguments),
            "status": "completed",
        }
    return {
        "type": "message",
        "id": f"m{index}",
        "role": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": f"answer {index}", "annotations": []}],
    }


@pytest.fixture
def responses():
    received, credentials = [], []
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path.startswith("/v1/messages"):
                # Anthropic requests only show which credential OMP chose.
                credentials.append((self.headers["X-Api-Key"], self.headers["Authorization"]))
                self.send_error(400)
                return
            with lock:
                received.append(body)
                index = len(received)
            item = _output(body, index)
            added = {**item, "arguments": ""} if "arguments" in item else {**item, "content": []}
            usage = {
                "input_tokens": 1000,
                "input_tokens_details": {"cached_tokens": 200},
                "output_tokens": 100,
                "output_tokens_details": {"reasoning_tokens": 40},
                "total_tokens": 1100,
            }
            identity = {"id": f"r{index}", "status": "in_progress", "output": []}
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for event in (
                {"type": "response.created", "response": identity},
                {"type": "response.output_item.added", "output_index": 0, "item": added},
                {"type": "response.output_item.done", "output_index": 0, "item": item},
                {
                    "type": "response.completed",
                    "response": {
                        **identity,
                        "status": "completed",
                        "output": [item],
                        "usage": usage,
                    },
                },
            ):
                data = f"event: {event['type']}\ndata: {json.dumps(event)}\n\n"
                self.wfile.write(data.encode())

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    server.received, server.credentials = received, credentials
    yield server
    server.shutdown()
    server.server_close()


@pytest.fixture
def make_harness(tmp_path, responses):
    """Harnesses over one sandbox's state, so a second one is a restored sandbox."""
    workdir, state_dir, home = tmp_path / "repo", tmp_path / "omp", tmp_path / "home"
    for directory in (workdir, state_dir, home):
        directory.mkdir()
    endpoint = f"http://127.0.0.1:{responses.server_port}/v1"
    (state_dir / "models.yml").write_text(
        json.dumps({"providers": {"openai": {"baseUrl": endpoint}}})
    )

    def make(**config):
        return OmpHarness(
            config=OmpHarnessConfig(
                workdir=workdir,
                state_dir=state_dir,
                default_model=MODEL,
                binary=os.environ["OI_TEST_OMP_BINARY"],
                **config,
            ),
            log=MagicMock(),
            limits=PromptLimits(
                inactivity_timeout_seconds=30,
                prompt_max_duration_seconds=60,
                prompt_cleanup_timeout_seconds=5,
            ),
            environ={
                "PATH": os.environ["PATH"],
                "HOME": str(home),
                "OPENAI_API_KEY": "fixture",
                "ANTHROPIC_API_KEY": "fixture",
                "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{responses.server_port}",
            },
        )

    return make
