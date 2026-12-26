// The fixtures and folders the native Rust tests ask for by name. Without them
// more than a hundred tests stop at "build and set ..." before testing anything.
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const EXE = process.platform === "win32" ? ".exe" : ""
const TEST_ROOTS = ["FN3_TEST_ROOT", "FN6_TEST_ROOT", "SOL_F_PROOF_ROOT"]
const NODES = [
  "CODEVALANCHE_TEST_NODE", "FN3_NODE", "FN3_TEST_NODE", "FN4A_NODE_EXE", "FN4_NODE_EXECUTABLE", "FN6_NODE_EXECUTABLE", "FN7_NODE_EXE", "P16_NODE",
]

/** Names only; a value the caller already set wins. `cargo test` builds the probes named here before any test runs. */
export function rustFleetTestEnvironment({ env, outputDirectory, root, checkoutRoot = root, projectsRoot = root, node = process.execPath, platform = process.platform }) {
  const exe = platform === "win32" ? ".exe" : ""
  const example = name => path.join(outputDirectory, "examples", name + exe)
  return {
    ...Object.fromEntries(TEST_ROOTS.map(name => [name, root])),
    // The conversation tests remove what they create, so they accept only the checkout's own ignored folder.
    FN4_TEST_ROOT: checkoutRoot,
    // The project tests compare with a Node script that reads only this ignored folder of the checkout.
    FN1_TEST_ROOT: projectsRoot,
    ...Object.fromEntries(NODES.map(name => [name, node])),
    ...(platform === "win32" ? { FN3_SYSTEM_ROOT: env.SystemRoot ?? env.SYSTEMROOT } : {}),
    // Cargo's own default, named because some tests put their fixtures there.
    CARGO_TARGET_DIR: path.dirname(outputDirectory),
    FN3_AGENT_HELPER: path.join(outputDirectory, `codevalanche-agent-process-host${exe}`),
    // Node scripts the tests compare with run outside the checkout root, where they would look for it.
    CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH: path.join(outputDirectory, `codevalanche-native-host${exe}`),
    FN3_ACTOR_FIXTURE: example("fn3_actor_probe"),
    FN3_GEMINI_FIXTURE: example("fn3_gemini_probe"),
    FN6_PROCESS_FIXTURE: example("fn6-process-fixture"),
    FN3_METADATA_FAKE_CLI: path.join(root, `metadata-cli${exe}`),
    ...env,
  }
}

/** Builds the one std-only fixture that belongs to no crate, and returns the environment for the workspace's tests. */
export function prepareRustFleetTestEnvironment({ env, outputDirectory, repoRoot, cwd }) {
  const root = mkdtempSync(path.join(env.TEMP || os.tmpdir(), "rust-fleet-"))
  const inCheckout = (tools) => {
    mkdirSync(path.join(repoRoot, tools), { recursive: true })
    return mkdtempSync(path.join(repoRoot, tools, "rust-fleet-"))
  }
  const prepared = rustFleetTestEnvironment({
    env, outputDirectory, root, checkoutRoot: inCheckout(".fn4-tools"), projectsRoot: inCheckout(".fn1-tools"),
  })
  const source = path.join(repoRoot, "tests/fixtures/fn3-agent-runtime/desktop_metadata_fake_cli.rs")
  const built = spawnSync(`rustc${EXE}`, ["--edition=2021", source, "-o", prepared.FN3_METADATA_FAKE_CLI], { cwd, encoding: "utf8", windowsHide: true })
  if (built.status !== 0) throw new Error(`rust-fleet-gate: the metadata fixture did not build\n${built.stderr ?? built.error}`)
  return prepared
}
