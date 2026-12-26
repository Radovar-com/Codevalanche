// Third-party licence notices shipped beside Codevalanche.exe (task #169):
// the generator's coverage and its refusals on a fixture payload, the real
// lockfiles of this repository, and the wiring that puts the file in the
// installer (payload map, build order, unpacked staging, artifact verifier,
// update move-aside/rollback).

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath } from "node:url"

import {
  CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PATHS,
  CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP,
} from "../../scripts/codevalanche-desktop-tauri-payload.mjs"
import * as tauriPayload from "../../scripts/codevalanche-desktop-tauri-payload.mjs"
import { codevalancheDesktopTauriStaleResourcePaths } from "../../scripts/codevalanche-desktop-tauri-build-steps.mjs"
import { stageCodevalancheDesktopTauriUnpackedPayload } from "../../scripts/codevalanche-desktop-tauri-unpacked-staging.mjs"
import { scanCodevalancheAccountsArtifactText } from "../../scripts/verify-codevalanche-accounts-artifact.mjs"
import { verifyCodevalancheDesktopTauriArtifact } from "../../scripts/verify-codevalanche-desktop-tauri-artifact.mjs"
import {
  CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME,
  CODEVALANCHE_THIRD_PARTY_NOTICES_TITLE,
  classifyCodevalancheThirdPartyNoticesDestination,
  codevalancheCargoShippedPackages,
  codevalancheThirdPartyNoticesCargoHomes,
  collectCodevalancheDesktopThirdPartyNotices,
  loadCodevalancheThirdPartyNoticesPolicy,
  normalizeCodevalancheLicenseText,
} from "../../scripts/release/third-party-notices/codevalanche-desktop-third-party-notices.mjs"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const srcTauriDir = path.join(repoRoot, "desktop", "src-tauri")

type Component = {
  ecosystem: string
  name: string
  version: string
  license: string
  resolution: string
  origins: string[]
  textCount: number
}
type Summary = {
  mode: string
  sha256: string
  componentCount: number
  counts: Record<string, number>
  cargoLockfiles: string[]
  sources: { cargo: Record<string, number> }
  pending: string[]
  warnings: string[]
  components: Component[]
}
type Collected = { text: string, summary: Summary }
type NoticesError = Error & { code?: string, details?: string[] }
type RunCommand = (command: string, args: string[]) => Promise<string>

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")
const id = (component: Component) => `${component.ecosystem} ${component.name}@${component.version}`

function write(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content, "utf8")
}

function writeJson(file: string, value: unknown) {
  write(file, `${JSON.stringify(value, null, 2)}\n`)
}

// ---------------------------------------------------------------------------
// Fixture: a tiny repository, a staged payload and fake cargo/rustc/git.
// ---------------------------------------------------------------------------

const MIT_TEMPLATE = "MIT License\n\nCopyright (c) <year> <copyright holders>\n\nPermission is hereby granted (fixture).\n"
const SHARED_TEXT = "Shared Licence\n\nfixture text shared by alpha and devonly\n"

function buildFixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-notices-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, "repo")
  const registry = path.join(root, "registry")
  const sysroot = path.join(root, "sysroot")
  const stage = path.join(root, "stage")
  const policyDir = path.join(root, "policy")

  // npm: production closure, a dev-only package the tracer copies anyway, an
  // absent optional platform package, a package without a licence file.
  writeJson(path.join(repo, "package-lock.json"), {
    name: "fixture",
    lockfileVersion: 3,
    packages: {
      "": { name: "fixture" },
      "node_modules/alpha": { version: "1.0.0", license: "MIT" },
      "node_modules/beta": { version: "2.0.0", license: "MIT" },
      "node_modules/devonly": { version: "0.1.0", dev: true, license: "ISC" },
      "node_modules/next": { version: "16.0.0", license: "MIT" },
      "node_modules/optional-missing": { version: "1.0.0", optional: true },
    },
  })
  writeJson(path.join(repo, "node_modules", "alpha", "package.json"), { name: "alpha", version: "1.0.0", license: "MIT", author: "Alpha Author <alpha@example.invalid>" })
  write(path.join(repo, "node_modules", "alpha", "LICENSE"), SHARED_TEXT)
  writeJson(path.join(repo, "node_modules", "beta", "package.json"), { name: "beta", version: "2.0.0", license: "MIT", author: "Beta Author" })
  writeJson(path.join(repo, "node_modules", "devonly", "package.json"), { name: "devonly", version: "0.1.0", license: "ISC" })
  write(path.join(repo, "node_modules", "devonly", "LICENSE"), SHARED_TEXT.replaceAll("\n", "\r\n"))
  writeJson(path.join(repo, "node_modules", "next", "package.json"), { name: "next", version: "16.0.0", license: "MIT" })
  write(path.join(repo, "node_modules", "next", "license.md"), "The MIT License\n\nCopyright (c) Next fixture\n")
  write(path.join(repo, "node_modules", "next", "dist", "compiled", "semver", "LICENSE"), "ISC semver fixture licence\n")
  write(path.join(repo, "desktop", "src-tauri", "Cargo.toml"), "[package]\nname = \"app\"\n")
  write(path.join(repo, "lib", "adapted.ts"), "// Adapted from Example (MIT).\n")
  write(path.join(repo, "public", "licenses", "example.txt"), "Example adapted-source licence\n")
  write(path.join(repo, "public", "licenses", "example-model.txt"), "Example model licence\n")

  // The staged standalone: the tracer dropped every licence file.
  const standalone = path.join(stage, "next-standalone")
  writeJson(path.join(standalone, "node_modules", "alpha", "package.json"), { name: "alpha", version: "1.0.0", license: "MIT" })
  writeJson(path.join(standalone, "node_modules", "devonly", "package.json"), { name: "devonly", version: "0.1.0", license: "ISC" })
  writeJson(path.join(standalone, "node_modules", "next", "package.json"), { name: "next", version: "16.0.0", license: "MIT" })
  writeJson(path.join(standalone, "node_modules", "next", "dist", "compiled", "semver", "package.json"), { name: "semver", license: "ISC" })
  writeJson(path.join(standalone, ".next", "node_modules", "gamma-0123abcd", "package.json"), { name: "gamma", version: "3.0.0", license: "MIT" })
  write(path.join(standalone, "server.js"), "// fixture\n")

  // Bundled runtimes.
  const codex = path.join(stage, "codex-cli")
  writeJson(path.join(codex, "codevalanche-codex-cli-package.json"), {
    engineVersion: "0.100.0",
    packageName: "@openai/codex",
    platformPackageName: "@openai/codex",
    platformPackageVersion: "0.100.0-win32-x64",
    targetTriple: "x86_64-pc-windows-msvc",
  })
  write(path.join(codex, "codex-path", "rg.exe"), "rg")
  const voice = path.join(codex, "codex-resources", "voice")
  write(path.join(voice, "NOTICE.md"), "# Native voice libraries (fixture)\n")
  write(path.join(voice, "licenses", "libffi.txt"), "libffi fixture licence\n")
  write(path.join(voice, "bin", "vcruntime140.dll"), "dll")
  writeJson(path.join(voice, "windows-crt.json"), { version: "14.0.0", license: "https://example.invalid/vc-runtime-terms" })
  writeJson(path.join(voice, "sources.json"), {
    sources: [
      { name: "meson", version: "1.0.0", role: "build-tool" },
      { name: "libffi", version: "3.8.0", role: "native-library", url: "https://example.invalid/libffi.tar.gz" },
    ],
  })
  const whisper = path.join(stage, "whisper")
  write(path.join(whisper, "LICENSE-whisper.cpp.txt"), "MIT License\n\nCopyright (c) ggml fixture\n")
  writeJson(path.join(whisper, "creator-whisper-server-package.json"), { source: { release: "v1.9.2" } })
  const chatTemplates = path.join(stage, "chat-templates")
  write(path.join(chatTemplates, "LICENSE-llama.cpp.txt"), "MIT License\n\nCopyright (c) ggml fixture\n")
  const cliUpdate = path.join(stage, "cli-update")
  // The update host ships alone: a first-party Rust binary and its manifest, no npm runtime.
  write(path.join(cliUpdate, "codevalanche-cli-update-host.exe"), "exe")
  writeJson(path.join(cliUpdate, "cli-update-manifest.json"), {})
  const rustHost = path.join(stage, "engine-host")
  write(path.join(rustHost, "codevalanche-engine-host.exe"), "exe")
  writeJson(path.join(rustHost, "codevalanche-engine-host-package.json"), {})

  // Cargo: one shipped crate with a licence, one without, a proc-macro, a
  // build-only and a dev-only dependency.
  const crate = (name: string, version: string, license: string | null, kind = "lib") => {
    const dir = path.join(registry, `${name}-${version}`)
    write(path.join(dir, "Cargo.toml"), `[package]\nname = "${name}"\n`)
    if (license) write(path.join(dir, "LICENSE-MIT"), license)
    return {
      id: `registry+https://github.com/rust-lang/crates.io-index#${name}@${version}`,
      name,
      version,
      license: "MIT",
      license_file: null,
      source: "registry+https://github.com/rust-lang/crates.io-index",
      manifest_path: path.join(dir, "Cargo.toml"),
      authors: [`${name} author <${name}@example.invalid>`],
      repository: `https://example.invalid/${name}`,
      targets: [{ kind: [kind] }],
    }
  }
  const app = {
    id: "path+file:///repo/desktop/src-tauri#app@0.1.0",
    name: "app",
    version: "0.1.0",
    license: null,
    source: null,
    manifest_path: path.join(repo, "desktop", "src-tauri", "Cargo.toml"),
    authors: [],
    targets: [{ kind: ["bin"] }],
  }
  const packages = [
    app,
    crate("serde", "1.0.0", "serde MIT fixture\n"),
    crate("nolicense", "0.2.0", null),
    crate("serde_derive", "1.0.0", "derive\n", "proc-macro"),
    crate("cc", "1.0.0", "cc\n"),
    crate("devdep", "1.0.0", "devdep\n"),
  ]
  const dep = (pkg: { id: string }, kind: string | null) => ({ pkg: pkg.id, dep_kinds: [{ kind }] })
  const metadata = {
    packages,
    workspace_members: [app.id],
    resolve: {
      nodes: [
        { id: app.id, deps: [dep(packages[1], null), dep(packages[2], null), dep(packages[3], null), dep(packages[4], "build"), dep(packages[5], "dev")] },
        { id: packages[1].id, deps: [] },
        { id: packages[2].id, deps: [] },
        { id: packages[3].id, deps: [] },
        { id: packages[4].id, deps: [] },
        { id: packages[5].id, deps: [] },
      ],
    },
  }
  write(path.join(sysroot, "share", "doc", "rust", "COPYRIGHT-library.html"),
    "<html><body><h1>Copyright notices for The Rust Standard Library</h1><p>Licensed under <a href=\"https://example.invalid/mit\">MIT</a>.</p><pre>  keep   layout\n</pre></body></html>")

  const runCommand: RunCommand = async (command, args) => {
    if (command === "git") return "desktop/src-tauri/Cargo.lock\0tests/fixtures/app/Cargo.lock\0"
    if (command === "rustc" && args[0] === "-vV") return "rustc 1.90.0\nhost: x86_64-pc-windows-msvc\nrelease: 1.90.0\n"
    if (command === "rustc") return `${sysroot}\n`
    if (command === "cargo") {
      assert.ok(args.includes("--offline") && args.includes("--locked"), "cargo metadata must stay offline and locked")
      return JSON.stringify(metadata)
    }
    throw new Error(`unexpected command ${command}`)
  }

  // Policy: one vendored text, reviewed exceptions, one pending supplement.
  write(path.join(policyDir, "texts", "MIT.txt"), MIT_TEMPLATE)
  const reviewed = "fixture"
  const policy = {
    schema: "codevalanche.third-party-notices.policy@1",
    vendoredTexts: { MIT: { file: "MIT.txt", sha256: sha256(normalizeCodevalancheLicenseText(MIT_TEMPLATE)), provenance: "fixture" } },
    excludedCargoLockfiles: [{ path: "tests/fixtures/app/Cargo.lock", reason: "fixture app" }],
    exceptions: [
      { ecosystem: "npm", name: "beta", license: "MIT", resolution: "canonical-text", texts: ["MIT"], reason: "no file", reviewed },
      { ecosystem: "npm", name: "@openai/codex", license: "Apache-2.0", resolution: "canonical-text", texts: ["MIT"], reason: "fixture", reviewed },
      { ecosystem: "npm", name: "gamma", license: "MIT", resolution: "canonical-text", texts: ["MIT"], reason: "no file", reviewed },
      { ecosystem: "cargo", name: "nolicense", license: "MIT", resolution: "canonical-text", texts: ["MIT"], reason: "no file", reviewed },
      { ecosystem: "bundled", name: "ripgrep", license: "Unlicense OR MIT", resolution: "canonical-text", texts: ["MIT"], reason: "fixture", reviewed },
    ],
    supplements: [{
      id: "native-loader",
      trigger: { ecosystem: "cargo", name: "serde" },
      name: "Fixture native loader",
      license: "LicenseRef-Fixture",
      resolution: "pending",
      reason: "fixture loader licence not vendored yet",
      reviewed,
    }],
    codexVoiceLibraries: { libffi: { license: "MIT", texts: ["licenses/libffi.txt"] } },
    adaptedSources: [{
      name: "Example",
      version: "1.0.0",
      license: "MIT",
      usedIn: ["lib/adapted.ts"],
      text: "public/licenses/example.txt",
      reviewed,
    }],
    downloadedModels: [{
      name: "Example voice model",
      version: "rev1",
      license: "OpenRAIL-M",
      note: "downloaded when the user installs it",
      text: "public/licenses/example-model.txt",
      reviewed,
    }],
  }
  writeJson(path.join(policyDir, "policy.json"), policy)
  const loadPolicy = (mutate?: (value: typeof policy) => void) => {
    const copy = structuredClone(policy)
    mutate?.(copy)
    writeJson(path.join(policyDir, "policy.json"), copy)
    return loadCodevalancheThirdPartyNoticesPolicy({ policyPath: path.join(policyDir, "policy.json"), textDir: path.join(policyDir, "texts") })
  }

  const resources: Record<string, string | null> = {
    [`${standalone}/`]: "resources/app/.next/standalone/",
    "../../public/": "resources/app/.next/standalone/public/",
    [`${codex}/`]: "resources/runtime/codex-cli/",
    [`${whisper}/`]: "resources/runtime/whisper-server/",
    [`${chatTemplates}/`]: "resources/runtime/chat-templates/",
    [`${cliUpdate}/`]: "resources/runtime/cli-update/",
    [`${rustHost}/`]: "resources/runtime/engine-host/",
    "../runtime-packs/*.codevalanche-runtime-pack.json": "resources/runtime-packs/",
    "build-info/THIRD-PARTY-NOTICES.txt": "THIRD-PARTY-NOTICES.txt",
    "omitted/": null,
  }
  const collect = (options: Record<string, unknown> = {}) => collectCodevalancheDesktopThirdPartyNotices({
    repoRoot: repo,
    resourceBase: path.join(repo, "desktop", "src-tauri"),
    resources,
    policy: loadPolicy(),
    runCommand,
    env: {},
    ...options,
  }) as Promise<Collected>
  return { root, repo, rustHost, resources, collect, loadPolicy, runCommand }
}

test("notices: real Git discovery includes canonical Cargo.lock and ignores named audit copies", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "astra117-notices-git-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, "repo")
  const workspace = path.join(repo, "desktop", "native", "rust")
  const lock = 'version = 4\n\n[[package]]\nname = "fixture-host"\nversion = "0.1.0"\n'
  write(path.join(workspace, "Cargo.toml"), '[package]\nname = "fixture-host"\nversion = "0.1.0"\nedition = "2021"\n[workspace]\n')
  write(path.join(workspace, "src", "lib.rs"), "pub fn fixture() {}\n")
  write(path.join(workspace, "Cargo.lock"), lock)
  const auditCopy = "audit/ASTRA-121/review/dependency-parity/before-Cargo.lock"
  write(path.join(repo, auditCopy), lock)
  execFileSync("git", ["init", "--quiet", repo])
  execFileSync("git", ["-C", repo, "add", "--", "desktop/native/rust/Cargo.toml", "desktop/native/rust/Cargo.lock", "desktop/native/rust/src/lib.rs", auditCopy])
  const payload = path.join(root, "payload")
  write(path.join(payload, "codevalanche-process-supervisor.exe"), "first-party host fixture")
  const { summary } = await collectCodevalancheDesktopThirdPartyNotices({
    repoRoot: repo,
    resources: { [`${payload}/`]: "resources/runtime/process-supervisor/" },
  }) as Collected
  assert.deepEqual(summary.cargoLockfiles, ["desktop/native/rust/Cargo.lock"])
  assert.ok(summary.components.some((entry) => entry.name === "Rust standard library" && entry.textCount > 0))
})

test("notices: every shipped component of a fixture payload is listed with its licence text", async (t) => {
  const fixture = buildFixture(t)
  const { text, summary } = await fixture.collect()
  const ids = new Set(summary.components.map(id))
  for (const expected of [
    "npm alpha@1.0.0",
    "npm beta@2.0.0",
    "npm devonly@0.1.0", // dev-only in package-lock.json, but the tracer copied it
    "npm next@16.0.0",
    "npm semver@vendored in next 16.0.0",
    "npm gamma@3.0.0", // Turbopack's hashed alias under .next/node_modules
    "npm @openai/codex@0.100.0-win32-x64",
    "cargo serde@1.0.0",
    "cargo nolicense@0.2.0",
    "bundled Rust standard library@1.90.0",
    "bundled ripgrep@as bundled with @openai/codex 0.100.0",
    "bundled libffi@3.8.0",
    "bundled Microsoft Visual C++ runtime (vcruntime140.dll)@14.0.0",
    "bundled whisper.cpp@1.9.2",
    "bundled llama.cpp chat templates@NOASSERTION",
    "bundled Fixture native loader@with serde 1.0.0",
    "source Example@1.0.0",
    "download Example voice model@rev1",
  ]) {
    assert.ok(ids.has(expected), `${expected} is missing from the notices`)
  }
  for (const absent of ["serde_derive", "cc", "devdep", "app", "optional-missing", "meson"]) {
    assert.equal(summary.components.some((component) => component.name === absent), false, `${absent} does not ship`)
  }
  for (const component of summary.components) {
    if (component.resolution !== "pending") assert.ok(component.textCount > 0, `${id(component)} has no text`)
  }
  assert.deepEqual(summary.pending, ["bundled Fixture native loader with serde 1.0.0 (LicenseRef-Fixture)"])
  assert.match(text, /^THIRD-PARTY SOFTWARE NOTICES AND INFORMATION\n/u)
  assert.match(text, /PENDING LICENCE TEXTS \(release-blocking\)\n-+\n\n\* Fixture native loader/u)
  // The licence file the tracer did not copy is read from the installed package;
  // identical texts (CRLF or not) appear once.
  assert.equal(text.split("fixture text shared by alpha and devonly").length - 1, 1)
  assert.match(text, /semver[^\n]*\| ISC \| texts/u)
  assert.match(text, /Licensed under MIT \(https:\/\/example\.invalid\/mit\)\./u)
  assert.match(text, /\n {2}keep {3}layout\n/u)
  assert.match(text, /copyright holders per package metadata: Beta Author/u)
  // Nothing machine-specific reaches the installed file.
  assert.equal(text.includes(fixture.root), false)
  assert.equal(text.includes(fixture.root.replaceAll("\\", "/")), false)
  assert.equal(text.includes("@example.invalid"), false, "author e-mail addresses are not copied into the notices")
})

test("notices: the output is deterministic and independent of payload map order", async (t) => {
  const fixture = buildFixture(t)
  const first = await fixture.collect()
  const second = await fixture.collect()
  const reversed = await fixture.collect({ resources: Object.fromEntries(Object.entries(fixture.resources).reverse()) })
  assert.equal(second.text, first.text)
  assert.equal(reversed.text, first.text)
  assert.equal(first.summary.sha256, sha256(first.text))
})

for (const mode of ["valid", "parent-version", "repository", "optional-pin", "license", "parent-name", "missing-parent-license"]) {
  test(`notices: Canvas platform licence provenance ${mode}`, async (t) => {
    const fixture = buildFixture(t)
    const name = "@napi-rs/canvas-win32-x64-msvc"
    const parentName = "@napi-rs/canvas"
    const repository = { type: "git", url: "git+https://github.com/Brooooooklyn/canvas.git" }
    const parentDirectory = path.join(fixture.repo, "node_modules", parentName)
    const childDirectory = path.join(fixture.repo, "node_modules", name)
    const lockPath = path.join(fixture.repo, "package-lock.json")
    const lock = JSON.parse(readFileSync(lockPath, "utf8"))
    lock.packages[`node_modules/${parentName}`] = { version: mode === "parent-version" ? "1.0.12" : "1.0.13", license: "MIT" }
    lock.packages[`node_modules/${name}`] = { version: "1.0.13", license: "MIT", optional: true }
    writeJson(lockPath, lock)
    writeJson(path.join(parentDirectory, "package.json"), {
      name: mode === "parent-name" ? "unrelated-package" : parentName,
      version: mode === "parent-version" ? "1.0.12" : "1.0.13",
      license: "MIT", repository,
      optionalDependencies: { [name]: mode === "optional-pin" ? "^1.0.13" : "1.0.13" },
    })
    writeJson(path.join(childDirectory, "package.json"), {
      name, version: "1.0.13", license: mode === "license" ? "ISC" : "MIT",
      repository: mode === "repository" ? { type: "git", url: "https://example.invalid/other" } : repository,
    })
    const licence = "MIT License\n\nCopyright (c) Canvas distribution fixture\n"
    if (mode !== "missing-parent-license") write(path.join(parentDirectory, "LICENSE"), licence)
    if (mode !== "valid") {
      await assert.rejects(fixture.collect(), (error: NoticesError) => error.code === "third_party_notices_missing_license_text"
        && error.details?.some(detail => detail.includes(`${name}@1.0.13`)) === true)
      return
    }
    const { text, summary } = await fixture.collect()
    const component = summary.components.find(entry => entry.name === name)
    assert.ok(component && component.textCount > 0 && component.resolution === "files")
    assert.ok(text.includes(licence.trim()), "copy the parent's actual copyright and licence bytes")
  })
}

test("notices: a target-scoped exception cannot exempt a crate shipped on another OS", async (t) => {
  const fixture = buildFixture(t)
  const policy = fixture.loadPolicy(value => {
    value.exceptions.find(entry => entry.name === "nolicense").targetOs = "linux"
  })
  await assert.rejects(fixture.collect({ policy }), (error: NoticesError) => error.code === "third_party_notices_missing_license_text"
    && error.details?.some(detail => detail.startsWith("cargo nolicense@")) === true)
})

test("notices: unused exceptions are audited on their target OS and unscoped exceptions remain audited", async (t) => {
  const fixture = buildFixture(t)
  const policy = fixture.loadPolicy(value => {
    const base = value.exceptions.find(entry => entry.name === "nolicense")
    base.targetOs = "windows"
    value.exceptions.push({ ...base, name: "absent-linux-crate", targetOs: "linux" })
    value.exceptions.push({ ...base, name: "absent-windows-crate", targetOs: "windows" })
    const unscoped = { ...base, name: "absent-unscoped-crate" }
    delete unscoped.targetOs
    value.exceptions.push(unscoped)
  })
  const { summary } = await fixture.collect({ policy })
  assert.deepEqual(summary.warnings.filter(warning => warning.startsWith("unused exception")), [
    "unused exception cargo:absent-unscoped-crate (MIT)",
    "unused exception cargo:absent-windows-crate (MIT)",
  ])
  assert.ok(summary.components.some(component => component.name === "nolicense" && component.resolution === "canonical-text"))
})

test("notices: exception target OS scope is validated", (t) => {
  const fixture = buildFixture(t)
  for (const targetOs of ["", "all", ["linux"], null]) {
    assert.throws(() => fixture.loadPolicy(value => {
      value.exceptions.find(entry => entry.name === "nolicense").targetOs = targetOs
    }), /third_party_notices_policy_invalid/u)
  }
})

test("notices: a shipped component without a licence text fails unless a reviewed exception names it", async (t) => {
  const fixture = buildFixture(t)
  const withoutException = fixture.loadPolicy((policy) => {
    policy.exceptions = policy.exceptions.filter((entry) => entry.name !== "gamma")
  })
  await assert.rejects(fixture.collect({ policy: withoutException }), (error: NoticesError) => {
    assert.equal(error.code, "third_party_notices_missing_license_text")
    assert.deepEqual(error.details, ["npm gamma@3.0.0 (MIT) from Next standalone server"])
    return true
  })
  // An exception reviewed for another licence does not stretch to a licence change.
  const wrongLicence = fixture.loadPolicy((policy) => {
    for (const entry of policy.exceptions) if (entry.name === "gamma") entry.license = "ISC"
  })
  await assert.rejects(fixture.collect({ policy: wrongLicence }), (error: NoticesError) => (
    error.code === "third_party_notices_missing_license_text"
    && /gamma@3\.0\.0 \(MIT\).*an exception exists for licence "ISC"/u.test(error.details?.join("\n") ?? "")
  ))
})

test("notices: pending licence texts are listed for local builds and refused for a publishable build", async (t) => {
  const fixture = buildFixture(t)
  const local = await fixture.collect({ strict: false })
  assert.equal(local.summary.pending.length, 1)
  await assert.rejects(fixture.collect({ strict: true }), (error: NoticesError) => (
    error.code === "third_party_notices_pending_in_strict_mode"
    && error.details?.[0] === "bundled Fixture native loader with serde 1.0.0 (LicenseRef-Fixture)"
  ))
})

test("notices: unclassified destinations, unreviewed host files and unreviewed voice libraries fail loudly", async (t) => {
  const fixture = buildFixture(t)
  await assert.rejects(
    fixture.collect({ resources: { ...fixture.resources, "../../.creator/new-package/": "resources/runtime/new-thing/" } }),
    (error: NoticesError) => error.code === "third_party_notices_unclassified_destination"
      && error.details?.[0] === "../../.creator/new-package/ -> resources/runtime/new-thing/",
  )
  // No Node.js runtime ships: its old destination is no longer a payload class.
  assert.equal(classifyCodevalancheThirdPartyNoticesDestination("resources/runtime/node/"), null)
  await assert.rejects(
    fixture.collect({ resources: { ...fixture.resources, "runtime/node/": "resources/runtime/node/" } }),
    (error: NoticesError) => error.code === "third_party_notices_unclassified_destination"
      && error.details?.[0] === "runtime/node/ -> resources/runtime/node/",
  )
  write(path.join(fixture.rustHost, "vendor-runtime.dll"), "dll")
  await assert.rejects(fixture.collect(), (error: NoticesError) => (
    error.code === "third_party_notices_unexpected_payload_file"
    && error.details?.[0] === "resources/runtime/engine-host/vendor-runtime.dll"
  ))
  rmSync(path.join(fixture.rustHost, "vendor-runtime.dll"))
  const noVoiceReview = fixture.loadPolicy((policy) => {
    policy.codexVoiceLibraries = {} as typeof policy.codexVoiceLibraries
  })
  await assert.rejects(fixture.collect({ policy: noVoiceReview }), (error: NoticesError) => (
    error.code === "third_party_notices_unreviewed_bundled_library" && error.details?.[0] === "libffi 3.8.0 (native-library)"
  ))
})

test("notices: an extensionless ELF host executable passes only in a Linux payload", async (t) => {
  const fixture = buildFixture(t)
  const elf = path.join(fixture.rustHost, "codevalanche-engine-host")
  mkdirSync(path.dirname(elf), { recursive: true })
  writeFileSync(elf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]))
  const unexpected = (file: string) => (error: NoticesError) => (
    error.code === "third_party_notices_unexpected_payload_file" && error.details?.[0] === `resources/runtime/engine-host/${file}`
  )
  // The fixture toolchain is Windows: a Windows payload keeps the suffixed-only rule.
  await assert.rejects(fixture.collect(), unexpected("codevalanche-engine-host"))
  const linux: RunCommand = async (command, args) => (command === "rustc" && args[0] === "-vV"
    ? "rustc 1.90.0\nhost: x86_64-unknown-linux-gnu\nrelease: 1.90.0\n"
    : fixture.runCommand(command, args))
  await fixture.collect({ runCommand: linux })
  // Even there, an extensionless file that is not an ELF image stays unclassified.
  write(path.join(fixture.rustHost, "launcher"), "#!/bin/sh\necho hi\n")
  await assert.rejects(fixture.collect({ runCommand: linux }), unexpected("launcher"))
})

test("notices: the reviewed Unix guardian binary ships with the Rust dependency closure", async (t) => {
  const fixture = buildFixture(t)
  const guardian = path.join(fixture.root, "guardian")
  write(path.join(guardian, "codevalanche-process-supervisor"), "first-party Unix binary")
  writeJson(path.join(guardian, "creator-process-supervisor-package.json"), { schema: "codevalanche.process-supervisor.package@2" })
  const resources = { ...fixture.resources, [`${guardian}/`]: "resources/runtime/process-supervisor/" }
  const { summary } = await fixture.collect({ resources })
  assert.ok(summary.components.some((component) => component.ecosystem === "cargo"))
  write(path.join(guardian, "unreviewed-helper"), "unexpected binary")
  await assert.rejects(fixture.collect({ resources }), (error: NoticesError) => (
    error.code === "third_party_notices_unexpected_payload_file"
    && error.details?.[0] === "resources/runtime/process-supervisor/unreviewed-helper"
  ))
})

test("notices: guardian runtime payload includes complete capability and custody dependency licences", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "astra117-guardian-notices-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const name = "codevalanche-process-supervisor" + (process.platform === "win32" ? ".exe" : "")
  write(path.join(root, name), "first-party supervisor fixture")
  const { summary } = await collectCodevalancheDesktopThirdPartyNotices({
    repoRoot,
    resources: { [`${root}/`]: "resources/runtime/process-supervisor/" },
  }) as Collected
  for (const name of ["cap-std", "cap-fs-ext", "cap-primitives", "ambient-authority", "serde", "serde_json", "uuid", "sha2"]) {
    const component = summary.components.find((entry) => entry.ecosystem === "cargo" && entry.name === name)
    assert.ok(component && component.textCount > 0 && component.resolution !== "pending", `${name} must ship its complete licence text`)
  }
})

test("notices: every native domain contributes its real licensed crate closure through the native workspace", async () => {
  const domainsRoot = path.join(repoRoot, "desktop/domains")
  const domains = readdirSync(domainsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(domainsRoot, entry.name, "Cargo.toml")))
    .map((entry) => entry.name).sort()
  for (const domain of ["api", "automations", "computer-use", "host", "local-host", "settings", "updates"]) {
    assert.ok(domains.includes(domain), `desktop/domains/${domain} has no Cargo.toml`)
  }

  const lockfile = "desktop/native/rust/Cargo.lock"
  const nativeManifest = path.join(repoRoot, "desktop/native/rust/Cargo.toml")
  type CargoMetadata = {
    workspace_root: string
    workspace_members: string[]
    packages: { id: string, name: string, version: string, source: string | null, manifest_path: string }[]
    resolve: unknown
  }
  const metadataByManifest = new Map<string, CargoMetadata>()
  const { summary } = await collectCodevalancheDesktopThirdPartyNotices({
    repoRoot,
    resources: {},
    // Reuse the collector's exact locked metadata. The synchronous commands
    // run serially even when the collector requests both lockfiles together.
    runCommand: async (command: string, args: string[], options: { cwd: string, env: NodeJS.ProcessEnv }) => {
      const stdout = execFileSync(command, args, { ...options, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, windowsHide: true })
      if (command === "cargo" && args[0] === "metadata") {
        const manifest = args[args.indexOf("--manifest-path") + 1]
        if (manifest === nativeManifest) metadataByManifest.set(manifest, JSON.parse(stdout))
      }
      return stdout
    },
  }) as Collected

  const metadata = metadataByManifest.get(nativeManifest)
  assert.ok(metadata?.resolve, `${nativeManifest} did not supply the resolved dependency graph`)
  assert.equal(path.relative(path.dirname(nativeManifest), metadata.workspace_root), "", "unexpected native workspace root")
  assert.ok(summary.cargoLockfiles.includes(lockfile), `${lockfile} was omitted from notices`)
  assert.ok(summary.sources.cargo[lockfile] > 0, `${lockfile} contributed no dependency closure`)
  const crates = summary.components.filter(component => component.ecosystem === "cargo" && component.origins.includes(lockfile))
  assert.equal(crates.length, summary.sources.cargo[lockfile], `${lockfile} lost a collected dependency`)
  const cratesById = new Map(crates.map(crate => [id(crate), crate]))
  for (const crate of crates) {
    assert.ok(crate.textCount > 0 && crate.resolution !== "pending", `${lockfile}: ${id(crate)} has no resolved licence text`)
  }

  const workspaceMembers = new Set(metadata.workspace_members)
  for (const domain of domains) {
    const manifest = path.join(domainsRoot, domain, "Cargo.toml")
    const member = metadata.packages.find(pkg => path.relative(manifest, pkg.manifest_path) === "")
    assert.ok(member && workspaceMembers.has(member.id), `${manifest} is not a native workspace member`)
    const shipped = codevalancheCargoShippedPackages({ ...metadata, workspace_members: [member.id] })
      .filter(pkg => pkg.source != null)
    assert.ok(shipped.length > 0, `${manifest} contributed no normal dependency closure`)
    for (const pkg of shipped) {
      const key = `cargo ${pkg.name}@${pkg.version}`
      assert.ok(cratesById.has(key), `${manifest}: ${key} is missing from the licensed closure of ${lockfile}`)
    }
  }
})

test("notices: the repository's lockfiles resolve to a licence text for every shipped crate and npm package", async (t) => {
  const { cargoHome, rustupHome } = codevalancheThirdPartyNoticesCargoHomes()
  if (!existsSync(path.join(cargoHome, "registry", "src")) || !existsSync(rustupHome)) {
    t.skip("no local Rust toolchain and cargo registry cache (the generator never downloads)")
    return
  }
  const [first, second] = await Promise.all([
    collectCodevalancheDesktopThirdPartyNotices({ repoRoot }) as Promise<Collected>,
    collectCodevalancheDesktopThirdPartyNotices({ repoRoot }) as Promise<Collected>,
  ])
  assert.equal(second.text, first.text, "two runs over the same lockfiles differ")
  const { summary, text } = first
  assert.equal(summary.mode, "lockfiles")
  const ids = new Set(summary.components.map(id))

  // Every installed production entry of package-lock.json is listed.
  const lock = JSON.parse(readFileSync(path.join(repoRoot, "package-lock.json"), "utf8"))
  let production = 0
  for (const [key, entry] of Object.entries(lock.packages as Record<string, { dev?: boolean, link?: boolean }>)) {
    if (!key.includes("node_modules/") || entry.dev || entry.link) continue
    const manifestPath = path.join(repoRoot, key, "package.json")
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    assert.ok(ids.has(`npm ${manifest.name}@${manifest.version}`), `${key} is not in the notices`)
    production += 1
  }
  assert.ok(production > 100, `only ${production} production npm packages were checked`)

  // Every crate comes from a tracked Cargo.lock that pins exactly that version.
  const pinned = new Set<string>()
  for (const lockfile of summary.cargoLockfiles) {
    const source = readFileSync(path.join(repoRoot, lockfile), "utf8")
    for (const match of source.matchAll(/\[\[package\]\]\r?\nname = "([^"]+)"\r?\nversion = "([^"]+)"/gu)) pinned.add(`cargo ${match[1]}@${match[2]}`)
  }
  const crates = summary.components.filter((component) => component.ecosystem === "cargo")
  assert.ok(crates.length > 100, `only ${crates.length} crates`)
  for (const crate of crates) assert.ok(pinned.has(id(crate)), `${id(crate)} is not pinned by a tracked Cargo.lock`)
  assert.ok(summary.cargoLockfiles.includes("desktop/src-tauri/Cargo.lock"))
  assert.equal(summary.cargoLockfiles.includes("tests/fixtures/computer-use-test-app/Cargo.lock"), false)
  for (const key of ["cargo tauri@", "cargo wry@", "cargo napi@", "npm next@", "npm react@"]) {
    assert.ok([...ids].some((entry) => entry.startsWith(key)), `${key} is missing`)
  }
  assert.ok(summary.components.some((component) => component.name === "Rust standard library" && component.textCount > 0))

  // Every component has a text or a reviewed pending entry; the pending list is
  // the reviewed one, and no cargo/npm exception has gone stale.
  for (const component of summary.components) {
    if (component.resolution !== "pending") assert.ok(component.textCount > 0, `${id(component)} has no text`)
  }
  // The WebView2 loader is linked only into the Windows executable: cargo
  // metadata filtered to a Windows host is the one that carries webview2-com-sys.
  const windowsHost = summary.components.some((component) => component.ecosystem === "cargo" && component.name === "webview2-com-sys")
  assert.equal(windowsHost, process.platform === "win32", "webview2-com-sys follows the Rust host platform")
  assert.deepEqual(summary.pending.map((entry) => entry.split(" with ")[0].split(" (")[0]), [
    "bundled libvips and the libraries bundled into it",
  ])
  // The ONNX Runtime library the voice uses ships with Microsoft's own licence
  // and notices, no longer as PENDING (the 1.1.72 release carried them beside it).
  const onnx = summary.components.find((entry) => entry.name === "ONNX Runtime native library (onnxruntime.dll)")
  assert.equal(onnx?.resolution, "canonical-text")
  assert.equal(onnx?.textCount, 2)
  const linuxOnnx = summary.components.find((entry) => entry.name === "ONNX Runtime native library (libonnxruntime.so, Linux x64)")
  assert.equal(linuxOnnx?.resolution, "canonical-text")
  assert.equal(linuxOnnx?.textCount, 2)
  assert.match(text, /canonical ONNX-Runtime-1\.30\.0-LICENSE text/u)
  assert.match(text, /canonical ONNX-Runtime-1\.30\.0-ThirdPartyNotices text/u)
  assert.doesNotMatch(text, /PENDING[^\n]*ONNX Runtime/u)
  if (windowsHost) {
    const loader = summary.components.find((entry) => entry.name === "Microsoft Edge WebView2 loader (WebView2LoaderStatic.lib)")
    assert.equal(loader?.resolution, "canonical-text")
    assert.equal(loader?.textCount, 2, "include the Microsoft SDK licence and notices")
    assert.match(text, /canonical WebView2-SDK-1\.0\.3800\.47-LICENSE text/u)
    assert.match(text, /canonical WebView2-SDK-1\.0\.3800\.47-NOTICE text/u)
  }
  // ASPECT-25n: the last adapted source files were rewritten from our own rules, so
  // the notices carry no adapted third-party application source any more.
  assert.deepEqual(summary.components.filter((entry) => entry.ecosystem === "source").map(id), ["source Supertonic inference helpers@1e9799e964ea4c0dad7cde993b65c3c813a7b373"])
  assert.deepEqual(summary.warnings.filter((warning) => warning.startsWith("unused exception")), [])
  assert.deepEqual(scanCodevalancheAccountsArtifactText(text), [], "the notices trip the installer's secret scan")
  // APP-07 (launch): the Supertonic voice code and model licences shipped in
  // public/licenses are both in the notices, each with its own text.
  for (const [key, label] of [
    ["source Supertonic inference helpers@", "public/licenses/supertonic-runtime.txt"],
    ["download Supertonic 3 voice model@", "public/licenses/supertonic-model.txt"],
    ["download Silero VAD speech detector model@", "public/licenses/silero-vad.txt"],
    ["download WeSpeaker CAM++ speaker model@", "public/licenses/wespeaker-campplus.txt"],
  ]) {
    const component = summary.components.find((entry) => id(entry).startsWith(key))
    assert.ok(component && component.textCount > 0, `${key} is missing or has no text`)
    assert.ok(text.includes(`: ${label}`), `${label} is not among the notice texts`)
  }
  // The natural voice, its speech detector and the speaker model, shipped inside the installer since 11 Nov 2026.
  assert.match(text, /\nModels \(shipped in the installer or downloaded on request\): 3\n/u)
  assert.equal(text.includes(repoRoot), false)
  assert.equal(text.includes(os.homedir()), false)
})

test("notices: the real chat-template payload lists llama.cpp with its vendored licence", async (t) => {
  const { cargoHome, rustupHome } = codevalancheThirdPartyNoticesCargoHomes()
  if (!existsSync(path.join(cargoHome, "registry", "src")) || !existsSync(rustupHome)) {
    t.skip("no local Rust toolchain and cargo registry cache (the generator never downloads)")
    return
  }
  // The same source -> destination pair the installer's resource map uses.
  const map = CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP as Record<string, string>
  assert.equal(map["../chat-templates/"], "resources/runtime/chat-templates/")
  const { summary, text } = await collectCodevalancheDesktopThirdPartyNotices({
    repoRoot,
    resources: { "../chat-templates/": "resources/runtime/chat-templates/" },
  }) as Collected
  const llama = summary.components.find((entry) => id(entry) === "bundled llama.cpp chat templates@NOASSERTION")
  assert.ok(llama && llama.textCount > 0, "llama.cpp chat templates are missing or have no text")
  assert.match(text, /----- \[\d+\] llama\.cpp chat templates NOASSERTION: LICENSE-llama\.cpp\.txt/u)
  const licence = readFileSync(path.join(repoRoot, "desktop", "chat-templates", "LICENSE-llama.cpp.txt"), "utf8")
  assert.ok(text.includes(licence.replace(/\r\n/gu, "\n").trim().split("\n")[0]!), "the vendored llama.cpp licence text is not copied in")
})

// ---------------------------------------------------------------------------
// Wiring into the installer
// ---------------------------------------------------------------------------

test("payload: the notices are installed beside the executable from the ignored build-info output", () => {
  const map = CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP as Record<string, string>
  const source = (tauriPayload as unknown as Record<string, unknown>).CODEVALANCHE_DESKTOP_TAURI_THIRD_PARTY_NOTICES_SOURCE
  assert.equal(source, `build-info/${CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME}`)
  assert.equal(map[source as string], CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME, "the notices must land at $INSTDIR root")
  assert.match(readFileSync(path.join(repoRoot, ".gitignore"), "utf8"), /^desktop\/src-tauri\/build-info\/$/mu)
  // Every destination the payload can ship is classified, so a new entry
  // cannot bypass the notices.
  for (const destination of Object.values(map)) {
    assert.notEqual(classifyCodevalancheThirdPartyNoticesDestination(destination), null, `${destination} is unclassified`)
  }
  assert.equal(typeof (tauriPayload as unknown as Record<string, unknown>).writeCodevalancheDesktopTauriThirdPartyNotices, "function")
  assert.equal(path.resolve(CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PATHS.srcTauriDir), path.resolve(srcTauriDir))
})

test("build: the notices are generated after the payload resolves, before cargo, and verified pre and post bundle", () => {
  const source = readFileSync(path.join(repoRoot, "scripts", "build-codevalanche-desktop-tauri-windows.mjs"), "utf8")
  const resolved = source.indexOf("resolveCodevalancheDesktopTauriPayload(payloadProfile")
  // The build now times each step (buildObservations), so both calls run
  // inside their measured step; the order and the awaited step are what is pinned.
  const generated = source.indexOf('await buildObservations.measureAsync("staging:licenses", () => writeCodevalancheDesktopTauriThirdPartyNotices(payload, {')
  const built = source.indexOf('runTauri(["build", "--no-bundle"')
  assert.ok(resolved > 0 && generated > resolved && built > generated, "resolve -> notices -> tauri build")
  assert.match(source.slice(generated, generated + 200), /strict: publish\b/u, "a --publish build refuses pending texts")
  assert.equal(source.match(/expectThirdPartyNotices: true/gu)?.length, 2, "both artifact verifications require the notices")
  const prune = source.indexOf("pruned stale resource")
  const list = source.lastIndexOf("codevalancheDesktopTauriStaleResourcePaths({", prune)
  assert.ok(list > source.indexOf("PRUNE THE STALE RESOURCE TREE FIRST") && list < built, "the stale notices are pruned before cargo")
  const cargoOutputRoot = path.join(repoRoot, "out")
  const stale = codevalancheDesktopTauriStaleResourcePaths({ cargoOutputRoot, srcTauriDir: path.join(repoRoot, "desktop", "src-tauri"), repoRoot })
  for (const directory of [cargoOutputRoot, path.join(repoRoot, "desktop", "src-tauri", "target", "release"), path.join(repoRoot, "target", "release")]) {
    assert.ok(stale.includes(path.join(directory, CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME)), directory)
  }
})

test("staging: the unpacked payload carries the root notices file next to the executable", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-notices-stage-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cargoOutputRoot = path.join(root, "release")
  write(path.join(cargoOutputRoot, "codevalanche-desktop-shell.exe"), "exe")
  write(path.join(cargoOutputRoot, "resources", "a.txt"), "a")
  write(path.join(cargoOutputRoot, CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME), `${CODEVALANCHE_THIRD_PARTY_NOTICES_TITLE}\n`)
  const staged = stageCodevalancheDesktopTauriUnpackedPayload({ cargoOutputRoot, stageParent: path.join(root, "stage") })
  assert.equal(readFileSync(path.join(staged, CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME), "utf8"), `${CODEVALANCHE_THIRD_PARTY_NOTICES_TITLE}\n`)
})

test("verifier: a payload without valid notices fails when the build expects them", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-notices-verify-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  write(path.join(root, "Codevalanche.exe"), "exe")
  write(path.join(root, "resources", "build-info", "placeholder.txt"), "x")
  const verify = () => verifyCodevalancheDesktopTauriArtifact({
    root,
    expectRuntimePacks: false,
    expectThirdPartyNotices: true,
  }) as { errors: string[], thirdPartyNotices?: { present: boolean, valid: boolean } }
  assert.ok(verify().errors.includes("tauri_artifact_third_party_notices_missing"))
  write(path.join(root, CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME), "not the notices\n")
  assert.ok(verify().errors.includes("tauri_artifact_third_party_notices_invalid"))
  write(path.join(root, CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME), `${CODEVALANCHE_THIRD_PARTY_NOTICES_TITLE}\n====\n\nRust crates: 1\n`)
  const report = verify()
  assert.equal(report.errors.some((error) => error.startsWith("tauri_artifact_third_party_notices")), false, report.errors.join(", "))
  assert.deepEqual({ present: report.thirdPartyNotices?.present, valid: report.thirdPartyNotices?.valid }, { present: true, valid: true })
})

test("installer: an update moves the old notices aside with the payload and a rollback restores them", () => {
  const rollbackSource = readFileSync(path.join(srcTauriDir, "installer-rollback.nsh"), "utf8")
  const restoreSource = readFileSync(path.join(srcTauriDir, "installer-rollback-restore.nsh"), "utf8")
  const items = (source: string, fn: string, call: string) => {
    const body = new RegExp(`Function ${fn}\\r?\\n([\\s\\S]*?)FunctionEnd`, "u").exec(source)?.[1] ?? ""
    const result: string[] = []
    let current = ""
    for (const line of body.split(/\r?\n/u)) {
      const set = /^\s*StrCpy \$CvUpdItem "([^"]+)"/u.exec(line)
      if (set) current = set[1]
      if (line.trim() === `Call ${call}`) result.push(current)
    }
    return result
  }
  const moved = items(rollbackSource, "CodevalancheDesktopMoveAsideAll", "CodevalancheDesktopMoveAsideItem")
  const restored = items(restoreSource, "CodevalancheDesktopRollback", "CodevalancheDesktopRestoreItem")
  assert.ok(moved.includes(CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME), "the old notices must move aside")
  assert.ok(moved.indexOf(CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME) < moved.indexOf("resources"))
  const at = restored.indexOf(CODEVALANCHE_THIRD_PARTY_NOTICES_FILE_NAME)
  assert.ok(at > restored.indexOf("resources") && at < restored.length - 1, "restored after resources, before the launcher")
})

test("notices: the Visual C++ runtime shipped beside whisper-server names Microsoft's terms and is not pending", async (t) => {
  // 10 Nov 2026: the DLLs that fix "VCRUNTIME140.dll was not found" on a clean
  // Windows ship with an attribution that names and links Microsoft's terms.
  const root = mkdtempSync(path.join(os.tmpdir(), "notices-msvc-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, "repo")
  const workspace = path.join(repo, "desktop", "native", "rust")
  const lock = 'version = 4\n\n[[package]]\nname = "fixture-host"\nversion = "0.1.0"\n'
  write(path.join(workspace, "Cargo.toml"), '[package]\nname = "fixture-host"\nversion = "0.1.0"\nedition = "2021"\n[workspace]\n')
  write(path.join(workspace, "src", "lib.rs"), "pub fn fixture() {}\n")
  write(path.join(workspace, "Cargo.lock"), lock)
  execFileSync("git", ["init", "--quiet", repo])
  execFileSync("git", ["-C", repo, "add", "--", "desktop/native/rust/Cargo.toml", "desktop/native/rust/Cargo.lock", "desktop/native/rust/src/lib.rs"])
  const dll = path.join(root, "vcruntime140.dll")
  write(dll, "runtime fixture")
  const { text, summary } = await collectCodevalancheDesktopThirdPartyNotices({
    repoRoot: repo,
    resources: { [dll]: "resources/runtime/whisper-server/vcruntime140.dll" },
  }) as Collected
  const runtime = summary.components.find((entry) => entry.name === "Microsoft Visual C++ runtime")
  assert.ok(runtime, "the runtime is listed")
  assert.notEqual(runtime.resolution, "pending")
  assert.ok(runtime.textCount > 0)
  assert.equal(summary.pending.some((line) => line.includes("Visual C++")), false)
  assert.match(text, /Distributable Code under the Microsoft Visual Studio license terms/u)
  assert.match(text, /https:\/\/visualstudio\.microsoft\.com\/license-terms\//u)
})
