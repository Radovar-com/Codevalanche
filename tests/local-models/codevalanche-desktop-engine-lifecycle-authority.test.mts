import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"

test("the product graph contains no in-process Node engine server or runtime", () => {
  for (const retired of [
    "lib/ai/llamaServerEngineHost.ts",
    "lib/ai/llamaServerProcessSupervisor.ts",
    "lib/desktop/codevalancheDesktopManagedLocalEngineRequest.ts",
    "lib/desktop/codevalancheDesktopManagedLocalEngineRuntime.ts",
    "lib/desktop/codevalancheDesktopManagedLocalEngineRuntimeControl.ts",
    "lib/desktop/codevalancheDesktopManagedLocalEngineLifecycle.ts",
    "lib/desktop/codevalancheDesktopManagedLocalEngineServer.ts",
  ]) {
    assert.equal(existsSync(retired), false, `${retired} resurrects the retired Node lifecycle authority`)
  }
  const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
    dependencies?: Record<string, string>
  }
  assert.equal(packageJson.dependencies?.["node-llama-cpp"], undefined)
  assert.equal(existsSync("scripts/compact-codevalanche-desktop-standalone-externals.mjs"), false)
  for (const packagingSurface of [
    "next.config.mjs",
    "scripts/stage-next-standalone-static.mjs",
  ]) {
    assert.doesNotMatch(
      readFileSync(packagingSurface, "utf8"),
      /node-llama-cpp|codevalanche-node-llama-runtime/,
      `${packagingSurface} still packages the retired in-process Node engine`,
    )
  }
})

test("the shipped engine alone authorizes and reads bounded request bodies", () => {
  const nativeEngine = readFileSync(
    "desktop/native/rust/engine-host/codevalanche-engine-control/src/main.rs", "utf8",
  )
  assert.match(nativeEngine, /if let Err\(\(status, code\)\) = authorize\(&request, expected_token, anthropic_route\)[\s\S]*?return;[\s\S]*?match \(method\.as_str\(\), url\.as_str\(\)\)/)
  assert.match(nativeEngine, /fn read_json_body\([\s\S]*?\.take\(8 \* 1024 \* 1024\)\.read_to_string/)
  assert.match(nativeEngine, /const MAX_BODY_BYTES: u64 = 8 \* 1024 \* 1024;/)
  assert.match(nativeEngine, /fn read_json_body_checked\([\s\S]*?\.take\(MAX_BODY_BYTES \+ 1\)[\s\S]*?return Err\(BodyRefusal::TooLarge\)/)
})

test("Rust is the only managed-engine lock and process-identity writer", () => {
  const rustControlSource = readFileSync(
    "desktop/native/rust/engine-host/codevalanche-engine-control/src/main.rs",
    "utf8",
  )
  assert.match(rustControlSource, /write_engine_lock\(&config, &token, &identity\)/)
  assert.match(rustControlSource, /fn write_engine_lock\(/)
})

test("the engine's shutdown stops the model runtime before it answers", () => {
  const rustControlSource = readFileSync(
    "desktop/native/rust/engine-host/codevalanche-engine-control/src/main.rs",
    "utf8",
  )
  const shutdownArmStart = rustControlSource.indexOf('(\"POST\", \"/shutdown\")')
  const shutdownArm = rustControlSource.slice(shutdownArmStart, shutdownArmStart + 700)
  assert.ok(shutdownArm.indexOf("state.runtime.stop();") < shutdownArm.indexOf("respond_json("))
})
