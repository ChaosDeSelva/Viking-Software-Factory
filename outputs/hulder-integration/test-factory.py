import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import shutil
import subprocess
import tempfile
from threading import Thread
import unittest

FACTORY = Path(__file__).with_name('factory').resolve()


class FactoryTasks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.config = self.root / 'config.json'
        for command in ('open', 'curl'):
            script = self.root / command
            script.write_text('#!/bin/bash\nprintf "%s\\n" "${!#}" >> "$CALLS"\n')
            script.chmod(0o755)
        self.calls = self.root / 'calls'
        self.env = {
            'HOME': str(self.root), 'VIKING_HOME': str(self.root), 'CALLS': str(self.calls),
            'PATH': f'{self.root}:/usr/bin:/bin',
        }

    def task(self, name, **env):
        return subprocess.run([str(FACTORY), name], env={**self.env, **env},
                              capture_output=True, text=True)

    def test_tasks_use_the_managed_ports(self):
        self.config.write_text(json.dumps({'mimir_port': 47000, 'sindri_port': 44310, 'heimdall_port': 44320}))
        self.assertEqual(self.task('fleet').returncode, 0)
        self.assertEqual(self.task('status').returncode, 0)
        self.assertEqual(self.calls.read_text().splitlines(), [
            'http://127.0.0.1:44320/?view=fleet', 'http://127.0.0.1:47000/v1/health',
            'http://127.0.0.1:44310/v1/health', 'http://127.0.0.1:44320/',
        ])

    def test_source_defaults_and_overrides(self):
        self.config.write_text('{"heimdall_port":44320}')
        self.assertEqual(self.task('open', FACTORY_LAUNCHER='source/factory.mjs').returncode, 0)
        self.assertEqual(self.task('open', HEIMDALL_PORT='4321').returncode, 0)
        self.assertEqual(self.calls.read_text().splitlines(), ['http://127.0.0.1:4320/', 'http://127.0.0.1:4321/'])

    def test_mcp_finds_the_matching_local_controller(self):
        def origin(**env):
            return subprocess.run(
                [shutil.which('node'), '--input-type=module', '-e',
                 'const m=await import(process.argv[1]); process.stdout.write(m.configuration().origin)',
                 FACTORY.with_name('factory-mcp.mjs').as_uri()],
                env={**self.env, **env}, capture_output=True, text=True)
        self.config.write_text('{"mimir_port":47700}')
        self.assertEqual(origin().stdout, 'http://127.0.0.1:47700')
        self.assertEqual(origin(MIMIR_PORT='47001').stdout, 'http://127.0.0.1:47001')
        self.assertEqual(origin(MIMIR_URL='http://localhost:47002', HULDER_FACTORY_PORT='47003').stdout,
                         'http://localhost:47002')
        self.assertEqual(origin(FACTORY_LAUNCHER='factory.mjs').stdout, 'http://127.0.0.1:7700')
        self.config.write_text('{"mimir_port":"47700"}')
        self.assertNotEqual(origin().returncode, 0)
        self.assertNotEqual(origin(MIMIR_URL='https://example.test').returncode, 0)

    def test_mcp_health_works_before_pairing_and_only_private_reads_use_the_token(self):
        requests = []

        class Controller(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append((self.path, self.headers.get('Authorization')))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

            def log_message(self, *args):
                pass

        with HTTPServer(('127.0.0.1', 0), Controller) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            token = self.root / 'controller-token'

            def call(name):
                request = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': name}}
                proc = subprocess.run([shutil.which('node'), str(FACTORY.with_name('factory-mcp.mjs'))],
                                      input=json.dumps(request) + '\n', capture_output=True, text=True,
                                      env={**self.env, 'MIMIR_PORT': str(server.server_port),
                                           'MIMIR_TOKEN_FILE': str(token)}, check=True, timeout=10)
                return json.loads(proc.stdout)['result']

            try:
                self.assertNotIn('isError', call('factory_status'))
                self.assertTrue(call('factory_capabilities')['isError'])
                token.write_text('fixture-value')
                self.assertNotIn('isError', call('factory_status'))
                self.assertNotIn('isError', call('factory_capabilities'))
            finally:
                server.shutdown()
                thread.join()
            self.assertEqual(requests, [('/v1/health', None), ('/v1/health', None),
                                        ('/v1/capabilities', 'Bearer fixture-value')])

    def test_invalid_port_never_opens_a_different_dashboard(self):
        for value in ('0', '65536', '123/foo', 'localhost'):
            self.assertNotEqual(self.task('open', HEIMDALL_PORT=value).returncode, 0)
        self.assertFalse(self.calls.exists())


if __name__ == '__main__':
    unittest.main()
