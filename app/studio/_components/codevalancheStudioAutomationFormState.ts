import {
  clampCodevalancheDesktopAutomationCooldownPolicy,
  clampCodevalancheDesktopAutomationRetryPolicy,
  CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_RETRY_POLICY,
  normalizeCodevalancheDesktopAutomationMisfirePolicy,
  type CodevalancheDesktopAutomationCooldownPolicy,
  type CodevalancheDesktopAutomationMisfirePolicy,
  type CodevalancheDesktopAutomationRetryPolicy,
  type CodevalancheDesktopAutomationRetryStrategy,
  type CodevalancheDesktopAutomationTrigger,
} from "../../../lib/desktop/codevalancheDesktopAutomationTypes.ts"
import type { SchedulePresetV1 } from "../../../lib/generated/contracts/automation-delivery/types.ts"
import type { CodevalancheStudioAutomationListItem } from "./codevalancheStudioAutomationsData"

/**
 * The Automations dialog form, as data.
 *
 * These are the functions that turn what the user typed into the trigger and
 * the policies the ledger stores, and back again for an edit. They live in a
 * plain module rather than beside the JSX so a test can execute them: the test
 * runner strips types from .ts but cannot load a .tsx at run time, so anything
 * that stayed in the component file could only ever be read, not run.
 */
export type AutomationFormState = {
  nativePermission: import("../../../lib/ai/codevalancheNativePermission.ts").CodevalancheNativePermission | null
  editingId: string | null
  name: string
  description: string
  instructions: string
  stopCondition: string
  watchFile?: string
  preset: "manual" | SchedulePresetV1
  time: string
  hourlyMinute: string
  weekday: string
  modelId: string
  connectionId: string
  harnessId: string
  reasoningEffort: string
  retryStrategy: CodevalancheDesktopAutomationRetryStrategy
  retryMaxAttempts: string
  retryBaseDelayMinutes: string
  retryMaxDelayMinutes: string
  retryCanceled: boolean
  misfirePolicy: CodevalancheDesktopAutomationMisfirePolicy
  cooldownEnabled: boolean
  cooldownAfterFailures: string
  cooldownMinutes: string
  /** What the edited automation has saved. The fields show minutes; a field left as it was keeps its exact time. */
  stored?: {
    readonly retryPolicy: CodevalancheDesktopAutomationRetryPolicy
    readonly cooldown: CodevalancheDesktopAutomationCooldownPolicy
  }
}

export const EMPTY_AUTOMATION_FORM: AutomationFormState = {
  nativePermission: null,
  editingId: null,
  name: "",
  description: "",
  instructions: "",
  stopCondition: "",
  watchFile: "",
  preset: "manual",
  time: "09:00",
  hourlyMinute: "0",
  weekday: "1",
  modelId: "",
  connectionId: "",
  harnessId: "",
  reasoningEffort: "",
  retryStrategy: "none",
  retryMaxAttempts: "3",
  retryBaseDelayMinutes: "1",
  retryMaxDelayMinutes: "15",
  retryCanceled: false,
  misfirePolicy: "run_once",
  cooldownEnabled: false,
  cooldownAfterFailures: "3",
  cooldownMinutes: "30",
}

const MINUTE_MS = 60_000

/**
 * A number the user typed, or the default when the field is empty.
 *
 * `Number(raw) || fallback` cannot tell an empty field from a typed zero, so a
 * user who asked for the smallest cooldown by typing 0 silently got the 30
 * minute default instead - a policy they did not choose and were never told
 * about. A blank field means "unset" and takes the default; a real number,
 * zero included, is passed to the clamp that already owns the bounds.
 */
function readAutomationFormNumber(raw: string, fallback: number): number {
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : fallback
}

/** Minutes as the form shows them: 1 second reads 0.02, never 1. */
function automationFormMinutes(ms: number): string {
  return String(Math.round(ms / (MINUTE_MS / 100)) / 100)
}

function readAutomationFormDelay(raw: string, fallbackMinutes: number, storedMs: number | undefined): number {
  if (storedMs !== undefined && raw === automationFormMinutes(storedMs)) return storedMs
  return readAutomationFormNumber(raw, fallbackMinutes) * MINUTE_MS
}

export function buildAutomationCooldownFromForm(
  form: AutomationFormState,
): CodevalancheDesktopAutomationCooldownPolicy {
  return clampCodevalancheDesktopAutomationCooldownPolicy({
    enabled: form.cooldownEnabled,
    afterConsecutiveFailures: readAutomationFormNumber(form.cooldownAfterFailures, 3),
    cooldownMs: readAutomationFormDelay(form.cooldownMinutes, 30, form.stored?.cooldown.cooldownMs),
  })
}

export function buildAutomationRetryPolicyFromForm(
  form: AutomationFormState,
): CodevalancheDesktopAutomationRetryPolicy {
  if (form.watchFile) return CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_RETRY_POLICY
  return clampCodevalancheDesktopAutomationRetryPolicy({
    strategy: form.retryStrategy,
    maxAttempts: readAutomationFormNumber(form.retryMaxAttempts, CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_RETRY_POLICY.maxAttempts),
    baseDelayMs: readAutomationFormDelay(form.retryBaseDelayMinutes, 1, form.stored?.retryPolicy.baseDelayMs),
    maxDelayMs: readAutomationFormDelay(form.retryMaxDelayMinutes, 15, form.stored?.retryPolicy.maxDelayMs),
    retryCanceled: form.retryCanceled,
  })
}

/** The retry and cooldown an edit changed; what was left as saved is not sent. */
export function buildAutomationTimingPatchFromForm(form: AutomationFormState): {
  retryPolicy?: CodevalancheDesktopAutomationRetryPolicy
  cooldown?: CodevalancheDesktopAutomationCooldownPolicy
} {
  const retryPolicy = buildAutomationRetryPolicyFromForm(form)
  const cooldown = buildAutomationCooldownFromForm(form)
  const isStored = (value: unknown, stored: unknown) => JSON.stringify(value) === JSON.stringify(stored)
  return {
    ...(isStored(retryPolicy, form.stored?.retryPolicy) ? {} : { retryPolicy }),
    ...(isStored(cooldown, form.stored?.cooldown) ? {} : { cooldown }),
  }
}

export function buildAutomationTriggerFromForm(form: AutomationFormState): CodevalancheDesktopAutomationTrigger {
  if (form.preset === "manual") return { type: "manual" }
  if (form.preset === "hourly") {
    const minute = Math.min(59, Math.max(0, Number(form.hourlyMinute) || 0))
    return { type: "schedule", preset: "hourly", time: `0:${String(minute).padStart(2, "0")}` }
  }
  if (form.preset === "weekly") {
    return {
      type: "schedule",
      preset: "weekly",
      time: form.time || "09:00",
      weekday: Math.min(7, Math.max(1, Number(form.weekday) || 1)),
    }
  }
  return { type: "schedule", preset: form.preset, time: form.time || "09:00" }
}

export function buildAutomationFormFromItem(item: CodevalancheStudioAutomationListItem): AutomationFormState {
  const { automation } = item
  const trigger = automation.trigger
  const retryPolicy = clampCodevalancheDesktopAutomationRetryPolicy(automation.retryPolicy)
  const cooldown = clampCodevalancheDesktopAutomationCooldownPolicy(automation.cooldown)
  const base: AutomationFormState = {
    ...EMPTY_AUTOMATION_FORM,
    editingId: automation.id,
    name: automation.name,
    description: automation.description,
    instructions: automation.instructions,
    stopCondition: automation.stopCondition ?? "",
    watchFile: automation.watch?.file ?? "",
    modelId: automation.modelId,
    connectionId: automation.connectionId ?? "",
    harnessId: automation.harnessId ?? "",
    reasoningEffort: automation.reasoningEffort ?? "",
    nativePermission: automation.nativePermission ?? null,
    retryStrategy: retryPolicy.strategy,
    // "No retry" stores one attempt; the hidden field keeps the form's own
    // starting budget, so choosing a retry strategy later starts from 3.
    retryMaxAttempts: retryPolicy.strategy === "none"
      ? EMPTY_AUTOMATION_FORM.retryMaxAttempts
      : String(retryPolicy.maxAttempts),
    retryBaseDelayMinutes: automationFormMinutes(retryPolicy.baseDelayMs),
    retryMaxDelayMinutes: automationFormMinutes(retryPolicy.maxDelayMs),
    retryCanceled: retryPolicy.retryCanceled,
    misfirePolicy: normalizeCodevalancheDesktopAutomationMisfirePolicy(automation.misfirePolicy),
    cooldownEnabled: cooldown.enabled,
    cooldownAfterFailures: String(cooldown.afterConsecutiveFailures),
    cooldownMinutes: automationFormMinutes(cooldown.cooldownMs),
    stored: { retryPolicy, cooldown },
  }
  if (trigger.type === "manual") return base
  const time = trigger.time || "09:00"
  if (trigger.preset === "hourly") {
    const minute = time.includes(":") ? time.split(":")[1] : "0"
    return { ...base, preset: "hourly", hourlyMinute: String(Number(minute) || 0) }
  }
  return {
    ...base,
    preset: trigger.preset,
    time: /^\d{1,2}(?::\d{2})?$/.test(time) ? (time.includes(":") ? time : `${time}:00`).padStart(5, "0") : "09:00",
    weekday: String(trigger.weekday || 1),
  }
}
