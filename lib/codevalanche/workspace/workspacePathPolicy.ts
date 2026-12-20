import { isCodevalancheWorkspaceAgentUnrestrictedPathRun } from "./workspaceAgentPathAuthorityContext.ts"
import {
  isCodevalancheWorkspaceCredentialOrInternalPath,
  isCodevalancheWorkspaceInternalStatePath,
  isCodevalancheWorkspaceWritablePath,
  normalizeCodevalancheWorkspaceRelativePath,
} from "./workspacePathPolicyShared.ts"

export {
  isCodevalancheWorkspaceAllowedEnvTemplatePath,
  isCodevalancheWorkspaceCredentialOrInternalPath,
  isCodevalancheWorkspaceWritablePath,
  normalizeCodevalancheWorkspaceRelativePath,
} from "./workspacePathPolicyShared.ts"

export const CODEVALANCHE_WORKSPACE_KNOWLEDGE_ROOTS = ["docs/specs/"] as const

const WORKSPACE_WRITABLE_ROOTS = [
  "app/",
  "components/",
  "lib/",
  "src/",
  ...CODEVALANCHE_WORKSPACE_KNOWLEDGE_ROOTS,
] as const
const WORKSPACE_WRITABLE_FILES = new Set([
  "README.md",
  "package.json",
  "next.config.ts",
  "tsconfig.json",
])
const BOOTSTRAP_WRITABLE_FILES = new Set([
  ...WORKSPACE_WRITABLE_FILES,
  ".gitignore",
  "next-env.d.ts",
])
const BOOTSTRAP_WRITABLE_ROOTS = [
  ...WORKSPACE_WRITABLE_ROOTS,
  "docs/",
] as const
/**
 * Root toolchain configs used to sit here, requiring reviewed-diff approval
 * before any direct agent write. The owner removed that gate on 2026-08-12
 * 10:42 EEST (recorded verbatim in WO-RUST-LOCAL-ENGINE-R1 §LM-G): a project's
 * package.json/tsconfig/next.config/README are ordinary project files, for
 * every model, exactly as an external harness treats them.
 *
 * The set stays as the seam — emptied, not deleted — because the reviewed-diff
 * and knowledge-page doors below still ask this question, and a future
 * owner-recorded protection belongs here rather than in a new parallel list.
 * What protects the USER'S DATA (secrets, credentials, internal state) is a
 * different predicate entirely: `isCodevalancheWorkspaceCredentialOrInternalPath`,
 * untouched by the ruling and still consulted on every branch below.
 */
const WORKSPACE_AGENT_PROTECTED_FILES = new Set<string>()

const WORKSPACE_AGENT_PROTECTED_ROOTS = [
  ...CODEVALANCHE_WORKSPACE_KNOWLEDGE_ROOTS,
] as const

export const AGENT_PROTECTED_SECRET_PATH_REASON =
  "Secret/credential and internal workspace state files (.env*, secrets/, credential dotfiles, private keys, cloud/SSH config, .git/, .creator/, .codex-run/) are protected from agent access."
export const WORKSPACE_INTERNAL_STATE_PATH_REASON =
  "Internal workspace state files (.git/, .creator/, .codex-run/) cannot be mutated as project files."

export const AGENT_PROTECTED_PATH_REASON =
  "Knowledge pages under docs/specs are human-writable only. Agents must use a dedicated knowledge-page tool."
/**
 * Retained for the reviewed-diff reader's message vocabulary. No path reaches
 * it today: the root-config gate it described was removed by the owner ruling
 * of 2026-08-12 10:42 EEST (WO §LM-G).
 */
export const AGENT_PROTECTED_CONFIG_PATH_REASON =
  "Workspace root config files require reviewed diff approval before apply. Direct agent writes cannot modify package.json, next.config.ts, tsconfig.json, or README.md."
export function assertCodevalancheWorkspaceWritablePath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  if (!isCodevalancheWorkspaceWritablePath(normalized)) {
    throw new Error(`Workspace path is outside the agent writable surface: ${relativePath}`)
  }

  return normalized
}

export function isCodevalancheWorkspaceBootstrapWritablePath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  if (!isCodevalancheWorkspaceWritablePath(normalized)) {
    return false
  }

  return (
    BOOTSTRAP_WRITABLE_FILES.has(normalized) ||
    BOOTSTRAP_WRITABLE_ROOTS.some((root) => normalized.startsWith(root))
  )
}

export function assertCodevalancheWorkspaceBootstrapWritablePath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  if (!isCodevalancheWorkspaceBootstrapWritablePath(normalized)) {
    throw new Error(`Workspace path is outside the bootstrap writable surface: ${relativePath}`)
  }

  return normalized
}

export function isCodevalancheWorkspaceAgentProtectedPath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  return (
    WORKSPACE_AGENT_PROTECTED_FILES.has(normalized) ||
    isCodevalancheWorkspaceAgentGuardedSensitivePath(normalized) ||
    WORKSPACE_AGENT_PROTECTED_ROOTS.some((root) => normalized.startsWith(root))
  )
}

/**
 * LM-I (owner ruling 2026-08-12, WO §LM-I): the permission mode IS the barrier.
 *
 * `isCodevalancheWorkspaceCredentialOrInternalPath` keeps answering what a path IS —
 * that fact does not change with a setting, and non-agent surfaces (export,
 * upload boundaries, reviewed-diff hard blocks) keep reading it directly.
 * THIS function answers what the CURRENT RUN may do with such a path, which is
 * the user's question: under Full access the user has said "act without asking
 * me", so the run reaches its own files; under ask/edit/plan — and outside any
 * run scope at all — the pre-ruling protection stands, fail-closed.
 */
export function isCodevalancheWorkspaceAgentGuardedSensitivePath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  if (!isCodevalancheWorkspaceCredentialOrInternalPath(normalized)) return false
  return !isCodevalancheWorkspaceAgentUnrestrictedPathRun()
}

export function getCodevalancheWorkspaceAgentProtectedPathReason(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  if (isCodevalancheWorkspaceCredentialOrInternalPath(normalized)) {
    return AGENT_PROTECTED_SECRET_PATH_REASON
  }
  if (WORKSPACE_AGENT_PROTECTED_FILES.has(normalized)) {
    return AGENT_PROTECTED_CONFIG_PATH_REASON
  }
  if (CODEVALANCHE_WORKSPACE_KNOWLEDGE_ROOTS.some((root) => normalized.startsWith(root))) {
    return AGENT_PROTECTED_PATH_REASON
  }
  return null
}

export function isCodevalancheWorkspaceKnowledgePagePath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  return CODEVALANCHE_WORKSPACE_KNOWLEDGE_ROOTS.some((root) => normalized.startsWith(root))
}

export function isCodevalancheWorkspaceAgentWritablePath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  return (
    isCodevalancheWorkspaceWritablePath(normalized) &&
    !isCodevalancheWorkspaceAgentProtectedPath(normalized)
  )
}

export function isCodevalancheWorkspaceAgentReadablePath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  return (
    isCodevalancheWorkspaceWritablePath(normalized) &&
    !isCodevalancheWorkspaceAgentGuardedSensitivePath(normalized)
  )
}

export function assertCodevalancheWorkspaceAgentReadablePath(relativePath: string) {
  const normalized = assertCodevalancheWorkspaceWritablePath(relativePath)
  if (isCodevalancheWorkspaceAgentGuardedSensitivePath(normalized)) {
    throw new Error(`${AGENT_PROTECTED_SECRET_PATH_REASON} Path: ${normalized}`)
  }
  return normalized
}

export function isCodevalancheWorkspaceProjectMutationPath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  return (
    isCodevalancheWorkspaceWritablePath(normalized)
    && !isCodevalancheWorkspaceAgentGuardedSensitivePath(normalized)
  )
}

export function assertCodevalancheWorkspaceProjectMutationPath(relativePath: string) {
  const normalized = assertCodevalancheWorkspaceWritablePath(relativePath)
  // Internal state stays refused even under Full access: `.git/`, `.creator/`
  // and `.codex-run/` are Codevalanche's own bookkeeping for THIS run, and a run
  // rewriting the ledger it is being recorded in is not freedom, it is a
  // corrupted receipt. A user who wants git surgery gets it through the
  // terminal, which Full access already grants.
  if (isCodevalancheWorkspaceInternalStatePath(normalized)) {
    throw new Error(`${WORKSPACE_INTERNAL_STATE_PATH_REASON} Path: ${normalized}`)
  }
  if (isCodevalancheWorkspaceAgentGuardedSensitivePath(normalized)) {
    throw new Error(`${AGENT_PROTECTED_SECRET_PATH_REASON} Path: ${normalized}`)
  }
  return normalized
}

export function isCodevalancheWorkspaceReviewedDiffHardBlockedPath(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  return (
    isCodevalancheWorkspaceCredentialOrInternalPath(normalized) ||
    WORKSPACE_AGENT_PROTECTED_ROOTS.some((root) => normalized.startsWith(root))
  )
}

export function getCodevalancheWorkspaceReviewedDiffHardBlockReason(relativePath: string) {
  const normalized = normalizeCodevalancheWorkspaceRelativePath(relativePath)
  if (isCodevalancheWorkspaceCredentialOrInternalPath(normalized)) {
    return AGENT_PROTECTED_SECRET_PATH_REASON
  }
  if (CODEVALANCHE_WORKSPACE_KNOWLEDGE_ROOTS.some((root) => normalized.startsWith(root))) {
    return AGENT_PROTECTED_PATH_REASON
  }
  return null
}

export function assertCodevalancheWorkspaceAgentWritablePath(relativePath: string) {
  const normalized = assertCodevalancheWorkspaceWritablePath(relativePath)
  const protectedReason = getCodevalancheWorkspaceAgentProtectedPathReason(normalized)
  if (protectedReason) {
    throw new Error(`${protectedReason} Path: ${normalized}`)
  }
  return normalized
}
