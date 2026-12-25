import { REMOTE_AND_HUB_KEYS } from "./coordinatorLocaleKeys/remoteAndHub.ts"
import { TASKS_AND_SIDEBAR_KEYS } from "./coordinatorLocaleKeys/tasksAndSidebar.ts"
import { EVENTS_AND_PROGRESS_KEYS } from "./coordinatorLocaleKeys/eventsAndProgress.ts"
import { MERGE_AND_EVIDENCE_KEYS } from "./coordinatorLocaleKeys/mergeAndEvidence.ts"
import { APPROVAL_AND_STORAGE_KEYS } from "./coordinatorLocaleKeys/approvalAndStorage.ts"
import { DOCK_KEYS } from "./coordinatorLocaleKeys/dock.ts"
import { TEAM_AND_SOURCES_KEYS } from "./coordinatorLocaleKeys/teamAndSources.ts"
import { PLANS_AND_MEMORY_KEYS } from "./coordinatorLocaleKeys/plansAndMemory.ts"
import { USAGE_AND_EVIDENCE_KEYS } from "./coordinatorLocaleKeys/usageAndEvidence.ts"
import { COMPARISON_AND_RESULTS_KEYS } from "./coordinatorLocaleKeys/comparisonAndResults.ts"

/** Copy inventory for the approved coordinator surfaces; wiring is performed separately. */
export const CODEVALANCHE_STUDIO_COORDINATOR_LOCALE_KEYS = [
  ...REMOTE_AND_HUB_KEYS,
  ...TASKS_AND_SIDEBAR_KEYS,
  ...EVENTS_AND_PROGRESS_KEYS,
  ...MERGE_AND_EVIDENCE_KEYS,
  ...APPROVAL_AND_STORAGE_KEYS,
  ...DOCK_KEYS,
  ...TEAM_AND_SOURCES_KEYS,
  ...PLANS_AND_MEMORY_KEYS,
  ...USAGE_AND_EVIDENCE_KEYS,
  ...COMPARISON_AND_RESULTS_KEYS,
] as const

export type CodevalancheStudioCoordinatorLocaleKey = (typeof CODEVALANCHE_STUDIO_COORDINATOR_LOCALE_KEYS)[number]

export const CODEVALANCHE_STUDIO_COORDINATOR_PLURAL_KEYS = [
  "studio.coordinator.team.countFinished",
  "studio.coordinator.team.newUpdates",
  "studio.coordinator.startPlan.startCount",
  "studio.coordinator.startPlan.title",
  "studio.coordinator.sources.threads",
  "studio.coordinator.team.stepsAdded",
  "studio.coordinator.consultedSources",
  "studio.coordinator.failedRoundsQuestion",
  "studio.coordinator.reports.summary",
  "studio.coordinator.reports.topicMany"
] as const
