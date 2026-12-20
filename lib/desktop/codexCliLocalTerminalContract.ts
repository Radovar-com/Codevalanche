/** Qualified by codevalanche-codex-native-local-terminal-replay.test.mts.
 * A harness update needs its own replay; a version string alone is not proof.
 *
 * Every literal below is mirrored by the engine-control facade
 * (`facade_terminal.rs`, `facade_responses.rs`); the parity test
 * `codevalanche-codex-local-terminal-contract.test.mts` reads both sides.
 */
export const CODEX_LOCAL_TERMINAL_CONTRACT_VERSION = "v1"
export const CODEX_LOCAL_TERMINAL_QUALIFIED_CODEX_VERSION = "0.156.1"
export const CODEX_LOCAL_TERMINAL_QUALIFIED_CODEX_SHA256 = "70bcb05f9bf1a4e7306edd0cd1b57d02af3267ad02a34b26f45c8c4bb20a3301"
/** Consumer wire compatibility only; runtime-pack trust is checked separately. */
const REPLAYED_CODEX_BINARIES: Readonly<Record<string, string>> = Object.freeze({
  [CODEX_LOCAL_TERMINAL_QUALIFIED_CODEX_VERSION]: CODEX_LOCAL_TERMINAL_QUALIFIED_CODEX_SHA256,
  "0.162.1": "dd13bdb162a184fa04039488b234a8258ef9b76f84e926c505d5742b19249a6a",
})
export const CODEX_LOCAL_TERMINAL_CONTRACT_HEADER = "X-Codevalanche-Terminal-Contract"
export const CODEX_LOCAL_TERMINAL_CODEX_VERSION_HEADER = "X-Codevalanche-Codex-Version"
export const CODEX_LOCAL_TERMINAL_CODEX_SHA256_HEADER = "X-Codevalanche-Codex-Sha256"

export function qualifyCodexLocalTerminalRuntime(runtime: { readonly version: string; readonly sha256: string } | null | undefined):
  { readonly codexVersion: string; readonly codexSha256: string } | undefined {
  return runtime && Object.hasOwn(REPLAYED_CODEX_BINARIES, runtime.version) && runtime.sha256 === REPLAYED_CODEX_BINARIES[runtime.version]
    ? { codexVersion: runtime.version, codexSha256: runtime.sha256 } : undefined
}

export type CodexLocalTerminalContractTrace =
  | { readonly terminalContract: "qualified"; readonly codexVersion: string }
  | { readonly terminalContract: "unqualified"; readonly reason: "runtime_unverified" | "codex_version_not_replayed" | "codex_binary_not_replayed" | "instance_binding_missing"; readonly codexVersion: string | null }

/**
 * What the run-trace records at spawn for a managed-local run: whether the
 * honest-ending contract is on and, if it is not, why. A harness update that
 * was not replayed falls back to the native ending, and this line is where
 * that becomes visible instead of silent.
 */
export function describeCodexLocalTerminalContract(
  runtime: { readonly version: string; readonly sha256: string } | null | undefined,
  instanceBound: boolean,
): CodexLocalTerminalContractTrace {
  const codexVersion = typeof runtime?.version === "string" && /^[0-9A-Za-z.+-]{1,40}$/u.test(runtime.version) ? runtime.version : null
  if (!runtime) return { terminalContract: "unqualified", reason: "runtime_unverified", codexVersion }
  if (!Object.hasOwn(REPLAYED_CODEX_BINARIES, runtime.version)) return { terminalContract: "unqualified", reason: "codex_version_not_replayed", codexVersion }
  if (!qualifyCodexLocalTerminalRuntime(runtime)) return { terminalContract: "unqualified", reason: "codex_binary_not_replayed", codexVersion }
  if (!instanceBound) return { terminalContract: "unqualified", reason: "instance_binding_missing", codexVersion }
  return { terminalContract: "qualified", codexVersion: runtime.version }
}

/** The facade's honest-ending code for an answer cut by the requested output cap. */
export const CODEX_LOCAL_ANSWER_INCOMPLETE = "codevalanche_local_answer_incomplete"
/** The facade's wire code when the loaded WINDOW bound the cut. Codex maps it to
 * its typed `contextWindowExceeded`, which is what keeps native compaction. */
export const CODEX_LOCAL_CONTEXT_FILLED_WIRE_CODE = "context_length_exceeded"
