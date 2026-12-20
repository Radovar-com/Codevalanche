/**
 * The chat-template override a catalog entry may bind to its exact GGUF digest
 * (R16 / H-L10B-08).
 *
 * WHY IT EXISTS. llama-server's `--jinja` renders a request's `tools` through
 * the MODEL'S own template, and the template embedded in
 * DeepSeek-R1-Distill-Qwen-14B never reads `tools`: every tool a harness sent
 * was gone before the model saw its prompt. Owner decision D1(a) keeps the
 * model agentic; the repair is format fidelity — llama.cpp's own
 * `llama-cpp-deepseek-r1.jinja` at the engine's tag, vendored byte-for-byte in
 * `desktop/chat-templates/`, shipped at `resources/runtime/chat-templates/`.
 * It is the model's format rendered by the engine: no instruction of ours, no
 * filtering, no refusal.
 *
 * BOUND TO BYTES, NEVER TO A TAG. `ggufSha256` names the artifact digest the
 * template belongs to, and a launch applies it only when the verified digest of
 * the bytes it loads is that digest. An import, or a superseded install, under
 * the same tag inherits nothing.
 *
 * Dependency-free on purpose: the catalog's schema gate imports the validator,
 * and the launch side imports the catalog, so this module must import neither.
 */

export type CodevalancheDesktopLocalAiChatTemplateOverride = {
  /** The GGUF artifact digest this template is bound to. */
  readonly ggufSha256: string
  /** A bare file name inside the shipped chat-template directory. */
  readonly file: string
  /** SHA-256 of the exact template bytes — the pin the engine host re-checks. */
  readonly sha256: string
  /** Where the bytes came from, pinned to an immutable upstream revision. */
  readonly source: {
    readonly repository: string
    readonly tag: string
    readonly commit: string
    readonly path: string
    readonly url: string
  }
  /** The licence the vendored file ships under, vendored beside it. */
  readonly license: {
    readonly id: string
    readonly file: string
    readonly sha256: string
  }
}

export type CodevalancheDesktopLocalAiChatTemplateOverrideViolation =
  | "chat_template_override_not_bound_to_gguf"
  | "invalid_chat_template_override_file"
  | "invalid_chat_template_override_sha256"
  | "missing_chat_template_override_source"
  | "missing_chat_template_override_license"

const SHA256 = /^[a-f0-9]{64}$/u
const GIT_COMMIT = /^[a-f0-9]{40}$/u

function isBareFileName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value !== "." && value !== ".."
    && !/[\\/:\0]/u.test(value)
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

/**
 * Structural check of an entry's override, read through untyped indexing so a
 * mutated or parsed record is caught rather than compiled away. Absent is
 * legal — most models render tools with their own template.
 */
export function findCodevalancheDesktopLocalAiChatTemplateOverrideViolations(
  gguf: Readonly<Record<string, unknown>>,
): readonly CodevalancheDesktopLocalAiChatTemplateOverrideViolation[] {
  const override = gguf.chatTemplateOverride as Record<string, unknown> | undefined
  if (override === undefined) return []
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    return ["chat_template_override_not_bound_to_gguf"]
  }
  const violations: CodevalancheDesktopLocalAiChatTemplateOverrideViolation[] = []
  if (typeof override.ggufSha256 !== "string" || !SHA256.test(override.ggufSha256)
    || override.ggufSha256 !== gguf.sha256) {
    violations.push("chat_template_override_not_bound_to_gguf")
  }
  if (!isBareFileName(override.file)) violations.push("invalid_chat_template_override_file")
  if (typeof override.sha256 !== "string" || !SHA256.test(override.sha256)) {
    violations.push("invalid_chat_template_override_sha256")
  }
  const source = override.source as Record<string, unknown> | undefined
  if (!source || typeof source !== "object" || !isNonEmpty(source.repository) || !isNonEmpty(source.tag)
    || typeof source.commit !== "string" || !GIT_COMMIT.test(source.commit)
    || !isNonEmpty(source.path) || typeof source.url !== "string" || !source.url.startsWith("https://")) {
    violations.push("missing_chat_template_override_source")
  }
  const license = override.license as Record<string, unknown> | undefined
  if (!license || typeof license !== "object" || !isNonEmpty(license.id) || !isBareFileName(license.file)
    || typeof license.sha256 !== "string" || !SHA256.test(license.sha256)) {
    violations.push("missing_chat_template_override_license")
  }
  return violations
}
