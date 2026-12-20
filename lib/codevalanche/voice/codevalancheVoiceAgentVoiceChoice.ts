/**
 * Which natural voice the microphone menu ticks under "Agent voice in voice
 * mode". No saved voice (`null`) is the female natural voice, the default the
 * voice mode reads replies in; another system voice selects neither row.
 */
import { fromCodevalancheVoiceHostVoiceURI } from "./codevalancheVoiceHostSpeaker.ts"

export type CodevalancheComposerAgentVoiceId = "local:F1" | "local:M1"

export function resolveCodevalancheComposerAgentVoice(voiceURI: string | null): CodevalancheComposerAgentVoiceId | null {
  if (voiceURI === null) return "local:F1"
  const id = fromCodevalancheVoiceHostVoiceURI(voiceURI)
  return id === "local:F1" || id === "local:M1" ? id : null
}
