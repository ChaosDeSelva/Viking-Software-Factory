#!/usr/bin/env python3
import json
import os
import sys
from pathlib import Path

root = Path(os.environ["VIKING_HOME"])
receipt = root / "current.json"
command = sys.argv[1]
if command in os.environ.get("LOCK_READS", "").split(","):
    marker = root / ("locked-" + command)
    if not marker.exists():
        marker.touch()
        sys.exit("Another manager command is running")
if command == "install":
    manifest = json.loads(Path(sys.argv[2]).read_bytes())
    requested = sys.argv[3:]
    assert set(requested) == set(json.loads(receipt.read_bytes())["components"])
    with (root / "calls").open("a") as calls:
        print("install", manifest["version"], *requested, file=calls)
    if os.environ.get("LOCK") and not (root / "seen").exists():
        (root / "seen").touch()
        sys.exit("Another manager command is running")
    receipt.write_text(json.dumps({"version": manifest["version"], "components": requested}))
elif command == "status":
    print(json.dumps({
        "installation": json.loads(receipt.read_bytes()),
        "pending_recovery": False,
        "core_loaded": True,
        "core_healthy": True,
        "skidbladnir_loaded": False,
        "skidbladnir_healthy": False,
    }))
elif command == "access":
    with (root / "calls").open("a") as calls:
        print("access", file=calls)
    print(json.dumps({"heimdallToken": "synthetic-public-value"}))
else:
    sys.exit("Unknown test command")
