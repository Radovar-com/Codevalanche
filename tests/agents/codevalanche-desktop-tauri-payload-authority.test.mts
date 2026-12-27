import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import * as tauriPayload from "../../scripts/codevalanche-desktop-tauri-payload.mjs"
import { verifyCodevalancheDesktopTauriArtifact } from "../../scripts/verify-codevalanche-desktop-tauri-artifact.mjs"

const HARNESS_TRUSTED_KEYS = "codevalanche-harness-manifest-trusted-keys.json"
test("transition payload carries the separate harness signing public key",()=>{
  const packKey=crypto.createPublicKey(fs.readFileSync("desktop/runtime-packs/codevalanche-pack-signing-public.pem","utf8")).export({type:"spki",format:"der"})
  const list=JSON.parse(fs.readFileSync(`desktop/runtime-packs/${HARNESS_TRUSTED_KEYS}`,"utf8"))
  for(const key of list.keys) assert.equal(crypto.createPublicKey(key.publicKeyPem).export({type:"spki",format:"der"}).equals(packKey),false,`${key.id} reuses the runtime-pack signing key`)
})

test("the payload ships the harness trusted-key list and no lone harness key", async ()=>{
  const map=tauriPayload.CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP as Record<string,string>
  assert.equal(map[`../runtime-packs/${HARNESS_TRUSTED_KEYS}`],`resources/runtime-packs/${HARNESS_TRUSTED_KEYS}`)
  assert.equal(Object.keys(map).some(source=>source.includes("codevalanche-harness-manifest-public.pem")),false,"a second trust source next to the list")
  assert.equal(fs.existsSync("desktop/runtime-packs/codevalanche-harness-manifest-public.pem"),false)
  const {parseCodevalancheHarnessManifestTrustedKeys}=await import("../../lib/desktop/codevalancheDesktopHarnessManifest.ts")
  const keys=parseCodevalancheHarnessManifestTrustedKeys(fs.readFileSync(`desktop/runtime-packs/${HARNESS_TRUSTED_KEYS}`,"utf8"))
  // The key that signed every recommendation so far stays trusted: dropping it
  // would strand each installed high-water record (see the list's rotation rule).
  const owner=keys.find(key=>key.role==="owner"&&crypto.createPublicKey(key.publicKeyPem).export({type:"spki",format:"der"}).toString("base64")==="MCowBQYDK2VwAyEAhMG2Kj2yZZBHMIqj1hr/iB1DRfGRMB09NnhvTRJ0mE0=")
  assert.ok(owner,"the 2026-10-09 owner key left the trusted list")
})

const ONNX_ALIAS = "onnxruntime-node-a1b2c3"
const ONNX_PAIRS = ["darwin/arm64", "darwin/x64", "linux/arm64", "linux/x64", "win32/arm64", "win32/x64"]

function nativeFixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-onnx-payload-"))
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    fs.rmSync(root, { recursive: true, force: true })
  })
  return root
}

function fixtureFile(root: string, relative: string, content = "fixture") {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function nativePackage(root: string, location: string, pairs: readonly string[]) {
  fixtureFile(root, `${location}/package.json`, "{}")
  for (const pair of pairs) {
    fixtureFile(root, `${location}/bin/napi-v6/${pair}/onnxruntime_binding.node`)
    if (pair.startsWith("win32/")) fixtureFile(root, `${location}/bin/napi-v6/${pair}/onnxruntime.dll`)
  }
}

test("artifact verification independently rejects foreign ONNX native bindings", t => {
  const root = nativeFixture(t)
  nativePackage(root, `node_modules/${ONNX_ALIAS}`, ONNX_PAIRS)
  const report = verifyCodevalancheDesktopTauriArtifact({ root, expectRuntimePacks: false })
  assert.equal(report.ok, false)
  assert.ok(report.errors.includes("tauri_artifact_foreign_native_binding"), report.errors.join("\n"))
})

test("artifact verification rejects a second ONNX package while a single target alias stays valid", t => {
  const root = nativeFixture(t)
  nativePackage(root, `node_modules/${ONNX_ALIAS}`, [`${process.platform}/${process.arch}`])
  const clean = verifyCodevalancheDesktopTauriArtifact({ root, expectRuntimePacks: false })
  assert.equal(clean.ok, true, clean.errors.join("\n"))
  nativePackage(root, "node_modules/onnxruntime-node", [`${process.platform}/${process.arch}`])
  const duplicate = verifyCodevalancheDesktopTauriArtifact({ root, expectRuntimePacks: false })
  assert.equal(duplicate.ok, false)
  assert.ok(duplicate.errors.includes("tauri_artifact_duplicate_native_package"), duplicate.errors.join("\n"))
})

function stageFixture(root: string, stage = path.join(root, "stage"), mode = "") {
  const env = { ...process.env }
  if(stage==="DEFAULT") delete env.CODEVALANCHE_DESKTOP_TAURI_APP_STAGE_DIR
  else env.CODEVALANCHE_DESKTOP_TAURI_APP_STAGE_DIR=stage
  const source=path.join(root,"source")
  fixtureFile(source,"runtime-shared/creator-desktop-auth-config.json",'{"native":true}')
  fixtureFile(source,"release-history.generated.json",'{"versions":[]}')
  for(const relative of ["runtime.cjs","runtime.mjs","source.ts",".env.local"]) fixtureFile(source,relative)
  const output = execFileSync(process.execPath, ["--experimental-test-module-mocks",path.resolve("tests/_helpers/codevalancheTauriNativeFixture.mjs"),
    path.resolve("scripts/codevalanche-desktop-tauri-payload.mjs"), source, mode],
    { env, encoding: "utf8", windowsHide: true, timeout: 30_000 })
  return JSON.parse(output)
}

test("native staging keeps JSON data byte-identical without JavaScript runtime leaves", t => {
  const root = nativeFixture(t), result = stageFixture(root)
  assert.equal(result.ok, true, result.error)
  const source = path.join(root,"source/runtime-shared/creator-desktop-auth-config.json")
  const staged = path.join(result.destination, "runtime-shared/creator-desktop-auth-config.json")
  assert.ok(fs.readFileSync(staged).equals(fs.readFileSync(source)))
  assert.equal(fs.statSync(staged).ino, fs.statSync(source).ino)
  const files = fs.readdirSync(result.destination, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  assert.ok(files.length > 0)
  assert.ok(files.every(entry => path.extname(entry.name) === ".json"))
})

test("native app payload cleanup removes owned stages and preserves the configured parent", t => {
  const root = nativeFixture(t), result = stageFixture(root, path.join(root, "stage"), "cleanup")
  assert.equal(result.ok, true, result.error)
  assert.equal(result.cleaned, true)
  assert.equal(result.parentExists, true)
  assert.ok(fs.existsSync(path.join(root,"source/runtime-shared/creator-desktop-auth-config.json")))
})

test('independent builds do not share their default app staging directory', () => {
  const env = {...process.env}
  delete env.CODEVALANCHE_DESKTOP_TAURI_APP_STAGE_DIR
  const script = 'import { CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP as map } from "./scripts/codevalanche-desktop-tauri-payload.mjs"; console.log(Object.keys(map).find(key=>key.endsWith("native-lib-desktop/")))'
  const read = () => execFileSync(process.execPath,['--input-type=module','-e',script],{env,encoding:'utf8'}).trim()
  assert.notEqual(read(),read())
})

test("default native app cleanup removes its owned temporary container", t => {
  const root = nativeFixture(t), result = stageFixture(root, "DEFAULT", "cleanup")
  assert.equal(result.ok, true, result.error)
  assert.equal(result.cleaned, true)
  assert.equal(result.parentExists, false)
})

test("the window controls are found after more language chunks than one language ever had", t => {
  const root = nativeFixture(t), chunks = "resources/app/studio-static/_next/static/chunks"
  fixtureFile(root, `${chunks}/1-language.js`, "x".repeat(30 * 1024 * 1024))
  fixtureFile(root, `${chunks}/2-studio.js`, "other code")
  const missing = () => verifyCodevalancheDesktopTauriArtifact({ root, expectRuntimePacks: false }).errors.some(error => error.startsWith("tauri_artifact_ui_marker_"))
  assert.equal(missing(), true, "a build without the component is still refused")
  fixtureFile(root, `${chunks}/2-studio.js`, "codevalanche-window-controls")
  assert.equal(missing(), false)
})
