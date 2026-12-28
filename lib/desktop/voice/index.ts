/** Browser-safe voice preferences. */
export * as voiceSettings from "./codevalancheDesktopVoiceSettings.ts"
export {
  createDefaultCodevalancheDesktopVoiceSettings,
  type CodevalancheDesktopVoiceSettings,
} from "./codevalancheDesktopVoiceSettings.ts"
export {
  CODEVALANCHE_VOICE_FRAME_SAMPLES,
  CODEVALANCHE_VOICE_TARGET_SAMPLE_RATE,
  encodeCodevalancheVoicePcm16,
  encodeCodevalancheVoiceWav,
  measureCodevalancheVoicePeak,
  measureCodevalancheVoiceRms,
} from "../../codevalanche/voice/codevalancheVoiceAudioFrames.ts"
export {
  CODEVALANCHE_VOICE_MODEL_VARIANTS,
  isCodevalancheVoiceModelInstallable,
  type CodevalancheVoiceInstallJob,
  type CodevalancheVoiceInstalledModel,
  type CodevalancheVoiceModelVariant,
  type VoiceSettingsStatus,
} from "../../codevalanche/voice/codevalancheVoiceModelCatalog.ts"
export type { CodevalancheVoiceSpeechVoice } from "../../codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"
export {
  CODEVALANCHE_VOICE_DEFAULT_ROUTE,
  CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT,
  CODEVALANCHE_VOICE_DICTATION_LANGUAGE_AUTO,
  CODEVALANCHE_VOICE_DICTATION_LANGUAGE_CHANGED_EVENT,
  CODEVALANCHE_VOICE_DICTATION_LANGUAGE_STORAGE_KEY,
  CODEVALANCHE_VOICE_DICTATION_LANGUAGES,
  CODEVALANCHE_VOICE_ENGINE_PREFERENCE_CHANGED_EVENT,
  CODEVALANCHE_VOICE_ENGINE_PREFERENCE_STORAGE_KEY,
  describeCodevalancheVoiceProviderSupport,
  parseCodevalancheVoiceDictationLanguage,
  type CodevalancheVoiceRoute,
  type CodevalancheVoiceUnavailableCode,
} from "../../codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
