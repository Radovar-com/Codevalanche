import {
  CODEVALANCHE_COMPOSER_AUTO_CONTINUE_DEFAULT_WAIT_MINUTES,
  CODEVALANCHE_COMPOSER_DEFAULT_FOLLOW_UP_BEHAVIOR,
  CODEVALANCHE_COMPOSER_FOLLOW_UP_BEHAVIORS,
  clampCodevalancheComposerAutoContinueWaitMinutes,
  type CodevalancheComposerFollowUpBehavior,
} from "../../ai/codevalancheComposerFollowUpContract.ts"
import {
  CODEVALANCHE_AGENT_RUN_LIMIT_DEFAULTS,
  CODEVALANCHE_AGENT_RUN_LIMIT_RETIRED_DEFAULTS,
  normalizeCodevalancheAgentRunLimitSetting,
} from "../../agent/codevalancheAgentRunLimitPolicy.ts"
import type { NotificationBlock, NotificationFrequency } from "../../generated/contracts/workspace-routes/settings-reads.ts"

/**
 * #92 follow-up (owner, 11 Oct 2026, "DA APROB"): the one-time migration that
 * turns phone notifications on. A profile saved before the default flipped
 * carries the OLD default `phoneNotifications: false`, which is not a choice;
 * it is read as on, and the marker written with it from then on says the
 * stored value IS the owner's choice (an off after this sticks). The Rust
 * reader (`app_shell::read_notification_settings`) applies the same rule.
 */
const CODEVALANCHE_PHONE_NOTIFICATIONS_DEFAULT_MIGRATION = "20261011-on" as const
/** When a notification rule should fire. */
export type CodevalancheNotificationFrequency = NotificationFrequency
type CodevalancheNotificationSoundCue = "soundFinished" | "soundDecision" | "soundBlocked" | "soundMission"
/**
 * Simplified Codevalanche notification preferences.
 * Codevalanche only interrupts when an agent needs approval, finishes, or fails.
 *
 * The members are the ones the shell reads: `enabled` is the master toggle, `sound` the
 * master for desktop effects, and `phoneNotifications` pushes to paired phones (ON by
 * default, #92, owner 11 Oct 2026). Files saved before the sound cues lack them. The
 * members written here are read only by the screen and by the settings reader.
 */
export type CodevalancheNotificationSettings = Omit<NotificationBlock, CodevalancheNotificationSoundCue>
  & Partial<Pick<NotificationBlock, CodevalancheNotificationSoundCue>> & {
  /** Present once the phone default migration has run; see the constant above. */
  readonly phoneNotificationsDefaultMigration?: typeof CODEVALANCHE_PHONE_NOTIFICATIONS_DEFAULT_MIGRATION
  readonly soundWatchedOnly?: boolean
  readonly soundLaunch?: boolean
  readonly soundVolume?: number
}
/**
 * Composer behavior preferences.
 *
 * ONE follow-up decision, deliberately. The product previously carried
 * "Interaction behavior", "Follow-up behavior" and "Queued Messages" as three
 * separate surfaces answering the same question, which let a user configure a
 * self-contradicting combination. `followUpBehavior` replaces all three.
 *
 * `autoContinueWaitMinutes` is stored INDEPENDENTLY of the toggle: turning
 * auto-continue off must not discard the wait the user chose, or turning it
 * back on silently re-picks a number they never asked for.
 */
export type CodevalancheDesktopComposerSettings = {
  /** null/absent enables suggestions only when a local model is installed. */
  readonly nextMessageSuggestion?: boolean | null
  readonly conversationTitleInstructions?: string
  /** What happens to a message written while a run is still going. */
  readonly followUpBehavior: CodevalancheComposerFollowUpBehavior
  /** Opt-in. OFF by default; nothing continues without the user until it is on. */
  readonly autoContinueNonCriticalQuestions: boolean
  /** Minutes to wait before continuing. Clamped to 1 minute … 24 hours. */
  readonly autoContinueWaitMinutes: number
  /**
   * UPF 1.5, review E1-BUDGET F3: the most steps one run takes before it is
   * stopped like Stop (warned at 80% first); null is Off. Off by default and
   * no longer shown in Settings (owner decision 17 Oct 2026): absent, or the
   * retired default the old row wrote, is Off; another stored number is still
   * honoured (`codevalancheAgentRunLimitPolicy.ts`).
   */
  readonly runMaxSteps?: number | null
  /** The same for the new tokens the harness reports for one run (cache reads never count); null is Off. */
  readonly runMaxTokens?: number | null
}
// ---------------------------------------------------------------------------
// Notification settings defaults & normalization
// ---------------------------------------------------------------------------
/**
 * Default notification preferences for new users: interrupt for approvals and
 * failures, completion only when the window is unfocused, no sound, and no
 * sensitive details in notification payloads.
 */
export function createDefaultCodevalancheNotificationSettings(): CodevalancheNotificationSettings {
  return {
    enabled: true,
    approvalRequests: "always",
    agentFinished: "unfocused",
    failures: "always",
    systemNotifications: true,
    phoneNotifications: true,
    phoneNotificationsDefaultMigration: CODEVALANCHE_PHONE_NOTIFICATIONS_DEFAULT_MIGRATION,
    sound: false,
    soundWatchedOnly: true, soundFinished: true, soundDecision: true, soundBlocked: true,
    soundMission: false, soundLaunch: false, soundVolume: 60,
    hideSensitiveDetails: true,
  }
}
// ---------------------------------------------------------------------------
// Composer settings defaults & normalization
// ---------------------------------------------------------------------------
/**
 * Queue, no auto-continue, five minutes stored.
 *
 * Queue is the default because it is the only follow-up behavior that needs no
 * capability and loses nothing: the message is visible, editable and removable
 * until the run ends. Auto-continue is OFF because continuing a question
 * without the user is the one behavior here that acts on their behalf, and an
 * opt-out default would enable it for people who never read the setting.
 */
export function createDefaultCodevalancheDesktopComposerSettings(): CodevalancheDesktopComposerSettings {
  return {
    nextMessageSuggestion: null,
    conversationTitleInstructions: "",
    followUpBehavior: CODEVALANCHE_COMPOSER_DEFAULT_FOLLOW_UP_BEHAVIOR,
    autoContinueNonCriticalQuestions: false,
    autoContinueWaitMinutes: CODEVALANCHE_COMPOSER_AUTO_CONTINUE_DEFAULT_WAIT_MINUTES,
    runMaxSteps: CODEVALANCHE_AGENT_RUN_LIMIT_DEFAULTS.maxSteps,
    runMaxTokens: CODEVALANCHE_AGENT_RUN_LIMIT_DEFAULTS.maxTokens,
  }
}
/**
 * Accepts a missing, partial, or malformed composer settings object and returns
 * a fully typed value with defaults applied per field.
 *
 * An unrecognized `followUpBehavior` — including the retired "interaction
 * behavior" vocabulary a legacy file might still carry — falls back to Queue
 * rather than refusing the settings file: the safe option is also the default,
 * so a bad value costs the user nothing but a re-pick.
 */
export function normalizeCodevalancheDesktopComposerSettings(
  input: unknown,
): CodevalancheDesktopComposerSettings {
  const defaults = createDefaultCodevalancheDesktopComposerSettings()
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  const behavior = CODEVALANCHE_COMPOSER_FOLLOW_UP_BEHAVIORS
    .find((entry) => entry === raw.followUpBehavior) as CodevalancheComposerFollowUpBehavior | undefined
  return {
    nextMessageSuggestion: typeof raw.nextMessageSuggestion === "boolean" ? raw.nextMessageSuggestion : null,
    conversationTitleInstructions: normalizeConversationTitleInstructions(raw.conversationTitleInstructions),
    followUpBehavior: behavior ?? defaults.followUpBehavior,
    autoContinueNonCriticalQuestions: raw.autoContinueNonCriticalQuestions === true,
    autoContinueWaitMinutes: raw.autoContinueWaitMinutes === undefined
      ? defaults.autoContinueWaitMinutes
      : clampCodevalancheComposerAutoContinueWaitMinutes(raw.autoContinueWaitMinutes),
    // null, absent, damaged or the retired default is Off (the default); another positive whole number is kept.
    runMaxSteps: normalizeCodevalancheAgentRunLimitSetting(raw.runMaxSteps, CODEVALANCHE_AGENT_RUN_LIMIT_DEFAULTS.maxSteps, CODEVALANCHE_AGENT_RUN_LIMIT_RETIRED_DEFAULTS.maxSteps),
    runMaxTokens: normalizeCodevalancheAgentRunLimitSetting(raw.runMaxTokens, CODEVALANCHE_AGENT_RUN_LIMIT_DEFAULTS.maxTokens, CODEVALANCHE_AGENT_RUN_LIMIT_RETIRED_DEFAULTS.maxTokens),
  }
}
function normalizeCodevalancheNotificationFrequency(
  value: unknown,
  fallback: CodevalancheNotificationFrequency,
): CodevalancheNotificationFrequency {
  return value === "never" || value === "unfocused" || value === "always" ? value : fallback
}
/**
 * Accepts a missing, partial, or malformed notification settings object
 * (e.g. from a legacy settings.json) and returns a fully typed value with
 * defaults applied per field.
 */
export function normalizeCodevalancheNotificationSettings(input: unknown): CodevalancheNotificationSettings {
  const defaults = createDefaultCodevalancheNotificationSettings()
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  const phoneMigrated = raw.phoneNotificationsDefaultMigration === CODEVALANCHE_PHONE_NOTIFICATIONS_DEFAULT_MIGRATION
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : defaults.enabled,
    approvalRequests: normalizeCodevalancheNotificationFrequency(raw.approvalRequests, defaults.approvalRequests),
    agentFinished: normalizeCodevalancheNotificationFrequency(raw.agentFinished, defaults.agentFinished),
    failures: normalizeCodevalancheNotificationFrequency(raw.failures, defaults.failures),
    systemNotifications:
      typeof raw.systemNotifications === "boolean" ? raw.systemNotifications : defaults.systemNotifications,
    phoneNotifications:
      typeof raw.phoneNotifications === "boolean" && (raw.phoneNotifications || phoneMigrated)
        ? raw.phoneNotifications
        : defaults.phoneNotifications,
    phoneNotificationsDefaultMigration: CODEVALANCHE_PHONE_NOTIFICATIONS_DEFAULT_MIGRATION,
    sound: typeof raw.sound === "boolean" ? raw.sound : defaults.sound,
    // Existing users who opted into the old completion beep keep completion only.
    soundWatchedOnly: typeof raw.soundWatchedOnly === "boolean" ? raw.soundWatchedOnly : raw.sound !== true,
    soundFinished: typeof raw.soundFinished === "boolean" ? raw.soundFinished : true,
    soundDecision: typeof raw.soundDecision === "boolean" ? raw.soundDecision : raw.sound !== true,
    soundBlocked: typeof raw.soundBlocked === "boolean" ? raw.soundBlocked : raw.sound !== true,
    soundMission: typeof raw.soundMission === "boolean" ? raw.soundMission : false,
    soundLaunch: typeof raw.soundLaunch === "boolean" ? raw.soundLaunch : false,
    soundVolume: typeof raw.soundVolume === "number" && Number.isFinite(raw.soundVolume)
      ? Math.min(100, Math.max(0, Math.round(raw.soundVolume))) : 60,
    hideSensitiveDetails:
      typeof raw.hideSensitiveDetails === "boolean" ? raw.hideSensitiveDetails : defaults.hideSensitiveDetails,
  }
}

export function normalizeConversationTitleInstructions(value: unknown): string {
  if (typeof value !== "string") return ""
  const printable = Array.from(value, char => {
    const code = char.codePointAt(0)!
    return code < 32 || code === 127 ? " " : char
  }).join("")
  return Array.from(printable.replace(/\s+/gu, " ").trim()).slice(0, 240).join("")
}
