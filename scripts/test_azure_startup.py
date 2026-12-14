import os
import unittest
from unittest.mock import patch
import azure_startup as startup


class StartupTests(unittest.TestCase):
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
