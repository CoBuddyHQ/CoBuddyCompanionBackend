import os
import unittest
from unittest.mock import patch
import azure_startup as startup


class StartupTests(unittest.TestCase):
    def test_docker_runtime_port_matches_production_compose(self):
        from pathlib import Path

        root = Path(__file__).resolve().parents[1]
        dockerfile = (root / 'Dockerfile').read_text()
        runner = dockerfile.split('FROM node:22-alpine AS runner', 1)[1]
        compose = (root / 'docker-compose.prod.yml').read_text()

        self.assertIn('ENV PORT=4001 NODE_ENV=production', runner)
        self.assertIn('EXPOSE 4001', runner)
        self.assertIn('PORT: 4001', compose)
        self.assertIn('"4001:4001"', compose)
        self.assertIn('localhost:4001/health', compose)

    def test_reports_only_known_labels(self):
        log = 'Starting container at port 4001\nsecret=value\nError: P3018\ncolumn already exists'
        self.assertEqual(startup.classify(log), ['container start', 'port 4001', 'P3018', 'schema conflict'])

    def test_refuses_other_hosts(self):
        with patch.dict(os.environ, {'AZURE_WEBAPP_PUBLISH_PROFILE':
                '<root><publishProfile publishMethod="MSDeploy" publishUrl="example.org"/></root>'}), \
                patch.object(startup, 'read') as read:
            with self.assertRaises(StopIteration):
                startup.main()
            read.assert_not_called()

    def test_ignores_redirects(self):
        with patch.object(startup.http.client, 'HTTPSConnection') as client:
            client.return_value.getresponse.return_value.status = 302
            self.assertEqual(startup.read('', 'fixture'), b'')
            client.return_value.request.assert_called_once_with(
                'GET', '/api/vfs/LogFiles/', headers={'Authorization': 'fixture'})

    def test_platform_exit_codes_and_startup_delay(self):
        self.assertEqual(startup.classify(
            'Container has finished running with exit code: 41. Site startup probe failed after 4.3 seconds.'),
            ['container exited', 'previous-migration-failed', 'startup probe failed', 'early startup failure'])
        self.assertNotIn('process error', startup.classify('exit code: 127'))

    def test_azure_uses_reviewed_migrations_and_stops_on_failure(self):
        import pathlib
        import subprocess
        import tempfile
        root = pathlib.Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as directory:
            base = pathlib.Path(directory)
            cli = base / 'node_modules/.bin/prisma'
            generated = base / 'node_modules/.prisma/client/index.js'
            for item in [cli, generated]:
                item.parent.mkdir(parents=True)
            generated.touch()
            cli.write_text('#!/bin/sh\n[ "$*" = "migrate deploy" ] || exit 2\necho private-fixture P3009 >&2\nexit 1\n')
            cli.chmod(0o700)
            result = subprocess.run(['sh', root / 'docker-entrypoint.sh'], cwd=base,
                                    env={'WEBSITE_SITE_NAME': 'fixture', 'NODE_ENV': 'development'},
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 41)
            self.assertNotIn('private-fixture', result.stdout + result.stderr)
            self.assertNotIn('starting-api', result.stdout)

    def test_hosted_service_disables_qa_and_preserves_explicit_origins(self):
        import pathlib
        import subprocess
        import tempfile
        root = pathlib.Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as directory:
            base = pathlib.Path(directory)
            cli = base / 'node_modules/.bin/prisma'
            generated = base / 'node_modules/.prisma/client/index.js'
            for item in [cli, generated]:
                item.parent.mkdir(parents=True)
            generated.touch()
            cli.write_text('#!/bin/sh\n[ "$*" = "migrate deploy" ]\n')
            cli.chmod(0o700)
            node = base / 'node'
            node.write_text("""#!/bin/sh
set -e
[ "$NODE_ENV" = production ]
[ "$OTP_TEST_BYPASS_ENABLED" = false ]
[ -z "$OTP_TEST_ALLOWED_PHONES" ]
[ "$ADMIN_API_URL" = https://admin.example.test ]
[ "$CUSTOMER_API_URL" = https://cobuddy-customer-api-avinash-gshhhhfbdrf2dab4.indiasouthcentral-01.azurewebsites.net ]
""")
            node.chmod(0o700)
            result = subprocess.run(['/bin/sh', root / 'docker-entrypoint.sh'], cwd=base,
                                    env={'WEBSITE_SITE_NAME': 'cobuddy-companion-api-avinash',
                                         'OTP_TEST_BYPASS_ENABLED': 'true', 'OTP_TEST_ALLOWED_PHONES': 'fixture',
                                         'ADMIN_API_URL': 'https://admin.example.test',
                                         'PATH': str(base) + ':/usr/bin:/bin'},
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0)
