#!/usr/bin/env python3
"""Offline Rust inventory and advisory checks; no product code imports this module."""
import argparse
from collections import defaultdict
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import tomllib

ROOT = Path(__file__).resolve().parents[2]
SCOPES = ('desktop/native/rust', 'desktop/src-tauri', 'desktop/domains')
KINDS = ('dependencies', 'dev-dependencies', 'build-dependencies')
ALLOW = {'MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'Zlib',
         'Unicode-3.0', 'Unicode-DFS-2016', 'CC0-1.0', 'BSL-1.0', '0BSD',
         'OpenSSL', 'BlueOak-1.0.0', 'Unlicense', 'MPL-2.0'}
EXCEPTIONS = {'Apache-2.0 WITH LLVM-exception'}


def license_allowed(expression):
    """Evaluate SPDX choices, requiring every conjunct and one disjunct."""
    if not isinstance(expression, str) or not expression.strip():
        return False
    expression = expression.replace('/', ' OR ')  # Cargo's legacy dual-license syntax.
    tokens = re.findall(r'[A-Za-z0-9.+-]+|[()]', expression)
    if ''.join(tokens) != re.sub(r'\s+', '', expression):
        return False
    pos = 0

    def atom():
        nonlocal pos
        if pos >= len(tokens):
            raise ValueError('missing operand')
        token = tokens[pos]
        pos += 1
        if token == '(':
            value = disjunction()
            if pos >= len(tokens) or tokens[pos] != ')':
                raise ValueError('missing parenthesis')
            pos += 1
            return value
        if token in {'AND', 'OR', 'WITH', ')'}:
            raise ValueError('unexpected operator')
        if pos < len(tokens) and tokens[pos] == 'WITH':
            pos += 1
            if pos >= len(tokens):
                raise ValueError('missing exception')
            token += ' WITH ' + tokens[pos]
            pos += 1
            return token in EXCEPTIONS
        return token in ALLOW

    def conjunction():
        nonlocal pos
        value = atom()
        while pos < len(tokens) and tokens[pos] == 'AND':
            pos += 1
            right = atom()
            value = value and right
        return value

    def disjunction():
        nonlocal pos
        value = conjunction()
        while pos < len(tokens) and tokens[pos] == 'OR':
            pos += 1
            right = conjunction()
            value = value or right
        return value

    try:
        return disjunction() and pos == len(tokens)
    except ValueError:
        return False


def exception_changes(old, new):
    return sorted({x['id'] for x in new} - {x['id'] for x in old})


def partition_findings(findings, exceptions):
    ids = {x['id'] for x in exceptions}
    active = {x['id'] for x in findings}
    return [x for x in findings if x['id'] not in ids], sorted(ids-active)


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def discover(root, suffix):
    paths = []
    for scope in SCOPES:
        base = root/scope
        if not base.exists():
            continue
        for folder, dirs, files in os.walk(base):
            dirs[:] = sorted(d for d in dirs if d not in {'target', '.git', 'node_modules'})
            if suffix in files:
                paths.append(Path(folder)/suffix)
    return sorted(paths)


def dep_tables(data):
    for kind in KINDS:
        for name, value in data.get(kind, {}).items():
            yield '', kind, name, value
    for target, table in data.get('target', {}).items():
        for kind in KINDS:
            for name, value in table.get(kind, {}).items():
                yield target, kind, name, value


def inspect(root):
    root = Path(root).resolve()
    findings, manifests, crates = [], {}, []
    package_names = {}

    def issue(code, file, detail, repair, key='', line=None):
        rel = file.relative_to(root).as_posix() if isinstance(file, Path) else file
        if line is None:
            line = 1
            source = root/rel
            if source.is_file():
                if code in {'dependency-inheritance', 'missing-workspace-key', 'missing-path'}:
                    needle = r'^\s*' + re.escape(key.split(':')[-1]) + r'(?:\.workspace)?\s*='
                elif code == 'duplicate-version':
                    needle = r'^name\s*=\s*"' + re.escape(key.split(':')[0]) + '"'
                elif source.name == 'Cargo.toml' and code not in {'workspace-lints', 'profile-authority', 'cycle'}:
                    needle = r'^name\s*='
                else:
                    needle = r'^\[workspace\]'
                line = next((n for n, text in enumerate(source.read_text().splitlines(), 1) if re.search(needle, text)), 1)
        # Stable identity: version details are retained, so a new mismatch is not grandfathered.
        identity = '|'.join([code, rel, key or detail])
        findings.append(dict(id=identity, code=code, file=rel, line=line,
                             severity='avertisment', detail=detail, repair=repair))

    for file in discover(root, 'Cargo.toml'):
        try:
            manifests[file] = tomllib.loads(file.read_text())
        except (tomllib.TOMLDecodeError, UnicodeError):
            issue('manifest-invalid', file, 'Manifestul TOML nu poate fi citit', 'corectează sintaxa TOML')
    workspaces = {f: d for f, d in manifests.items() if 'workspace' in d}
    graph = defaultdict(set)
    by_dir = {f.parent: d.get('package', {}).get('name') for f, d in manifests.items()}
    for file, data in manifests.items():
        if 'package' not in data:
            continue
        package = data['package']
        name = package['name']
        if name in package_names:
            issue('duplicate-crate', file, f'Crate-ul {name} apare și în {package_names[name]}',
                  'atribuie un nume unic crate-ului și actualizează dependențele', name)
        package_names[name] = file.relative_to(root).as_posix()
        owner = next((f for f in sorted(workspaces, key=lambda x: len(x.parts), reverse=True)
                      if file.is_relative_to(f.parent)), None)
        shared = workspaces.get(owner, {}).get('workspace', {})
        dependencies = []
        for target, kind, alias, value in dep_tables(data):
            value = {'version': value} if isinstance(value, str) else dict(value)
            inherited = shared.get('dependencies', {}).get(alias, {}) if value.get('workspace') else {}
            inherited = {'version': inherited} if isinstance(inherited, str) else dict(inherited)
            effective = {**inherited, **value}
            features = sorted(set(inherited.get('features', []) + value.get('features', [])))
            dep = dict(alias=alias, name=effective.get('package', alias), kind=kind, target=target,
                       requirement=effective.get('version'), path=effective.get('path'),
                       features=features, optional=effective.get('optional', False),
                       default_features=effective.get('default-features', True), workspace=value.get('workspace', False))
            dependencies.append(dep)
            if value.get('workspace') and not inherited:
                issue('missing-workspace-key', file, f'Dependența {alias} nu există în workspace.dependencies',
                      f'definește {alias} în workspace.dependencies', alias)
            if dep['path'] is not None:
                origin = owner.parent if value.get('workspace') and owner else file.parent
                destination = (origin/dep['path']).resolve()
                if destination not in by_dir:
                    issue('missing-path', file, f'Dependența locală {alias} nu are Cargo.toml',
                          f'corectează calea pentru {alias}', alias)
                elif kind != 'dev-dependencies' and by_dir[destination]:
                    graph[name].add(by_dir[destination])
            elif not value.get('workspace'):
                issue('dependency-inheritance', file, f'{alias} are o declarație locală de versiune',
                      f'mută versiunea {alias} în workspace.dependencies și păstrează features/optional/target', f'{target}:{kind}:{alias}')
        sources = []
        for folder, dirs, files in os.walk(file.parent):
            dirs[:] = sorted(d for d in dirs if d not in {'target', '.git', 'node_modules'})
            sources.extend(Path(folder)/name for name in sorted(files) if name.endswith('.rs'))
        test_count = sum(len(re.findall(r'#\s*\[\s*(?:test|tokio::test)(?:\s*\([^\]]*\))?\s*\]', p.read_text(errors='replace'))) for p in sources)
        readme = file.parent/'README.md'
        if not readme.exists():
            issue('readme', file, f'{name} nu are README', 'adaugă README.md cu rost, intrare publică și consumatori')
        if not test_count:
            issue('tests', file, f'{name} nu are teste Rust detectate', 'adaugă un test al contractului public sau documentează harnessul extern')
        if file.parent.name != name or file.parent.parent != root/'desktop/native/rust':
            issue('layout', file, f'{name} are o cale diferită de regula desktop/native/rust/<nume-crate>',
                  'uniformizează calea și actualizează consumatorii după verificarea loturilor rezervate', name)
        if data.get('lints') != {'workspace': True}:
            issue('lint-inheritance', file, f'{name} nu moștenește workspace.lints',
                  'declară [lints] workspace = true după stabilirea linturilor comune', name)
        crates.append(dict(name=name, manifest=file.relative_to(root).as_posix(),
                           workspace=owner.relative_to(root).as_posix() if owner else None,
                           description=package.get('description'), dependencies=dependencies,
                           test_attributes=test_count, readme=readme.exists(),
                           public_entries=[p.relative_to(root).as_posix() for p in sources if p.name in {'lib.rs', 'main.rs'}],
                           lints=data.get('lints', {})))
    for file, data in workspaces.items():
        if not data['workspace'].get('lints'):
            issue('workspace-lints', file, 'Workspace-ul nu definește linturi comune',
                  'definește workspace.lints la nivelul workspace-ului')
    profiles = {f.relative_to(root).as_posix(): d['profile'] for f, d in manifests.items() if 'profile' in d}
    if len(profiles) > 1:
        issue('profile-authority', 'desktop/native/rust/Cargo.toml', f'Profilurile de build sunt definite în {len(profiles)} manifeste',
              'unifică workspace-urile înainte de centralizarea profilurilor, păstrând override-ul harness-probe')
    visited, active, stack = set(), set(), []

    def visit(name):
        if name in active:
            cycle = stack[stack.index(name):]+[name]
            issue('cycle', 'desktop/native/rust/Cargo.toml', 'Ciclu de build: '+' -> '.join(cycle),
                  'extrage contractul comun pentru a elimina muchia circulară', '|'.join(sorted(set(cycle))))
            return
        if name in visited:
            return
        active.add(name)
        stack.append(name)
        for child in sorted(graph[name]):
            visit(child)
        stack.pop()
        active.remove(name)
        visited.add(name)
    for name in sorted(list(graph)):
        visit(name)
    versions = defaultdict(lambda: defaultdict(list))
    lock_hashes = {}
    locked_packages = set()
    for lock in discover(root, 'Cargo.lock'):
        lock_hashes[lock.relative_to(root).as_posix()] = sha(lock)
        try:
            data = tomllib.loads(lock.read_text())
        except (tomllib.TOMLDecodeError, UnicodeError):
            issue('lock-invalid', lock, 'Cargo.lock nu poate fi citit', 'regenerează lockfile-ul cu cargo și revizuiește diff-ul')
            continue
        for package in data.get('package', []):
            if package.get('source'):
                locked_packages.add((package['name'], package['version'], package['source']))
                versions[package['name']][package['version']].append(lock.relative_to(root).as_posix())
    for name, seen in sorted(versions.items()):
        if len(seen) > 1:
            detail = ', '.join(sorted(seen))
            issue('duplicate-version', sorted(next(iter(seen.values())))[0], f'{name} este rezolvat în versiunile {detail}',
                  f'aliniază {name} numai după testarea compatibilității sau păstrează excepția motivată', name+':'+detail)
    receipt_path = root/'scripts/rust/licenses.json'
    try:
        receipt = json.loads(receipt_path.read_text())
    except (OSError, ValueError):
        receipt = {}
    if receipt.get('locks') != lock_hashes:
        issue('license-stale', 'scripts/rust/licenses.json', 'Dovada licențelor lipsește sau nu corespunde lockfile-urilor',
              'rulează python3 scripts/rust/policy.py refresh-licenses și revizuiește licențele', '|'.join(sorted(lock_hashes)))
    else:
        covered = {(p['name'], p['version'], p['source']) for p in receipt.get('packages', [])}
        for name, version, source in sorted(locked_packages - covered):
            issue('license-coverage', 'scripts/rust/licenses.json', f'Dovada licențelor omite {name}@{version}',
                  'regenerează dovada pentru toate workspace-urile cu refresh-licenses', name+':'+version+':'+source)
        for package in receipt.get('packages', []):
            if not license_allowed(package.get('license')):
                name = f"{package['name']}@{package['version']}"
                issue('license', 'scripts/rust/licenses.json', f"{name} are licența {package.get('license') or 'nespecificată'} în afara listei revizuite",
                      'verifică licența upstream și cere decizia proprietarului înainte de distribuire', name+':'+str(package.get('license')))
    reverse = defaultdict(set)
    for name, children in graph.items():
        for child in children:
            reverse[child].add(name)
    for crate in crates:
        crate['used_by_crates'] = sorted(reverse[crate['name']])
    return dict(schema=1, crates=crates, workspaces=[dict(manifest=f.relative_to(root).as_posix(),
                dependencies=d['workspace'].get('dependencies', {}), lints=d['workspace'].get('lints', {}),
                members=d['workspace'].get('members', [])) for f, d in workspaces.items()],
                profiles=profiles, resolved_duplicates={n: dict(v) for n, v in sorted(versions.items()) if len(v)>1},
                locks=lock_hashes, findings=sorted(findings, key=lambda x:x['id']))


def refresh_licenses(root):
    inventory = inspect(root)
    packages = {}
    for workspace in inventory['workspaces']:
        command = ['cargo', 'metadata', '--locked', '--all-features', '--format-version', '1', '--manifest-path', workspace['manifest']]
        result = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=180)
        if result.returncode:
            raise RuntimeError(f"{workspace['manifest']}: cargo metadata a eșuat; verifică jurnalul cargo înainte de reîncercare")
        data = json.loads(result.stdout)
        for package in data['packages']:
            if package.get('source'):
                key = (package['name'], package['version'], package['source'])
                packages[key] = {k:package.get(k) for k in ['name', 'version', 'source', 'license']}
    # All workspaces must succeed before replacing the reviewed receipt.
    receipt = dict(schema=1, locks=inventory['locks'], packages=[packages[k] for k in sorted(packages)])
    (root/'scripts/rust/licenses.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2)+'\n')
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['check', 'inventory', 'refresh-licenses'])
    parser.add_argument('--root', type=Path, default=ROOT)
    parser.add_argument('--json', action='store_true')
    args = parser.parse_args()
    root = args.root.resolve()
    if args.command == 'refresh-licenses':
        refresh_licenses(root)
        return 0
    started = time.monotonic()
    result = inspect(root)
    if args.command == 'inventory':
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    baseline_file = root/'scripts/rust/exceptions.json'
    try:
        exceptions = json.loads(baseline_file.read_text())
    except FileNotFoundError:
        exceptions = []
    new, stale = partition_findings(result['findings'], exceptions)
    existing_count = len(result['findings']) - len(new)
    # Intersect every committed revision: removed exceptions cannot be resurrected.
    history = subprocess.run(['git', 'log', '--format=%H', '--', 'scripts/rust/exceptions.json'], cwd=root, capture_output=True, text=True)
    allowed = None
    if history.returncode == 0:
        for revision in history.stdout.splitlines():
            previous = subprocess.run(['git', 'show', f'{revision}:scripts/rust/exceptions.json'], cwd=root, capture_output=True, text=True)
            ids = {x['id'] for x in json.loads(previous.stdout)} if previous.returncode == 0 else set()
            allowed = ids if allowed is None else allowed & ids
    if allowed is not None:
        for identity in sorted({x['id'] for x in exceptions} - allowed):
            new.append(dict(id='exception-added|'+identity, code='exception-added', file='scripts/rust/exceptions.json', line=1, severity='avertisment', detail=f'Excepția {identity} este nouă', repair='elimină excepția și repară problema'))
    if args.json:
        print(json.dumps(dict(findings=new, existing=existing_count, stale_exceptions=stale,
                              seconds=round(time.monotonic()-started, 3)), ensure_ascii=False, indent=2))
    else:
        for finding in new:
            print(f"AVERTISMENT {finding['file']}:{finding['line']} — {finding['detail']}; {finding['repair']}.")
        for identity in stale:
            print(f'AVERTISMENT scripts/rust/exceptions.json:1 — Excepția {identity} nu mai are problemă activă; șterge această excepție.')
        print(f"Rust: {len(result['crates'])} crate-uri, {len(new)} avertismente noi, {existing_count} excepții existente, {len(stale)} excepții de eliminat, {time.monotonic()-started:.3f}s; blocarea rămâne o decizie Maintainer.")
    return 0


if __name__ == '__main__':
    sys.exit(main())
