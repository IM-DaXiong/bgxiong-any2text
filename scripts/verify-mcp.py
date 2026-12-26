"""Smoke test against a running BigBear and a dedicated two-file fixture directory."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

exe, source = sys.argv[1:]
with tempfile.TemporaryDirectory() as out, subprocess.Popen(
        [exe, "--mcp"], env=dict(os.environ, ANY2TEXT_INPUT_ROOT=source, ANY2TEXT_OUTPUT_ROOT=out),
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf8") as proc:
    def rpc(method, **params):
        print(json.dumps(dict(jsonrpc="2.0", method=method, params=params, id=1)), file=proc.stdin, flush=True)
        return json.loads(proc.stdout.readline())["result"]

    def tool(name, fail=False, **arguments):
        result = rpc("tools/call", name="any2text_"+name, arguments=arguments)
        assert result["isError"] == fail, result
        if not fail:
            return json.loads(result["content"][0]["text"])

    assert rpc("initialize", protocolVersion="2025-11-25")["capabilities"] == {"tools": {}}
    assert len(rpc("tools/list")["tools"]) == 3
    models = tool("models")
    model = next(m for m in models if m["name"] == "Whisper-tiny" and m["canPrepare"])
    options = dict(inputDir=".", outputDir="字幕", language="en", modelId=model["id"])
    tool("start", True, **{**options, "inputDir": ".."})
    tool("start", True, **{**options, "outputDir": ".."})
    for expected in ["saved", "skipped"]:
        result = tool("start", **options)
        assert result["total"] == 2
        deadline = time.monotonic() + 180
        while result["running"]:
            assert time.monotonic() < deadline, result
            time.sleep(.5)
            result = tool("status", batchId=result["batchId"])
        print(result, flush=True)
        assert len(result["files"]) == 2
        for row in result["files"]:
            assert row["status"] == expected
            path = Path(row["output"])
            assert path.parent == Path(out)/"字幕"
            assert " --> " in path.read_text(encoding="utf8")
    proc.stdin.close()
