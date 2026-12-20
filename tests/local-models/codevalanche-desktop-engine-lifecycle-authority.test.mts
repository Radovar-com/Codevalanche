import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"

import { CODEVALANCHE_MANAGED_ENGINE_CONTROL_PLANE } from "../../lib/desktop/codevalancheDesktopManagedLocalEngineSidecar.ts"
import {
  CODEVALANCHE_MANAGED_LOCAL_ENGINE_HOST_AUTHORITIES,
  CODEVALANCHE_MANAGED_LOCAL_ENGINE_HOST_SELECTION,
} from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLlamaServerLaunch.ts"

test("engine lifecycle has one executable control-plane authority: Rust, as a constant", () => {
  // The former control-plane selector env accepted exactly this spelling or
  // refused the start; after its retirement (2026-08-18) the control plane is
  // a constant, so an environment variable cannot even try to name another.
  assert.equal(CODEVALANCHE_MANAGED_ENGINE_CONTROL_PLANE, "rust-engine-control")
})

test("the backing-engine host is a constant with no TypeScript or in-process rollback", () => {
  assert.deepEqual(CODEVALANCHE_MANAGED_LOCAL_ENGINE_HOST_AUTHORITIES, ["rust-engine-host"])
  assert.deepEqual(CODEVALANCHE_MANAGED_LOCAL_ENGINE_HOST_SELECTION, {
    engine: "llama-server",
    authority: "rust-engine-host",
    startsRustEngineHost: true,
  })
})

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
  const application = readFileSync("lib/desktop/codevalancheDesktopManagedLocalEngine.ts", "utf8")
  assert.doesNotMatch(application, /startCodevalancheManagedLocalEngineServerForSidecar/)
  assert.doesNotMatch(application, /node:http|ManagedLocalEngineRequest\.ts|ManagedLocalEngineRuntime\.ts/)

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

test("retired Node runtime package probes and timeout policy cannot return", () => {
  const httpSource = readFileSync("lib/desktop/local-models/codevalancheDesktopManagedLocalEngineHttp.ts", "utf8")
  assert.doesNotMatch(httpSource, /resolveNodeLlamaCppVersion|node_modules.*node-llama-cpp/)
  assert.doesNotMatch(httpSource, /redactCodevalancheManagedEngineError/)
  assert.doesNotMatch(
    httpSource,
    /extractChatPrompt|resolveCodevalancheManagedLocalEnginePromptOptions|CodevalancheManagedEnginePromptOptions|sendJson/,
    "the retired Node request runtime must not survive as test-only production code",
  )

  const configSource = readFileSync("lib/desktop/local-models/codevalancheDesktopManagedLocalEngineConfig.ts", "utf8")
  for (const retiredConstant of [
    "CODEVALANCHE_MANAGED_ENGINE_LOAD_TIMEOUT_MS",
    "CODEVALANCHE_MANAGED_ENGINE_CONTEXT_TIMEOUT_MS",
    "CODEVALANCHE_MANAGED_ENGINE_PROMPT_TIMEOUT_MS",
    "CODEVALANCHE_MANAGED_ENGINE_RETRY_AFTER_SECONDS",
    "CODEVALANCHE_MANAGED_ENGINE_STREAM_HEARTBEAT_MS",
  ]) {
    assert.doesNotMatch(
      configSource,
      new RegExp(retiredConstant),
      `${retiredConstant} resurrects Node-owned runtime policy`,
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

  const oldEngine = readFileSync("lib/desktop/local-models/codevalancheDesktopManagedLocalEngineHttp.ts", "utf8")
  assert.doesNotMatch(oldEngine, /\bIncomingMessage\b|\breadJsonBody\b|engine_payload_too_large/)
})

test("Rust is the only managed-engine lock and process-identity writer", () => {
  const stateSource = readFileSync("lib/desktop/local-models/codevalancheDesktopManagedLocalEngineState.ts", "utf8")
  assert.doesNotMatch(
    stateSource,
    /writeCodevalancheManagedLocalEngineLock|getCodevalancheManagedLocalEngineIdentity|engineToken|lockGeneration/,
    "the parent process must not retain the retired Node control-plane identity/lock writer",
  )
  const trustSource = readFileSync("lib/desktop/local-models/codevalancheDesktopManagedLocalEngineTrust.ts", "utf8")
  assert.doesNotMatch(
    trustSource,
    /buildCodevalancheManagedLocalEngineProcessIdentity/,
    "the TypeScript trust door reads and grades the native identity; it does not mint one",
  )
  const rustControlSource = readFileSync(
    "desktop/native/rust/engine-host/codevalanche-engine-control/src/main.rs",
    "utf8",
  )
  assert.match(rustControlSource, /write_engine_lock\(&config, &token, &identity\)/)
  assert.match(rustControlSource, /fn write_engine_lock\(/)
})

test("engine uninstall asks the authenticated Rust authority to reap before storage removal", () => {
  const application = readFileSync("lib/desktop/codevalancheDesktopManagedLocalEngine.ts", "utf8")
  assert.match(application, /sendCodevalancheDesktopLocalAiRuntimeAction\(\{ action: "shutdown" \}\)/)
  assert.doesNotMatch(
    application,
    /sidecar\.kill\("SIGTERM"\)/,
    "a direct signal must not bypass the native shutdown/reap authority",
  )
  const shutdownRequest = application.indexOf('sendCodevalancheDesktopLocalAiRuntimeAction({ action: "shutdown" })')
  const storageRemoval = application.indexOf("await rm(resolveCodevalancheManagedLocalEnginePaths().engineRoot")
  assert.ok(shutdownRequest > 0 && storageRemoval > shutdownRequest)

  const rustControlSource = readFileSync(
    "desktop/native/rust/engine-host/codevalanche-engine-control/src/main.rs",
    "utf8",
  )
  const shutdownArmStart = rustControlSource.indexOf('(\"POST\", \"/shutdown\")')
  const shutdownArm = rustControlSource.slice(shutdownArmStart, shutdownArmStart + 700)
  assert.ok(shutdownArm.indexOf("state.runtime.stop();") < shutdownArm.indexOf("respond_json("))
})
