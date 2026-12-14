import json
import os
from pathlib import Path
from shutil import copyfile
import subprocess
import tempfile
import unittest


class LocalInstallerTests(unittest.TestCase):
    def setUp(self):
        self.workspace = tempfile.TemporaryDirectory(prefix="viking-local-installer-")
        self.addCleanup(self.workspace.cleanup)
        self.root = Path(self.workspace.name)
        self.tools = Path(__file__).resolve().parent
        self.scripts = self.tools.parents[1] / "scripts"
        self.source = self.root / "checkout with spaces"
        scripts = self.source / "manager/scripts"
        scripts.mkdir(parents=True)
        copyfile(self.tools / "mock_packager.py", scripts / "package-runtime.py")
        self.shell(self.source / "build.sh", 'touch "$VIKING_HOME/built"')
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.shell(self.bin / "pbcopy", 'cat > "$VIKING_HOME/clipboard"')
        self.shell(self.bin / "sleep", "exit 0")

    def shell(self, program, command):
        program.write_text("#!/bin/sh\nset -eu\n" + command + "\n")
        program.chmod(0o700)

    def exercise(self, name, version, components, expected, existing=(), flags=("--skip-build",), env_overrides=None):
        root = self.root / name
        release = root / "releases" / version
        (release / "core/npm-runtime").mkdir(parents=True)
        self.shell(release / "core/node", "echo 25")
        (release / "core/NODE-LICENSE").touch()
        for package in set(components) - {"core"}:
            (release / package).mkdir()
        if "bifrost" in components:
            (release / "bifrost/bifrost").touch()
        if "hulder" in components:
            (release / "hulder/Hulder.app").mkdir()
        if "companion" in components:
            (release / "companion/Viking Factory.app").mkdir()
        for other in existing:
            (root / "releases" / other).mkdir()
        receipt = root / "current.json"
        receipt.write_text(json.dumps(dict(version=version, components=components, installed_at=1)))
        temp = root / "tmp"
        temp.mkdir()
        env = dict(os.environ)
        env.update(
            VIKING_HOME=str(root),
            VIKING_CLI=str(self.tools / "mock_manager.py"),
            VIKING_SOURCE=str(self.source),
            REAL_PACKAGER=str(self.scripts / "package-runtime.py"),
            TMPDIR=str(temp),
            PATH=str(self.bin) + ":" + os.environ["PATH"],
            PYTHONDONTWRITEBYTECODE="1",
        )
        env.update(env_overrides or {})
        result = subprocess.run(
            ["/bin/bash", self.scripts / "install-local.sh", *flags],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=30,
            umask=0o077,
        )
        self.assertFalse(list(temp.iterdir()))
        if expected is None:
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((root / "calls").exists())
            return
        self.assertEqual(result.returncode, 0, result.stdout)
        final = json.loads(receipt.read_bytes())
        self.assertEqual((final["version"], final["components"]), (expected, components))
        self.assertEqual((root / "built").is_file(), "--skip-build" not in flags)
        self.assertEqual((root / "clipboard").is_file(), "--copy-access" in flags)
        self.assertEqual("access" in (root / "calls").read_text(), "--copy-access" in flags)
        self.assertNotIn("synthetic-public-value", result.stdout)

    def test_replacement_companion(self):
        app = self.root / "Local Viking Factory.app"
        binary = app / "Contents/Resources/viking"
        binary.parent.mkdir(parents=True)
        self.shell(binary, "true")
        self.exercise("replacement", "0.3.0", ["core", "companion"], "0.3.0+local.1",
                      flags=["--skip-build", "--companion", str(app)],
                      env_overrides={"EXPECTED_COMPANION": str(app)})
        self.exercise("uninstalled", "0.3.0", ["core"], None,
                      flags=["--skip-build", "--companion", str(app)])

    def test_packaging_reuses_the_installed_node(self):
        self.exercise("linked-node", "0.3.0", ["core"], "0.3.0+local.1",
                      env_overrides={"EXPECTED_NODE_INPUT": "link"})

    def test_packaging_copies_node_when_hard_links_are_unavailable(self):
        shell_env = self.root / "no-hard-links.sh"
        shell_env.write_text('ln() { touch "$VIKING_HOME/link-attempted"; return 1; }\n')
        self.exercise("copied-node", "0.3.0", ["core"], "0.3.0+local.1",
                      env_overrides={"BASH_ENV": str(shell_env), "EXPECTED_NODE_INPUT": "copy"})
        self.assertTrue((self.root / "copied-node/link-attempted").is_file())

    def test_supplied_companion_runs_the_update(self):
        app = self.root / "Built Viking.app"
        manager = app / "Contents/Resources/viking"
        manager.parent.mkdir(parents=True)
        copyfile(self.tools / "mock_manager.py", manager)
        manager.chmod(0o700)
        self.exercise(
            "embedded-manager", "0.3.0", ["core", "companion"], "0.3.0+local.1",
            flags=["--skip-build", "--companion", str(app)],
            env_overrides={"EXPECTED_COMPANION": str(app), "VIKING_CLI": ""},
        )

    def test_installations(self):
        full = ["bifrost", "companion", "core", "hulder", "skidbladnir"]
        cases = [
            ("all-five", "0.3.0+local.qa.1", full, "0.3.0+local.8",
             {"existing": ["0.3.0+local.1", "0.3.0+local.7", "0.3.1"]}),
            ("minimal", "0.3.0", ["core"], "0.3.0+local.1", {}),
            ("prerelease", "1.2.0-rc.1+upstream.2", ["core", "skidbladnir"],
             "1.2.0-rc.1+local.1", {"flags": []}),
            ("copy-opt-in", "0.3.0", ["core", "companion"], "0.3.0+local.1",
             {"flags": ["--skip-build", "--copy-access"]}),
            ("lock-retry", "0.3.1", ["core"], "0.3.1+local.1", {"env_overrides": {"LOCK": "1"}}),
            ("post-install-locks", "0.3.1", ["core"], "0.3.1+local.1",
             {"flags": ["--skip-build", "--copy-access"], "env_overrides": {"LOCK_READS": "status,access"}}),
            ("racing-install", "0.3.0", full, None, {"env_overrides": {"RACE": "1"}}),
            ("missing-package", "0.3.0", full, None, {"env_overrides": {"CORRUPT_PACKAGE": "1"}}),
            ("unexpected-required-package", "0.3.0", ["core"], None, {"env_overrides": {"ADD_REQUIRED": "1"}}),
            ("offline", "0.3.0", ["core"], "0.3.0+local.1",
             {"flags": ["--skip-build", "--offline"], "env_overrides": {"VERIFY_OFFLINE": "1"}}),
        ]
        for name, version, components, expected, options in cases:
            with self.subTest(name=name):
                self.exercise(name, version, components, expected, **options)


if __name__ == "__main__":
    unittest.main()
