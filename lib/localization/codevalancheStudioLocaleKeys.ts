import { HANDOFF_REVIEW_KEYS } from "./bundles/handoffReview.ts"
import { QUEUE_CHANGE_KEYS } from "./bundles/queueChanges.ts"
import { PROJECT_COMMAND_KEYS } from "./bundles/projectCommands.ts"
import { PAGE_ANNOTATION_RECHECK_KEYS } from "./bundles/pageAnnotationRecheck.ts"
import { CODEVALANCHE_STUDIO_PUBLISH_LOCALE_KEYS } from "./codevalancheStudioPublishLocaleKeys.ts"
import { CONVERSATION_TRANSFER_LOCALE_KEYS } from "./codevalancheConversationTransferLocale.ts"
import type { ApplicationErrorMessageKey } from "../errors/applicationError.ts"
import { CODEVALANCHE_STUDIO_SERVICE_FAILURE_LOCALE_KEYS } from "./codevalancheStudioServiceFailureLocaleKeys.ts"
import { CODEVALANCHE_LIMIT_ERROR_LOCALE_KEYS } from "./codevalancheLimitErrorLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_IOS_DEVICE_LOCALE_KEYS } from "./codevalancheStudioIosDeviceLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_HOST_LOAD_LOCALE_KEYS } from "./codevalancheStudioHostLoadLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_ARTIFACTS_LOCALE_KEYS } from "./codevalancheStudioArtifactsLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_BROWSER_AGENT_LOCALE_KEYS } from "./codevalancheStudioBrowserAgentLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_PROJECTS_RESOURCES_LOCALE_KEYS } from "./codevalancheStudioProjectsResourcesLocaleKeys.ts"
import { PROJECTS_ERROR_MESSAGE_KEYS } from "../projects/codevalancheProjectsErrors.ts"
import { CODEVALANCHE_STUDIO_PROJECTS_ACTIONS_LOCALE_KEYS } from "./codevalancheStudioProjectsActionsLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_PROJECTS_ATTENTION_LOCALE_KEYS } from "./codevalancheStudioProjectsAttentionLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_PROJECTS_AUTONOMY_LOCALE_KEYS } from "./codevalancheStudioProjectsAutonomyLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_PROJECTS_CONFIGURATION_LOCALE_KEYS } from "./codevalancheStudioProjectsConfigurationLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_PROJECTS_SETTINGS_LOCALE_KEYS } from "./codevalancheStudioProjectsSettingsLocaleKeys.ts"
import { CODEVALANCHE_AUTOMATION_LOCALE_KEYS } from "./codevalancheAutomationLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_HARDCODED_COPY_LOCALE_KEYS } from "./codevalancheStudioHardcodedCopyLocaleKeys.ts" // Live register #84
import type { CodevalancheLocaleKeyDefinition } from "./codevalancheLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_SUBSCRIPTIONS_LOCALE_KEYS } from "./codevalancheStudioSubscriptionsLocaleKeys.ts" // The subscription rings and their card.
import { CODEVALANCHE_STUDIO_PLAN_IN_CHAT_LOCALE_KEYS } from "./codevalancheStudioPlanInChatLocaleKeys.ts" // Plan in chat, 7 Dec 2026.
import { CODEVALANCHE_STUDIO_FIRST_RUN_LOCALE_KEYS } from "./codevalancheStudioFirstRunLocaleKeys.ts" // The first run, 10 Dec 2026.
import { CODEVALANCHE_STUDIO_PANES_LOCALE_KEYS } from "./codevalancheStudioPanesLocaleKeys.ts" // The panes beside the conversation and their bar.
import { CODEVALANCHE_STUDIO_NEW_BAR_LOCALE_KEYS } from "./codevalancheStudioNewBarLocaleKeys.ts" // The new top bar.
import { CODEVALANCHE_STUDIO_POLISH_LOCALE_KEYS } from "./codevalancheStudioPolishLocaleKeys.ts" // Polish, 20 Oct 2026.
import { CODEVALANCHE_STUDIO_PEER_MESSAGE_LOCALE_KEYS } from "./codevalancheStudioPeerMessageLocaleKeys.ts" // Messaging between conversations, 30 Oct 2026.
import { CODEVALANCHE_STUDIO_CLAUDE_FOLDER_TRUST_LOCALE_KEYS } from "./codevalancheStudioClaudeFolderTrustLocaleKeys.ts" // F1, 22 Oct 2026.
import { CODEVALANCHE_STUDIO_ANDROID_DEVICE_LOCALE_KEYS } from "./codevalancheStudioAndroidDeviceLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_COORDINATOR_LOCALE_KEYS } from "./codevalancheStudioCoordinatorLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_PROJECT_SETTINGS_WINDOW_LOCALE_KEYS } from "./codevalancheStudioProjectSettingsWindowLocaleKeys.ts"
import { buildCodevalancheStudioLocaleDefinitions } from "./codevalancheStudioLocaleDefinitions.ts"
import { CODEVALANCHE_STUDIO_NOTICE_LOCALE_KEYS } from "./codevalancheStudioNoticeLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_FIGMA_LOCALE_KEYS } from "./codevalancheStudioFigmaLocaleKeys.ts" // Figma tab (claude/figma-browser)
import { CODEVALANCHE_STUDIO_ACTIVITY_DIFF_STATS_LOCALE_KEYS } from "./codevalancheStudioActivityDiffStatsLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_ACTIVITY_PULL_REQUEST_LOCALE_KEYS } from "./codevalancheStudioActivityPullRequestLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_WEB_REMOTE_LOCALE_KEYS } from "./codevalancheStudioWebRemoteLocaleKeys.ts"
import { TURN_JOURNAL_AND_COMPONENTS_KEYS } from "./studioLocaleKeys/turnJournalAndComponents.ts"
import { EDITOR_AND_REVIEW_KEYS } from "./studioLocaleKeys/editorAndReview.ts"
import { SERVICES_AND_CONVERSATION_KEYS } from "./studioLocaleKeys/servicesAndConversation.ts"
import { HANDOFF_KEYS } from "./studioLocaleKeys/handoff.ts"
import { CONTEXT_KEYS } from "./studioLocaleKeys/context.ts"
import { WORKSPACE_AND_COMPOSER_KEYS } from "./studioLocaleKeys/workspaceAndComposer.ts"
import { ACCOUNT_AND_RECOVERY_KEYS } from "./studioLocaleKeys/accountAndRecovery.ts"
import { ONBOARDING_KEYS } from "./studioLocaleKeys/onboarding.ts"
import { REACTIONS_AND_VOICE_KEYS } from "./studioLocaleKeys/reactionsAndVoice.ts"
import { TERMINAL_AND_MODEL_CONTROLS_KEYS } from "./studioLocaleKeys/terminalAndModelControls.ts"
import { CORE_ACTIONS_KEYS } from "./studioLocaleKeys/coreActions.ts"
import { PROJECTS_AND_CORE_KEYS } from "./studioLocaleKeys/projectsAndCore.ts"
import { RESTART_AND_SESSION_KEYS } from "./studioLocaleKeys/restartAndSession.ts"
import { MODEL_AND_PERMISSIONS_KEYS } from "./studioLocaleKeys/modelAndPermissions.ts"
import { SHARED_ACTIONS_KEYS } from "./studioLocaleKeys/sharedActions.ts"
import { BROWSER_AND_IMPORT_KEYS } from "./studioLocaleKeys/browserAndImport.ts"
import { GIT_KEYS } from "./studioLocaleKeys/git.ts"
import { COMPANION_AND_ANNOTATIONS_KEYS } from "./studioLocaleKeys/companionAndAnnotations.ts"
import { RUN_STATUS_AND_RECOVERY_KEYS } from "./studioLocaleKeys/runStatusAndRecovery.ts"
import { STEPS_AND_ACTIVITY_KEYS } from "./studioLocaleKeys/stepsAndActivity.ts"
import { FIRST_RUN_AND_START_KEYS } from "./studioLocaleKeys/firstRunAndStart.ts"
import { RUN_CARDS_KEYS } from "./studioLocaleKeys/runCards.ts"
import { MESSAGES_AND_LIVE_STATUS_KEYS } from "./studioLocaleKeys/messagesAndLiveStatus.ts"
import { WORKSPACE_CONTROLS_KEYS } from "./studioLocaleKeys/workspaceControls.ts"
import { NOTIFICATIONS_AND_QUEUE_KEYS } from "./studioLocaleKeys/notificationsAndQueue.ts"
import { RECIPES_AND_BROWSER_KEYS } from "./studioLocaleKeys/recipesAndBrowser.ts"
import { PROJECT_SETTINGS_AND_MISSIONS_KEYS } from "./studioLocaleKeys/projectSettingsAndMissions.ts"

export const CODEVALANCHE_STUDIO_LOCALE_KEYS = [
  ...QUEUE_CHANGE_KEYS,
  ...PAGE_ANNOTATION_RECHECK_KEYS,
  ...PROJECT_COMMAND_KEYS,
  ...TURN_JOURNAL_AND_COMPONENTS_KEYS,
  ...EDITOR_AND_REVIEW_KEYS,
  ...CODEVALANCHE_STUDIO_PUBLISH_LOCALE_KEYS,
  ...CONVERSATION_TRANSFER_LOCALE_KEYS,
  ...SERVICES_AND_CONVERSATION_KEYS,
  ...HANDOFF_REVIEW_KEYS,
  ...HANDOFF_KEYS,
  "studio.chat.newMessages",

  ...CODEVALANCHE_STUDIO_SERVICE_FAILURE_LOCALE_KEYS,
  ...CODEVALANCHE_LIMIT_ERROR_LOCALE_KEYS,
  ...CODEVALANCHE_STUDIO_IOS_DEVICE_LOCALE_KEYS,
  ...CODEVALANCHE_STUDIO_HOST_LOAD_LOCALE_KEYS,
  ...CONTEXT_KEYS,
  ...CODEVALANCHE_STUDIO_SUBSCRIPTIONS_LOCALE_KEYS, // The subscription rings and their card.
  ...CODEVALANCHE_STUDIO_PANES_LOCALE_KEYS, // The panes beside the conversation and their bar.
  ...CODEVALANCHE_STUDIO_PLAN_IN_CHAT_LOCALE_KEYS, // Plan in chat, 7 Dec 2026.
  ...CODEVALANCHE_STUDIO_FIRST_RUN_LOCALE_KEYS, // The first run, 10 Dec 2026.
  ...CODEVALANCHE_STUDIO_NEW_BAR_LOCALE_KEYS, // The new top bar.
  ...CODEVALANCHE_STUDIO_POLISH_LOCALE_KEYS, // Polish, 20 Oct 2026.
  ...CODEVALANCHE_STUDIO_PEER_MESSAGE_LOCALE_KEYS, // Messaging between conversations, 30 Oct 2026.
  ...CODEVALANCHE_STUDIO_CLAUDE_FOLDER_TRUST_LOCALE_KEYS, // F1: "Do you trust this folder?"
  ...CODEVALANCHE_STUDIO_ANDROID_DEVICE_LOCALE_KEYS,
  ...CODEVALANCHE_STUDIO_NOTICE_LOCALE_KEYS,
  ...CODEVALANCHE_STUDIO_FIGMA_LOCALE_KEYS, // Figma tab (claude/figma-browser)
  ...CODEVALANCHE_STUDIO_WEB_REMOTE_LOCALE_KEYS,
  ...CODEVALANCHE_STUDIO_PROJECTS_ACTIONS_LOCALE_KEYS, // ProjectsAdd4Actions.
  ...CODEVALANCHE_STUDIO_PROJECTS_ATTENTION_LOCALE_KEYS, // Projects attention (sol/projects-multi-model).
  ...CODEVALANCHE_STUDIO_PROJECTS_AUTONOMY_LOCALE_KEYS,
  ...CODEVALANCHE_STUDIO_PROJECTS_CONFIGURATION_LOCALE_KEYS,
  ...WORKSPACE_AND_COMPOSER_KEYS,
  ...ACCOUNT_AND_RECOVERY_KEYS,
  ...ONBOARDING_KEYS,
  ...REACTIONS_AND_VOICE_KEYS,
  ...TERMINAL_AND_MODEL_CONTROLS_KEYS,
  ...CORE_ACTIONS_KEYS,
  ...CODEVALANCHE_STUDIO_PROJECTS_SETTINGS_LOCALE_KEYS,
  ...CODEVALANCHE_STUDIO_PROJECTS_RESOURCES_LOCALE_KEYS,
  ...PROJECTS_ERROR_MESSAGE_KEYS,
  ...PROJECTS_AND_CORE_KEYS,
  ...RESTART_AND_SESSION_KEYS,
  ...MODEL_AND_PERMISSIONS_KEYS,
  ...SHARED_ACTIONS_KEYS,
  ...CODEVALANCHE_AUTOMATION_LOCALE_KEYS,
  ...BROWSER_AND_IMPORT_KEYS,
  ...GIT_KEYS,
  ...COMPANION_AND_ANNOTATIONS_KEYS,
  ...RUN_STATUS_AND_RECOVERY_KEYS,
  ...STEPS_AND_ACTIVITY_KEYS,
  ...FIRST_RUN_AND_START_KEYS,
  ...RUN_CARDS_KEYS,
  ...MESSAGES_AND_LIVE_STATUS_KEYS,
  ...WORKSPACE_CONTROLS_KEYS,
  ...NOTIFICATIONS_AND_QUEUE_KEYS,
  ...CODEVALANCHE_STUDIO_HARDCODED_COPY_LOCALE_KEYS, // Live register #84: copy that was English in the code.
  ...RECIPES_AND_BROWSER_KEYS,
  ...CODEVALANCHE_STUDIO_ARTIFACTS_LOCALE_KEYS,
  ...CODEVALANCHE_STUDIO_COORDINATOR_LOCALE_KEYS,
  ...CODEVALANCHE_STUDIO_PROJECT_SETTINGS_WINDOW_LOCALE_KEYS,
  ...CODEVALANCHE_STUDIO_BROWSER_AGENT_LOCALE_KEYS,
  ...CODEVALANCHE_STUDIO_ACTIVITY_DIFF_STATS_LOCALE_KEYS, // Activity + diff stats (sol/activity-diff-stats).
  ...CODEVALANCHE_STUDIO_ACTIVITY_PULL_REQUEST_LOCALE_KEYS,
  ...PROJECT_SETTINGS_AND_MISSIONS_KEYS,
] as const

export type CodevalancheStudioLocaleKey = (typeof CODEVALANCHE_STUDIO_LOCALE_KEYS)[number] | ApplicationErrorMessageKey

export const CODEVALANCHE_STUDIO_LOCALE_KEY_DEFINITIONS: readonly CodevalancheLocaleKeyDefinition[] =
  buildCodevalancheStudioLocaleDefinitions(CODEVALANCHE_STUDIO_LOCALE_KEYS)
