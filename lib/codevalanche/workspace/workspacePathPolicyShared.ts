/** Client-safe, context-free workspace path classification. */
const INTERNAL_SEGMENTS = new Set([".git", ".creator", ".codex-run"])
const CREDENTIAL_DIRECTORY_SEGMENTS = new Set([
  "secrets", "credentials", ".ssh", ".aws", ".azure", ".gnupg",
])
const CREDENTIAL_FILE_NAMES = new Set([
  ".envrc", ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".gitconfig",
  ".credentials.json",
])
const ALLOWED_ENV_TEMPLATE_NAMES = new Set([".env.example", ".env.sample", ".env.template"])
// A bare `devices.json` is ordinary project data (IoT/config repos); only the
// app's own paired-device registries are credential stores.
const CREDENTIAL_PATH_SEQUENCES = [
  [".claude", ".credentials.json"],
  [".codex", "auth.json"],
  ["mobile-bridge", "devices.json"],
  [".creator-bridge", "devices.json"],
  [".config", "gcloud"],
  [".config", "gh"],
  [".docker", "config.json"],
  [".kube", "config"],
  [".terraform.d", "credentials.tfrc.json"],
] as const

export function normalizeCodevalancheWorkspaceRelativePath(relativePath: string) {
  // Whitespace is filename data. Trimming it can select a different existing
  // file; unsupported spellings must be refused by validation, never repaired.
  let normalized = relativePath.replace(/\\/g, "/").replace(/\/+/g, "/")
  while (normalized.startsWith("./")) normalized = normalized.slice(2)
  return normalized
}

export function isCodevalancheWorkspaceWritablePath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  return normalized.trim().length > 0 && !hasUnsafePathSyntax(normalized)
}

/** Storage resource identifiers are single segments, including legacy dot spellings. */
export function isCodevalancheWorkspaceResourceId(id: unknown): id is string {
  return typeof id === "string"
    && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(id)
    && !id.includes("..")
    && isCodevalancheWorkspaceWritablePath(id)
}

export function isCodevalancheWorkspaceCredentialOrInternalPath(relativePath: string) {
  // Classification retains the existing conservative credential floor (shared
  // with Rust). Its comparison spelling must never be returned as a file path.
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath.trim())
  const segments = normalized.split("/").filter(Boolean).map((segment) => segment.toLowerCase())
  if (segments.length === 0) return false
  if (segments.some((segment) => INTERNAL_SEGMENTS.has(segment) || CREDENTIAL_DIRECTORY_SEGMENTS.has(segment))) {
    return true
  }
  if (CREDENTIAL_PATH_SEQUENCES.some((sequence) => containsSequence(segments, sequence))) return true
  return segments.some((segment, index) => {
    const isLast = index === segments.length - 1
    if (segment === ".env" || segment.startsWith(".env.")) {
      return !isLast || !ALLOWED_ENV_TEMPLATE_NAMES.has(segment)
    }
    if (CREDENTIAL_FILE_NAMES.has(segment)) return true
    if (/^(?:secret|secrets|credentials)(?:\.[^/]+)+$/.test(segment)) return true
    if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:_[^./]+)?$/.test(segment)) return true
    if (/\.tfstate(?:\.backup)?$/.test(segment)) return true
    return /\.(?:pem|key|p12|pfx|p8|jks|keystore)$/.test(segment)
  })
}

export function isCodevalancheWorkspaceAllowedEnvTemplatePath(relativePath: string) {
  const filename = normalizeCodevalancheWorkspaceRelativePath(relativePath.trim())
    .split("/").filter(Boolean).at(-1)?.toLowerCase()
  return filename !== undefined && ALLOWED_ENV_TEMPLATE_NAMES.has(filename)
}

export function isCodevalancheWorkspaceInternalStatePath(relativePath: string) {
  return normalizeCodevalancheWorkspaceRelativePath(relativePath.trim())
    .split("/").filter(Boolean)
    .some((segment) => INTERNAL_SEGMENTS.has(segment.toLowerCase()))
}

/** Conservative outside-run predicate for browser-rendered changed-path lists. */
export function isCodevalancheWorkspaceClientReadablePath(relativePath: string) {
  return isCodevalancheWorkspaceWritablePath(relativePath)
    && !isCodevalancheWorkspaceCredentialOrInternalPath(relativePath)
}

function containsSequence(segments: string[], sequence: readonly string[]) {
  for (let index = 0; index <= segments.length - sequence.length; index += 1) {
    if (sequence.every((segment, offset) => segments[index + offset] === segment)) return true
  }
  return false
}

/** A segment that names the folder above, also as Windows reads it (dots and spaces at the end
 * of a name are dropped). Two dots inside a name, as in `app/[...slug]`, are only a name. */
export function climbsCodevalancheWorkspacePath(path: string) {
  return path.split(/[\\/]/u).some((segment) => /^[. ]{2,}$/u.test(segment))
}

function hasUnsafePathSyntax(normalized: string) {
  if (
    normalized.length > 240 || normalized.startsWith("/") || climbsCodevalancheWorkspacePath(normalized) ||
    // eslint-disable-next-line no-control-regex -- Control characters are explicitly forbidden in workspace paths.
    /[\u0000-\u001f\u007f-\u009f<>:"|?*]/u.test(normalized) || /%(?:00|2e|2f|5c)/i.test(normalized)
  ) return true
  return normalized.split("/").some((segment) =>
    segment.endsWith(".") || segment.endsWith(" ")
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))
}
