import assert from "node:assert/strict"
import test from "node:test"

import {
  AGENT_PROTECTED_PATH_REASON,
  AGENT_PROTECTED_SECRET_PATH_REASON,
  WORKSPACE_INTERNAL_STATE_PATH_REASON,
  assertCodevalancheWorkspaceBootstrapWritablePath,
  assertCodevalancheWorkspaceAgentReadablePath,
  assertCodevalancheWorkspaceProjectMutationPath,
  assertCodevalancheWorkspaceAgentWritablePath,
  assertCodevalancheWorkspaceWritablePath,
  isCodevalancheWorkspaceBootstrapWritablePath,
  isCodevalancheWorkspaceKnowledgePagePath,
  isCodevalancheWorkspaceAgentProtectedPath,
  isCodevalancheWorkspaceAgentReadablePath,
  isCodevalancheWorkspaceProjectMutationPath,
  isCodevalancheWorkspaceAgentWritablePath,
  isCodevalancheWorkspaceReviewedDiffHardBlockedPath,
  isCodevalancheWorkspaceWritablePath,
  normalizeCodevalancheWorkspaceRelativePath,
} from "../../lib/codevalanche/workspace/workspacePathPolicy.ts"
import { isCodevalancheWorkspaceClientReadablePath } from "../../lib/codevalanche/workspace/workspacePathPolicyShared.ts"

test("writable path policy accepts any safe relative path and rejects only unsafe escapes", () => {
  assert.equal(isCodevalancheWorkspaceWritablePath("app/page.tsx"), true)
  assert.equal(isCodevalancheWorkspaceWritablePath("components/Button.tsx"), true)
  assert.equal(isCodevalancheWorkspaceWritablePath("lib/utils.ts"), true)
  assert.equal(isCodevalancheWorkspaceWritablePath("docs/specs/my-spec.md"), true)
  assert.equal(isCodevalancheWorkspaceWritablePath("docs/specs/my-spec/index.md"), true)
  assert.equal(isCodevalancheWorkspaceKnowledgePagePath("docs/specs/my-spec.md"), true)
  assert.equal(isCodevalancheWorkspaceWritablePath("README.md"), true)
  assert.equal(isCodevalancheWorkspaceWritablePath("package.json"), true)

  // Freeform builder: any safe relative path is writable, regardless of root or extension.
  assert.equal(isCodevalancheWorkspaceWritablePath(".env"), true)
  assert.equal(isCodevalancheWorkspaceWritablePath("docs/random/other.md"), true)
  assert.equal(isCodevalancheWorkspaceWritablePath("docs/specs"), true)

  // Only genuinely unsafe shapes (traversal, absolute, empty) remain rejected.
  assert.equal(isCodevalancheWorkspaceWritablePath("../escape.ts"), false)
  assert.equal(isCodevalancheWorkspaceWritablePath("/etc/passwd"), false)
  assert.equal(isCodevalancheWorkspaceWritablePath(""), false)
})

test("browser changed-path filtering matches the fail-closed server policy outside a run", () => {
  for (const candidate of [
    "app/page.tsx",
    "docs/specs/plan.md",
    ".env",
    ".env.example",
    "nested/secrets/token.txt",
    ".git/config",
    ".creator/workspace.json",
    "../escape.ts",
    "C:/absolute.txt",
  ]) {
    assert.equal(
      isCodevalancheWorkspaceClientReadablePath(candidate),
      isCodevalancheWorkspaceAgentReadablePath(candidate),
      candidate,
    )
  }
})

test("docs/specs paths are human-writable but agent-protected", () => {
  const specPath = "docs/specs/my-spec/index.md"
  const specFile = "docs/specs/foo.md"

  for (const candidate of [specPath, specFile]) {
    assert.equal(isCodevalancheWorkspaceWritablePath(candidate), true)
    assert.equal(isCodevalancheWorkspaceKnowledgePagePath(candidate), true)
    assert.equal(isCodevalancheWorkspaceAgentProtectedPath(candidate), true)
    assert.equal(isCodevalancheWorkspaceAgentWritablePath(candidate), false)
  }

  const normalized = assertCodevalancheWorkspaceWritablePath(specPath)
  assert.equal(normalized, specPath)

  assert.throws(
    () => assertCodevalancheWorkspaceAgentWritablePath(specPath),
    (error) =>
      error instanceof Error && error.message.includes(AGENT_PROTECTED_PATH_REASON),
  )
})

test("non-docs/specs writable paths stay agent-writable", () => {
  const appPath = "app/page.tsx"
  const libPath = "lib/utils.ts"

  for (const candidate of [appPath, libPath]) {
    assert.equal(isCodevalancheWorkspaceWritablePath(candidate), true)
    assert.equal(isCodevalancheWorkspaceAgentProtectedPath(candidate), false)
    assert.equal(isCodevalancheWorkspaceAgentWritablePath(candidate), true)
    assert.equal(assertCodevalancheWorkspaceAgentWritablePath(candidate), candidate)
  }
})

test("LM-G: root project files are directly agent-writable", () => {
  // Owner ruling 2026-08-12 10:42 EEST (WO §LM-G) removed the reviewed-diff
  // gate on root toolchain configs for every model. They remain ordinary
  // writable, bootstrap-writable, and never reviewed-diff hard-blocked.
  const configPaths = ["README.md", "package.json", "next.config.ts", "tsconfig.json", ".gitignore", "next-env.d.ts"]

  for (const candidate of configPaths) {
    assert.equal(isCodevalancheWorkspaceWritablePath(candidate), true)
    assert.equal(isCodevalancheWorkspaceBootstrapWritablePath(candidate), true)
    assert.equal(assertCodevalancheWorkspaceBootstrapWritablePath(candidate), candidate)
    assert.equal(isCodevalancheWorkspaceAgentProtectedPath(candidate), false, `${candidate} is no longer agent-protected`)
    assert.equal(isCodevalancheWorkspaceAgentWritablePath(candidate), true, `${candidate} is directly writable`)
    assert.equal(isCodevalancheWorkspaceReviewedDiffHardBlockedPath(candidate), false)
    assert.equal(assertCodevalancheWorkspaceAgentWritablePath(candidate), candidate)
  }
})

test("agent read policy blocks root and nested secret surfaces while allowing templates", () => {
  const protectedPaths = [
    ".env",
    ".env.local",
    ".env.production.local",
    ".envrc",
    "secrets/token.txt",
    "apps/web/.env.local",
    "packages/api/secrets/token.txt",
    "config/credentials.json",
    "config/credentials/token.txt",
    "nested/secrets.local",
    "nested/secret.txt",
    ".npmrc",
    "apps/web/.npmrc",
    ".pypirc",
    "packages/python/.pypirc",
    ".netrc",
    "nested/.git-credentials",
    ".gitconfig",
    ".ssh/id_ed25519",
    "apps/api/.ssh/config",
    ".aws/credentials",
    "packages/api/.azure/accessTokens.json",
    ".config/gcloud/application_default_credentials.json",
    "nested/.config/gh/hosts.yml",
    ".docker/config.json",
    ".kube/config",
    ".terraform.d/credentials.tfrc.json",
    "keys/id_rsa",
    "keys/id_ed25519_company",
    "certs/client.pem",
    "tls/private.key",
    "signing/client.p12",
    ".git/config",
    "nested/.creator/workspace.json",
    "nested/.codex-run/leases.jsonl",
  ]

  for (const candidate of protectedPaths) {
    assert.equal(isCodevalancheWorkspaceAgentReadablePath(candidate), false, candidate)
    assert.equal(isCodevalancheWorkspaceAgentWritablePath(candidate), false, candidate)
    assert.equal(isCodevalancheWorkspaceReviewedDiffHardBlockedPath(candidate), true, candidate)
    assert.throws(
      () => assertCodevalancheWorkspaceAgentReadablePath(candidate),
      (error) => error instanceof Error && error.message.includes(AGENT_PROTECTED_SECRET_PATH_REASON),
      candidate,
    )
  }

  for (const candidate of [
    ".env.example",
    ".env.sample",
    ".env.template",
    "apps/web/.env.example",
    "certs/public.crt",
    "src/key-manager.ts",
    "config/aws.ts",
    "src/domain/payment.ts",
    "cmd/server/main.go",
    "package.json",
    "docs/specs/requirements.md",
    "components/Button.tsx",
  ]) {
    assert.equal(isCodevalancheWorkspaceAgentReadablePath(candidate), true, candidate)
    assert.equal(assertCodevalancheWorkspaceAgentReadablePath(candidate), candidate)
  }
})

test("agent path policy protects internal sandbox artifacts", () => {
  const internalPaths = [
    ".creator/workspace.json",
    ".codex-run/external-agent/run_1/js/app.js",
    ".codex-run/external-agent/leases.jsonl",
  ]

  for (const candidate of internalPaths) {
    assert.equal(isCodevalancheWorkspaceWritablePath(candidate), true)
    assert.equal(isCodevalancheWorkspaceAgentProtectedPath(candidate), true)
    assert.equal(isCodevalancheWorkspaceAgentWritablePath(candidate), false)
    assert.throws(
      () => assertCodevalancheWorkspaceAgentWritablePath(candidate),
      (error) =>
        error instanceof Error && error.message.includes(".codex-run/"),
    )
  }
})

test("project mutation policy blocks internal state and credentials while preserving ordinary user files", () => {
  for (const candidate of [
    ".creator/workspace.json",
    "packages/api/.creator/state.json",
    ".codex-run/external-agent/leases.jsonl",
    "nested/.codex-run/run.json",
    ".git/config",
    "nested/.git/index",
    ".env",
    ".env.local",
    "packages/api/.env.production",
    ".aws/credentials",
    "nested/secrets/provider.key",
  ]) {
    assert.equal(isCodevalancheWorkspaceProjectMutationPath(candidate), false, candidate)
    assert.throws(
      () => assertCodevalancheWorkspaceProjectMutationPath(candidate),
      (error) => error instanceof Error && (
        error.message.includes(WORKSPACE_INTERNAL_STATE_PATH_REASON)
        || error.message.includes(AGENT_PROTECTED_SECRET_PATH_REASON)
      ),
      candidate,
    )
  }

  for (const candidate of [
    "src/domain/payment.ts",
    "cmd/server/main.go",
    "package.json",
    ".gitignore",
    ".env.example",
    ".env.sample",
    ".env.template",
    "src/.creator-ui/theme.ts",
  ]) {
    assert.equal(isCodevalancheWorkspaceProjectMutationPath(candidate), true, candidate)
    assert.equal(assertCodevalancheWorkspaceProjectMutationPath(candidate), candidate)
  }
})

test("agent-writable assertion still blocks unsafe paths with the outside-surface error", () => {
  assert.throws(
    () => assertCodevalancheWorkspaceAgentWritablePath("../escape.ts"),
    (error) => error instanceof Error && /outside the agent writable surface/i.test(error.message),
  )
  assert.throws(
    () => assertCodevalancheWorkspaceAgentWritablePath("/etc/passwd"),
    (error) => error instanceof Error && /outside the agent writable surface/i.test(error.message),
  )
})

test("backslash-style paths are normalized by the writable-path helpers", () => {
  assert.equal(isCodevalancheWorkspaceWritablePath("app\\page.tsx"), true)
  assert.equal(isCodevalancheWorkspaceAgentProtectedPath("docs\\specs\\foo.md"), true)
  assert.equal(isCodevalancheWorkspaceAgentWritablePath("docs\\specs\\foo.md"), false)
})

test("dot-prefixed relative paths normalize without weakening escape checks", () => {
  assert.equal(normalizeCodevalancheWorkspaceRelativePath("./app/page.tsx"), "app/page.tsx")
  assert.equal(isCodevalancheWorkspaceWritablePath("./app/page.tsx"), true)
  assert.equal(isCodevalancheWorkspaceAgentWritablePath("./app/page.tsx"), true)
  assert.equal(assertCodevalancheWorkspaceAgentWritablePath("./app/page.tsx"), "app/page.tsx")

  assert.equal(isCodevalancheWorkspaceWritablePath("app/../package.json"), false)
  assert.throws(
    () => assertCodevalancheWorkspaceAgentWritablePath("app/../package.json"),
    (error) => error instanceof Error && /outside the agent writable surface/i.test(error.message),
  )
})
