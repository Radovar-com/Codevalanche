import { ArtifactDocument, ArtifactFile, ArtifactList, ArtifactRow } from "../../generated/contracts/workspace-routes/artifact-replies.ts"
import { z } from "zod"
import { keepExtras } from "../../core/keepExtras.ts"
import {
  artifactKind, safeArtifactPath, type WorkspaceArtifact, type WorkspaceArtifactDocument,
} from "./workspaceArtifactsModel.ts"

// A broken row or optional page catalog must not hide other usable results.
const scope = { error: z.never().optional(), workspaceId: ArtifactList.shape.workspaceId.min(1) }
const list = keepExtras(ArtifactList).extend({
  ...scope, documents: z.array(z.unknown()), pages: z.unknown().optional(), boards: z.unknown().optional(),
  pagesAtLimit: z.unknown().optional(), canOpenExternally: z.unknown().optional(),
})
const record = keepExtras(ArtifactRow).extend({
  path: ArtifactRow.shape.path.transform(safeArtifactPath).pipe(z.string()),
})
const single = keepExtras(ArtifactDocument).extend({
  ...scope, canOpenExternally: z.unknown().optional(),
  document: keepExtras(ArtifactFile).extend({
    path: ArtifactFile.shape.path.refine(path => safeArtifactPath(path) === path),
    size: ArtifactFile.shape.size.optional(), // Legacy documents lack the byte count.
  }),
})

export function readWorkspaceArtifactList(value: unknown, workspaceId: string) {
  const body = list.safeParse(value).data
  if (!body || body.workspaceId !== workspaceId) return null
  const documents: WorkspaceArtifact[] = []
  for (const raw of body.documents) {
    const row = record.safeParse(raw).data
    if (!row || !artifactKind(row.path) || (row.fromAgentCopy && !row.conversationId.trim())) continue
    documents.push(row)
  }
  const incomplete = documents.length !== body.documents.length
    || (body.canOpenExternally !== undefined && typeof body.canOpenExternally !== "boolean")
  return { ...body, documents, incomplete, canOpenExternally: body.canOpenExternally === true }
}

export function readWorkspaceArtifactDocument(value: unknown, workspaceId: string, path: string): WorkspaceArtifactDocument | null {
  const body = single.safeParse(value).data
  if (!body || body.workspaceId !== workspaceId || body.document.path !== path) return null
  const row = body.document
  const kind = artifactKind(path)
  if (!kind || row.kind !== kind) return null
  if ((row.missing || kind === "image" || kind === "external") && row.content !== null) return null
  if (row.html !== undefined && (kind !== "html" || row.content === null)) return null
  return { ...row, kind }
}
