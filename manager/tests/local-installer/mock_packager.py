import importlib.util
import json
import os
from pathlib import Path

spec = importlib.util.spec_from_file_location("factory_packager", os.environ["REAL_PACKAGER"])
packager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packager)
args = packager.arguments()

root = Path(os.environ["VIKING_HOME"])
receipt = root / "current.json"
current = json.loads(receipt.read_bytes())
release = root / "releases" / current["version"]
components = current["components"]
assert args.source == Path(os.environ["VIKING_SOURCE"])
assert args.skip_build
node = Path(os.environ["PATH"].split(os.pathsep)[0], "node")
installed_node = release / "core/node"
assert not node.is_symlink() and os.access(node, os.X_OK)
assert node.read_bytes() == installed_node.read_bytes()
if "EXPECTED_NODE_INPUT" in os.environ:
    assert node.samefile(installed_node) == (os.environ["EXPECTED_NODE_INPUT"] == "link")
if os.environ.get("VERIFY_OFFLINE"):
    assert os.environ["PNPM_CONFIG_OFFLINE"] == "true"
    assert os.environ["npm_config_offline"] == "true"
    assert os.environ["COREPACK_ENABLE_NETWORK"] == "0"

executables = {"bifrost": "bifrost", "hulder": "Hulder.app", "companion": "Viking Factory.app"}
for component, executable in executables.items():
    source = getattr(args, component)
    if component in components:
        expected = release / component / executable
        if component == "companion" and "EXPECTED_COMPANION" in os.environ:
            expected = Path(os.environ["EXPECTED_COMPANION"]).resolve()
        assert source == expected and source.exists()
    else:
        assert source is None

selected = set(components) | {"skidbladnir"}
if os.environ.get("CORRUPT_PACKAGE"):
    selected.discard("bifrost")
if os.environ.get("ADD_REQUIRED"):
    selected.add("companion")
packages = [{"id": name, "required": name in {"core", "companion"}} for name in sorted(selected)]
args.output.mkdir()
(args.output / "factory-manifest.json").write_text(json.dumps({"version": args.version, "packages": packages}))
if os.environ.get("RACE"):
    receipt.write_text(json.dumps(dict(current, installed_at=20)))
