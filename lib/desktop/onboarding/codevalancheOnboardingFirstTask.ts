/**
 * The first task: which prompt the walk offers, and whether it can be offered
 * at all.
 *
 * TWO PROMPTS, BOTH READ-ONLY. The sample project gets a prompt that names its
 * one file and asks for one improvement, because the sample was written with a
 * duplicated branch so that question has an honest answer. A folder the user
 * brought gets a prompt that asks for an explanation and forbids writes,
 * because the walk cannot know what is in it. Neither prompt changes a file:
 * the approval card is where a first user learns that nothing is written
 * without them, and a first task that edits before they have seen that card
 * would teach the opposite.
 *
 * NO PROJECT, NO TASK. A task needs a folder to read. The plan says so rather
 * than inventing a workspace on the user's behalf — the project slide is one
 * step back and the walk lets them go there.
 *
 * WHY THE PROMPT IS A KEY. The text lands in the composer in the user's
 * language, so it lives in the bundles like every other line. The card
 * translates it and the seeder writes the translation, byte for byte.
 */

import type { CodevalancheStudioLocaleKey } from "../../localization/codevalancheStudioLocaleKeys.ts"
import { CODEVALANCHE_ONBOARDING_SAMPLE_PROJECT_DIRNAME } from "./codevalancheOnboardingSampleProjectContract.ts"

type CodevalancheOnboardingProjectKind = "sample" | "own"

export type CodevalancheOnboardingFirstTaskPlan =
  | {
    readonly ready: true
    readonly workspaceId: string
    readonly projectKind: CodevalancheOnboardingProjectKind
    readonly promptKey: Extract<CodevalancheStudioLocaleKey, `studio.onboarding.task.prompt.${string}`>
  }
  | {
    readonly ready: false
    readonly reasonKey: Extract<CodevalancheStudioLocaleKey, "studio.onboarding.task.needsProject">
  }

export type CodevalancheOnboardingFirstTaskInput = {
  /** The open project, from the Studio context. Null when none is open. */
  readonly selectedWorkspaceId: string | null
  /** The open project's root folder, exactly as registered. */
  readonly selectedPath: string | null
  /** Where the walk created the sample project this session, if it did. */
  readonly sampleProjectPath: string | null
}

export function resolveCodevalancheOnboardingFirstTaskPlan(
  input: CodevalancheOnboardingFirstTaskInput,
): CodevalancheOnboardingFirstTaskPlan {
  // Both halves. The open workspace alone is not a project: on a first run the
  // Studio sits in Codevalanche's own Tasks space, which the project evidence
  // deliberately does not name (R3 F1), and a task that "explains this
  // project" there would explain Codevalanche's storage folder.
  if (!input.selectedWorkspaceId || !input.selectedPath) {
    return { ready: false, reasonKey: "studio.onboarding.task.needsProject" }
  }
  const projectKind = isCodevalancheOnboardingSampleProjectPath(input.selectedPath, input.sampleProjectPath)
    ? "sample"
    : "own"
  return {
    ready: true,
    workspaceId: input.selectedWorkspaceId,
    projectKind,
    promptKey: projectKind === "sample"
      ? "studio.onboarding.task.prompt.sample"
      : "studio.onboarding.task.prompt.own",
  }
}

/**
 * Whether anything on this computer can run the first task (R3 F4).
 *
 * "Start this task" used to be offered whether or not any model worked, and
 * pressing it landed the user in a composer with a dead Send. `ready` needs one
 * way the models slide reads as ready — which is itself a live reading, never
 * a stored flag — or the live check's own `verified` answer. While the rows are
 * still being read the answer is `checking`, never a refusal.
 */
export type CodevalancheOnboardingFirstTaskModelState = "ready" | "checking" | "missing"

export function resolveCodevalancheOnboardingFirstTaskModelState(input: {
  readonly statuses: readonly { readonly state: string }[]
  readonly verified: boolean
}): CodevalancheOnboardingFirstTaskModelState {
  if (input.verified || input.statuses.some((status) => status.state === "ready")) return "ready"
  if (input.statuses.some((status) => status.state === "checking")) return "checking"
  return "missing"
}

/**
 * Whether the open folder IS the sample. Two ways to know: the walk created
 * it this session and remembers where, or the folder is named exactly as the
 * sample is always named. Paths are compared with slashes and case folded,
 * because Windows reports the same folder both ways depending on who asked.
 */
function isCodevalancheOnboardingSampleProjectPath(
  selectedPath: string | null,
  sampleProjectPath: string | null,
): boolean {
  if (!selectedPath) return false
  const selected = normalizePath(selectedPath)
  if (sampleProjectPath && selected === normalizePath(sampleProjectPath)) return true
  const lastSegment = selected.split("/").filter(Boolean).at(-1) ?? ""
  return lastSegment === CODEVALANCHE_ONBOARDING_SAMPLE_PROJECT_DIRNAME.toLowerCase()
}

function normalizePath(value: string): string {
  return value.trim().replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase()
}
