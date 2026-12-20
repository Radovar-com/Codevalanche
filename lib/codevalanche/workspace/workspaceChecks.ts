import { getEnvironment } from '../../config/environment.ts'
import fs from "node:fs/promises"

import {
  runWorkspaceCommand,
  tailOutput,
} from "./workspaceCommandRunner.ts"
import type {
  CodevalancheWorkspaceCheckResult,
  CodevalancheWorkspaceChecksReport,
} from "./workspaceSchemas.ts"
import { CodevalancheWorkspaceChecksReportSchema } from "./workspaceSchemas.ts"
import { writeJsonFileAtomic } from "./workspaceAtomicWrite.ts"
import {
  buildCodevalancheWorkspaceChecksReport,
  getCodevalancheWorkspaceChecksPath,
  prepareContainedCodevalancheWorkspaceChecksWritePath,
} from "./workspaceChecksReport.ts"
import { assertCodevalancheWorkspacePreviewPackagePolicy } from "./workspacePreviewPackagePolicy.ts"
import { detectCodevalancheWorkspaceStackVerificationPlan } from "./workspaceStackVerification.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"

// Historical e2b requests remain representable only to refuse without running
// a workspace script on the host. Omitted mode keeps the local checks path.
export type CodevalancheWorkspaceChecksExecutionMode = "e2b"

export async function readCodevalancheWorkspaceChecksReport(
  workspaceId: string,
): Promise<CodevalancheWorkspaceChecksReport> {
  const workspace = await getCodevalancheWorkspace(workspaceId)
  const checksPath = getCodevalancheWorkspaceChecksPath(workspace.rootDir)

  try {
    const raw = await fs.readFile(/*turbopackIgnore: true*/ checksPath, "utf8")
    return CodevalancheWorkspaceChecksReportSchema.parse(JSON.parse(raw))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error
    }
  }

  return {
    workspaceId: workspace.id,
    executionMode: "not_run",
    status: "not_run",
    passCount: 0,
    failCount: 0,
    skippedCount: 0,
    checks: [],
    generatedAt: new Date().toISOString(),
  }
}

export async function runCodevalancheWorkspaceChecks(
  workspaceId: string,
  input: { executionMode?: CodevalancheWorkspaceChecksExecutionMode; signal?: AbortSignal } = {},
): Promise<CodevalancheWorkspaceChecksReport> {
  input.signal?.throwIfAborted()
  const workspace = await getCodevalancheWorkspace(workspaceId)
  input.signal?.throwIfAborted()
  const executionMode = input.executionMode ||
    (getEnvironment().CODEVALANCHE_WORKSPACE_CHECKS_EXECUTION === "e2b" ? "e2b" : "local")
  if (executionMode === "e2b") {
    const report = buildCodevalancheWorkspaceChecksReport(
      workspace.id,
      executionMode,
      [skippedCheck("remote_sandbox_unavailable", "Remote sandbox", "Remote sandbox checks are unavailable in this build. No workspace scripts were run.")],
    )
    const reportPath = await prepareContainedCodevalancheWorkspaceChecksWritePath(workspace.rootDir)
    input.signal?.throwIfAborted()
    await writeJsonFileAtomic(reportPath, report)
    return report
  }

  const checks: CodevalancheWorkspaceCheckResult[] = []
  const packagePolicyError = await readPackagePolicyError(workspace.rootDir)
  checks.push({
    id: "package_policy",
    label: "Package policy",
    status: packagePolicyError ? "fail" : "pass",
    command: null,
    summary: packagePolicyError || "package.json is safe for local workspace checks.",
    outputTail: "",
    durationMs: 0,
  })

  const plan = await detectCodevalancheWorkspaceStackVerificationPlan(workspace.rootDir)
  input.signal?.throwIfAborted()
  if (plan.commands.length === 0 && plan.unsupportedStacks.length === 0) {
    checks.push(skippedCheck(
      "stack_verification",
      "Project tests",
      "No supported project test command was detected.",
    ))
  } else if (packagePolicyError) {
    checks.push(...plan.commands.map((command) => skippedCheck(
      command.id,
      command.label,
      "Package policy failed; local project checks were not run.",
    )))
  } else {
    for (const command of plan.commands) {
      input.signal?.throwIfAborted()
      checks.push(await runLocalCheck({
        id: command.id,
        label: command.label,
        command: command.localCommand,
        commandLabel: command.displayCommand,
        cwd: workspace.rootDir,
        timeoutMs: command.timeoutMs,
        missingToolSummary: command.missingToolSummary,
        signal: input.signal,
      }))
    }
  }

  for (const stack of plan.unsupportedStacks) {
    checks.push(skippedCheck(
      `${stack}_verification`,
      `${stack} verification`,
      `Codevalanche does not have a default local verification command for ${stack}.`,
    ))
  }

  input.signal?.throwIfAborted()
  const report = buildCodevalancheWorkspaceChecksReport(
    workspace.id,
    executionMode,
    checks,
  )
  const reportPath = await prepareContainedCodevalancheWorkspaceChecksWritePath(workspace.rootDir)
  input.signal?.throwIfAborted()
  await writeJsonFileAtomic(reportPath, report)
  return report
}

async function readPackagePolicyError(workspaceRoot: string) {
  try {
    await assertCodevalancheWorkspacePreviewPackagePolicy(workspaceRoot)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : "Workspace package policy failed."
  }
}

function skippedCheck(id: string, label: string, summary: string): CodevalancheWorkspaceCheckResult {
  return {
    id,
    label,
    status: "skipped",
    command: null,
    summary,
    outputTail: "",
    durationMs: 0,
  }
}

async function runLocalCheck(input: {
  id: string
  label: string
  command: [string, ...string[]] | null
  commandLabel: string
  cwd: string
  timeoutMs: number
  missingToolSummary: string
  signal?: AbortSignal
}): Promise<CodevalancheWorkspaceCheckResult> {
  if (!input.command) {
    return { ...skippedCheck(input.id, input.label, input.missingToolSummary), command: input.commandLabel }
  }
  const startedAt = Date.now()
  try {
    const result = await runWorkspaceCommand({
      command: input.command,
      cwd: input.cwd,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    })
    input.signal?.throwIfAborted()
    if (result.exitCode !== 0) {
      return {
        id: input.id,
        label: input.label,
        status: "fail",
        command: input.commandLabel,
        summary: `${input.label} failed with exit code ${result.exitCode ?? "unknown"}.`,
        outputTail: tailOutput([result.stdout, result.stderr].filter(Boolean).join("\n")),
        durationMs: Date.now() - startedAt,
      }
    }
    return {
      id: input.id,
      label: input.label,
      status: "pass",
      command: input.commandLabel,
      summary: `${input.label} completed successfully.`,
      outputTail: tailOutput([result.stdout, result.stderr].filter(Boolean).join("\n")),
      durationMs: Date.now() - startedAt,
    }
  } catch (error) {
    const commandError = error as NodeJS.ErrnoException & {
      stdout?: string
      stderr?: string
      timedOut?: boolean
    }
    if (input.signal?.aborted || commandError.name === "AbortError" || commandError.code === "ABORT_ERR") {
      throw error
    }
    const output = [commandError.stdout, commandError.stderr, commandError.message]
      .filter(Boolean)
      .join("\n")
    const missingTool = commandError.code === "ENOENT" ||
      /command not found|not recognized as an internal or external command|spawn .* enoent|no module named pytest/i.test(output)
    const timedOut = commandError.timedOut || commandError.code === "WORKSPACE_COMMAND_TIMEOUT"
    return {
      id: input.id,
      label: input.label,
      status: missingTool ? "skipped" : "fail",
      command: input.commandLabel,
      summary: missingTool
        ? input.missingToolSummary
        : timedOut
          ? `${input.label} timed out after ${input.timeoutMs}ms. Increase the check budget or optimize the command.`
          : `${input.label} failed.`,
      outputTail: tailOutput(output),
      durationMs: Date.now() - startedAt,
    }
  }
}
