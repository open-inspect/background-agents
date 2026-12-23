#!/usr/bin/env python3
"""A scripted ``omp --mode rpc``. Prompt text selects the behavior; launches are logged."""

import json
import os
import sys
import threading
import time
from pathlib import Path

state_dir = Path(os.environ["PI_CODING_AGENT_DIR"])
with (state_dir / "launches.jsonl").open("a") as log:
    log.write(json.dumps(sys.argv[1:]) + "\n")

lock = threading.Lock()
session_id = "ephemeral"
level = "high"
async_work = False
hanging = None


def send(**frame):
    with lock:
        print(json.dumps(frame), flush=True)


def finish(prompt_id, text, status="completed", settled=True, **fields):
    global hanging
    hanging = None
    usage = {"input": 1, "output": 1, "totalTokens": 2, "cost": {"total": 0.25}}
    content = [{"type": "text", "text": text}]
    message = {"role": "assistant", "content": content, "usage": usage}
    send(type="message_end", messageId=prompt_id, message=message)
    send(type="prompt_result", id=prompt_id, status=status, sessionSettled=settled, **fields)


def prompt(request):
    global async_work, hanging
    prompt_id, text = request["id"], request["message"]
    if text == "die":
        os._exit(3)
    if text in {"hang", "ignore-abort"}:
        hanging = (prompt_id, text)
    elif text == "tool":
        arguments = {"childId": 1}
        send(type="host_tool_call", id="h1", toolName="get-child-status", arguments=arguments)
        hanging = (prompt_id, text)
    elif text in {"background", "silent-background"}:
        async_work = True
        payload = {"id": "A", "agent": "task", "description": "Look"}
        send(type="subagent_lifecycle", payload={**payload, "status": "started"})
        finish(prompt_id, "waiting", settled=False)
        if text == "background":
            time.sleep(0.1)
            async_work = False
            send(type="subagent_lifecycle", payload={**payload, "status": "completed"})
            send(type="session_settled")
    elif text == "fail":
        finish(prompt_id, "", status="error", error={"message": "401 sk-abcdefgh12345678"})
    else:
        finish(prompt_id, json.dumps([text, level, session_id]))


send(type="ready")
for line in sys.stdin:
    request = json.loads(line)
    kind, data = request["type"], {}
    if kind == "host_tool_result":
        finish(hanging[0], request["result"]["content"][0]["text"])
        continue
    if kind == "open_session":
        session_id = request["sessionId"]
        saved = Path(request["sessionDir"]) / session_id
        data = {"sessionId": session_id, "resumed": saved.exists()}
        saved.touch()
    elif kind == "set_thinking_level":
        level = "high" if request["level"] == "max" else request["level"]
    elif kind == "get_state":
        data = {"thinkingLevel": level, "isSettled": True, "hasPendingAsyncWork": async_work}
    elif kind == "get_session_stats":
        data = {"cost": 0}
    elif kind == "abort" and hanging and hanging[1] == "hang":
        finish(hanging[0], "stopped", status="aborted")
    send(type="response", id=request["id"], command=kind, success=True, data=data)
    if kind == "prompt":
        prompt(request)
