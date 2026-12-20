/** Only ordinary desktop answer parts carry this provenance. Status, approval
 * and error messages stay outside the interruption policy. */
export type VoiceAnswerOrigin = {
  readonly runId: string
  readonly beforeSteer?: string
  readonly takenSteerIds?: readonly string[]
}

// The effect of a match is strictly local: yield the audio floor. No transport
// cancellation, permission, change of tools, or alteration of the transcript.
const pause = /^(?:stop|hold on|wait a (?:minute|second)|stai(?: puțin| putin)?|oprește(?:-te)?|opreste(?:-te)?|attends|arrête|stopp|warte|aspetta|fermati|espera|espere|стой|подожди|dur|bekle|tunggu|khoan đã|انتظر|توقف|रुको|待って|ちょっと待って|잠깐만|멈춰|等一下|請等一下|请等一下|停一下)(?=$|[\s\p{P}])/u
const correction = /^(?:wait|no|nu|non|nein|não|нет|hayır|tidak|không|لا|नहीं|いや|아니|不|不是)(?:$|[\p{P}])/u

export function yieldsVoiceFloor(text: string): boolean {
  const opening = text.trim().normalize("NFC").toLowerCase()
  return pause.test(opening) || correction.test(opening)
}

export function sameVoiceOrigin(a?: VoiceAnswerOrigin, b?: VoiceAnswerOrigin): boolean {
  return a?.runId === b?.runId && a?.beforeSteer === b?.beforeSteer
    && (a?.takenSteerIds?.length ?? 0) === (b?.takenSteerIds?.length ?? 0)
    && (a?.takenSteerIds ?? []).every((id, i) => id === b?.takenSteerIds?.[i])
}
