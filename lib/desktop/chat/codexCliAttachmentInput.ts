/**
 * Attachment mapping for the Codex (`codex app-server`) native harness.
 *
 * WHAT WAS BROKEN. The turn input mapped an image to `localImage` and every
 * other file to `mention`. `localImage` works: the exact bytes arrive at the
 * model. `mention` does NOT — measured against codex-cli 0.152.1 against a
 * recording backend, a `mention` item never reaches the model turn at all.
 * A text file, a PDF, a DOCX, a CSV attached in the composer produced a model
 * request in which the file's name did not appear ANYWHERE. That is the exact
 * failure mode the product forbids: a silent drop that leaves the agent free
 * to answer as if no file had been attached.
 *
 * WHAT THIS DOES. The `mention` item stays — the CLI uses it for its own file
 * bookkeeping, and the turn acknowledgement Codevalanche requires matches on
 * the paths those items carry. Alongside it, every non-image attachment is
 * NAMED to the model by its workspace-relative path, written into the person's
 * own text item after their words (`fileReferenceText`, joined by
 * `buildCodexCliNativeInput`) — which is how a file picked with `@` in Codex's
 * own composer reaches the model: as its path in the text. One text item, not
 * two: a Responses facade fuses the text parts of one message with no
 * separator (H-L10B-14). Nothing is inlined that the harness would inline
 * better itself, and nothing is dropped.
 *
 * #55 (owner, 11 Oct 2026): nothing else. The paths used to sit in a text item
 * of the app's own ("Attached files, already present in your working
 * directory: ... Read them with your own file-reading tool. If a file cannot
 * be read, say so; do not guess its contents."), which the person never saw.
 */

import type { CodevalancheDesktopNativeAttachment } from "./codevalancheDesktopNativeAttachments.ts"

type CodexCliAttachmentTurnInputItem =
  | { readonly type: "localImage"; readonly path: string }
  | { readonly type: "mention"; readonly name: string; readonly path: string }

export type CodexCliAttachmentTurnInput = {
  readonly items: CodexCliAttachmentTurnInputItem[]
  /** The documents' paths, in the person's order, for the end of their own text; "" without documents. */
  readonly fileReferenceText: string
  readonly localImageCount: number
  readonly referencedFileCount: number
}

/** A path as it is written into the text: quoted when it holds whitespace. */
function formatCodexCliFileReference(workspaceRelativePath: string): string {
  return /\s/u.test(workspaceRelativePath) ? `"${workspaceRelativePath}"` : workspaceRelativePath
}

export function buildCodexCliAttachmentTurnInput(
  attachments: readonly CodevalancheDesktopNativeAttachment[],
): CodexCliAttachmentTurnInput {
  const items: CodexCliAttachmentTurnInputItem[] = []
  const referenced: string[] = []
  let localImageCount = 0

  for (const attachment of attachments) {
    if (attachment.kind === "image") {
      items.push({ type: "localImage", path: attachment.absolutePath })
      localImageCount += 1
      continue
    }
    items.push({ type: "mention", name: attachment.fileName, path: attachment.absolutePath })
    referenced.push(formatCodexCliFileReference(attachment.workspaceRelativePath))
  }

  return { items, fileReferenceText: referenced.join(" "), localImageCount, referencedFileCount: referenced.length }
}
