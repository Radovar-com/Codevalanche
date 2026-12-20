import "./declareTestRuntime.mts"

import fs from "node:fs/promises"

import {
  connectCodevalancheKernelHost,
  type CodevalancheKernelRequest,
} from "../../lib/desktop/codevalancheNativeKernelClient.ts"
import {
  commitLocalPrefixCacheFromKernelHost,
  disposeAllKernelHosts,
  withCodevalancheKernelHostConnectorForTest,
} from "../../lib/desktop/codevalancheNativeKernelHostPool.ts"
import {
  acquireLocalPrefixCacheShareLease,
} from "../../lib/desktop/shareLeaseScope.ts"

type Input = {
  kernelHostPath: string
  addonPath: string
  anchorPath: string
  protocolPath: string
  cacheRoot: string
  receiverStatusPath: string
  resultPath: string
  errorPath: string
  pausePhase?: "after-slot" | "mid-index" | "after-index" | "after-delete" | "after-journal-commit" | "after-commit"
  timeoutMs?: number
  request: Extract<CodevalancheKernelRequest, { type: "fsLocalPrefixCacheCommit" }>
}

const input = JSON.parse(process.argv[2] ?? "null") as Input | null
if (!input) throw new Error("local-prefix owner input missing")
process.env.NODE_ENV = "test"

try {
  const guard = acquireLocalPrefixCacheShareLease({
    anchorPath: input.anchorPath,
    protocolPath: input.protocolPath,
    cacheRootPath: input.cacheRoot,
    addonPath: input.addonPath,
  })
  const response = await withCodevalancheKernelHostConnectorForTest(async connectorInput => {
    const session = await connectCodevalancheKernelHost({
      ...connectorInput,
      ...(input.pausePhase
        ? {
            testChildEnvironment: {
              NODE_ENV: "test",
              CODEVALANCHE_SHARE_LEASE_TEST_PAUSE_ROOT: input.cacheRoot,
              CODEVALANCHE_SHARE_LEASE_TEST_PAUSE_PHASE: input.pausePhase,
            },
          }
        : {}),
    })
    await fs.writeFile(
      input.receiverStatusPath,
      `${JSON.stringify({ senderPid: process.pid, receiverPid: session.hello.pid })}\n`,
      "utf8",
    )
    return session
  }, () => commitLocalPrefixCacheFromKernelHost({
    executablePath: input.kernelHostPath,
    guard,
    lease: {
      id: input.request.requestLeaseId,
      digest: input.request.requestLeaseDigest,
    },
    request: input.request,
    timeoutMs: input.timeoutMs ?? 30_000,
  }))
  await fs.writeFile(input.resultPath, `${JSON.stringify(response)}\n`, "utf8")
  await disposeAllKernelHosts()
} catch (error) {
  await fs.writeFile(
    input.errorPath,
    `${JSON.stringify({
      message: error instanceof Error ? error.message : String(error),
      code: error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : undefined,
    })}\n`,
    "utf8",
  )
  await disposeAllKernelHosts().catch(() => {})
  process.exitCode = 1
}
