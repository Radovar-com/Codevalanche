import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import test from "node:test"
import { rustFindings } from "../../scripts/architecture/policy.mjs"
import { RUST_SATELLITES } from "../helpers/rustSatelliteRegistry.mts"
import {
  discoverRustFleet,
  planRustFleetExecution,
  resolveCargoExecutable,
  satelliteSpawnEnvironment,
} from "../helpers/rustSatelliteHarness.mts"

const atomic = "codevalanche-fs-journal-atomic"
const glob = "codevalanche-text-core-glob"
const product = "codevalanche-agent-runtime"
const old = new Map([[atomic, "codevalanche-fs-atomic"], [glob, "codevalanche-text-glob"]])
const edges = [
  ["codevalanche-fs-journal", atomic],
  ["codevalanche-fs-journal", glob],
  ["codevalanche-contained-fs", atomic],
  ["codevalanche-index-core", atomic],
  ["codevalanche-text-core", glob],
]

function metadata() {
  const cargo = JSON.parse(execFileSync(resolveCargoExecutable(), [
    "metadata", "--locked", "--offline", "--no-deps", "--format-version", "1",
    "--manifest-path", "desktop/native/rust/Cargo.toml",
  ], { encoding: "utf8", env: satelliteSpawnEnvironment(), timeout: 15000, maxBuffer: 32 << 20 }))
  const ids = new Set(cargo.workspace_members)
  const members = cargo.packages.filter(p => ids.has(p.id))
  assert.equal(ids.size, 90)
  assert.equal(members.length, ids.size)
  assert.equal(new Set(members.map(p => p.name)).size, members.length)
  return members
}

function graphOf(packages) {
  return packages.map(p => ({
    name: p.name,
    file: p.manifest_path,
    dependencies: p.dependencies.filter(d => d.path && d.kind !== "dev").map(d => d.name),
  }))
}

test("kernel packages are separate libraries and have exactly one owner in the same 90 Cargo members", () => {
  const members = metadata()
  const fleet = discoverRustFleet({
    readCargoMetadata: ({ args, timeoutMs }) => JSON.parse(execFileSync(resolveCargoExecutable(), [...args, "--locked"], {
      encoding: "utf8", env: satelliteSpawnEnvironment(), timeout: timeoutMs, maxBuffer: 32 << 20,
    })),
  })
  const plan = planRustFleetExecution(fleet)
  const actual = members.map(p => p.name).sort()
  assert.deepEqual(plan.packages.map(p => p.name).sort(), actual)
  assert.deepEqual(RUST_SATELLITES.flatMap(s => s.crates).sort(), actual)
  for (const [name, before] of old) {
    assert.ok(!actual.includes(before))
    const found = plan.packages.filter(p => p.name === name)
    assert.equal(found.length, 1, name)
    assert.equal(found[0].satelliteId, "kernel")
    assert.equal(found[0].workspaceDir, "desktop/native/rust")
    assert.equal(found[0].manifestPath, "desktop/native/rust/" + name + "/Cargo.toml")
    assert.equal(found[0].producesBinary, false)
    const pkg = members.find(p => p.name === name)
    const libs = pkg.targets.filter(t => t.kind.includes("lib"))
    assert.deepEqual(libs.map(t => t.name), [before.replaceAll("-", "_")])
    assert.ok(libs[0].src_path.replaceAll("\\", "/").endsWith("/" + name + "/src/lib.rs"))
    assert.ok(pkg.targets.some(t => t.kind.includes("test") && t.name === (name === atomic ? "atomic_contract" : "glob_contract")))
    const missing = RUST_SATELLITES.map(s => ({ ...s, crates: s.crates.filter(n => n !== name) }))
    const duplicate = RUST_SATELLITES.map(s => s.id === "kernel" ? { ...s, crates: [...s.crates, name] } : s)
    assert.throws(() => planRustFleetExecution(fleet, missing), err =>
      err.message.includes(name) && err.message.includes("is unregistered"))
    assert.throws(() => planRustFleetExecution(fleet, duplicate), err =>
      err.message.includes(name) && err.message.includes("is claimed by two satellites"))
  }
})

test("kernel utilities keep all five real edges and the original policy rejects reverse dependencies", () => {
  const members = metadata()
  const graph = graphOf(members)
  const names = new Set(graph.map(c => c.name))
  const policy = JSON.parse(readFileSync(new URL("../../scripts/architecture/rust-policy.json", import.meta.url), "utf8"))
  const rank = name => policy.layers.find(l => new RegExp(l.pattern, "u").test(name)).rank
  const ids = crates => rustFindings(crates).map(f => f.id)
  const actual = ids(graph)
  assert.deepEqual(actual, [])
  assert.ok(names.has(product))
  assert.equal(rank(product), 3)
  for (const [from, to] of edges) {
    assert.ok(names.has(from) && names.has(to))
    assert.equal(rank(from), 1)
    assert.equal(rank(to), 1)
    const deps = members.find(p => p.name === from).dependencies.filter(d => d.name === to && d.path)
    assert.equal(deps.length, 1)
    assert.equal(deps[0].kind, null)
    assert.equal(deps[0].optional, false)
    assert.equal(deps[0].rename, null)
    assert.ok(deps[0].path.replaceAll("\\", "/").endsWith("/" + to))
    const reverse = graph.map(c => c.name === to ? { ...c, dependencies: [...c.dependencies, from] } : c)
    assert.ok(ids(reverse).includes("rust-cycle|" + to + "|" + from))
  }
  for (const name of old.keys()) {
    const utility = graph.find(c => c.name === name)
    const dependencies = name === glob ? [] : [
      "codevalanche-fs-journal-platform", "codevalanche-process-birth", "codevalanche-sha256",
    ]
    assert.deepEqual(utility.dependencies.toSorted(), dependencies)
    const up = graph.map(c => c.name === name ? { ...c, dependencies: [...c.dependencies, product] } : c)
    assert.ok(ids(up).includes("rust-layer|" + name + "|" + product))
  }
  const restore = n => old.get(n) ?? n
  const historical = graph.map(c => ({ ...c, name: restore(c.name), dependencies: c.dependencies.map(restore) }))
  assert.deepEqual(ids(historical).sort(), edges.map(([from, to]) => "rust-layer|" + from + "|" + restore(to)).sort())
})
