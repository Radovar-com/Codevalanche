import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES, planCodevalancheDesktopTauriPayload } from "../../scripts/codevalanche-desktop-tauri-payload.mjs"

test("every accepted installer profile excludes the retired Node server", () => {
  for (const profile of CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES) {
    const plan = planCodevalancheDesktopTauriPayload(profile)
    for (const destination of Object.values(plan.resources).filter(Boolean)) {
      assert.doesNotMatch(destination, /runtime\/node|\.next\/standalone|app\/desktop\/bridge/, profile)
    }
  }
})

test("the full product alias has the same Rust and static resources as native", () => {
  const destinations = profile => Object.values(planCodevalancheDesktopTauriPayload(profile).resources).filter(Boolean).sort()
  assert.deepEqual(destinations("full"), destinations("native"))
  assert.ok(destinations("native").includes("resources/runtime/cli-update/"))
  assert.ok(destinations("native").includes("resources/app/studio-static/"))
})

// Owner, 9 Nov 2026: 1.1.43 read no reply aloud. The natural voice (and the
// speech detector) load ONNX Runtime from the path the shell pins; retiring the
// Next standalone took the only copy out of the installer.
test("every profile ships ONNX Runtime where the voice host loads it from", async () => {
  const { readFileSync, existsSync } = await import("node:fs")
  const path = await import("node:path")
  const payload = await import("../../scripts/codevalanche-desktop-tauri-payload.mjs")
  const host = readFileSync(new URL("../../desktop/src-tauri/src/native_fn4_standalone.rs", import.meta.url), "utf8")
  assert.match(host, /\.join\("runtime\/onnxruntime"\)\s*\.join\(target\)\s*\.join\("lib"\)\s*\.join\(library\)/)
  assert.match(host, /"x86_64-pc-windows-msvc"/)
  assert.match(host, /"onnxruntime\.dll"/)
  assert.equal(payload.CODEVALANCHE_DESKTOP_ONNXRUNTIME_DESTINATION, "resources/runtime/onnxruntime/x86_64-pc-windows-msvc/lib/onnxruntime.dll")
  for (const profile of CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES) {
    const plan = planCodevalancheDesktopTauriPayload(profile)
    assert.equal(plan.resources[payload.CODEVALANCHE_DESKTOP_ONNXRUNTIME_SOURCE], payload.CODEVALANCHE_DESKTOP_ONNXRUNTIME_DESTINATION, profile)
  }
  // The pinned dependency carries the library the map names.
  const source = path.resolve(payload.CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PATHS.srcTauriDir, payload.CODEVALANCHE_DESKTOP_ONNXRUNTIME_SOURCE)
  assert.ok(existsSync(source), source)
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
  assert.ok(host.includes(`libonnxruntime.${pkg.dependencies["onnxruntime-node"]}.dylib`), "the shell and package.json pin the same ONNX Runtime")
})
