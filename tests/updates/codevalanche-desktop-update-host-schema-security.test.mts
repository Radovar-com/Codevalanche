import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  CodevalancheDesktopHostUpdateRestartResultSchema,
  isCodevalancheDesktopHostUpdateResponseForPath,
} from "../../lib/desktop/host-contract/codevalancheDesktopHostUpdateSchemas.ts"

function admittedVerification() {
  return {
    state: "admitted" as const,
    armed: true as const,
    ok: true as const,
    reason: "rust_gate_admitted" as const,
    detail: "all five checks answered; authenticode: pass",
    exeSource: "packaged" as const,
    exePath: "C:\\Program Files\\Codevalanche\\resources\\native\\codevalanche-updater-verification.exe",
    signerPolicyMode: "pinned-sha256" as const,
    refusalCode: null,
    checks: {
      size: "pass" as const,
      sha512: "pass" as const,
      manifest_binding: "pass" as const,
      version_anti_rollback: "pass" as const,
      authenticode: "pass" as const,
    },
    signer: { subject: "CN=Codevalanche Release", thumbprint: "A".repeat(40) },
    exitCode: 0 as const,
  }
}

function handoffResult(updaterVerification: ReturnType<typeof admittedVerification>) {
  return {
    ok: true as const,
    version: "0.2.0",
    audited: true,
    updaterVerification,
    handoffIdentity: {
      volumeSerialNumber: "0123456789ABCDEF",
      fileId: "FEDCBA9876543210",
      sizeBytes: 123,
      linkCount: 1 as const,
      attributes: 32,
    },
    processId: 4242,
  }
}

test("DesktopHost update successes require pinned Authenticode instead of unsigned acceptance", () => {
  const admitted = handoffResult(admittedVerification())
  assert.equal(CodevalancheDesktopHostUpdateRestartResultSchema.safeParse(admitted).success, true)

  const unsigned = {
    ...admitted,
    updaterVerification: {
      ...admitted.updaterVerification,
      signerPolicyMode: "unsigned-accepted",
      checks: {
        ...admitted.updaterVerification.checks,
        authenticode: "skipped_unsigned_policy",
      },
      signer: null,
    },
  }
  assert.equal(
    CodevalancheDesktopHostUpdateRestartResultSchema.safeParse(unsigned).success,
    false,
    "unsigned-accepted must not remain a DesktopHost success variant",
  )
})

test("Rust and TypeScript share an exception-free exact update response corpus", () => {
  const fixture = JSON.parse(readFileSync(
    path.join(process.cwd(), "tests", "fixtures", "codevalanche-update-response-parity.json"),
    "utf8",
  )) as { cases: Array<{ name: string; path: string; valid: boolean; response: unknown }> }
  for (const entry of fixture.cases) {
    let valid: boolean | undefined
    assert.doesNotThrow(() => {
      valid = isCodevalancheDesktopHostUpdateResponseForPath(entry.path, entry.response)
    }, entry.name)
    assert.equal(valid, entry.valid, entry.name)
  }
})
