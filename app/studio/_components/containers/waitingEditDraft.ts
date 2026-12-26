type DraftStore = Pick<typeof import("./studioDurableUiStateClient.ts"),
  "readWaitingEditCopy" | "saveStudioWorkspaceComposerDraft" |
  "toStudioUiComposerDraft" | "transferWaitingEditCopy">

export type WaitingEditOwner = {
  storage: DraftStore
  tenantId: string
  userId: string
  workspaceId: string
  conversationId: string
  generation?: string
}

export type EditPlace = { storage: DraftStore; workspaceId: string; conversationId: string; digest: string; atomic?: boolean }

export function editorIdentity(owner: WaitingEditOwner | undefined, rowId: string | undefined,
  promptId: string, body: string, displayBody: string | undefined) {
  if (!owner || !owner.generation || !owner.workspaceId || !owner.conversationId || !owner.tenantId
      || !owner.userId || !rowId || !promptId) return null
  return JSON.stringify(["waiting-edit-v1", owner.tenantId, owner.userId, owner.workspaceId,
    owner.conversationId, owner.generation, rowId, promptId, body, displayBody ?? null])
}

export async function editPlace(owner: Pick<WaitingEditOwner, "workspaceId" | "conversationId" | "storage">, identity: string, revision: number): Promise<EditPlace> {
  const bytes = new TextEncoder().encode(JSON.stringify([identity, revision]))
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  const digest = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("")
  const conversationId = owner.conversationId + "#queue-edit:" + digest
  if (conversationId.length > 200 || owner.conversationId.includes("#")) throw Error("invalid_edit_scope")
  return { storage: owner.storage, workspaceId: owner.workspaceId, conversationId, digest }
}

export type ConfirmedEdit = { place: EditPlace; text: string; version: string; alternate?: string; other?: { place: EditPlace; version: string } }

async function readEdit(place: EditPlace) {
  const { draft, revision, atomic } = await place.storage.readWaitingEditCopy(place.workspaceId, place.conversationId)
  place.atomic = atomic
  if (!draft) return revision === null ? null : "cleared"
  if (!revision || draft.workspaceRevision !== place.digest) throw Error("wrong_edit_scope")
  if (draft.mode === "queue-edit") return { place, text: draft.body, version: revision }
  if (draft.mode === "queue-edit-blank" && draft.body.startsWith("=")) {
    return { place, text: draft.body.slice(1), version: revision }
  }
  throw Error("invalid_edit_copy")
}

function editDraft(place: EditPlace, text: string) {
  // Whitespace alone normally clears a composer. Keep even a deliberately blank editor.
  const blank = !text.trim()
  return place.storage.toStudioUiComposerDraft({
    body: blank ? "=" + text : text, mode: blank ? "queue-edit-blank" : "queue-edit", workspaceRevision: place.digest,
  })
}

export function keepEdit(place: EditPlace, text: string) {
  const draft = editDraft(place, text)
  // Reject the whole input, preserving the last savable value and its pending write.
  if (!draft) return false
  place.storage.saveStudioWorkspaceComposerDraft({ workspaceId: place.workspaceId, conversationId: place.conversationId, draft })
  return true
}

// Recheck after the queue has granted us the next reservation. A confirmed
// empty source needs a fence too, otherwise an older editor can still fill it.
export async function confirmedAtReservation(owner: WaitingEditOwner, identity: string, revision: number) {
  const place = await editPlace(owner, identity, revision)
  const saved = await readEdit(place)
  if (saved === null && place.atomic) {
    const empty = place.storage.toStudioUiComposerDraft({ body: "" })
    const retired = empty && await place.storage.transferWaitingEditCopy(place.workspaceId, place.conversationId, empty, null)
    if (!retired?.startsWith("clear:")) throw Error("waiting_edit_not_confirmed")
  }
  return saved === "cleared" ? null : saved
}

// A native move compares both revisions in one transaction. Never retry a lost
// receipt with two writes. The next explicit Resume reads the committed values.
export async function moveEdit(previous: ConfirmedEdit, target: EditPlace): Promise<ConfirmedEdit | null> {
  if (previous.alternate !== undefined) return null
  const draft = editDraft(target, previous.text)
  if (!draft) return null
  const old = previous.place
  const from = old.atomic
    ? { conversationId: old.conversationId, expectedDraftRevision: previous.version } : undefined
  const version = await target.storage.transferWaitingEditCopy(target.workspaceId, target.conversationId, draft, null, from)
  if (!version?.startsWith("draft:")) return null
  target.atomic = old.atomic
  if (!from) {
    // A legacy store may have accepted another window's edit during the copy.
    const clear = old.storage.toStudioUiComposerDraft({ body: "" })
    const result = clear && await old.storage.transferWaitingEditCopy(old.workspaceId, old.conversationId,
      clear, previous.version)
    if (!result?.startsWith("clear:")) {
      const newer = await readEdit(old)
      if (!newer || newer === "cleared") return null
      if (newer.text !== previous.text) {
        return { place: target, text: previous.text, version, alternate: newer.text, other: newer }
      }
    }
  }
  return { place: target, text: previous.text, version }
}

// Check both displayed copies and confirm the explicit choice at r before
// asking for r+1. Never clear another window's previous reservation here.
export async function chooseEdit(copy: ConfirmedEdit, text: string) {
  const { other, place } = copy
  if (!other || (text !== copy.text && text !== copy.alternate)) return null
  const current = await readEdit(place)
  const prior = await readEdit(other.place)
  if (!current || current === "cleared" || current.version !== copy.version || current.text !== copy.text
      || !prior || prior === "cleared" || prior.version !== other.version || prior.text !== copy.alternate) return null
  const draft = editDraft(place, text)
  if (!draft) return null
  const stored = await place.storage.transferWaitingEditCopy(
    place.workspaceId, place.conversationId, draft, copy.version)
  return stored?.startsWith("draft:") ? stored : null
}

// Only after explicit Resume on an editing row. Save or Cancel plus another Edit
// consumes at least two revisions, so never walk further back than one.
export async function resumeEdit(owner: WaitingEditOwner, identity: string, revision: number): Promise<ConfirmedEdit | "cleared" | null> {
  const target = await editPlace(owner, identity, revision)
  const current = await readEdit(target)
  if (current === "cleared" || revision <= 2) return current
  const previous = await readEdit(await editPlace(owner, identity, revision - 1))
  if (!previous || previous === "cleared") return current
  if (current) return previous.text === current.text ? current : { ...current, alternate: previous.text, other: previous }
  // A crash or lost receipt may have advanced the queue alone. First close this
  // gap, so another interruption cannot strand the text two revisions behind.
  const restored = await moveEdit(previous, target)
  if (!restored) throw Error("waiting_edit_not_confirmed")
  return restored
}

export function forgetEdit(place: EditPlace | null) {
  if (place) place.storage.saveStudioWorkspaceComposerDraft({ workspaceId: place.workspaceId, conversationId: place.conversationId, draft: null, immediate: true })
}
