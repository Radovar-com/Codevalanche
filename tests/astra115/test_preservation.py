"""Characterization written before the refactor: native sources stay unchanged."""
import hashlib
import json
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]

class PreservationTests(unittest.TestCase):
    def test_original_rust_sources_and_consumers_are_unchanged(self):
        baseline=json.loads((ROOT/'audit/ASTRA-115-preservation.json').read_text())
        changed=[]
        for file,digest in baseline['files'].items():
            path=ROOT/file
            if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest()!=digest:
                changed.append(file)
        self.assertEqual(changed,[], 'Changes outside the authorized refactor: '+', '.join(changed))

    def test_manifest_dependency_features_targets_and_profiles_are_preserved(self):
        import tomllib
        baseline=json.loads((ROOT/'audit/ASTRA-115-preservation.json').read_text())
        for file,before in baseline['manifests'].items():
            with self.subTest(file=file):
                after=tomllib.loads((ROOT/file).read_text())
                self.assertEqual(after,before)

if __name__ == '__main__':
    unittest.main()
