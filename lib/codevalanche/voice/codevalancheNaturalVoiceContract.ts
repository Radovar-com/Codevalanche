import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"
/** Shared renderer/server contract for the approved, offline natural voices. */
export const CODEVALANCHE_NATURAL_VOICE_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/voice/synthesis")
export const CODEVALANCHE_NATURAL_VOICE_DOWNLOAD_TOKEN = "download-natural-voices"
export const CODEVALANCHE_NATURAL_VOICES_CHANGED_EVENT = "codevalanche:natural-voices-changed"
/** Proper license title; its full terms are shipped with the application. */
export const CODEVALANCHE_NATURAL_VOICE_LICENSE_TITLE = "BigScience Open RAIL-M"
export const CODEVALANCHE_NATURAL_VOICE_LICENSE_URL = "/licenses/supertonic-model.txt"
export const CODEVALANCHE_NATURAL_VOICE_MAX_TEXT_CHARS = 300
export const CODEVALANCHE_NATURAL_VOICES = [
  { id: "local:F1", displayName: "Natural — Female", language: "en-US" },
  { id: "local:M1", displayName: "Natural — Male", language: "en-US" },
] as const
export type CodevalancheNaturalVoiceId = typeof CODEVALANCHE_NATURAL_VOICES[number]["id"]
/**
 * The languages Supertonic 3 speaks, as its model card lists them (31). Each
 * voice speaks all of them: the text is wrapped in the language's tag. Any
 * other language is read by the system voice.
 */
export const CODEVALANCHE_NATURAL_VOICE_LANGUAGES = [
  "en", "ko", "ja", "ar", "bg", "cs", "da", "de", "el", "es", "et", "fi", "fr", "hi", "hr", "hu",
  "id", "it", "lt", "lv", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sv", "tr", "uk", "vi",
] as const
export type CodevalancheNaturalVoiceLanguage = typeof CODEVALANCHE_NATURAL_VOICE_LANGUAGES[number]
export function isCodevalancheNaturalVoiceLanguage(value: unknown): value is CodevalancheNaturalVoiceLanguage {
  return typeof value === "string" && (CODEVALANCHE_NATURAL_VOICE_LANGUAGES as readonly string[]).includes(value)
}
export type CodevalancheNaturalVoiceStatus = {
  readonly ok: true
  readonly state: "missing" | "downloading" | "ready" | "failed"
  readonly downloadedBytes: number
  readonly totalBytes: number
  readonly error: string | null
  readonly voices: readonly { readonly id: string; readonly displayName: string; readonly language: string }[]
}
export type CodevalancheNaturalVoiceAction =
  | { readonly action: "install"; readonly confirmationToken: typeof CODEVALANCHE_NATURAL_VOICE_DOWNLOAD_TOKEN }
  | { readonly action: "cancel" }
  | {
      readonly action: "speak"
      readonly text: string
      readonly voiceId: CodevalancheNaturalVoiceId
      readonly rate: number
      /** Absent: English, as before the language was sent. */
      readonly language?: CodevalancheNaturalVoiceLanguage
    }
  /** Load the voice now and keep it loaded a while longer; speaks nothing. */
  | { readonly action: "warm" }

export function parseCodevalancheNaturalVoiceAction(value: unknown): CodevalancheNaturalVoiceAction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const hasOnly = (keys: readonly string[]) => Object.keys(raw).every(key => keys.includes(key))
  if (raw.action === "cancel" && hasOnly(["action"])) return { action: "cancel" }
  if (raw.action === "warm" && hasOnly(["action"])) return { action: "warm" }
  if (raw.action === "install" && hasOnly(["action", "confirmationToken"]) && raw.confirmationToken === CODEVALANCHE_NATURAL_VOICE_DOWNLOAD_TOKEN) {
    return { action: "install", confirmationToken: CODEVALANCHE_NATURAL_VOICE_DOWNLOAD_TOKEN }
  }
  if (raw.action !== "speak" || !hasOnly(["action", "text", "voiceId", "rate", "language"])) return null
  const language = raw.language === undefined ? undefined : isCodevalancheNaturalVoiceLanguage(raw.language) ? raw.language : null
  if (language === null) return null
  const text = typeof raw.text === "string" ? raw.text.trim() : ""
  const rate = raw.rate === undefined ? 1 : raw.rate
  if (!text || text.length > CODEVALANCHE_NATURAL_VOICE_MAX_TEXT_CHARS || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) return null
  if (raw.voiceId !== "local:F1" && raw.voiceId !== "local:M1") return null
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0.5 || rate > 2) return null
  return { action: "speak", text, voiceId: raw.voiceId, rate, ...(language !== undefined ? { language } : {}) }
}
