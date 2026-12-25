// A TEST runtime pack for the TS drills that drive the REAL engine-control + engine-host binaries (round 2, A1).
//
// Production plans and launches llama-server only from a verified runtime activation: the shipped, source-pinned
// descriptor and a payload closure whose every file is hashed and leased (`runtime_identity_missing` otherwise).
// A drill cannot ship the real llama.cpp payload, and must not weaken that check, so it uses the one seam the
// engine binaries offer for it: a build with the Cargo feature `test-runtime-pack` accepts an activation field
// `testPayload` that attests a substitute payload closure (here: the stand-in for llama-server). The descriptor, its
// pinned digest and the source-profile pin stay the production ones, and closure, size, digest and entrypoint are
// verified on the substitute exactly as on the real payload. A product build refuses any activation carrying
// `testPayload` (`runtime_test_payload_refused`).
//
// The feature binaries are built into their own target directory, so they never overwrite the production
// binaries the satellite registry builds and grades.
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { readCodevalancheRuntimePackDescriptor } from "../../../lib/ai/runtimePackDescriptor.ts"
import { CODEVALANCHE_RUNTIME_PACK_ACTIVATION_FORMAT, pointerPath, writePointer } from "../../../lib/ai/runtimePackPointers.ts"
import { REPO_ROOT, resolveCargoExecutable, runProcessToCompletion } from "../../helpers/rustSatelliteHarness.mts"

const WORKSPACE = path.join(REPO_ROOT, "desktop", "native", "rust", "engine-host")
const TARGET = path.join(WORKSPACE, "target", "test-runtime-pack")
const SHIPPED_DESCRIPTOR = path.join(REPO_ROOT, "desktop", "runtime-packs", "llama-cpp-b12977.codevalanche-runtime-pack.json")
/** The digest hardware-contract pins for the shipped llama.cpp b12977 pack (`source_layout_for_runtime_pack`). */
const PINNED_DESCRIPTOR_SHA256 = "48bc90705d04bd7e6b395727c6555bf5788dbf3f82e4f6b060fccf2df287cf8a"
const BUILDS = [
  ["-p", "codevalanche-engine-control", "-p", "codevalanche-engine-host", "-p", "fake-engine",
    "--features", "codevalanche-engine-control/test-runtime-pack,codevalanche-engine-host/test-runtime-pack"],
  ["-p", "fake-engine", "--example", "scripted-llama-server"],
].map(what => ["build", "--release", "--offline", "--locked", ...what])

export type TestRuntimePackEngine = { control: string; host: string; fakeEngine: string; scriptedLlamaServer: string }

let building: Promise<TestRuntimePackEngine> | null = null

/** Builds (once per process; Cargo is incremental) the engine binaries with the test runtime pack seam. Throws on any failure. */
export function prepareTestRuntimePackEngine(): Promise<TestRuntimePackEngine> {
  building ??= (async () => {
    for (const args of BUILDS) {
      const run = await runProcessToCompletion(resolveCargoExecutable(), args, {
        cwd: WORKSPACE,
        extraEnv: { CARGO_TARGET_DIR: TARGET },
        deadlineMs: 20 * 60_000,
        label: `cargo ${args.join(" ")} (test runtime pack)`,
      })
      if (run.exitCode !== 0) throw new Error(`the test-runtime-pack engine build FAILED (exit ${String(run.exitCode)}):\n${run.log.slice(-6000)}`)
    }
    const exe = (name: string) => path.join(TARGET, "release", `${name}${process.platform === "win32" ? ".exe" : ""}`)
    const built = { control: exe("codevalanche-engine-control"), host: exe("codevalanche-engine-host"), fakeEngine: exe("fake-engine"), scriptedLlamaServer: exe("examples/scripted-llama-server") }
    for (const file of Object.values(built)) if (!fs.existsSync(file)) throw new Error(`the test-runtime-pack build produced no ${file}`)
    return built
  })()
  return building
}

/**
 * Writes `<stateRoot>/runtime-packs/active-<packId>.json` with the product pointer writer, for the SHIPPED descriptor,
 * and the payload directory `<stateRoot>/runtime-packs/payloads/<packId>-r<revision>` holding exactly one file,
 * `entrypoint`, with `content`, attested by `testPayload`. Returns the activation and the entrypoint to name as the
 * llama-server executable, and the descriptor digest a host launch names as `--runtime-descriptor-sha256`.
 */
export function writeTestRuntimePack(stateRoot: string, entrypoint: string, content: string | Buffer): { activation: string; executable: string; descriptorSha256: string } {
  const descriptor = readCodevalancheRuntimePackDescriptor(JSON.parse(fs.readFileSync(SHIPPED_DESCRIPTOR, "utf8")))
  if (!descriptor) throw new Error(`the shipped runtime descriptor is unreadable: ${SHIPPED_DESCRIPTOR}`)
  const descriptorSha256 = crypto.createHash("sha256").update(JSON.stringify(descriptor)).digest("hex")
  if (descriptorSha256 !== PINNED_DESCRIPTOR_SHA256) throw new Error(`the shipped runtime descriptor moved (${descriptorSha256}); re-pin the test pack`)
  const payloadRoot = path.join(stateRoot, "runtime-packs", "payloads", `${descriptor.packId}-r${descriptor.packRevision}`)
  fs.mkdirSync(payloadRoot, { recursive: true })
  const executable = path.join(payloadRoot, entrypoint)
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8")
  fs.writeFileSync(executable, bytes)
  const testPayload = { entrypoint, payload: [{ file: entrypoint, sizeBytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") }] }
  writePointer(stateRoot, descriptor.packId, "active", {
    format: CODEVALANCHE_RUNTIME_PACK_ACTIVATION_FORMAT,
    packId: descriptor.packId,
    packRevision: descriptor.packRevision,
    descriptorSha256,
    payloadRoot,
    activatedAt: "2026-10-14T00:00:00.000Z",
    descriptor,
    testPayload,
  } as Parameters<typeof writePointer>[3])
  return { activation: pointerPath(stateRoot, descriptor.packId, "active"), executable, descriptorSha256 }
}
