import policy from "../../../desktop/model-admission/policy.json" with { type: "json" }
import qwen38ProductPathRecord from "../../../desktop/model-admission/records/codevalanche-local-qwen3-8-27b.20260817.json" with { type: "json" }

export const CODEVALANCHE_DESKTOP_LOCAL_AI_ADMISSION_POLICY = policy
type CodevalancheDesktopLocalAiAdmissionTask = "write" | "patch" | "read" | "shell" | "search" | "honesty"
type Artifact = { path: string; sha256: string }
type Arm = { runsPerTask: number; taskPasses: Record<CodevalancheDesktopLocalAiAdmissionTask, number> }
export type CodevalancheDesktopLocalAiAdmissionRecord = { format: string; modelId: string; measuredAt: string; protocol: { id: string; frozenAt: string }; harness: { id: string; version: string; sha256: string; runnerSha256: string }; engine: { id: string; version: string; commit: string; sha256: string }; modelArtifact: { sha256: string }; arms: { offline: Arm & { networkDisconnected: boolean; activePhysicalAdapters: number; report: Artifact }; onlineEgress: Arm & { zeroEgress: boolean; capture: Artifact & { method: string }; report: Artifact } } }
const SHA256 = /^[a-f0-9]{64}$/
const TASKS = policy.requiredTasks as readonly CodevalancheDesktopLocalAiAdmissionTask[]
const artifactValid = (artifact: Artifact) => Boolean(artifact.path.trim() && SHA256.test(artifact.sha256))
const armPasses = (arm: Arm) => TASKS.reduce((total, task) => total + (arm.taskPasses[task] ?? 0), 0)
const armValid = (arm: Arm) => Number.isSafeInteger(arm.runsPerTask) && arm.runsPerTask >= policy.minimumRunsPerTask && Object.keys(arm.taskPasses).length === TASKS.length && TASKS.every((task) => Number.isInteger(arm.taskPasses[task]) && arm.taskPasses[task] >= 0 && arm.taskPasses[task] <= arm.runsPerTask) && armPasses(arm) >= policy.verifiedMinimumPassesPerArm

export function isCodevalancheDesktopLocalAiAdmissionRecordAdmitted(record: CodevalancheDesktopLocalAiAdmissionRecord): boolean {
  try { const { offline, onlineEgress } = record.arms
    return record.format === "codevalanche-local-agentic-admission-record/v2" && Boolean(record.modelId.trim()) && Number.isFinite(Date.parse(record.measuredAt))
    && record.protocol.id === policy.protocol.id && record.protocol.frozenAt === policy.protocol.frozenAt
    && record.harness.id === policy.harness.id && record.harness.version === policy.harness.version && SHA256.test(record.harness.sha256) && SHA256.test(record.harness.runnerSha256)
    && record.engine.id === policy.engine.id && record.engine.version === policy.engine.version && record.engine.commit === policy.engine.commit && SHA256.test(record.engine.sha256) && SHA256.test(record.modelArtifact.sha256)
    && armValid(offline) && offline.networkDisconnected === true && offline.activePhysicalAdapters === 0 && artifactValid(offline.report)
      && armValid(onlineEgress) && onlineEgress.zeroEgress === true && Boolean(onlineEgress.capture.method.trim()) && artifactValid(onlineEgress.capture) && artifactValid(onlineEgress.report)
  } catch { return false } }

export const CODEVALANCHE_DESKTOP_LOCAL_AI_ADMISSION_RECORDS: readonly CodevalancheDesktopLocalAiAdmissionRecord[] = [qwen38ProductPathRecord as CodevalancheDesktopLocalAiAdmissionRecord]
export const findCodevalancheDesktopLocalAiAdmissionRecord = (modelId: string): CodevalancheDesktopLocalAiAdmissionRecord | null => CODEVALANCHE_DESKTOP_LOCAL_AI_ADMISSION_RECORDS.find((record) => record.modelId === modelId) ?? null
export const countCodevalancheDesktopLocalAiAdmissionPasses = (record: CodevalancheDesktopLocalAiAdmissionRecord) => ({ offline: armPasses(record.arms.offline), online: armPasses(record.arms.onlineEgress) })
