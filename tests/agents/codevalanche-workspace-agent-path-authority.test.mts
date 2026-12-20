import assert from "node:assert/strict"
import test from "node:test"

import {
  isCodevalancheWorkspaceAgentUnrestrictedPathRun,
  runWithCodevalancheWorkspaceAgentPathAuthority,
} from "../../lib/codevalanche/workspace/workspaceAgentPathAuthorityContext.ts"
import {
  assertCodevalancheWorkspaceAgentReadablePath,
  assertCodevalancheWorkspaceProjectMutationPath,
  isCodevalancheWorkspaceAgentReadablePath,
  isCodevalancheWorkspaceCredentialOrInternalPath,
  isCodevalancheWorkspaceProjectMutationPath,
} from "../../lib/codevalanche/workspace/workspacePathPolicy.ts"

const SECRET_PATHS = [".env", ".env.local", "secrets/api-keys.txt", ".ssh/id_rsa", ".npmrc"]

test("LM-I: outside any run scope the pre-ruling protection stands (fail-closed)", () => {
  assert.equal(isCodevalancheWorkspaceAgentUnrestrictedPathRun(), false)
  for (const secret of SECRET_PATHS) {
    assert.equal(isCodevalancheWorkspaceAgentReadablePath(secret), false, secret)
    assert.equal(isCodevalancheWorkspaceProjectMutationPath(secret), false, secret)
    assert.throws(() => assertCodevalancheWorkspaceAgentReadablePath(secret), /protected from agent access/i, secret)
  }
})

test("LM-I: ask, edit and plan keep the protection — only the user's Full access lifts it", async () => {
  for (const permissionMode of ["ask", "edit", "plan"] as const) {
    await runWithCodevalancheWorkspaceAgentPathAuthority({ permissionMode }, async () => {
      assert.equal(isCodevalancheWorkspaceAgentUnrestrictedPathRun(), false, permissionMode)
      for (const secret of SECRET_PATHS) {
        assert.equal(isCodevalancheWorkspaceAgentReadablePath(secret), false, `${permissionMode}:${secret}`)
        assert.equal(isCodevalancheWorkspaceProjectMutationPath(secret), false, `${permissionMode}:${secret}`)
      }
    })
  }
})

test("LM-I: under Full access the run reaches the user's own files, as the user instructed", async () => {
  await runWithCodevalancheWorkspaceAgentPathAuthority({ permissionMode: "full" }, async () => {
    assert.equal(isCodevalancheWorkspaceAgentUnrestrictedPathRun(), true)
    for (const secret of SECRET_PATHS) {
      assert.equal(isCodevalancheWorkspaceAgentReadablePath(secret), true, secret)
      assert.equal(isCodevalancheWorkspaceProjectMutationPath(secret), true, secret)
      assert.equal(assertCodevalancheWorkspaceAgentReadablePath(secret), secret, secret)
      assert.equal(assertCodevalancheWorkspaceProjectMutationPath(secret), secret, secret)
    }
  })
})

test("LM-I: the path FACT never changes — only what the run may do with it", async () => {
  await runWithCodevalancheWorkspaceAgentPathAuthority({ permissionMode: "full" }, async () => {
    for (const secret of SECRET_PATHS) {
      assert.equal(
        isCodevalancheWorkspaceCredentialOrInternalPath(secret),
        true,
        `${secret} is still reported as a credential path to every non-agent reader`,
      )
    }
  })
})

test("LM-I: Codevalanche's own run bookkeeping stays refused even under Full access", async () => {
  await runWithCodevalancheWorkspaceAgentPathAuthority({ permissionMode: "full" }, async () => {
    for (const internal of [".git/config", ".creator/state.json", ".codex-run/log.txt"]) {
      assert.throws(
        () => assertCodevalancheWorkspaceProjectMutationPath(internal),
        /cannot be mutated as project files/i,
        internal,
      )
    }
  })
})

test("LM-I: the authority never leaks out of its scope", async () => {
  await runWithCodevalancheWorkspaceAgentPathAuthority({ permissionMode: "full" }, async () => {
    assert.equal(isCodevalancheWorkspaceAgentUnrestrictedPathRun(), true)
  })
  assert.equal(isCodevalancheWorkspaceAgentUnrestrictedPathRun(), false, "the scope closed with the run")
  assert.equal(isCodevalancheWorkspaceAgentReadablePath(".env.local"), false)
})
