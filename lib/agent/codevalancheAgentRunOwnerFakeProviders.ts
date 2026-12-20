import {
  CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY,
  CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY,
  CODEVALANCHE_AGENT_MODEL_INVOKE_CAPABILITY,
  CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY,
  CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY,
  CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY,
  type CodevalancheAgentExternalAgentRunInput,
  type CodevalancheAgentFsReadFileInput,
  type CodevalancheAgentFsReadFileOutput,
  type CodevalancheAgentFsListDirEntry,
  type CodevalancheAgentFsListDirInput,
  type CodevalancheAgentFsListDirOutput,
  type CodevalancheAgentFsWriteFileInput,
  type CodevalancheAgentFsWriteFileOutput,
  type CodevalancheAgentFsWriteFileSnapshot,
  type CodevalancheAgentGitDiffInput,
  type CodevalancheAgentGitDiffOutput,
  type CodevalancheAgentGitStatusInput,
  type CodevalancheAgentGitStatusOutput,
  type CodevalancheAgentModelInvokeInput,
  type CodevalancheAgentModelInvokeOutput,
  type CodevalancheAgentPlanProposedPayload,
  type CodevalancheAgentPlannerProposeInput,
  type CodevalancheAgentPlannerProposeOutput,
  type CodevalancheAgentProviderRequest,
  type CodevalancheAgentProviderResult,
  type CodevalancheAgentTerminalExecInput,
  type CodevalancheAgentTerminalExecOutput,
} from "./codevalancheAgentPlatformKernel.ts"
import {
  normalizeExternalAgentRunInput,
  normalizeGitDiffInput,
  normalizeGitStatusInput,
  normalizeListDirInput,
  normalizeModelInvokeInput,
  normalizePlannerInput,
  normalizeReadInput,
  normalizeTerminalInput,
  normalizeWriteInput,
} from "./codevalancheAgentProviderInputNormalization.ts"
import { redactSecretLikeJsonLines } from "./codevalancheSecretLikeRedaction.ts"
import type { CodevalancheAgentProviderExecutor } from "./codevalancheAgentRunOwnerContracts.ts"

export function createFakeCodevalancheAgentFsWriteFileProvider(input: {
  id: string
  transport: CodevalancheAgentProviderExecutor["transport"]
  files?: Record<string, string>
}): CodevalancheAgentProviderExecutor & { files: Record<string, string> } {
  const files = { ...(input.files || {}) }
  return {
    id: input.id,
    transport: input.transport,
    files,
    async execute(request) {
      if (request.capabilityId !== CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id) {
        return { ok: false, error: { code: "unsupported_capability", message: request.capabilityId } }
      }
      const writeInput = normalizeWriteInput(request.input)
      const previousContent = files[writeInput.relativePath]
      const snapshot: CodevalancheAgentFsWriteFileSnapshot = {
        relativePath: writeInput.relativePath,
        existed: previousContent !== undefined,
        previousContent,
        encoding: "utf8",
      }
      files[writeInput.relativePath] = writeInput.content
      return {
        ok: true,
        output: {
          relativePath: writeInput.relativePath,
          bytesWritten: writeInput.content.length,
          encoding: "utf8",
          snapshot,
        } satisfies CodevalancheAgentFsWriteFileOutput,
      }
    },
  }
}

export function createFakeCodevalancheAgentFsReadFileProvider(input: {
  id: string
  transport: CodevalancheAgentProviderExecutor["transport"]
  files?: Record<string, string>
}): CodevalancheAgentProviderExecutor & { files: Record<string, string> } {
  const files = { ...(input.files || {}) }
  return {
    id: input.id,
    transport: input.transport,
    files,
    async execute(request) {
      if (request.capabilityId !== CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY.id) {
        return { ok: false, error: { code: "unsupported_capability", message: request.capabilityId } }
      }
      const readInput = normalizeReadInput(request.input)
      if (files[readInput.relativePath] === undefined) {
        return { ok: false, error: { code: "file_not_found", message: readInput.relativePath } }
      }
      return {
        ok: true,
        output: {
          relativePath: readInput.relativePath,
          content: files[readInput.relativePath],
          encoding: "utf8",
        } satisfies CodevalancheAgentFsReadFileOutput,
      }
    },
  }
}

export function buildCodevalancheAgentFsReadFileSerializedRequest(
  providerId: string,
  input: CodevalancheAgentFsReadFileInput,
): CodevalancheAgentProviderRequest {
  return {
    providerId,
    capabilityId: CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY.id,
    input: normalizeReadInput(input),
  }
}

export function createFakeCodevalancheAgentFsListDirProvider(input: {
  id: string
  transport: CodevalancheAgentProviderExecutor["transport"]
  entries?: CodevalancheAgentFsListDirEntry[]
}): CodevalancheAgentProviderExecutor {
  return {
    id: input.id,
    transport: input.transport,
    async execute(request) {
      if (request.capabilityId !== CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY.id) {
        return { ok: false, error: { code: "unsupported_capability", message: request.capabilityId } }
      }
      const listInput = normalizeListDirInput(request.input)
      const maxEntries = listInput.maxEntries || 100
      const entries = (input.entries || []).slice(0, maxEntries)
      return {
        ok: true,
        output: {
          relativePath: listInput.relativePath,
          entries,
          truncated: (input.entries || []).length > entries.length,
        } satisfies CodevalancheAgentFsListDirOutput,
      }
    },
  }
}

export function buildCodevalancheAgentFsListDirSerializedRequest(
  providerId: string,
  input: CodevalancheAgentFsListDirInput = {},
): CodevalancheAgentProviderRequest {
  return {
    providerId,
    capabilityId: CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY.id,
    input: normalizeListDirInput(input),
  }
}

export function buildCodevalancheAgentFsWriteFileSerializedRequest(
  providerId: string,
  input: CodevalancheAgentFsWriteFileInput,
): CodevalancheAgentProviderRequest {
  return {
    providerId,
    capabilityId: CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id,
    input: normalizeWriteInput(input),
  }
}

export function createFakeCodevalancheAgentGitStatusProvider(input: {
  id: string
  transport: CodevalancheAgentProviderExecutor["transport"]
  porcelain?: string
  branch?: string
}): CodevalancheAgentProviderExecutor {
  return {
    id: input.id,
    transport: input.transport,
    async execute(request) {
      if (request.capabilityId !== CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY.id) {
        return { ok: false, error: { code: "unsupported_capability", message: request.capabilityId } }
      }
      normalizeGitStatusInput(request.input)
      const porcelain = input.porcelain || ""
      return {
        ok: true,
        output: {
          branch: input.branch,
          clean: porcelain.trim().length === 0,
          porcelain,
        } satisfies CodevalancheAgentGitStatusOutput,
      }
    },
  }
}

export function buildCodevalancheAgentGitStatusSerializedRequest(
  providerId: string,
  input: CodevalancheAgentGitStatusInput = {},
): CodevalancheAgentProviderRequest {
  return {
    providerId,
    capabilityId: CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY.id,
    input: normalizeGitStatusInput(input),
  }
}

export function createFakeCodevalancheAgentGitDiffProvider(input: {
  id: string
  transport: CodevalancheAgentProviderExecutor["transport"]
  diff?: string
}): CodevalancheAgentProviderExecutor {
  return {
    id: input.id,
    transport: input.transport,
    async execute(request) {
      if (request.capabilityId !== CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY.id) {
        return { ok: false, error: { code: "unsupported_capability", message: request.capabilityId } }
      }
      const diffInput = normalizeGitDiffInput(request.input)
      const maxBytes = diffInput.maxBytes || 200_000
      const diff = input.diff || ""
      return {
        ok: true,
        output: {
          relativePath: diffInput.relativePath || undefined,
          staged: diffInput.staged,
          diff: diff.slice(0, maxBytes),
          truncated: diff.length > maxBytes,
        } satisfies CodevalancheAgentGitDiffOutput,
      }
    },
  }
}

export function buildCodevalancheAgentGitDiffSerializedRequest(
  providerId: string,
  input: CodevalancheAgentGitDiffInput = {},
): CodevalancheAgentProviderRequest {
  return {
    providerId,
    capabilityId: CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY.id,
    input: normalizeGitDiffInput(input),
  }
}

export function createFakeCodevalancheAgentTerminalExecProvider(input: {
  id: string
  transport: CodevalancheAgentProviderExecutor["transport"]
  stdout?: string[]
  stderr?: string[]
  exitCode?: number
}): CodevalancheAgentProviderExecutor {
  return {
    id: input.id,
    transport: input.transport,
    async execute(request) {
      return executeTerminalRequest(request, input)
    },
    async executeStreaming(request, emit) {
      if (request.capabilityId !== CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) {
        return { ok: false, error: { code: "unsupported_capability", message: request.capabilityId } }
      }
      const terminalInput = normalizeTerminalInput(request.input)
      emit.started()
      for (const chunk of input.stdout || []) emit.stdout(chunk)
      for (const chunk of input.stderr || []) emit.stderr(chunk)
      const exitCode = input.exitCode ?? 0
      emit.exited(exitCode)
      if (exitCode !== 0) {
        return { ok: false, error: { code: "terminal_exit_nonzero", message: `Command exited with ${exitCode}.` } }
      }
      return {
        ok: true,
        output: {
          command: terminalInput.command,
          exitCode,
          stdout: (input.stdout || []).join(""),
          stderr: (input.stderr || []).join(""),
        } satisfies CodevalancheAgentTerminalExecOutput,
      }
    },
  }
}

export function buildCodevalancheAgentTerminalExecSerializedRequest(
  providerId: string,
  input: CodevalancheAgentTerminalExecInput,
): CodevalancheAgentProviderRequest {
  return {
    providerId,
    capabilityId: CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id,
    input: normalizeTerminalInput(input),
  }
}

export function createFakeCodevalancheAgentModelInvokeProvider(input: {
  id: string
  transport: CodevalancheAgentProviderExecutor["transport"]
  text?: string
  fail?: boolean
}): CodevalancheAgentProviderExecutor {
  return {
    id: input.id,
    transport: input.transport,
    async execute(request) {
      if (request.capabilityId !== CODEVALANCHE_AGENT_MODEL_INVOKE_CAPABILITY.id) {
        return { ok: false, error: { code: "unsupported_capability", message: request.capabilityId } }
      }
      const modelInput = normalizeModelInvokeInput(request.input)
      if (input.fail) {
        return { ok: false, error: { code: "model_invoke_failed", message: "Fake model failed." } }
      }
      return {
        ok: true,
        output: {
          providerId: modelInput.providerId,
          modelId: modelInput.modelId,
          text: input.text || "fake model response",
        } satisfies CodevalancheAgentModelInvokeOutput,
      }
    },
  }
}

export function buildCodevalancheAgentModelInvokeSerializedRequest(
  providerId: string,
  input: CodevalancheAgentModelInvokeInput,
): CodevalancheAgentProviderRequest {
  return {
    providerId,
    capabilityId: CODEVALANCHE_AGENT_MODEL_INVOKE_CAPABILITY.id,
    input: normalizeModelInvokeInput(input),
  }
}

export function createFakeCodevalancheAgentPlannerProvider(input: {
  id: string
  transport: CodevalancheAgentProviderExecutor["transport"]
  plan?: Partial<CodevalancheAgentPlannerProposeOutput>
  fail?: boolean
}): CodevalancheAgentProviderExecutor {
  return {
    id: input.id,
    transport: input.transport,
    async execute(request) {
      if (request.capabilityId !== CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY.id) {
        return { ok: false, error: { code: "unsupported_capability", message: request.capabilityId } }
      }
      if (input.fail) {
        return { ok: false, error: { code: "planner_failed", message: "Fake planner failed." } }
      }
      const plannerInput = normalizePlannerInput(request.input)
      return {
        ok: true,
        output: sanitizeCodevalancheAgentPlanProposal({
          planId: input.plan?.planId || "plan_fake",
          providerId: request.providerId,
          goal: input.plan?.goal || plannerInput.goal,
          summary: input.plan?.summary || "Proposed execution plan",
          steps: input.plan?.steps || [
            {
              id: "step_1",
              title: "Inspect workspace",
              suggestedCapabilityId: "fs.read_file",
            },
            {
              id: "step_2",
              title: "Apply change",
              suggestedCapabilityId: "fs.write_file",
            },
          ],
        } satisfies CodevalancheAgentPlannerProposeOutput),
      }
    },
  }
}

export function buildCodevalancheAgentPlannerProposeSerializedRequest(
  providerId: string,
  input: CodevalancheAgentPlannerProposeInput,
): CodevalancheAgentProviderRequest {
  return {
    providerId,
    capabilityId: CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY.id,
    input: normalizePlannerInput(input),
  }
}

export function buildCodevalancheAgentExternalAgentRunSerializedRequest(
  providerId: string,
  input: CodevalancheAgentExternalAgentRunInput,
): CodevalancheAgentProviderRequest {
  return {
    providerId,
    capabilityId: CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id,
    input: normalizeExternalAgentRunInput(input),
  }
}

export function sanitizeCodevalancheAgentPlanProposal(plan: CodevalancheAgentPlanProposedPayload): CodevalancheAgentPlanProposedPayload {
  return {
    ...plan,
    goal: redactSecretLikeJsonLines(plan.goal),
    summary: redactSecretLikeJsonLines(plan.summary),
    steps: plan.steps.map((step) => ({
      ...step,
      title: redactSecretLikeJsonLines(step.title),
      description: step.description ? redactSecretLikeJsonLines(step.description) : step.description,
    })),
  }
}

async function executeTerminalRequest(
  request: CodevalancheAgentProviderRequest,
  input: { stdout?: string[]; stderr?: string[]; exitCode?: number },
): Promise<CodevalancheAgentProviderResult> {
  if (request.capabilityId !== CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) {
    return { ok: false, error: { code: "unsupported_capability", message: request.capabilityId } }
  }
  const terminalInput = normalizeTerminalInput(request.input)
  const exitCode = input.exitCode ?? 0
  if (exitCode !== 0) {
    return { ok: false, error: { code: "terminal_exit_nonzero", message: `Command exited with ${exitCode}.` } }
  }
  return {
    ok: true,
    output: {
      command: terminalInput.command,
      exitCode,
      stdout: (input.stdout || []).join(""),
      stderr: (input.stderr || []).join(""),
    } satisfies CodevalancheAgentTerminalExecOutput,
  }
}
