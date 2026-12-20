"""Public source URL regression: npm scoped paths are not URL credentials."""
import importlib.util
import pathlib
import unittest

P = pathlib.Path(__file__).with_name('collect-public-evidence.py')
spec = importlib.util.spec_from_file_location('collector', P)
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)

class PublicSourceUrlTests(unittest.TestCase):
    def test_scoped_npm_public_url_has_no_credentials(self):
        self.assertTrue(collector.is_public_source_url('https://registry.npmjs.org/@supabase/mcp-server-supabase/0.14.0'))

    def test_url_credentials_are_rejected(self):
        self.assertFalse(collector.is_public_source_url('https://user:password@example.com/docs'))

    def test_non_https_and_missing_host_are_rejected(self):
        for url in ['http://example.com/docs', 'https:///docs']:
            self.assertFalse(collector.is_public_source_url(url))

if __name__ == '__main__':
    unittest.main()
