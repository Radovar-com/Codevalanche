import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix as path } from 'node:path'
import { parse } from 'smol-toml'

const cargo = /(?:^|\/)Cargo\.toml$/u
const rust = /(?:\.rs|(?:^|\/)Cargo\.(?:lock|toml))$/u
const manifestAt = dir => path.join(dir,'Cargo.toml')
const from = (file, relative) => path.join(path.dirname(file), relative)
const manifestFor = (file, relative) => manifestAt(from(file, relative))

function *dependencies(data) {
  for (const section of [data, ...Object.values(data.target ?? {})]) {
    for (const name of ['dependencies','dev-dependencies','build-dependencies','dev_dependencies','build_dependencies']) {
      yield *Object.entries(section[name] ?? {})
    }
  }
}

function workspaceFor(file, data, roots) {
  if (data.workspace) return file
  if (data.package.workspace) return manifestFor(file, data.package.workspace)
  for (const [root, workspace] of roots) {
    const matches = pattern => path.matchesGlob(path.dirname(file), from(root,pattern))
    if (workspace.members?.some(matches) && !workspace.exclude?.some(matches)) return root
  }
  return file
}

function owner(file, packages) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const candidate = manifestAt(dir)
    if (packages.has(candidate)) return candidate
    if (dir === '.') return null
  }
}

// No cargo metadata invocation: it may resolve dependencies or change a lock.
// Keep reverse dependencies across target platforms and outside the workspace.
export function planRust(files, changed) {
  const manifests = new Map(), roots = new Map(), packages = new Map()
  const reverse = new Map(), inputs = new Map(), includedBy = new Map()
  const add = (map, key, file) => {
    if (!map.has(key)) map.set(key, new Set())
    map.get(key).add(file)
  }
  for (const [file, text] of Object.entries(files)) {
    if (!cargo.test(file)) continue
    const data = parse(text)
    manifests.set(file, data)
    if (data.workspace) roots.set(file, data.workspace)
  }
  for (const [file, data] of manifests) {
    if (!data.package?.name) continue
    const workspace = workspaceFor(file, data, roots)
    packages.set(file, { workspace, name: data.package.name })
    for (const target of [data.lib, ...data.bin ?? [], ...data.test ?? [], ...data.example ?? [], ...data.bench ?? []]) {
      if (target?.path) add(inputs, from(file,target.path), file)
    }
    if (typeof data.package.build === 'string') add(inputs, from(file, data.package.build), file)
  }
  // Cargo also enrolls path dependencies inside a workspace unless excluded.
  // Iterate to closure because the dependency may itself have local dependencies.
  const enrolled = new Set([...packages.keys()].filter(file => roots.has(packages.get(file).workspace)))
  for (const file of enrolled) {
    const { workspace } = packages.get(file)
    const root = path.dirname(workspace)
    const scope = roots.get(workspace)
    for (const [alias, item] of dependencies(manifests.get(file))) {
      const dep = item.workspace ? scope.dependencies?.[alias] : item
      if (!dep?.path) continue
      const child = manifestFor(item.workspace ? workspace : file, dep.path)
      if (!packages.has(child) || enrolled.has(child) || manifests.get(child).package.workspace) continue
      if (root !== '.' && !child.startsWith(root + '/')) continue
      if (scope.exclude?.some(pattern => path.matchesGlob(path.dirname(child), from(workspace,pattern)))) continue
      packages.get(child).workspace = workspace
      enrolled.add(child)
    }
  }
  for (const [file, {workspace}] of packages) {
    const manifest = manifests.get(workspace)
    const overrides = Object.values(manifest?.patch ?? {}).flatMap(table => Object.entries(table))
    for (const [alias, item] of dependencies(manifests.get(file))) {
      const dep = item.workspace ? manifest.workspace?.dependencies?.[alias] : item
      if (dep?.path) add(reverse,manifestFor(item.workspace ? workspace : file, dep.path),file)
      for (const [key, patch] of overrides) {
        if (patch.path && (patch.package ?? key) === (dep?.package ?? alias)) add(reverse,manifestFor(workspace,patch.path),file)
      }
    }
  }
  for (const [file, text] of Object.entries(files)) {
    if (!file.endsWith('.rs')) continue
    const source = owner(file, packages)
    if (!source) continue
    const literals = /(?:include(?:_str|_bytes)?!\s*\(\s*|#\s*\[\s*path\s*=\s*)r?#*"([^"\n]+)"/gu
    const record = target => {
      add(inputs, target, source)
      add(includedBy, target, file)
    }
    for (const m of text.matchAll(literals)) record(from(file, m[1]))
    for (const m of text.matchAll(/env!\("CARGO_MANIFEST_DIR"\)\s*,\s*"([^"]+)"/gu)) record(from(source,m[1]))
    // A module imported from another crate may have both flat and directory
    // children. A path override can also resolve them next to the source file.
    const modules = /^\s*(?:pub(?:\([^)\n]*\))?\s+)?mod\s+([a-zA-Z_]\w*)\s*;/gmu
    for (const m of text.matchAll(modules)) {
      for (const folder of ['', path.basename(file, '.rs')]) {
        add(includedBy, from(file, path.join(folder, m[1] + '.rs')), file)
        add(includedBy, from(file, path.join(folder, m[1], 'mod.rs')), file)
      }
    }
  }

  const queue = new Set(), covered = [], unknown = []
  for (const file of changed) {
    const direct = new Set(inputs.get(file))
    // Keep the on-disk owner and every crate that includes the file indirectly.
    const sources = new Set([file])
    for (const source of sources) {
      for (const reader of includedBy.get(source) ?? []) {
        sources.add(reader)
        for (const target of inputs.get(reader) ?? []) direct.add(target)
      }
    }
    const manifest = manifestAt(path.dirname(file))
    const metadata = /(?:^|\/)Cargo\.(?:lock|toml)$/u.test(file)
    if (metadata) {
      for (const [name, pkg] of packages) if (pkg.workspace === manifest || name === manifest) direct.add(name)
    } else if (file.endsWith('.rs')) {
      const pkg = owner(file, packages)
      if (pkg) direct.add(pkg)
    }
    for (const item of reverse.get(manifest) ?? []) if (metadata) direct.add(item)
    if (rust.test(file) && (!direct.size || metadata && !manifests.has(manifest))) unknown.push(file)
    if (!direct.size) continue
    covered.push(file)
    for (const item of direct) queue.add(item)
  }
  const groups = new Map()
  for (const file of queue) {
    const pkg = packages.get(file)
    if (!pkg || !manifests.has(pkg.workspace)) { unknown.push(file); continue }
    add(groups, pkg.workspace, pkg.name)
    for (const next of reverse.get(file) ?? []) queue.add(next)
  }
  return {
    groups: [...groups.keys()].sort().map(manifest => ({ manifest, packages: [...groups.get(manifest)].sort() })),
    covered, unknown,
    loadable: [...queue].some(file => {
      const data = manifests.get(file)
      return data?.lib?.['crate-type']?.includes('cdylib') || data?.lib?.crate_type?.includes('cdylib')
        || Boolean(data?.dependencies?.napi)
    }),
  }
}

export function cargoArgs({ manifest, packages }) {
  return ['test','--offline','--locked','--manifest-path',manifest,...packages.flatMap(name => ['-p',name])]
}

export function selectRust(root, paths, changed) {
  if (!paths.some(f => cargo.test(f))) return planRust({}, changed)
  const files = Object.create(null)
  for (const file of paths) {
    if (!cargo.test(file)) continue
    try { files[file] = readFileSync(path.join(root.replaceAll('\\','/'),file), 'utf8') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  const grep = spawnSync('git',['grep','--untracked','-I','-l','-z','-E','include(_str|_bytes)?!|#[[:space:]]*\\[[[:space:]]*path|CARGO_MANIFEST_DIR|mod[[:space:]]+[[:alnum:]_]+[[:space:]]*;','--','*.rs'],
    { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true })
  if (grep.error || ![0,1].includes(grep.status)) throw grep.error ?? new Error(grep.stderr)
  // Git finds candidate files. Read them whole so multiline includes and
  // path attributes behave exactly like the in-memory history replay.
  for (const file of grep.stdout.split('\0')) {
    if (file) files[file] = readFileSync(path.join(root.replaceAll('\\','/'),file), 'utf8')
  }
  return planRust(files, changed)
}
