import type { CodevalancheLocaleKeyDefinition } from "./codevalancheLocaleKeys.ts"
import type { CodevalancheStudioLocaleKey } from "./codevalancheStudioLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_BROWSER_AGENT_PLACEHOLDERS } from "./codevalancheStudioBrowserAgentLocaleKeys.ts"
import {
  CODEVALANCHE_STUDIO_RUN_STATUS_PLACEHOLDERS,
  CODEVALANCHE_STUDIO_REMAINING_PLACEHOLDERS,
  CODEVALANCHE_STUDIO_REMAINING_PLURAL_KEYS,
  CODEVALANCHE_STUDIO_R13_MESSAGE_DEFINITIONS,
  CODEVALANCHE_STUDIO_R13_UI_DEFINITIONS,
} from "./codevalancheStudioLocaleMetadata.ts"
import { CODEVALANCHE_STUDIO_PROJECTS_RESOURCES_PLACEHOLDERS } from "./codevalancheStudioProjectsResourcesLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_PROJECTS_CONFIGURATION_PLACEHOLDERS } from "./codevalancheStudioProjectsConfigurationLocaleKeys.ts"
import {
  CODEVALANCHE_STUDIO_HARDCODED_COPY_PLACEHOLDERS,
  CODEVALANCHE_STUDIO_HARDCODED_COPY_PLURAL_KEYS,
} from "./codevalancheStudioHardcodedCopyLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_SUBSCRIPTIONS_PLACEHOLDERS } from "./codevalancheStudioSubscriptionsLocaleKeys.ts"
import {
  CODEVALANCHE_STUDIO_PANES_PLACEHOLDERS,
  CODEVALANCHE_STUDIO_PANES_PLURAL_KEYS,
} from "./codevalancheStudioPanesLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_POLISH_PLACEHOLDERS } from "./codevalancheStudioPolishLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_PEER_MESSAGE_PLACEHOLDERS } from "./codevalancheStudioPeerMessageLocaleKeys.ts" // Messaging between conversations, 30 Oct 2026.
import { CODEVALANCHE_STUDIO_DIFF_STATS_PLACEHOLDERS } from "./codevalancheStudioDiffStatsLocaleMetadata.ts" // Activity + diff stats (sol/activity-diff-stats)
import { CODEVALANCHE_STUDIO_NOTICE_PLACEHOLDERS } from "./codevalancheStudioNoticeLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_FIGMA_PLACEHOLDERS } from "./codevalancheStudioFigmaLocaleKeys.ts" // Figma tab (claude/figma-browser)
import { CODEVALANCHE_STUDIO_ANDROID_DEVICE_PLACEHOLDERS } from "./codevalancheStudioAndroidDeviceLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_HOST_LOAD_PLACEHOLDERS } from "./codevalancheStudioHostLoadLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_COORDINATOR_PLURAL_KEYS } from "./codevalancheStudioCoordinatorLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_COORDINATOR_PLACEHOLDERS } from "./codevalancheStudioCoordinatorPlaceholders.ts"
import { CODEVALANCHE_LIMIT_ERROR_LOCALE_PLACEHOLDERS } from "./codevalancheLimitErrorLocaleKeys.ts"
import { PAGE_ANNOTATION_RECHECK_PLACEHOLDERS } from "./bundles/pageAnnotationRecheck.ts"
import { CODEVALANCHE_STUDIO_NEW_BAR_PLACEHOLDERS, CODEVALANCHE_STUDIO_NEW_BAR_PLURAL_KEYS } from "./codevalancheStudioNewBarLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_PLAN_IN_CHAT_PLACEHOLDERS } from "./codevalancheStudioPlanInChatLocaleKeys.ts"

/** Interpolated values of Studio keys declared directly in the main inventory. */
const STUDIO_INVENTORY_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
  "studio.git.prTemplate.localCommit": ["branch", "sha"],
  "studio.turnRecheck.both": ["name"],
  "studio.turnRecheck.fixed": ["name"],
  "studio.artifacts.sendAll": ["count"],
  "studio.artifacts.sentToAgent": ["time"],
  "studio.artifacts.restoredFrom": ["version"],
  "studio.artifacts.restorePerson": ["version"],
  "studio.artifacts.editsPrompt": ["page", "version"],
  "studio.artifacts.pointAdded": ["element"],
  "studio.artifacts.proposals": ["count"],
  "studio.artifacts.askPlaceholder": ["target"],
  "studio.recovery.allowedPrompt": ["action"],
  "studio.recovery.declinedPrompt": ["action"],
  "studio.projectSettings.colorOption": ["number"],
  "studio.projectSettings.iconOption": ["number"],
  "studio.mission.attention.asks": ["agent"],
  "studio.mission.attention.silent": ["agent"],
  // n10 V5: an MCP server's form or link (CodevalancheStudioElicitationCard). Bounds are "Label: {n}", never a
  // sentence that has to agree with the number.
  "studio.runCard.elicitation.title": ["server"],
  "studio.runCard.elicitation.linkHost": ["host"],
  "studio.runCard.elicitation.minLength": ["count"],
  "studio.runCard.elicitation.maxLength": ["count"],
  "studio.runCard.elicitation.minimum": ["value"],
  "studio.runCard.elicitation.maximum": ["value"],
}

const COMPONENT_COPY_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
  "studio.previewAnnotation.recheck.compared": ["count"],
  "studio.browser.sessionNumber": ["number"],
  "studio.git.prTemplate.localCommit": ["branch", "sha"],
  "studio.turnRecheck.fixed": ["name"],
  "studio.turnRecheck.both": ["name"],
  "studio.workProof.checked": ["time"],
  "studio.reactions.fromAgent": ["reaction"],
  "studio.reactions.fromYou": ["reaction"],
  "studio.componentCopy.activityRead": [
    "title",
    "workspace",
    "status"
  ],
  "studio.componentCopy.activityUnread": [
    "title",
    "workspace",
    "status"
  ],
  "studio.componentCopy.collapse": [
    "path"
  ],
  "studio.componentCopy.expand": [
    "path"
  ],
  "studio.componentCopy.queueFull": [
    "count",
    "limit"
  ],
  "studio.componentCopy.draft": [
    "title"
  ],
  "studio.componentCopy.viewportTitle": [
    "device",
    "width",
    "height",
    "disclaimer"
  ],
  "studio.componentCopy.fork": [
    "conversation"
  ],
  "studio.componentCopy.forkRun": [
    "conversation",
    "run"
  ],
  "studio.componentCopy.conversationOptions": [
    "title"
  ]
}

/** Resolve Studio placeholder, plural and layout metadata for the key inventory. */
export function buildCodevalancheStudioLocaleDefinitions(
  keys: readonly CodevalancheStudioLocaleKey[],
): readonly CodevalancheLocaleKeyDefinition[] {
  return keys.map((key) => ({
    key,
    description: "Codevalanche-authored Studio interface copy.",
    ...(Object.hasOwn(CODEVALANCHE_LIMIT_ERROR_LOCALE_PLACEHOLDERS, key)
      ? { placeholders: CODEVALANCHE_LIMIT_ERROR_LOCALE_PLACEHOLDERS[key as keyof typeof CODEVALANCHE_LIMIT_ERROR_LOCALE_PLACEHOLDERS] } : {}),
    ...(Object.hasOwn(PAGE_ANNOTATION_RECHECK_PLACEHOLDERS, key) ? { placeholders: PAGE_ANNOTATION_RECHECK_PLACEHOLDERS[key] } : {}),
    ...(Object.hasOwn(CODEVALANCHE_STUDIO_NEW_BAR_PLACEHOLDERS, key) ? { placeholders: CODEVALANCHE_STUDIO_NEW_BAR_PLACEHOLDERS[key] } : {}),
    ...(CODEVALANCHE_STUDIO_NEW_BAR_PLURAL_KEYS.has(key) ? { plural: true as const } : {}),
    ...(Object.hasOwn(CODEVALANCHE_STUDIO_PLAN_IN_CHAT_PLACEHOLDERS, key) ? { placeholders: CODEVALANCHE_STUDIO_PLAN_IN_CHAT_PLACEHOLDERS[key] } : {}),
    ...(Object.hasOwn(STUDIO_INVENTORY_PLACEHOLDERS, key) ? { placeholders: STUDIO_INVENTORY_PLACEHOLDERS[key] } : {}),
    ...(key in COMPONENT_COPY_PLACEHOLDERS
      ? { placeholders: COMPONENT_COPY_PLACEHOLDERS[key] }
      : key.startsWith("studio.recipes.starter") && key.endsWith(".text")
      ? { placeholders: key.includes("starter1") || key.includes("starter5") ? ["file"] : key.includes("starter2") || key.includes("starter6") ? ["branch"] : key.includes("starter4") ? ["description"] : [] }
      : key === "studio.services.available"
      ? { placeholders: ["services"] as const }
      : key === "studio.services.read" || key === "studio.services.change" || key === "studio.services.publish" || key === "studio.services.confirm"
      ? { placeholders: ["target"] as const }
      : key === "studio.services.scopeNote" || key === "studio.services.slash"
      ? { placeholders: ["service"] as const }
      : key === "studio.conversationAdvisory.stopped" ? { placeholders: ["provider", "limit"] as const }
      : key === "studio.conversationAdvisory.closeToLimit" || key === "studio.conversationAdvisory.closeToFiveHour" || key === "studio.conversationAdvisory.closeToWeekly"
        ? { placeholders: ["provider"] as const }
      : key === "studio.conversationAdvisory.reset" ? { placeholders: ["time"] as const }
      : key === "studio.prediction.hint"
      ? { placeholders: ["suggestion"] as const }
      : key === "studio.handoff.marker"
      ? { placeholders: ["from", "to"] as const }
      : key === "studio.publish.line"
      ? { placeholders: ["line"] as const }
      : key === "studio.diff.expand"
      ? { placeholders: ["count"] as const }
      : key in CODEVALANCHE_STUDIO_BROWSER_AGENT_PLACEHOLDERS ? { placeholders: CODEVALANCHE_STUDIO_BROWSER_AGENT_PLACEHOLDERS[key as keyof typeof CODEVALANCHE_STUDIO_BROWSER_AGENT_PLACEHOLDERS] } : key === "studio.artifacts.newCount" ? { placeholders: ["count"] as const } : key in CODEVALANCHE_STUDIO_COORDINATOR_PLACEHOLDERS ? { placeholders: CODEVALANCHE_STUDIO_COORDINATOR_PLACEHOLDERS[key as keyof typeof CODEVALANCHE_STUDIO_COORDINATOR_PLACEHOLDERS], ...(CODEVALANCHE_STUDIO_COORDINATOR_PLURAL_KEYS.some(plural => plural === key) ? { plural: true as const } : {}) } : key in CODEVALANCHE_STUDIO_DIFF_STATS_PLACEHOLDERS
      ? { placeholders: CODEVALANCHE_STUDIO_DIFF_STATS_PLACEHOLDERS[key as keyof typeof CODEVALANCHE_STUDIO_DIFF_STATS_PLACEHOLDERS] }
      : key in CODEVALANCHE_STUDIO_R13_UI_DEFINITIONS
      ? CODEVALANCHE_STUDIO_R13_UI_DEFINITIONS[key as keyof typeof CODEVALANCHE_STUDIO_R13_UI_DEFINITIONS]
      : key in CODEVALANCHE_STUDIO_R13_MESSAGE_DEFINITIONS
        ? CODEVALANCHE_STUDIO_R13_MESSAGE_DEFINITIONS[key as keyof typeof CODEVALANCHE_STUDIO_R13_MESSAGE_DEFINITIONS]
        : key === "studio.core.startANewTaskIn"
          ? { placeholders: ["project"] as const }
          : key === "webRemote.lastUsed"
          ? { placeholders: ["time"] as const }
          : key in CODEVALANCHE_STUDIO_SUBSCRIPTIONS_PLACEHOLDERS
            ? { placeholders: CODEVALANCHE_STUDIO_SUBSCRIPTIONS_PLACEHOLDERS[key] ?? [] }
            : key in CODEVALANCHE_STUDIO_POLISH_PLACEHOLDERS || key in CODEVALANCHE_STUDIO_FIGMA_PLACEHOLDERS || key in CODEVALANCHE_STUDIO_NOTICE_PLACEHOLDERS || key in CODEVALANCHE_STUDIO_PEER_MESSAGE_PLACEHOLDERS // Figma tab (claude/figma-browser); messaging, 30 Oct 2026
              ? { placeholders: CODEVALANCHE_STUDIO_POLISH_PLACEHOLDERS[key] ?? CODEVALANCHE_STUDIO_FIGMA_PLACEHOLDERS[key] ?? CODEVALANCHE_STUDIO_NOTICE_PLACEHOLDERS[key] ?? CODEVALANCHE_STUDIO_PEER_MESSAGE_PLACEHOLDERS[key] ?? [] }
              : key in CODEVALANCHE_STUDIO_HOST_LOAD_PLACEHOLDERS // PC resources (18 Dec 2026)
                ? { placeholders: CODEVALANCHE_STUDIO_HOST_LOAD_PLACEHOLDERS[key as keyof typeof CODEVALANCHE_STUDIO_HOST_LOAD_PLACEHOLDERS] ?? [] }
              : key in CODEVALANCHE_STUDIO_ANDROID_DEVICE_PLACEHOLDERS
                ? {
                    placeholders:
                      CODEVALANCHE_STUDIO_ANDROID_DEVICE_PLACEHOLDERS[
                        key as keyof typeof CODEVALANCHE_STUDIO_ANDROID_DEVICE_PLACEHOLDERS
                      ],
                  }
                : key in CODEVALANCHE_STUDIO_PANES_PLACEHOLDERS
                  ? {
                      placeholders: CODEVALANCHE_STUDIO_PANES_PLACEHOLDERS[key] ?? [],
                      ...(CODEVALANCHE_STUDIO_PANES_PLURAL_KEYS.has(key) ? { plural: true as const } : {}),
                    }
                  : key in CODEVALANCHE_STUDIO_HARDCODED_COPY_PLACEHOLDERS ||
                      CODEVALANCHE_STUDIO_HARDCODED_COPY_PLURAL_KEYS.has(key) // Live register #84
                    ? {
                        placeholders: CODEVALANCHE_STUDIO_HARDCODED_COPY_PLACEHOLDERS[key] ?? [],
                        ...(CODEVALANCHE_STUDIO_HARDCODED_COPY_PLURAL_KEYS.has(key) ? { plural: true as const } : {}),
                      }
                    : key in CODEVALANCHE_STUDIO_RUN_STATUS_PLACEHOLDERS
                      ? {
                          placeholders:
                            CODEVALANCHE_STUDIO_RUN_STATUS_PLACEHOLDERS[
                              key as keyof typeof CODEVALANCHE_STUDIO_RUN_STATUS_PLACEHOLDERS
                            ],
                        }
                      : key in CODEVALANCHE_STUDIO_REMAINING_PLACEHOLDERS
                        ? {
                            placeholders:
                              CODEVALANCHE_STUDIO_REMAINING_PLACEHOLDERS[
                                key as keyof typeof CODEVALANCHE_STUDIO_REMAINING_PLACEHOLDERS
                              ],
                            ...(CODEVALANCHE_STUDIO_REMAINING_PLURAL_KEYS.has(key) ? { plural: true as const } : {}),
                          }
                        : // Lot 3b / F1: the transcript's collapsed-history captions count the
                          // entries they hide or could not load; declared so the bundle gate checks
                          // `{count}` in all 17 bundles rather than passing on the first one.
                          key === "studio.voice.pendingSpeech" ||
                            key === "studio.core.olderMessagesNotLoaded" ||
                            key === "studio.core.showEarlierMessages" ||
                            key === "studio.core.earlierMessagesRegion"
                          ? { placeholders: ["count"] as const }
                          : // F2: the picker's per-provider catalog notes name the provider.
                            key === "studio.core.providerCatalogLoading" ||
                              key === "studio.core.providerCatalogStale" ||
                              key === "studio.core.providerCatalogUnavailable"
                            ? { placeholders: ["provider"] as const }
                            : key === "studio.files.actions"
                              ? { placeholders: ["path"] as const }
                              : key === "studio.core.announceApprovalNeeded"
                                ? { placeholders: ["scope"] as const }
                                : key === "studio.core.announceApprovalNeededWithCommand"
                                  ? { placeholders: ["scope", "command"] as const }
                                  : key === "studio.core.announceAgentQuestion"
                                    ? { placeholders: ["question"] as const }
                                    : key === "studio.sidebar.projectCount" ||
                                        key === "studio.control.showMore" ||
                                        key === "studio.composer.staleReferences" ||
                                        key === "studio.restart.tasksStopAfterUpdate" ||
                                        key === "studio.restart.tasksStopAfterwards" ||
                                        key === "studio.restart.tasksStopWithInstaller"
                                      ? { placeholders: ["count"] as const, plural: true as const }
                                      : // Counts of running work are authored as "Label: {count}" in every
                                        // bundle instead of as pluralised sentences: a sentence that has to agree
                                        // with a number is one 17 bundles can only get wrong, while a label and a
                                        // number read correctly in all of them.
                                        key === "studio.core.runningWaitingForYouCount" ||
                                          key === "studio.core.subagentsActiveCount" ||
                                          key === "studio.core.subagentsEndedCount"
                                        ? { placeholders: ["count"] as const }
                                        : key === "studio.technical.wrapper"
                                          ? { placeholders: ["value"] as const }
                                          : key === "studio.control.subscriptionSource" ||
                                              key === "studio.control.apiTokenSource" ||
                                              key === "studio.control.accountLabel"
                                            ? { placeholders: ["provider"] as const }
                                            : key === "studio.composer.slashCommandsNoneForHarness"
                                              ? { placeholders: ["harness"] as const }
                                              : key === "studio.composer.modelReason.missingCredentials" ||
                                                  key === "studio.projects.settings.model" ||
                                                  key === "studio.composer.modelReason.notSignedIn" ||
                                                  key === "studio.composer.modelReason.foundOnComputer" ||
                                                  key === "studio.composer.modelReason.modeExcluded" ||
                                                  key === "studio.composer.modelReason.disabled" ||
                                                  key === "studio.composer.modelReason.noNativeHarness" ||
                                                  key === "studio.composer.modelReason.notInCatalog"
                                                ? { placeholders: ["model"] as const }
                                                : key in CODEVALANCHE_STUDIO_PROJECTS_CONFIGURATION_PLACEHOLDERS
                                                  ? {
                                                      placeholders:
                                                        CODEVALANCHE_STUDIO_PROJECTS_CONFIGURATION_PLACEHOLDERS[key] ??
                                                        [],
                                                    }
                                                  : key in CODEVALANCHE_STUDIO_PROJECTS_RESOURCES_PLACEHOLDERS
                                                    ? {
                                                        placeholders:
                                                          CODEVALANCHE_STUDIO_PROJECTS_RESOURCES_PLACEHOLDERS[key] ??
                                                          [],
                                                      }
                                                    : key === "studio.composer.modelReplacedRetired"
                                                      ? { placeholders: ["from", "to"] as const }
                                                      : key === "studio.control.nativePermissionLabel"
                                                        ? { placeholders: ["harness", "permission"] as const }
                                                        : key === "studio.control.reasoningFastOn" ||
                                                            key === "studio.control.reasoningFastOff"
                                                          ? { placeholders: ["effort"] as const }
                                                          : key === "studio.control.reasoningOnly" ||
                                                              key === "studio.control.fastWithEffort"
                                                            ? { placeholders: ["effort"] as const }
                                                            : key === "studio.control.speedMultiplier"
                                                              ? { placeholders: ["multiplier"] as const }
                                                              : key === "studio.control.speedWithEffort"
                                                              ? { placeholders: ["speed", "effort"] as const }
                                                              : key === "studio.control.projectLabel"
                                                              ? { placeholders: ["project"] as const }
                                                              : key === "studio.offline.summaryWithTime" ||
                                                                  key === "studio.offline.graceUntil" ||
                                                                  key === "studio.offline.graceEndingSoon"
                                                                ? { placeholders: ["time"] as const }
                                                                : {}),
  }))
}
