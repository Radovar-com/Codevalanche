import type { DesktopHostArgs } from "../../../lib/generated/contracts/desktop-host/index.ts"
import { isCustodyAnswered, isCustodyCard, type CustodyCardReply } from "../../../lib/generated/contracts/studio-decision-replies.ts"

// Dedicated native route. No question answers, chat messages, storage or telemetry.
export type CustodyScope = DesktopHostArgs<"studio_custody_pending">["scope"]

export type CustodyCard = CustodyCardReply

type NativeCustody = {
  pending(scope: CustodyScope): Promise<unknown>
  answer(frame: Uint8Array): Promise<unknown>
}

const native = () => (window as Window & { codevalancheCustody?: NativeCustody }).codevalancheCustody

export async function readCustody(scope: CustodyScope): Promise<CustodyCard | null> {
  const card = await native()?.pending(scope)
  return isCustodyCard(card) ? card : null
}

export function validCustodySecret(secret: string): boolean {
  return /^[\x21-\x7e]{1,4096}$/.test(secret)
}

export async function answerCustody(card: CustodyCard, secret: string | null): Promise<boolean> {
  const cue = native()
  if (!cue || card.status !== "waiting") return false
  if (secret !== null && !validCustodySecret(secret)) return false
  // Only public metadata becomes JSON. Encode directly into the disposable IPC buffer.
  const codec = new TextEncoder()
  const metadata = codec.encode(JSON.stringify(card))
  const frame = new Uint8Array(4 + metadata.length + (secret?.length ?? 0))
  new DataView(frame.buffer).setUint32(0, metadata.length)
  frame.set(metadata, 4)
  try {
    if (secret) codec.encodeInto(secret, frame.subarray(4 + metadata.length))
    secret = null
    const answered = await cue.answer(frame)
    return isCustodyAnswered(answered) && answered
  } finally {
    frame.fill(0)
  }
}
