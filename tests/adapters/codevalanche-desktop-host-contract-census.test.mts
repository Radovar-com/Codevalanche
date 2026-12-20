import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_DESKTOP_HOST_CAPABILITIES } from "../../lib/desktop/codevalancheDesktopHostContract.ts"
import {
  isCodevalancheDesktopHostVoiceSynthesisListRequest,
  isCodevalancheDesktopHostVoiceSynthesisListResult,
  isCodevalancheDesktopHostVoiceSynthesisSpeakRequest,
  isCodevalancheDesktopHostVoiceSynthesisSpeakResult,
} from "../../lib/desktop/host-contract/codevalancheDesktopHostVoiceSynthesisSchemas.ts"
import {
  checkCodevalancheDesktopHostCapabilityDescriptors,
  checkCodevalancheDesktopHostContract,
  enumerateCodevalancheDesktopHostMethods,
  loadCodevalancheDesktopHostBridge,
} from "../../scripts/codevalanche-desktop-host-contract-census.mjs"

test("desktop host census emits sorted dotted function leaves", () => {
  assert.deepEqual(
    enumerateCodevalancheDesktopHostMethods({
      window: { close() {}, minimize() {} },
      settings: { get() {}, onChanged() {} },
    }),
    ["settings.get", "settings.onChanged", "window.close", "window.minimize"],
  )
})

test("voice host request schemas preserve Rust defaults, scalar limits and exact fields", () => {
  assert.equal(isCodevalancheDesktopHostVoiceSynthesisListRequest(undefined), true)
  assert.equal(isCodevalancheDesktopHostVoiceSynthesisListRequest({}), false)
  for (const request of [
    { text: "Hello" }, { text: "Hello", voiceId: null, rate: null },
    { text: "Hello", voiceId: "voice", rate: 0.5 }, { text: "Hello", rate: 2 },
    { text: "  " + "😀".repeat(2_000) + "  " },
    { text: "Hello", voiceId: "😀".repeat(512) },
    { text: "\uFEFF" }, { text: "a\0b" },
  ]) assert.equal(isCodevalancheDesktopHostVoiceSynthesisSpeakRequest(request), true)
  for (const request of [
    undefined, null, [], {}, { text: "" }, { text: " \u0085 " }, { text: "\ud800" },
    { text: "😀".repeat(2_001) }, { text: "Hello", voiceId: " " },
    { text: "Hello", voiceId: " " + "v".repeat(512) },
    { text: "Hello", rate: 0.49 }, { text: "Hello", rate: 2.01 },
    { text: "Hello", rate: Number.NaN }, { text: "Hello", rate: "1" },
    { text: "Hello", volume: 1 },
    Object.defineProperty({}, "text", { get() { throw new Error("must not read getters") }, enumerable: true }),
  ]) assert.equal(isCodevalancheDesktopHostVoiceSynthesisSpeakRequest(request), false)
})

test("voice host result schemas retain the raw list/WAV envelopes and typed Rust refusals", () => {
  const listed = { ok: true, voices: [{ id: "one", displayName: "One", language: "en-US", gender: "female" }], defaultVoiceId: "one" }
  assert.equal(isCodevalancheDesktopHostVoiceSynthesisListResult(listed), true)
  assert.equal(isCodevalancheDesktopHostVoiceSynthesisListResult({ ...listed, defaultVoiceId: null }), false)
  assert.equal(isCodevalancheDesktopHostVoiceSynthesisListResult({ ...listed, voices: [{ ...listed.voices[0], gender: "other" }] }), false)
  const wav = Buffer.from("RIFF0000WAVE")
  const spoken = { ok: true, voiceId: "one", bytes: wav.length, wavBase64: wav.toString("base64") }
  assert.equal(isCodevalancheDesktopHostVoiceSynthesisSpeakResult(spoken), true)
  assert.equal(isCodevalancheDesktopHostVoiceSynthesisSpeakResult({ ...spoken, bytes: wav.length + 1 }), false)
  assert.equal(isCodevalancheDesktopHostVoiceSynthesisSpeakResult({ ...spoken, wavBase64: "%%%" }), false)
  assert.equal(isCodevalancheDesktopHostVoiceSynthesisSpeakResult({ ok: true, voiceId: "one", wav }), false)
  for (const failure of [
    { ok: false, error: "unauthorized_sender" },
    { ok: false, error: "voice_synthesis_worker_failed" },
    { ok: false, error: "voice_synthesis_unsupported_platform" },
    { ok: false, error: "voice_synthesis_unavailable", detail: "Native synthesis error" },
  ]) {
    assert.equal(isCodevalancheDesktopHostVoiceSynthesisListResult(failure), true)
    assert.equal(isCodevalancheDesktopHostVoiceSynthesisSpeakResult(failure), true)
  }
  assert.equal(isCodevalancheDesktopHostVoiceSynthesisSpeakResult({ ok: false, error: "voice_synthesis_request_invalid" }), true)
  assert.equal(isCodevalancheDesktopHostVoiceSynthesisListResult({ ok: false, error: "voice_synthesis_request_invalid" }), false)
  for (const failure of [
    { ok: false, error: "voice_synthesis_unavailable" },
    { ok: false, error: "unknown" },
    { ok: false, error: "unauthorized_sender", detail: "not emitted" },
  ]) assert.equal(isCodevalancheDesktopHostVoiceSynthesisSpeakResult(failure), false)
})

test("desktop host census ignores data, symbols, and inherited methods", () => {
  const prototype = { inherited() {} }
  const bridge = Object.assign(Object.create(prototype), {
    enabled: true,
    nested: {
      value: "not-a-method",
      own() {},
      [Symbol("hidden")]() {},
    },
  })

  assert.deepEqual(enumerateCodevalancheDesktopHostMethods(bridge), ["nested.own"])
})

test("desktop host checker refuses a method absent from the snapshot", () => {
  assert.deepEqual(
    checkCodevalancheDesktopHostContract(
      { window: { close() {}, uncontractedMethod() {} } },
      { version: 1, methods: ["window.close"] },
    ),
    {
      ok: false,
      error: "desktop_host_contract_drift",
      added: ["window.uncontractedMethod"],
      removed: [],
    },
  )
})

test("desktop host checker refuses reordered and duplicate snapshot paths", () => {
  const api = { alpha() {}, beta() {} }

  assert.deepEqual(
    checkCodevalancheDesktopHostContract(api, { version: 1, methods: ["beta", "alpha"] }),
    {
      ok: false,
      error: "desktop_host_contract_drift",
      added: [],
      removed: [],
      reordered: true,
    },
  )
  assert.deepEqual(
    checkCodevalancheDesktopHostContract(api, { version: 1, methods: ["alpha", "alpha", "beta"] }),
    {
      ok: false,
      error: "desktop_host_contract_drift",
      added: [],
      removed: [],
      duplicates: ["alpha"],
    },
  )
})

test("desktop host descriptor checker refuses widened or half-concrete schema pairs", () => {
  const api = { alpha() {}, beta() {} }
  const base = {
    kind: "command",
    mutability: "read",
    sender: "main_studio_webview",
    origin: "authenticated_loopback_studio",
    failure: "typed_result_or_transport_rejection",
  }
  assert.deepEqual(checkCodevalancheDesktopHostCapabilityDescriptors(api, [
    {
      ...base,
      path: "alpha",
      requestSchema: "CodevalancheDesktopAlphaRequest",
      responseSchema: "symbolic:alpha.response@1",
    },
    {
      ...base,
      path: "beta",
      requestSchema: "symbolic:other.request@1",
      responseSchema: "symbolic:beta.response@1",
    },
  ]), {
    ok: false,
    error: "desktop_host_descriptor_drift",
    added: [],
    removed: [],
    invalidSchemas: ["alpha", "beta"],
  })

  assert.deepEqual(checkCodevalancheDesktopHostCapabilityDescriptors(api, [
    {
      ...base,
      path: "alpha",
      requestSchema: "CodevalancheDesktopAlphaRequest",
      responseSchema: "CodevalancheDesktopAlphaResult",
    },
    {
      ...base,
      path: "widened",
      requestSchema: "CodevalancheDesktopWidenedRequest",
      responseSchema: "CodevalancheDesktopWidenedResult",
    },
  ]), {
    ok: false,
    error: "desktop_host_descriptor_drift",
    added: ["beta"],
    removed: ["widened"],
  })
})

test("desktop host descriptor checker refuses full metadata drift against its signature", () => {
  const api = { alpha() {} }
  const descriptor = {
    path: "alpha",
    kind: "command",
    mutability: "read",
    sender: "main_studio_webview",
    origin: "authenticated_loopback_studio",
    failure: "typed_result_or_transport_rejection",
    requestSchema: "CodevalancheDesktopAlphaRequest",
    responseSchema: "CodevalancheDesktopAlphaResult",
  }
  const signature = "ad91aabcf13f2c45dcd55e82fc5109f71d12becf0085d1a73e4b09d234e010c9"

  assert.deepEqual(checkCodevalancheDesktopHostCapabilityDescriptors(api, [descriptor], signature), {
    ok: true,
    methods: ["alpha"],
    concreteMethods: ["alpha"],
    symbolicMethods: [],
  })
  for (const mutation of [
    { sender: "embedded_user_browser" },
    { origin: "untrusted_origin" },
    { kind: "subscription" },
    { mutability: "write" },
    { failure: "fire_and_forget" },
  ]) {
    assert.deepEqual(
      checkCodevalancheDesktopHostCapabilityDescriptors(api, [{ ...descriptor, ...mutation }], signature),
      {
        ok: false,
        error: "desktop_host_descriptor_drift",
        added: [],
        removed: [],
        descriptorSignatureMismatch: true,
      },
    )
  }
})

// PORTED at the 2026-08-30 Electron deletion: the preload died with the shell;
// the LIVING DesktopHost surface is the Tauri bridge
// (desktop/src-tauri/src/desktop-host-bridge.js), and the snapshot moved into
// the shell crate as the contract authority.
test("checked-in desktop host snapshot matches the real Tauri bridge", () => {
  const snapshotPath = path.join(
    process.cwd(),
    "desktop",
    "src-tauri",
    "desktop-host-contract.snapshot.json",
  )
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8")) as {
    version: number
    methods: string[]
    descriptorSignature: string
  }
  const api = loadCodevalancheDesktopHostBridge()

  assert.deepEqual(checkCodevalancheDesktopHostContract(api, snapshot), {
    ok: true,
    methods: snapshot.methods,
  })
  const descriptorResult = checkCodevalancheDesktopHostCapabilityDescriptors(
    api,
    CODEVALANCHE_DESKTOP_HOST_CAPABILITIES,
    snapshot.descriptorSignature,
  )
  // Every method is concrete. This is the ratchet: a method added to the bridge
  // without a characterized schema lands in `symbolicMethods` and fails here, so
  // the surface cannot grow a placeholder again.
  //
  // The count is read off the snapshot rather than written here as a literal.
  // The literal used to say 70 and `f5a5d2c00` added a 71st (`cliUpdates.install`)
  // with its schema, its permission and its signature — so the only thing the
  // number caught was a correctly characterized method arriving. What the
  // snapshot cannot drift past is above: an EXACT method list and the descriptor
  // signature, both of which a real placeholder would break.
  assert.deepEqual(descriptorResult, {
    ok: true,
    methods: snapshot.methods,
    concreteMethods: snapshot.methods,
    symbolicMethods: [],
  })
  assert.equal(descriptorResult.concreteMethods?.length, snapshot.methods.length)
  assert.ok(snapshot.methods.length >= 71, `the host surface lost methods: ${snapshot.methods.length}`)
})

// RETIRED at the 2026-08-30 Electron deletion: "desktop host factory is
// side-effect-free and preload alone imports the renderer runtime" pinned the
// preload/host-api split of a shell that no longer exists. The census must
// still never reach for a shell module, which survives as a source pin here.
test("the census reads the bridge SOURCE and requires no shell module", () => {
  const censusSource = fs.readFileSync(path.join(
    process.cwd(),
    "scripts",
    "codevalanche-desktop-host-contract-census.mjs",
  ), "utf8")
  assert.doesNotMatch(censusSource, /(?:electron|preload)\.cjs/)
  assert.match(censusSource, /desktop-host-bridge\.js/)
})

test("frontend and product libraries do not import desktop transport adapters", () => {
  const roots = ["app", "components", "lib"]
  const extensions = new Set([".cjs", ".js", ".jsx", ".mjs", ".ts", ".tsx"])
  const forbiddenImport = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](?:electron|@tauri-apps\/|[^"']*desktop\/(?:tauri|src-tauri)(?:\/|["'])|[^"']*desktop\/electron\/(?:preload|codevalanche-desktop-host-api)\.cjs)/u
  const violations: string[] = []

  function visit(directory: string) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const candidate = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        visit(candidate)
      } else if (entry.isFile() && extensions.has(path.extname(entry.name))) {
        if (forbiddenImport.test(fs.readFileSync(candidate, "utf8"))) {
          violations.push(path.relative(process.cwd(), candidate).replaceAll("\\", "/"))
        }
      }
    }
  }

  for (const root of roots) visit(path.join(process.cwd(), root))
  assert.deepEqual(violations, [])
})

/**
 * The transport-neutrality guard, EXTENDED rather than relaxed.
 *
 * `codevalanche-desktop-host-external-contract.test.mts` already forbids the
 * strings "electron" and "tauri" anywhere in the central contract file, and that
 * guard is unchanged — the central file still mentions neither.
 *
 * What is new is that the characterization modules under
 * `lib/desktop/host-contract/` now cite BOTH shells: they name the `.cjs`
 * handler each shape was read off, and they name the Tauri adapter that enforces
 * the shape the Electron producer only coerces. Those are provenance and
 * ownership statements in prose, and losing them would make every schema
 * unverifiable. So the rule those modules are held to is the one that actually
 * matters: they may NAME a shell, and they may not IMPORT one.
 *
 * The single declared exception is `desktop/src-tauri/src/commands` — the
 * command-adapter folder Agent B owns. It may be named in prose (a schema says
 * which adapter enforces it) and it is still not importable from here, because a
 * renderer-safe module that pulled in a shell would put a native transport into
 * the browser bundle.
 */
test("host-contract characterization modules name shells but never import one", () => {
  const directory = path.join(process.cwd(), "lib", "desktop", "host-contract")
  const shellImport = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'][^"']*(?:electron|@tauri-apps\/|desktop\/(?:tauri|src-tauri))/u
  const declaredTauriException = "desktop/src-tauri/src/commands"
  const modules = fs.readdirSync(directory).filter((entry) => entry.endsWith(".ts"))
  const violations: string[] = []
  let citingModules = 0

  assert.ok(modules.length >= 11, `expected the characterization modules, saw ${modules.length}`)
  for (const entry of modules) {
    const source = fs.readFileSync(path.join(directory, entry), "utf8")
    if (shellImport.test(source)) violations.push(entry)
    if (/electron|tauri/iu.test(source)) citingModules += 1
    // The exception is declared, not discovered: a module may only reach for the
    // adapter folder by name, and only that one path.
    for (const match of source.match(/desktop\/src-tauri[^\s"'`)]*/gu) ?? []) {
      assert.equal(match, declaredTauriException, `${entry} named an undeclared src-tauri path`)
    }
  }

  assert.deepEqual(violations, [])
  assert.ok(citingModules > 0, "characterization without a named producer is not characterization")
})

test("desktop host census CLI fails closed against checked-in preload drift", () => {
  const result = spawnSync(
    process.execPath,
    [path.join(process.cwd(), "scripts", "codevalanche-desktop-host-contract-census.mjs"), "--check"],
    { cwd: process.cwd(), encoding: "utf8" },
  )

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
  const snapshotMethodCount = (JSON.parse(fs.readFileSync(path.join(
    process.cwd(),
    "desktop",
    "src-tauri",
    "desktop-host-contract.snapshot.json",
  ), "utf8")) as { methods: string[] }).methods.length
  assert.equal(result.stdout, `desktop host contract matches (${snapshotMethodCount} methods)\n`)
})
