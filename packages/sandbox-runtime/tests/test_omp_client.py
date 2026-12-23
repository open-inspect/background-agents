"""OMP protocol v2 framing."""

import base64
import json

import pytest

from sandbox_runtime.harness.omp.client import FrameAssembler


def _chunks(frame, size=5):
    data = json.dumps(frame).encode()
    parts = [data[start : start + size] for start in range(0, len(data), size)]
    return [
        {
            "type": "rpc_chunk",
            "chunkId": "c",
            "index": index,
            "count": len(parts),
            "byteLength": len(data),
            "data": base64.b64encode(part).decode(),
        }
        for index, part in enumerate(parts)
    ]


def test_chunks_become_one_frame():
    frame = {"type": "message_end", "text": "héllo"}
    assembler = FrameAssembler()
    *leading, last = _chunks(frame)
    assert [assembler.accept(chunk) for chunk in leading] == [None] * len(leading)
    assert assembler.pending
    assert assembler.accept(last) == (frame, len(json.dumps(frame).encode()))
    assert not assembler.pending


@pytest.mark.parametrize(
    "corrupt",
    [
        lambda chunks: chunks[1:],
        lambda chunks: [chunks[0], {**chunks[1], "chunkId": "other"}],
        lambda chunks: [{**chunks[0], "data": "?"}],
        lambda chunks: [{**chunks[0], "byteLength": 1 << 40}],
        lambda chunks: [{**chunks[0], "byteLength": 2}],
        lambda chunks: [{**chunks[0], "index": True}],
        lambda chunks: [*chunks[:-1], {**chunks[-1], "data": ""}],
    ],
)
def test_invalid_sequences_are_refused(corrupt):
    assembler = FrameAssembler()
    with pytest.raises(ValueError):
        for chunk in corrupt(_chunks({"type": "x", "text": "hello"})):
            assembler.accept(chunk)
