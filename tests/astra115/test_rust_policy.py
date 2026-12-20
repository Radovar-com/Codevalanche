"""The policy must find actionable defects without blocking product work."""
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('rust_policy', ROOT / 'scripts/rust/policy.py')
policy = importlib.util.module_from_spec(SPEC)


class PolicyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        SPEC.loader.exec_module(policy)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.write('desktop/native/rust/Cargo.toml', '[workspace]\nmembers = ["codevalanche-one", "codevalanche-two"]\n[workspace.dependencies]\nserde = "1"\n[workspace.lints.rust]\nunused = "warn"\n[profile.release]\nopt-level = 2\n')
        self.crate('one', '[dependencies]\nserde.workspace = true\n')
        self.crate('two')

    def write(self, path, text):
        p = self.root / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)
        return p

    def crate(self, name, tail=''):
        prefix = f'desktop/native/rust/codevalanche-{name}'
        self.write(prefix+'/Cargo.toml', f'[package]\nname = "codevalanche-{name}"\nversion = "0.1.0"\nedition = "2021"\n[lints]\nworkspace = true\n'+tail)
        self.write(prefix+'/src/lib.rs', '#[cfg(test)] mod tests { #[test] fn works() { assert_eq!(2+2,4); } }\n')
        self.write(prefix+'/README.md', '\n'.join(['crate documentation']*10)+'\n')

    def findings(self):
        return policy.inspect(self.root)['findings']

    def codes(self):
        return {f['code'] for f in self.findings()}

    def test_missing_readme_is_reported_with_location_and_repair(self):
        (self.root/'desktop/native/rust/codevalanche-one/README.md').unlink()
        item = next(x for x in self.findings() if x['code']=='readme')
        self.assertEqual(item['file'], 'desktop/native/rust/codevalanche-one/Cargo.toml')
        self.assertEqual(item['line'], 2)
        self.assertIn('README', item['repair'])

    def test_path_dependency_missing_and_cycle_are_reported(self):
        self.crate('one', '[dependencies]\ncodevalanche-two = {path = "../codevalanche-two"}\nmissing = {path = "../absent"}\n')
        self.crate('two', '[dependencies]\ncodevalanche-one = {path = "../codevalanche-one"}\n')
        self.assertTrue({'missing-path','cycle'} <= self.codes())

    def test_shell_path_dependency_discovers_desktop_domain_and_its_lockfile(self):
        self.write('desktop/src-tauri/Cargo.toml', '[package]\nname = "fixture-shell"\nversion = "0.1.0"\n[workspace]\n[dependencies]\nfixture-domain = {path = "../domains/settings"}\n')
        self.write('desktop/domains/settings/Cargo.toml', '[package]\nname = "fixture-domain"\nversion = "0.1.0"\n[workspace]\n')
        self.write('desktop/domains/settings/src/lib.rs', '#[test] fn domain_contract() {}\n')
        lock = self.write('desktop/domains/settings/Cargo.lock', 'version = 4\n')

        inventory = policy.inspect(self.root)
        domains = [crate for crate in inventory['crates'] if crate['name'] == 'fixture-domain']
        self.assertEqual(len(domains), 1, 'desktop/domains must enter the inventory, not bypass missing-path checks')
        self.assertEqual(domains[0]['manifest'], 'desktop/domains/settings/Cargo.toml')
        self.assertEqual(domains[0]['used_by_crates'], ['fixture-shell'])
        self.assertEqual(inventory['locks']['desktop/domains/settings/Cargo.lock'], policy.sha(lock))
        self.assertFalse(any(finding['code'] == 'missing-path' and finding['file'] == 'desktop/src-tauri/Cargo.toml' for finding in inventory['findings']))

    def test_dev_self_dependency_is_not_a_cycle(self):
        self.crate('one', '[dev-dependencies]\ncodevalanche-one = {path = ".", features = ["fixtures"]}\n')
        self.assertNotIn('cycle', self.codes())

    def test_same_dependency_version_in_different_workspaces_is_not_duplicate(self):
        lock = 'version = 4\n[[package]]\nname = "serde"\nversion = "1.0.228"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n'
        self.write('desktop/native/rust/Cargo.lock',lock)
        self.write('desktop/src-tauri/Cargo.lock',lock)
        self.assertNotIn('duplicate-version',self.codes())

    def test_lockfile_versions_and_dependency_requirements_are_distinct(self):
        self.crate('two', '[dependencies]\nserde = "=1.0.228"\n')
        self.assertIn('dependency-inheritance',self.codes())
        self.assertNotIn('duplicate-version',self.codes())
        self.write('desktop/native/rust/Cargo.lock', 'version=4\n[[package]]\nname="rand"\nversion="0.8.5"\nsource="registry+x"\n[[package]]\nname="rand"\nversion="0.9.0"\nsource="registry+x"\n')
        self.assertIn('duplicate-version', self.codes())

    def test_workspace_inheritance_preserves_optional_features_and_targets(self):
        self.crate('two','[target.\'cfg(windows)\'.dependencies]\nserde = {workspace=true, optional=true, features=["derive"]}\n')
        inv=policy.inspect(self.root)
        dep=next(c for c in inv['crates'] if c['name']=='codevalanche-two')['dependencies'][0]
        self.assertEqual(dep['requirement'],'1')
        self.assertEqual(dep['features'],['derive'])
        self.assertTrue(dep['optional'])
        self.assertEqual(dep['target'],'cfg(windows)')
        self.assertNotIn('dependency-inheritance',self.codes())

    def test_license_or_allows_permissive_branch_but_and_requires_both(self):
        self.assertTrue(policy.license_allowed('MIT OR GPL-3.0-only'))
        self.assertTrue(policy.license_allowed('MIT/Apache-2.0'))
        self.assertFalse(policy.license_allowed('MIT AND GPL-3.0-only'))
        self.assertTrue(policy.license_allowed('(MIT OR Apache-2.0) AND BSD-3-Clause'))
        self.assertTrue(policy.license_allowed('Apache-2.0 WITH LLVM-exception'))
        self.assertFalse(policy.license_allowed('MIT OR'))
        self.assertFalse(policy.license_allowed(None))

    def test_receipt_cannot_silently_pass_after_lockfile_changes(self):
        self.write('desktop/native/rust/Cargo.lock','version=4\n')
        receipt={'locks':{'desktop/native/rust/Cargo.lock':'wrong'},'packages':[]}
        self.write('scripts/rust/licenses.json',json.dumps(receipt))
        self.assertIn('license-stale',self.codes())

    def test_refresh_covers_optional_and_other_platform_licenses(self):
        self.write('scripts/rust/licenses.json', '{}')
        def metadata(command, **kwargs):
            packages = [dict(name='required', version='1.0.0', source='registry+x', license='MIT')]
            if '--all-features' in command:
                packages.append(dict(name='optional-runtime', version='1.0.0', source='registry+x', license='MIT OR Apache-2.0'))
            if '--filter-platform' not in command:
                packages.append(dict(name='windows-runtime', version='1.0.0', source='registry+x', license='Apache-2.0'))
            return subprocess.CompletedProcess(command, 0, json.dumps(dict(packages=packages)), '')
        with patch.object(policy.subprocess, 'run', side_effect=metadata):
            receipt = policy.refresh_licenses(self.root)
        self.assertEqual({item['name'] for item in receipt['packages']}, {'required', 'optional-runtime', 'windows-runtime'})

    def test_new_exceptions_are_rejected_and_removed_ones_are_stale(self):
        old=[{'id':'a'},{'id':'b'}]
        self.assertEqual(policy.exception_changes(old,[{'id':'a'}]), [])
        self.assertEqual(policy.exception_changes(old,[{'id':'c'}]), ['c'])
        self.assertEqual(policy.partition_findings([{'id':'a'},{'id':'c'}],old),([{'id':'c'}],['b']))

    def test_warning_cli_returns_zero_with_actionable_sentence(self):
        (self.root/'desktop/native/rust/codevalanche-one/README.md').unlink()
        result=subprocess.run(['python3',str(ROOT/'scripts/rust/policy.py'),'check','--root',str(self.root)],capture_output=True,text=True)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertIn('AVERTISMENT',result.stdout)
        self.assertIn('README',result.stdout)
        self.assertNotIn(str(self.root),result.stdout)

    def test_malformed_manifest_is_a_warning_and_does_not_hide_other_crates(self):
        self.write('desktop/native/rust/codevalanche-one/Cargo.toml','[package\n')
        result=policy.inspect(self.root)
        self.assertIn('manifest-invalid',{f['code'] for f in result['findings']})
        self.assertEqual([c['name'] for c in result['crates']],['codevalanche-two'])

    def test_duplicate_crate_name_is_reported(self):
        p=self.root/'desktop/native/rust/codevalanche-two/Cargo.toml'
        p.write_text(p.read_text().replace('codevalanche-two','codevalanche-one'))
        self.assertIn('duplicate-crate', self.codes())

    def test_license_receipt_must_cover_every_locked_registry_package(self):
        lock=self.write('desktop/native/rust/Cargo.lock','version=4\n[[package]]\nname="serde"\nversion="1.0.228"\nsource="registry+x"\n')
        receipt={'locks':{'desktop/native/rust/Cargo.lock':policy.sha(lock)},'packages':[]}
        self.write('scripts/rust/licenses.json',json.dumps(receipt))
        self.assertIn('license-coverage', self.codes())

    def test_license_refresh_reads_packages_behind_optional_features(self):
        # A lockfile locks every feature's dependencies; metadata without
        # --all-features drops those behind a non-default feature from the receipt.
        commands = []
        (self.root / 'scripts/rust').mkdir(parents=True)
        def fake_run(command, **kwargs):
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, stdout=json.dumps({'packages': []}), stderr='')
        with mock.patch.object(policy.subprocess, 'run', fake_run):
            policy.refresh_licenses(self.root)
        self.assertTrue(commands)
        self.assertTrue(all('--all-features' in command for command in commands), commands)

    def test_exception_removed_in_history_cannot_be_reintroduced(self):
        prefix=['git','-C',str(self.root)]
        subprocess.run(prefix+['init','-q'],check=True)
        subprocess.run(prefix+['config','user.name','Test'],check=True)
        subprocess.run(prefix+['config','user.email','test@example.invalid'],check=True)
        p=self.write('scripts/rust/exceptions.json',json.dumps([{'id':'old'}]))
        for content in [[{'id':'old'}],[]]:
            p.write_text(json.dumps(content))
            subprocess.run(prefix+['add','.'],check=True)
            subprocess.run(prefix+['commit','-qm','fixture'],check=True)
        p.write_text(json.dumps([{'id':'old'}]))
        result=subprocess.run(['python3',str(ROOT/'scripts/rust/policy.py'),'check','--root',str(self.root)],capture_output=True,text=True)
        self.assertIn('este nouă',result.stdout)

    def test_ratchet_warning_keeps_json_output_parseable(self):
        prefix=['git','-C',str(self.root)]
        subprocess.run(prefix+['init','-q'],check=True)
        subprocess.run(prefix+['config','user.name','Test'],check=True)
        subprocess.run(prefix+['config','user.email','test@example.invalid'],check=True)
        self.write('scripts/rust/exceptions.json','[]')
        subprocess.run(prefix+['add','.'],check=True)
        subprocess.run(prefix+['commit','-qm','fixture'],check=True)
        self.write('scripts/rust/exceptions.json',json.dumps([{'id':'new'}]))
        result=subprocess.run(['python3',str(ROOT/'scripts/rust/policy.py'),'check','--json','--root',str(self.root)],capture_output=True,text=True)
        self.assertTrue(result.stdout.lstrip().startswith('{'),result.stdout)
        self.assertIn('exception-added',{f['code'] for f in json.loads(result.stdout)['findings']})
        self.assertGreaterEqual(json.loads(result.stdout)['existing'],0)

    def test_deleting_exception_file_in_history_retires_all_exceptions(self):
        prefix=['git','-C',str(self.root)]
        subprocess.run(prefix+['init','-q'],check=True)
        subprocess.run(prefix+['config','user.name','Test'],check=True)
        subprocess.run(prefix+['config','user.email','test@example.invalid'],check=True)
        p=self.write('scripts/rust/exceptions.json',json.dumps([{'id':'old'}]))
        subprocess.run(prefix+['add','.'],check=True)
        subprocess.run(prefix+['commit','-qm','fixture'],check=True)
        p.unlink()
        subprocess.run(prefix+['add','-u'],check=True)
        subprocess.run(prefix+['commit','-qm','delete'],check=True)
        p.write_text(json.dumps([{'id':'old'}]))
        result=subprocess.run(['python3',str(ROOT/'scripts/rust/policy.py'),'check','--root',str(self.root)],capture_output=True,text=True)
        self.assertIn('este nouă',result.stdout)


if __name__ == '__main__':
    unittest.main()
