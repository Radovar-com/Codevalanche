import "./declareTestRuntime.mts"

import fs from "node:fs/promises"

import { connectCodevalancheKernelHost } from "../../lib/desktop/codevalancheNativeKernelClient.ts"
import {
  disposeAllKernelHosts,
  withCodevalancheKernelHostConnectorForTest,
} from "../../lib/desktop/codevalancheNativeKernelHostPool.ts"
import { recordWorkspaceAgentToolInvocation } from "../../lib/codevalanche/workspace/workspaceAgentToolHistory.ts"
import type { CodevalancheWorkspaceAgentToolInvocation } from "../../lib/codevalanche/workspace/workspaceSchemas.ts"

type OwnerInput = {
  workspaceRoot: string
  workspaceId: string
  kernelHostPath: string
  receiverStatusPath: string
  resultPath: string
  errorPath: string
  pauseRoot: string
  pausePhase?: "after-stage" | "after-commit"
  invocation: CodevalancheWorkspaceAgentToolInvocation
}

const input = JSON.parse(process.argv[2] ?? "null") as OwnerInput | null
if (!input) throw new Error("owner input missing")

process.env.NODE_ENV = "test"
process.env.CODEVALANCHE_AGENT_TOOL_HISTORY_SHARE_LEASE_SOURCE = "1"
process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH = input.kernelHostPath

try {
  const persisted = await withCodevalancheKernelHostConnectorForTest(async connectorInput => {
    const session = await connectCodevalancheKernelHost({
      ...connectorInput,
      ...(input.pausePhase
        ? {
            testChildEnvironment: {
              NODE_ENV: "test",
              CODEVALANCHE_SHARE_LEASE_TEST_PAUSE_ROOT: input.pauseRoot,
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
  }, () => recordWorkspaceAgentToolInvocation({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
    invocation: input.invocation,
  }))
  await fs.writeFile(input.resultPath, `${JSON.stringify(persisted)}\n`, "utf8")
  await disposeAllKernelHosts()
} catch (error) {
  await fs.writeFile(
    input.errorPath,
    `${JSON.stringify({ message: error instanceof Error ? error.message : String(error) })}\n`,
    "utf8",
  )
  await disposeAllKernelHosts().catch(() => {})
  process.exitCode = 1
}
