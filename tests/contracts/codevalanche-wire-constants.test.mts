import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"

import {
  BRIDGE_MODULE,
  MANIFEST,
  TS_MODULE,
  buildWireConstantArtifacts,
  checkWireConstantArtifacts,
  writeWireConstantArtifacts,
} from "../../scripts/contracts/generate-wire-constants.mjs"
import { WIRE_CONSTANTS } from "../../scripts/contracts/wire-constants-profile.mjs"
import { WireConstantRefusal, readRustConstant, readTypeScriptConstant } from "../../scripts/contracts/wire-constant-readers.mjs"
import {
  CAPABILITIES_PROFILE,
  buildHostApiContractArtifacts,
  canonicalJson,
  checkHostApiContracts,
  verifyCapabilityExport,
} from "../../scripts/contracts/generate-host-api-contracts.mjs"
import {
  CODEVALANCHE_KERNEL_CAPABILITIES,
  CODEVALANCHE_KERNEL_MUTATING_CAPABILITIES,
  codevalancheKernelRequiredCapability,
  type CodevalancheKernelRequest,
} from "../../lib/desktop/codevalancheNativeKernelClient.ts"

/**
 * GENERATED WIRE CONSTANTS AND THE KERNEL CAPABILITY MAP.
 *
 * Both replace hand mirrors of Rust (or TypeScript) owners. The generators are
 * the drift guards: each re-reads its owner and compares bytes. These cases
 * prove the guards bite (an owner mutation, a hand edit, a missing include, a
 * CRLF checkout), that `--check` writes nothing, that generation is
 * deterministic, and that the readers refuse what they cannot evaluate rather
 * than guessing a value.
 */

const ROOT = path.resolve(import.meta.dirname, "../..")

function fixtureRoot(t: TestContext, files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-wire-constants-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), text)
  }
  return root
}

const DOCUMENT_TARGET = { file: "reader/src/main_wire_constants.generated.rs", includedBy: "reader/src/main.rs", name: "DOCUMENT_FORMAT", type: "&str" }
const DOCUMENT_ENTRY = { family: "fixture.document", owner: "lib/owner.ts:DOCUMENT_FORMAT", rust: [DOCUMENT_TARGET] }
const FIXTURE_PROFILE = Object.freeze([
  { family: "fixture.protocol", owner: "crate/src/lib.rs:PROTOCOL_VERSION", ts: "FIXTURE_PROTOCOL_VERSION", bridge: "FIXTURE_PROTOCOL_VERSION" },
  { family: "fixture.protocol", owner: "crate/src/lib.rs:MAX_FRAME_BYTES", ts: "FIXTURE_MAX_FRAME_BYTES" },
  DOCUMENT_ENTRY,
])

const FIXTURE_SOURCES = {
  "crate/src/lib.rs": "/// The version.\npub const PROTOCOL_VERSION: u32 = 3;\n// const PROTOCOL_VERSION: u32 = 9; (a comment is not a declaration)\npub const MAX_FRAME_BYTES: usize = 1024 * 1024;\n",
  "lib/owner.ts": "export const DOCUMENT_FORMAT = \"fixture-document/v1\" as const\n",
  "reader/src/main.rs": "include!(\"main_wire_constants.generated.rs\");\nfn main() {}\n",
}

test("the checkout's wire constants are exactly what their owners generate", () => {
  const result = checkWireConstantArtifacts()
  assert.deepEqual(result.problems, [])
  assert.ok(result.ok)
  const manifest = JSON.parse(readFileSync(path.join(ROOT, MANIFEST), "utf8"))
  assert.equal(manifest.constants.length, WIRE_CONSTANTS.length)
})

test("every projected constant belongs to a registry family that names the generator as a drift guard", () => {
  const registry = JSON.parse(readFileSync(path.join(ROOT, "docs/contracts/contract-registry.json"), "utf8")) as {
    families: { id: string; driftGuards: string[] }[]
  }
  const families = new Map(registry.families.map((family) => [family.id, family]))
  const problems = [...new Set(WIRE_CONSTANTS.map((entry) => entry.family))].flatMap((id) => {
    const family = families.get(id)
    if (family === undefined) return [`${id}: no such family in the contract registry`]
    return family.driftGuards.includes("scripts/contracts/generate-wire-constants.mjs") ? [] : [`${id}: the generator is not among its drift guards`]
  })
  assert.deepEqual(problems, [])
})

test("generation is deterministic and --check never writes", (t) => {
  const root = fixtureRoot(t, FIXTURE_SOURCES)
  const first = buildWireConstantArtifacts(root, FIXTURE_PROFILE)
  assert.deepEqual([...first.files], [...buildWireConstantArtifacts(root, FIXTURE_PROFILE).files])
  writeWireConstantArtifacts(root, FIXTURE_PROFILE)
  const snapshot = () => [TS_MODULE, BRIDGE_MODULE, MANIFEST, "reader/src/main_wire_constants.generated.rs"]
    .map((file) => [file, statSync(path.join(root, file)).mtimeMs, readFileSync(path.join(root, file), "utf8")])
  const before = snapshot()
  assert.ok(checkWireConstantArtifacts(root, FIXTURE_PROFILE).ok)
  writeFileSync(path.join(root, TS_MODULE), `${readFileSync(path.join(root, TS_MODULE), "utf8")}// hand edit\n`)
  const edited = snapshot()
  assert.equal(checkWireConstantArtifacts(root, FIXTURE_PROFILE).ok, false)
  assert.deepEqual(snapshot(), edited, "--check wrote to the checkout")
  assert.notDeepEqual(edited, before)
  const ts = first.files.get(TS_MODULE)!
  assert.match(ts, /export const FIXTURE_PROTOCOL_VERSION = 3\n/u)
  assert.match(ts, /export const FIXTURE_MAX_FRAME_BYTES = 1048576\n/u)
  assert.match(first.files.get(BRIDGE_MODULE)!, /export const FIXTURE_PROTOCOL_VERSION = 3\n/u)
  assert.match(first.files.get("reader/src/main_wire_constants.generated.rs")!, /\nconst DOCUMENT_FORMAT: &str = "fixture-document\/v1";\n/u)
})

test("an owner mutation, a missing include and a CRLF checkout are each drift", (t) => {
  const root = fixtureRoot(t, FIXTURE_SOURCES)
  writeWireConstantArtifacts(root, FIXTURE_PROFILE)
  assert.ok(checkWireConstantArtifacts(root, FIXTURE_PROFILE).ok)

  writeFileSync(path.join(root, "crate/src/lib.rs"), FIXTURE_SOURCES["crate/src/lib.rs"].replace("= 3;", "= 4;"))
  assert.match(checkWireConstantArtifacts(root, FIXTURE_PROFILE).problems.join("\n"), /differs from its owners/u)
  writeFileSync(path.join(root, "crate/src/lib.rs"), FIXTURE_SOURCES["crate/src/lib.rs"])

  writeFileSync(path.join(root, "lib/owner.ts"), "export const DOCUMENT_FORMAT = \"fixture-document/v2\" as const\n")
  assert.match(checkWireConstantArtifacts(root, FIXTURE_PROFILE).problems.join("\n"), /main_wire_constants\.generated\.rs: differs/u)
  writeFileSync(path.join(root, "lib/owner.ts"), FIXTURE_SOURCES["lib/owner.ts"])

  writeFileSync(path.join(root, "reader/src/main.rs"), "fn main() {}\n")
  assert.match(checkWireConstantArtifacts(root, FIXTURE_PROFILE).problems.join("\n"), /must contain `include!\("main_wire_constants\.generated\.rs"\);` exactly once/u)
  writeFileSync(path.join(root, "reader/src/main.rs"), FIXTURE_SOURCES["reader/src/main.rs"])

  const generated = path.join(root, TS_MODULE)
  writeFileSync(generated, readFileSync(generated, "utf8").replaceAll("\n", "\r\n"))
  assert.match(checkWireConstantArtifacts(root, FIXTURE_PROFILE).problems.join("\n"), /CRLF line endings/u)
  writeWireConstantArtifacts(root, FIXTURE_PROFILE)

  writeFileSync(path.join(root, path.dirname(TS_MODULE), "stray.ts"), "export {}\n")
  assert.match(checkWireConstantArtifacts(root, FIXTURE_PROFILE).problems.join("\n"), /stray\.ts: not a generated artifact/u)
  assert.equal(readdirSync(path.join(root, path.dirname(TS_MODULE))).includes("stray.ts"), true, "--check removed a file")
})

test("a commented-out include and a generated file no owner produces any more are each drift", (t) => {
  const root = fixtureRoot(t, FIXTURE_SOURCES)
  writeWireConstantArtifacts(root, FIXTURE_PROFILE)
  assert.ok(checkWireConstantArtifacts(root, FIXTURE_PROFILE).ok)

  for (const commented of ["// include!(\"main_wire_constants.generated.rs\");\nfn main() {}\n", "/* include!(\"main_wire_constants.generated.rs\"); */\nfn main() {}\n",
    "/* outer /* inner */ include!(\"main_wire_constants.generated.rs\"); */\nfn main() {}\n"]) {
    writeFileSync(path.join(root, "reader/src/main.rs"), commented)
    assert.match(checkWireConstantArtifacts(root, FIXTURE_PROFILE).problems.join("\n"), /exactly once \(found 0\)/u, commented)
  }
  writeFileSync(path.join(root, "reader/src/main.rs"), FIXTURE_SOURCES["reader/src/main.rs"])

  const leftover = "desktop/native/rust/retired/src/retired_wire_constants.generated.rs"
  mkdirSync(path.join(root, path.dirname(leftover)), { recursive: true })
  writeFileSync(path.join(root, leftover), "const RETIRED: u32 = 1;\n")
  assert.match(checkWireConstantArtifacts(root, FIXTURE_PROFILE).problems.join("\n"), /retired_wire_constants\.generated\.rs: not produced by any owner any more/u)
  assert.equal(statSync(path.join(root, leftover)).isFile(), true, "--check removed a file")
  writeWireConstantArtifacts(root, FIXTURE_PROFILE)
  assert.equal(readdirSync(path.join(root, path.dirname(leftover))).length, 0, "generation leaves the retired artifact behind")
  assert.ok(checkWireConstantArtifacts(root, FIXTURE_PROFILE).ok)
})

test("an owner the reader cannot evaluate is refused, never defaulted", (t) => {
  const refuses = (source: string, name: string, pattern: RegExp) =>
    assert.throws(() => readRustConstant(source, name), (error: unknown) => error instanceof WireConstantRefusal && pattern.test(error.message))
  refuses("pub const V: u32 = OTHER + 1;", "V", /not an integer literal expression/u)
  refuses("pub const V: f64 = 1.5;", "V", /outside the wire-constant subset/u)
  refuses("pub const V: u32 = 1u32;", "V", /not an integer literal expression/u)
  refuses("#[cfg(a)]\npub const V: u32 = 1;\n#[cfg(not(a))]\npub const V: u32 = 2;", "V", /declared 2 times/u)
  refuses("pub const S: &str = r\"raw\";", "S", /not one plain string literal/u)
  refuses("pub const S: &str = \"tab\\u{9}\";", "S", /unsupported escape/u)
  refuses("// pub const V: u32 = 1;\n/* pub const V: u32 = 2; */", "V", /no `const V` is declared/u)
  refuses("pub const V: u64 = 9007199254740992;", "V", /not exactly representable/u)
  assert.deepEqual(readRustConstant("pub(crate) const S: &'static str = \"a\\\"b\";", "S"), { kind: "string", type: "&str", value: "a\"b" })
  assert.deepEqual(readRustConstant("const V: usize = 384 * 1024 + 1_0;", "V"), { kind: "integer", type: "usize", value: 393226 })

  const tsRefuses = (source: string, pattern: RegExp) =>
    assert.throws(() => readTypeScriptConstant(source, "V"), (error: unknown) => error instanceof WireConstantRefusal && pattern.test(error.message))
  tsRefuses("export const V = OTHER", /not an integer literal expression/u)
  tsRefuses("export const V: string = \"x\"", /carries a type annotation/u)
  tsRefuses("export const V = 0x400", /not a decimal integer literal/u)
  tsRefuses("export const V = \"x\" as string", /type assertion other than `as const`/u)
  tsRefuses("function f() { const V = 1 }", /no top-level `const V`/u)
  tsRefuses("let V = 1", /no top-level `const V`/u)
  assert.deepEqual(readTypeScriptConstant("export const V = (2_048) as const", "V"), { kind: "integer", value: 2048 })

  const root = fixtureRoot(t, { ...FIXTURE_SOURCES, "crate/src/lib.rs": "pub const PROTOCOL_VERSION: u32 = BASE;\npub const MAX_FRAME_BYTES: usize = 1;\n" })
  const result = checkWireConstantArtifacts(root, FIXTURE_PROFILE)
  assert.equal(result.ok, false)
  assert.match(result.problems.join("\n"), /^refused: crate\/src\/lib\.rs:PROTOCOL_VERSION/u)
  assert.throws(() => buildWireConstantArtifacts(root, [{ ...DOCUMENT_ENTRY, rust: [{ ...DOCUMENT_TARGET, type: "u8" }] }]),
    /a string owner cannot be projected as u8/u)
  assert.throws(() => buildWireConstantArtifacts(fixtureRoot(t, { ...FIXTURE_SOURCES, "crate/src/lib.rs": "pub const PROTOCOL_VERSION: u32 = 300;\npub const MAX_FRAME_BYTES: usize = 1;\n" }),
    [{ family: "f", owner: "crate/src/lib.rs:PROTOCOL_VERSION", rust: [{ file: "reader/src/main_wire_constants.generated.rs", includedBy: "reader/src/main.rs", name: "V", type: "u8" }] }]),
  /300 does not fit u8/u)
})

test("a route constant is refused unless the route catalog names it", (t) => {
  const target = { file: "reader/src/main_wire_constants.generated.rs", includedBy: "reader/src/main.rs", name: "ROUTE", type: "&str" }
  const entry = { family: "fixture.route", owner: "lib/route.ts:ROUTE", route: true, rust: [target] }
  const census = (routes: string[]) => JSON.stringify({ revision: 1, routes: routes.map((route) => ({ path: route, params: 0, rust: "crate/src/lib.rs" })) })
  const routed = { ...FIXTURE_SOURCES, "lib/route.ts": "export const ROUTE = \"/api/fixture/download\"\n", "contracts/workspace_routes.json": census(["/api/other"]) }
  assert.throws(() => buildWireConstantArtifacts(fixtureRoot(t, routed), [entry]),
    /\/api\/fixture\/download is not a route of contracts\/workspace_routes\.json/u)
  const handled = fixtureRoot(t, { ...routed, "contracts/workspace_routes.json": census(["/api/fixture/download"]) })
  assert.match(buildWireConstantArtifacts(handled, [entry]).files.get(target.file)!, /\nconst ROUTE: &str = "\/api\/fixture\/download";\n/u)
  assert.throws(() => buildWireConstantArtifacts(fixtureRoot(t, { ...routed, "lib/route.ts": "export const ROUTE = \"api/fixture\"\n" }), [entry]),
    /a route constant is an \/api\/ path/u)
  assert.throws(() => buildWireConstantArtifacts(handled, [{ ...entry, route: "yes" }]), /route is true or absent/u)
  // Typed through the route catalog: a parameterless codevalancheRoutePath("...") is its literal path; anything else is refused.
  const typed = fixtureRoot(t, { ...routed, "contracts/workspace_routes.json": census(["/api/fixture/download"]), "lib/route.ts": "export const ROUTE = codevalancheRoutePath(\"/api/fixture/download\")\n" })
  assert.match(buildWireConstantArtifacts(typed, [entry]).files.get(target.file)!, /\nconst ROUTE: &str = "\/api\/fixture\/download";\n/u)
  for (const call of ['codevalancheRoutePath("/api/fixture/:param", id)', 'codevalancheRoutePath(PATH)', 'otherRoutePath("/api/fixture/download")']) {
    assert.throws(() => buildWireConstantArtifacts(fixtureRoot(t, { ...routed, "lib/route.ts": `export const ROUTE = ${call}\n` }), [entry]), /is not an integer literal expression/u, call)
  }
})

// ---------------------------------------------------------------------------
// Closed string vocabularies (refusal codes, roles): lists, in the owner's order
// ---------------------------------------------------------------------------

const LIST_GENERATED_RS = "reader/src/main_wire_constants.generated.rs"
const listTarget = (name: string, type: string) => ({ file: LIST_GENERATED_RS, includedBy: "reader/src/main.rs", name, type })
const LIST_SOURCES = {
  "crate/src/lib.rs": [
    "// Every code, in a stable order.",
    "pub const CODES: &[&str] = &[",
    "    \"a.first\", // the first",
    "    /* the second */ \"b.second\",",
    "    \"c.third\",",
    "];",
    "const ROLES: [&str; 2] = [\"system\", \"user\"];",
  ].join("\n"),
  "lib/vocabulary.ts": "export const KINDS = [\"agent_run\", 'terminal_command'] as const\n",
  "reader/src/main.rs": FIXTURE_SOURCES["reader/src/main.rs"],
}
const LIST_PROFILE = Object.freeze([
  { family: "fixture.vocabulary", owner: "crate/src/lib.rs:CODES", ts: "FIXTURE_CODES", rust: [listTarget("CODES", "&[&str]")] },
  { family: "fixture.vocabulary", owner: "crate/src/lib.rs:ROLES", ts: "FIXTURE_ROLES", rust: [listTarget("ROLES", "[&str; 2]")] },
  { family: "fixture.vocabulary", owner: "lib/vocabulary.ts:KINDS", rust: [listTarget("KINDS", "&[&str]")] },
])

test("a vocabulary is projected in the owner's order to TypeScript and Rust, and any change of the list is drift", (t) => {
  const root = fixtureRoot(t, LIST_SOURCES)
  const { files } = buildWireConstantArtifacts(root, LIST_PROFILE)
  const ts = files.get(TS_MODULE)!
  assert.match(ts, /\/\*\* Owner: `crate\/src\/lib\.rs:CODES` \(&\[&str\]\)\. Family: fixture\.vocabulary\. \*\/\nexport const FIXTURE_CODES = \["a\.first", "b\.second", "c\.third"\] as const\n/u)
  assert.match(ts, /export const FIXTURE_ROLES = \["system", "user"\] as const\n/u)
  assert.doesNotMatch(ts, /KINDS/u, "a TypeScript owner is imported, not projected back to TypeScript")
  const rust = files.get(LIST_GENERATED_RS)!
  assert.match(rust, /\nconst CODES: &\[&str\] = &\["a\.first", "b\.second", "c\.third"\];\n/u)
  assert.match(rust, /\nconst ROLES: \[&str; 2\] = \["system", "user"\];\n/u)
  assert.match(rust, /\nconst KINDS: &\[&str\] = &\["agent_run", "terminal_command"\];\n/u)
  assert.equal(JSON.parse(files.get(MANIFEST)!).constants[0].ownerType, "&[&str]")
  assert.equal(JSON.parse(files.get(MANIFEST)!).constants[2].ownerType, "string[]")
  assert.deepEqual([...files], [...buildWireConstantArtifacts(root, LIST_PROFILE).files], "generation is deterministic")

  writeWireConstantArtifacts(root, LIST_PROFILE)
  assert.ok(checkWireConstantArtifacts(root, LIST_PROFILE).ok)
  const rustOwner = LIST_SOURCES["crate/src/lib.rs"]
  const drifts = (file: string, text: string, pattern: RegExp, label: string) => {
    writeFileSync(path.join(root, file), text)
    assert.match(checkWireConstantArtifacts(root, LIST_PROFILE).problems.join("\n"), pattern, label)
    writeFileSync(path.join(root, file), LIST_SOURCES[file as keyof typeof LIST_SOURCES])
    assert.ok(checkWireConstantArtifacts(root, LIST_PROFILE).ok, `${label}: restoring the owner restores conformance`)
  }
  drifts("crate/src/lib.rs", rustOwner.replace("\"b.second\",\n    \"c.third\",", "\"c.third\",\n    \"b.second\","), /wire-constants\.ts: differs from its owners/u, "a reorder alone is drift")
  drifts("crate/src/lib.rs", rustOwner.replace("    \"c.third\",\n", "    \"c.third\",\n    \"d.fourth\",\n"), /main_wire_constants\.generated\.rs: differs/u, "an added member is drift")
  drifts("crate/src/lib.rs", rustOwner.replace("    \"a.first\", // the first\n", ""), /wire-constants\.ts: differs/u, "a removed member is drift")
  drifts("lib/vocabulary.ts", "export const KINDS = [\"terminal_command\", \"agent_run\"] as const\n", /main_wire_constants\.generated\.rs: differs/u, "a TypeScript owner reorder is drift")
  drifts("crate/src/lib.rs", rustOwner.replace("\"c.third\",", "OTHER_CODE,"), /^refused: crate\/src\/lib\.rs:CODES: .* is not a plain string literal element/u, "an owner list the reader cannot evaluate fails the check")
  // `--check` read the mutants and wrote nothing.
  assert.equal(readFileSync(path.join(root, LIST_GENERATED_RS), "utf8"), rust)
})

test("a vocabulary the reader cannot evaluate is refused, never defaulted, and its projection must fit", (t) => {
  const rustRefuses = (source: string, pattern: RegExp) =>
    assert.throws(() => readRustConstant(source, "V"), (error: unknown) => error instanceof WireConstantRefusal && pattern.test(error.message), source)
  rustRefuses("const V: &[&str] = &[];", /at least one member/u)
  rustRefuses("const V: &[&str] = &[\"a\", \"b\", \"a\"];", /"a" is listed more than once/u)
  rustRefuses("const V: &[&str] = &[\"a\", OTHER];", /not a plain string literal element/u)
  rustRefuses("const V: &[&str] = &[\"a\", concat!(\"b\", \"c\")];", /not a plain string literal element/u)
  rustRefuses("const V: &[&str] = &[\"a\", ..REST];", /not a plain string literal element/u)
  rustRefuses("const V: &[&str] = &[\"a\",, \"b\"];", /not a plain string literal element/u)
  rustRefuses("const V: &[&str] = &[r\"a\"];", /not a plain string literal element/u)
  rustRefuses("const V: [&str; 3] = [\"a\", \"b\"];", /type says 3 elements and the literal has 2/u)
  rustRefuses("const V: [&str; 1] = &[\"a\"];", /not the form of its type/u)
  rustRefuses("const V: &[&str] = [\"a\"];", /not the form of its type/u)
  rustRefuses("const V: &[&str] = LIST;", /not an array literal/u)
  rustRefuses("const V: &[String] = &[];", /outside the wire-constant subset/u)
  rustRefuses("#[cfg(a)]\nconst V: &[&str] = &[\"a\"];\n#[cfg(not(a))]\nconst V: &[&str] = &[\"b\"];", /declared 2 times/u)
  // The reader takes the owner's order and its comments' absence at face value.
  assert.deepEqual(readRustConstant("pub const V: &'static [&'static str] = &[\"b\", /* x */ \"a\",];", "V"), { kind: "string-list", type: "&[&str]", value: ["b", "a"] })
  assert.deepEqual(readRustConstant("const V: [&str; 2] = [\"b\", \"a\"];", "V"), { kind: "string-list", type: "[&str; 2]", value: ["b", "a"] })
  assert.deepEqual(readRustConstant("const V: &[&str] = &[\"semi;colon\", \"]\"];", "V"), { kind: "string-list", type: "&[&str]", value: ["semi;colon", "]"] })

  const tsRefuses = (source: string, pattern: RegExp) =>
    assert.throws(() => readTypeScriptConstant(source, "V"), (error: unknown) => error instanceof WireConstantRefusal && pattern.test(error.message), source)
  tsRefuses("export const V = [] as const", /at least one member/u)
  tsRefuses("export const V = [\"a\", \"a\"] as const", /"a" is listed more than once/u)
  tsRefuses("export const V = [\"a\", OTHER] as const", /OTHER is not a plain string literal element/u)
  tsRefuses("export const V = [\"a\", ...OTHER] as const", /not a plain string literal element/u)
  tsRefuses("export const V = [\"a\", 1] as const", /1 is not a plain string literal element/u)
  tsRefuses("export const V = [\"a\", `b${c}`] as const", /not a plain string literal element/u)
  tsRefuses("export const V = [[\"a\"]] as const", /not a plain string literal element/u)
  tsRefuses("export const V: readonly string[] = [\"a\"]", /carries a type annotation/u)
  assert.deepEqual(readTypeScriptConstant("export const V = [\"b\", 'a', `c`] as const", "V"), { kind: "string-list", value: ["b", "a", "c"] })

  const root = fixtureRoot(t, LIST_SOURCES)
  const build = (entry: Record<string, unknown>) => buildWireConstantArtifacts(root, [{ family: "f", ...entry }] as never)
  assert.throws(() => build({ owner: "crate/src/lib.rs:CODES", rust: [listTarget("CODES", "&str")] }), /a vocabulary is projected as &\[&str\] or \[&str; N\], not "&str"/u)
  assert.throws(() => build({ owner: "crate/src/lib.rs:CODES", rust: [listTarget("CODES", "[&str; 2]")] }), /\[&str; 2\] does not hold the owner's 3 members/u)
  assert.throws(() => build({ owner: "crate/src/lib.rs:CODES", rust: [listTarget("CODES", "u8")] }), /a vocabulary is projected as/u)
  assert.throws(() => build({ owner: "crate/src/lib.rs:CODES", bridge: "FIXTURE_CODES" }), /projected to TypeScript and Rust, not to the bridge/u)
  assert.throws(() => build({ owner: "crate/src/lib.rs:CODES", ts: "FIXTURE_CODES", route: true }), /a route constant is an \/api\/ path/u)
  const scalarRoot = fixtureRoot(t, FIXTURE_SOURCES)
  assert.throws(() => buildWireConstantArtifacts(scalarRoot, [{ ...DOCUMENT_ENTRY, rust: [{ ...DOCUMENT_TARGET, type: "&[&str]" }] }]), /a string owner cannot be projected as &\[&str\]/u)
  const nonAscii = fixtureRoot(t, { ...LIST_SOURCES, "crate/src/lib.rs": "const CODES: &[&str] = &[\"café\"];\n" })
  assert.throws(() => buildWireConstantArtifacts(nonAscii, [LIST_PROFILE[0]]), /only printable ASCII strings are projected to Rust/u)
  // The same list read twice is still one list: selecting an owner twice is refused as before.
  assert.throws(() => buildWireConstantArtifacts(root, [LIST_PROFILE[0], LIST_PROFILE[0]]), /selected twice/u)
})

// ---------------------------------------------------------------------------
// The kernel capability map (generate-host-api-contracts.mjs --profile capabilities)
// ---------------------------------------------------------------------------

const CAPABILITIES_DIR = path.join(ROOT, "lib/generated/contracts", CAPABILITIES_PROFILE.directory)
const capabilityExport = readFileSync(path.join(CAPABILITIES_DIR, CAPABILITIES_PROFILE.files.schema), "utf8")

test("the capability artifacts reproduce from the Rust export and detect drift without writing", (t) => {
  const first = buildHostApiContractArtifacts(capabilityExport, CAPABILITIES_PROFILE)
  assert.deepEqual([...first], [...buildHostApiContractArtifacts(capabilityExport, CAPABILITIES_PROFILE)])
  assert.deepEqual(checkHostApiContracts({ dir: CAPABILITIES_DIR, exportText: capabilityExport, profile: CAPABILITIES_PROFILE }).problems, [])
  const changed = JSON.parse(capabilityExport)
  changed.requiredCapability.textSearch = "workspace_write"
  assert.equal(checkHostApiContracts({ dir: CAPABILITIES_DIR, exportText: canonicalJson(changed), profile: CAPABILITIES_PROFILE }).ok, false)
  const scratch = mkdtempSync(path.join(os.tmpdir(), "codevalanche-capabilities-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  for (const [file, text] of first) writeFileSync(path.join(scratch, file), text)
  writeFileSync(path.join(scratch, CAPABILITIES_PROFILE.files.types), `${first.get(CAPABILITIES_PROFILE.files.types)}// hand edit\n`)
  const before = readdirSync(scratch).map((file) => [file, statSync(path.join(scratch, file)).mtimeMs])
  assert.equal(checkHostApiContracts({ dir: scratch, exportText: capabilityExport, profile: CAPABILITIES_PROFILE }).ok, false)
  assert.deepEqual(readdirSync(scratch).map((file) => [file, statSync(path.join(scratch, file)).mtimeMs]), before)
})

test("the capability export is refused when it is not a closed, canonical map", () => {
  const document = JSON.parse(capabilityExport)
  const refused = (mutate: (value: Record<string, any>) => void, pattern: RegExp) => {
    const copy = structuredClone(document)
    mutate(copy)
    assert.throws(() => verifyCapabilityExport(canonicalJson(copy)), pattern)
  }
  assert.throws(() => verifyCapabilityExport(JSON.stringify(document)), /not in canonical form/u)
  refused((value) => { value.requiredCapability.textSearch = "root" }, /requires unknown "root"/u)
  refused((value) => { value.mutating = ["root"] }, /mutating capability is not a capability/u)
  refused((value) => { value.capabilities = [...value.capabilities, value.capabilities[0]] }, /not a non-empty set/u)
  refused((value) => { value.extra = true }, /fields/u)
  refused((value) => { value.requiredCapability = {} }, /no request type/u)
})

test("the kernel client answers what the Rust match answers, for every request type it can send", () => {
  const exported = JSON.parse(capabilityExport) as { capabilities: string[]; mutating: string[]; requiredCapability: Record<string, string> }
  assert.deepEqual([...CODEVALANCHE_KERNEL_CAPABILITIES], exported.capabilities)
  assert.deepEqual([...CODEVALANCHE_KERNEL_MUTATING_CAPABILITIES], exported.mutating)
  for (const [type, capability] of Object.entries(exported.requiredCapability)) {
    assert.equal(codevalancheKernelRequiredCapability(type as CodevalancheKernelRequest["type"]), capability, type)
  }
  // Unknown and prototype names answer no capability, which no session grants.
  for (const type of ["noSuchRequest", "toString", "__proto__", "constructor"]) {
    assert.equal(codevalancheKernelRequiredCapability(type as CodevalancheKernelRequest["type"]), undefined, type)
  }
})
