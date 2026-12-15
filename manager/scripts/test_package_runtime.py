"""Checks what package-runtime.py puts in a bundle, without building or packaging anything.

Run: python3 -m unittest discover -s manager/scripts
"""
import contextlib
import importlib.util
import io
import json
import subprocess
import re
import tempfile
import tomllib
import unittest
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
spec = importlib.util.spec_from_file_location('package_runtime', HERE / 'package-runtime.py')
packager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packager)


class BifrostBundle(unittest.TestCase):
    def test_installed_binary_carries_its_own_notices_without_a_source_checkout(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            installed = root / 'releases/0.3.0/bifrost'
            installed.mkdir(parents=True)
            files = {'bifrost': b'fixture binary', 'LICENSE': b'fixture license', 'NOTICE': b'fixture notice'}
            for name, content in files.items():
                (installed / name).write_bytes(content)
            component = root / 'stage/bifrost'
            packager.stage_bifrost(installed / 'bifrost', component, root / 'source/bifrost')
            archive = root / 'bifrost.zip'
            packager.archive_component(component, archive)
            with zipfile.ZipFile(archive) as bundle:
                self.assertEqual({name: bundle.read(name) for name in bundle.namelist()}, files)

    def test_developer_binary_requires_the_complete_source_notices(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            binary = root / 'built/bifrost'
            binary.parent.mkdir()
            binary.write_text('fixture binary')
            source = root / 'source/bifrost'
            source.mkdir(parents=True)
            (source / 'LICENSE').write_text('source license')
            target = root / 'stage/bifrost'
            with self.assertRaisesRegex(SystemExit, 'LICENSE and NOTICE'):
                packager.stage_bifrost(binary, target, source)
            self.assertFalse(target.exists())
            (source / 'NOTICE').write_text('source notice')
            packager.stage_bifrost(binary, target, source)
            self.assertEqual((target / 'LICENSE').read_text(), 'source license')
            self.assertEqual((target / 'NOTICE').read_text(), 'source notice')


class DeploymentContents(unittest.TestCase):
    def test_preserves_runtime_files_and_removes_build_host_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / 'source'
            target = root / 'release'
            source.mkdir()
            dist_manifest = {'name': '@sindri/cli', 'bin': {'sindri': './dist/main.js'}}
            (source / 'package.json').write_text(json.dumps(dist_manifest))
            test_files = {
                'package.json': json.dumps({**dist_manifest, 'dependencies': {'tool': source.as_uri()}}),
                'dist/main.js': 'export {}',
                'test/local-case.ts': 'fixture',
                'node_modules/.modules.yaml': str(root),
                'node_modules/.pnpm/lock.yaml': str(source),
                'node_modules/.pnpm-workspace-state-v1.json': str(root),
                'pnpm-workspace.yaml': str(root),
                'pnpm-lock.yaml': str(source),
                'node_modules/@mimir/worker/package.json': '{"name":"@mimir/worker","main":"./dist/index.js"}',
                'node_modules/@mimir/worker/.turbo/turbo-test.log': str(root),
                'node_modules/@mimir/worker/src/index.test.ts': 'fixture',
                'node_modules/@mimir/worker/dist/index.js': 'export {}',
                'node_modules/@mimir/worker/fixtures/example.json': '{}',
                'node_modules/library/src/index.js': 'export {}',
            }
            for name, value in test_files.items():
                path = target / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(value)
            packager.clean_deployment(source, target)
            self.assertEqual(json.loads((target / 'package.json').read_text()), dist_manifest)
            files = {str(path.relative_to(target)) for path in target.rglob('*') if path.is_file()}
            self.assertEqual(files, {'package.json', 'dist/main.js', 'node_modules/@mimir/worker/package.json',
                                     'node_modules/@mimir/worker/dist/index.js',
                                     'node_modules/@mimir/worker/fixtures/example.json',
                                     'node_modules/library/src/index.js'})


class LocalFactoryFiles(unittest.TestCase):
    def test_every_relative_import_of_factory_mjs_is_packaged(self):
        directory = REPO / 'outputs/local-factory'
        packaged = set(packager.local_factory_files(directory))
        source = (directory / 'factory.mjs').read_text()
        imports = re.findall(r'''(?:\bfrom\s*|\bimport\s*\(\s*)['"](\./[^'"]+)['"]''', source)
        self.assertIn('./launcher.mjs', imports)
        for name in imports:
            self.assertIn((directory / name).resolve(), packaged, name)

    def test_follows_nested_and_dynamic_imports_but_not_out_of_the_directory(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            directory = root / 'local-factory'
            (directory / 'lib').mkdir(parents=True)
            (directory / 'factory.mjs').write_text(
                "import { a } from './a.mjs';\nconst b = await import('./lib/b.mjs');\n"
                "const h = await import('../heimdall/main.mjs');\n"
            )
            (directory / 'a.mjs').write_text("import './lib/c.mjs';\nexport const a = 1;\n")
            (directory / 'lib/b.mjs').write_text("export * from '../a.mjs';\n")
            (directory / 'lib/c.mjs').write_text('')
            (directory / 'jarl-mcp.mjs').write_text("import './rpc.mjs';\n")
            (directory / 'rpc.mjs').write_text('')
            (directory / 'unused.mjs').write_text('')
            names = [p.relative_to(directory.resolve()).as_posix() for p in packager.local_factory_files(directory)]
            self.assertEqual(names, ['a.mjs', 'factory.mjs', 'jarl-mcp.mjs', 'lib/b.mjs', 'lib/c.mjs', 'rpc.mjs'])

    def test_a_missing_import_fails_packaging(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            (directory / 'jarl-mcp.mjs').write_text('')
            (directory / 'factory.mjs').write_text("import { x } from './gone.mjs';\n")
            with self.assertRaises(FileNotFoundError):
                packager.local_factory_files(directory)

    def test_the_jarl_mcp_server_is_packaged_without_its_tests(self):
        directory = (REPO / 'outputs/local-factory').resolve()
        packaged = {p.relative_to(directory).as_posix() for p in packager.local_factory_files(directory)}
        self.assertIn('jarl-mcp.mjs', packaged)
        self.assertFalse([name for name in packaged if name.startswith('tests/')])

    def test_a_missing_jarl_mcp_server_fails_packaging(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            (directory / 'factory.mjs').write_text('')
            with self.assertRaises(FileNotFoundError):
                packager.local_factory_files(directory)


class SindriPackages(unittest.TestCase):
    def test_the_server_deploys_jarl_like_its_other_workspace_packages(self):
        """pnpm deploy follows the server's workspace dependencies, and clean_deployment trims those with a built main."""
        sindri = REPO / 'work/ecosystem/sindri'
        server = json.loads((sindri / 'apps/server/package.json').read_text())
        self.assertEqual(server['dependencies'].get('@sindri/jarl'), 'workspace:*')
        jarl = json.loads((sindri / 'packages/jarl/package.json').read_text())
        steward = json.loads((sindri / 'packages/steward/package.json').read_text())
        self.assertEqual(jarl['name'], '@sindri/jarl')
        for key in ('type', 'main', 'exports'):
            self.assertEqual(jarl[key], steward[key], key)
        self.assertEqual(jarl['scripts']['build'], steward['scripts']['build'])
        self.assertNotIn('files', jarl)


class SkidbladnirItems(unittest.TestCase):
    def test_local_file_dependencies_are_packaged_for_npm_ci(self):
        package = json.loads((REPO / 'outputs/skidbladnir/package.json').read_text())
        local = [v[len('file:'):] for v in package.get('dependencies', {}).values() if v.startswith('file:')]
        self.assertTrue(local)
        for path in local:
            self.assertIn(Path(path).parts[0], packager.SKIDBLADNIR_ITEMS, path)


class Arguments(unittest.TestCase):
    def test_version_is_required(self):
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            packager.arguments(['--source', '.', '--output', '/nonexistent'])
        self.assertEqual(packager.arguments(['--source', '.', '--output', 'o', '--version', '0.3.0']).version, '0.3.0')


class CompanionVersion(unittest.TestCase):
    def test_info_plist_reports_the_cargo_package_version(self):
        script = (HERE / 'build-app.sh').read_text()
        self.assertIn('<key>CFBundleShortVersionString</key><string>$version</string>', script)
        self.assertNotIn("<<'PLIST'", script, 'a quoted heredoc would not expand $version')
        line = next(l for l in script.splitlines() if l.startswith('version='))
        result = subprocess.run(['bash', '-c', f'set -eu; root="$1"; {line}; printf %s "$version"', '-', str(HERE.parent)],
                                capture_output=True, text=True, check=True)
        cargo = tomllib.loads((HERE.parent / 'Cargo.toml').read_text())['package']['version']
        self.assertEqual(result.stdout, cargo)

    def test_build_number_follows_the_version_so_a_newer_companion_reads_as_newer(self):
        script = (HERE / 'build-app.sh').read_text()
        self.assertIn('<key>CFBundleVersion</key><string>$build_number</string>', script)
        lines = [l for l in script.splitlines() if l.startswith(('version=', 'build_number='))]
        self.assertEqual(len(lines), 2, 'build-app.sh derives build_number from version')

        def build_number(cargo_version):
            with tempfile.TemporaryDirectory() as root:
                Path(root, 'Cargo.toml').write_text(f'[package]\nname = "viking"\nversion = "{cargo_version}"\n')
                body = '; '.join(lines)
                return subprocess.run(['bash', '-c', f'set -eu; root="$1"; {body}; printf %s "$build_number"', '-', root],
                                      capture_output=True, text=True, check=True).stdout

        # CFBundleVersion takes at most three dot-separated integers.
        self.assertEqual(build_number('0.2.0'), '0.2.0')
        self.assertEqual(build_number('1.10.3'), '1.10.3')
        self.assertEqual(build_number('1.4.0-rc.1'), '1.4.0')
        self.assertEqual(build_number('1.4.0+build.7'), '1.4.0')


if __name__ == '__main__':
    unittest.main()


class StandaloneNode(unittest.TestCase):
    OFFICIAL = """/usr/local/bin/node:
	/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0)
	/usr/lib/libc++.1.dylib (compatibility version 1.0.0)
	/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)
"""
    HOMEBREW = """/opt/homebrew/bin/node:
	@rpath/libnode.147.dylib (compatibility version 0.0.0)
	/usr/lib/libz.1.dylib (compatibility version 1.0.0)
	/opt/homebrew/opt/libuv/lib/libuv.1.dylib (compatibility version 1.0.0)
"""

    def test_an_official_build_linking_only_system_libraries_is_accepted(self):
        packager.require_standalone_node(Path('/usr/local/bin/node'), linked=self.OFFICIAL)

    def test_a_homebrew_node_is_refused_before_it_ships_a_bundle_that_cannot_start(self):
        with self.assertRaises(SystemExit) as caught:
            packager.require_standalone_node(Path('/opt/homebrew/bin/node'), linked=self.HOMEBREW)
        self.assertIn('libnode.147.dylib', str(caught.exception))
        self.assertIn('nodejs.org', str(caught.exception))
