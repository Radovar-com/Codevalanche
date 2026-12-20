import {
  normalizeProjectIntake,
  type ProjectIntake,
  type SourceEvidenceInput,
} from "../intake/index.ts"
import type { CodevalancheWorkspaceChatAttachmentSummary } from "./workspaceChatAttachments.ts"
import {
  buildWorkspaceDemoLiteExtraction,
} from "./workspaceDemoIntakeExtraction.ts"
import {
  buildWorkspaceFigmaLiteExtraction,
} from "./workspaceFigmaIntakeExtraction.ts"
import {
  buildWorkspaceImageLiteExtraction,
  inferImageMimeTypeFromReference,
} from "./workspaceImageIntakeExtraction.ts"
import { CODEVALANCHE_WORKSPACE_START_SPEC_PATH } from "./schemas/start-spec.ts"
import type { CodevalancheWorkspaceManifest } from "./workspaceTypes.ts"
import { z } from "zod"

export const WorkspaceDemoIntakeSourceSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(160).optional(),
  description: z.string().min(1).max(1000).optional(),
  uri: z.string().min(1).max(2000).optional(),
  defaultDevice: z.string().min(1).max(80).optional(),
  interactionSummary: z.string().min(1).max(1000).optional(),
  source: z.enum(["seeded_demo_store", "browser_local_custom", "workspace_reference", "external_reference"])
    .optional(),
  extractionSummary: z.string().min(1).max(1200).optional(),
  extractionLimitations: z.array(z.string().min(1).max(260)).max(12).optional(),
}).strict()
export type WorkspaceDemoIntakeSource = z.infer<typeof WorkspaceDemoIntakeSourceSchema>

const WorkspaceImageIntakeSourceSchema = z.object({
  id: z.string().min(1).max(128),
  batchId: z.string().min(1).max(96).optional(),
  fileName: z.string().min(1).max(240),
  mimeType: z.string().min(1).max(160),
  sizeBytes: z.number().int().nonnegative(),
  uri: z.string().min(1).max(2000).optional(),
  extractionSummary: z.string().min(1).max(1000).optional(),
  extractionLimitations: z.array(z.string().min(1).max(240)).max(12).optional(),
}).strict()
export type WorkspaceImageIntakeSource = z.infer<typeof WorkspaceImageIntakeSourceSchema>

export const WorkspaceFigmaIntakeSourceSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(160).optional(),
  uri: z.string().min(1).max(2000).optional(),
  fileKey: z.string().min(1).max(160).optional(),
  nodeIds: z.array(z.string().min(1).max(160)).max(20).prefault([]),
  extractionSummary: z.string().min(1).max(1200).optional(),
  componentSummary: z.string().min(1).max(1000).optional(),
  styleSummary: z.string().min(1).max(1000).optional(),
  source: z.enum(["figma_url", "design_file_reference", "manual_reference"]).optional(),
  extractionLimitations: z.array(z.string().min(1).max(260)).max(12).optional(),
}).strict()
export type WorkspaceFigmaIntakeSource = z.infer<typeof WorkspaceFigmaIntakeSourceSchema>

export function buildWorkspacePromptTemplateProjectIntake(input: {
  workspace: Pick<
    CodevalancheWorkspaceManifest,
    | "id"
    | "name"
    | "templateId"
    | "brief"
    | "fidelityMode"
    | "primarySource"
    | "selectedDemoReference"
    | "imageReference"
    | "figmaReference"
  > & Partial<Pick<CodevalancheWorkspaceManifest, "specReference">>
  prompt?: string | null
  demoSource?: WorkspaceDemoIntakeSource | null
  imageSources?: readonly WorkspaceImageIntakeSource[] | null
  figmaSource?: WorkspaceFigmaIntakeSource | null
  createdAt?: string
}): ProjectIntake {
  const promptText = input.prompt?.trim() || input.workspace.brief?.trim() ||
    `Continue work on ${input.workspace.name}.`

  const effectiveDemoSource = input.demoSource || (input.workspace.selectedDemoReference
    ? buildWorkspaceDemoIntakeSource({
      id: "demo_placeholder",
      name: "Selected demo reference",
      uri: input.workspace.selectedDemoReference,
    })
    : null)

  const effectiveFigmaSource = input.figmaSource || (input.workspace.figmaReference
    ? buildWorkspaceFigmaIntakeSource({
      id: "figma_placeholder",
      name: "Selected Figma reference",
      uri: input.workspace.figmaReference,
    })
    : null)

  const effectiveImageSources = input.imageSources || (input.workspace.imageReference
    ? [buildWorkspaceImageIntakeSource({
      id: "image_placeholder",
      fileName: input.workspace.imageReference,
      mimeType: inferImageMimeTypeFromReference(input.workspace.imageReference),
      sizeBytes: 1024,
    })]
    : null)

  const sources: SourceEvidenceInput[] = [
    {
      id: "src_prompt",
      kind: "prompt" as const,
      label: "Current user prompt",
      content: {
        text: promptText,
        summary: "Current turn prompt normalized as intent/copy/interaction evidence.",
      },
      explicitSelection: true,
    },
    ...buildSpecSource(input.workspace.specReference),
    ...buildDemoSource(effectiveDemoSource),
    ...buildImageSources(effectiveImageSources),
    ...buildFigmaSource(effectiveFigmaSource),
  ]

  let primarySource = input.workspace.primarySource || "src_prompt"
  const activeIds = new Set(
    sources
      .map((s) => s.id)
      .filter((id): id is string => typeof id === "string")
  )
  const sourceIdMap: Record<string, string> = {
    src_prompt: "src_prompt",
    src_template: "src_template",
    src_demo: "src_demo",
    src_image: "src_image",
    src_figma: "src_figma",
  }
  const targetId = sourceIdMap[primarySource] || "src_prompt"
  const isTargetActive = [...activeIds].some((id) => id === targetId || id.startsWith(`${targetId}_`))
  if (!isTargetActive) {
    primarySource = "src_prompt"
  }

  return normalizeProjectIntake({
    id: `intake_${input.workspace.id}_prompt_template`,
    sources,
    primarySource,
    fidelityMode: input.workspace.fidelityMode || "close",
    createdAt: input.createdAt,
  })
}

/**
 * A start-supplied specification lives in the workspace as ordinary project
 * source. The intake references that file rather than copying its text, so the
 * document on disk stays the single readable truth.
 */
function buildSpecSource(specReference?: string | null): SourceEvidenceInput[] {
  const fileName = specReference?.trim()
  if (!fileName) {
    return []
  }

  return [{
    id: "src_spec",
    kind: "spec",
    label: fileName,
    content: {
      filePath: CODEVALANCHE_WORKSPACE_START_SPEC_PATH,
      summary:
        `Specification document "${fileName}" supplied at project start and stored at ${CODEVALANCHE_WORKSPACE_START_SPEC_PATH}.`,
    },
    explicitSelection: true,
    limitations: [
      "Specification evidence is written intent, not visual, layout, or interaction truth.",
      "Read the stored document before implementing; this reference does not carry its full text.",
    ],
  }]
}

function buildFigmaSource(
  figmaSource?: WorkspaceFigmaIntakeSource | null,
): SourceEvidenceInput[] {
  if (!figmaSource) {
    return []
  }

  const figma = buildWorkspaceFigmaIntakeSource(figmaSource)
  const extraction = buildWorkspaceFigmaLiteExtraction(figma)
  const summary = [
    extraction.summary,
    figma.componentSummary ? `Components: ${figma.componentSummary}` : null,
    figma.styleSummary ? `Styles: ${figma.styleSummary}` : null,
    figma.nodeIds.length > 0 ? `Frame/node IDs: ${figma.nodeIds.join(", ")}.` : null,
    figma.source ? `Figma source: ${figma.source}.` : null,
  ].filter(Boolean).join(" ")

  return [{
    id: "src_figma",
    kind: "figma",
    label: figma.name || "Selected Figma reference",
    content: {
      externalId: figma.fileKey || figma.id,
      uri: figma.uri,
      summary,
    },
    explicitSelection: true,
    limitations: [
      "Figma evidence may require interpretation before exact implementation.",
      "Figma evidence cannot bypass ProjectIntake, ImplementationBrief, or conformance.",
      ...extraction.limitations,
    ],
  }]
}

function buildWorkspaceFigmaIntakeSource(
  input: z.input<typeof WorkspaceFigmaIntakeSourceSchema>,
): WorkspaceFigmaIntakeSource {
  const parsed = WorkspaceFigmaIntakeSourceSchema.parse(input)
  const extraction = buildWorkspaceFigmaLiteExtraction(parsed)
  return WorkspaceFigmaIntakeSourceSchema.parse({
    ...parsed,
    fileKey: parsed.fileKey || extraction.fileKey,
    nodeIds: parsed.nodeIds.length > 0 ? parsed.nodeIds : extraction.nodeIds,
    source: parsed.source || extraction.source,
    extractionSummary: parsed.extractionSummary || extraction.summary,
    extractionLimitations: extraction.limitations,
  })
}

export function buildWorkspaceImageIntakeSourcesFromAttachments(
  attachments: readonly CodevalancheWorkspaceChatAttachmentSummary[],
): WorkspaceImageIntakeSource[] {
  return attachments
    .filter((attachment) => attachment.kind === "image")
    .map((attachment) => buildWorkspaceImageIntakeSource({
      id: attachment.id,
      batchId: attachment.batchId,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    }))
}

function buildWorkspaceImageIntakeSource(
  input: Omit<WorkspaceImageIntakeSource, "extractionSummary" | "extractionLimitations"> &
    Pick<Partial<WorkspaceImageIntakeSource>, "extractionSummary" | "extractionLimitations">,
): WorkspaceImageIntakeSource {
  const extraction = buildWorkspaceImageLiteExtraction(input)
  return WorkspaceImageIntakeSourceSchema.parse({
    ...input,
    extractionSummary: extraction.summary,
    extractionLimitations: extraction.limitations,
  })
}

function buildImageSources(
  imageSources?: readonly WorkspaceImageIntakeSource[] | null,
): SourceEvidenceInput[] {
  if (!imageSources?.length) {
    return []
  }

  return imageSources.map((input, index) => {
    const image = WorkspaceImageIntakeSourceSchema.parse(input)
    const extraction = buildWorkspaceImageLiteExtraction(image)
    const sourceId = imageSources.length === 1 ? "src_image" : `src_image_${index + 1}`
    return {
      id: sourceId,
      kind: "image",
      label: image.fileName,
      content: {
        externalId: image.id,
        uri: image.uri,
        summary: [
          extraction.summary,
          `MIME type: ${image.mimeType}.`,
          `Size: ${image.sizeBytes} bytes.`,
          image.batchId ? `Attachment batch: ${image.batchId}.` : null,
        ].filter(Boolean).join(" "),
      },
      explicitSelection: true,
      limitations: [
        "Image evidence is visual/layout evidence, not interaction truth.",
        "Image evidence cannot decide executable behavior by itself.",
        ...extraction.limitations,
      ],
    } satisfies SourceEvidenceInput
  })
}

function buildDemoSource(
  demoSource?: WorkspaceDemoIntakeSource | null,
): SourceEvidenceInput[] {
  if (!demoSource) {
    return []
  }

  const demo = buildWorkspaceDemoIntakeSource(demoSource)
  const extraction = buildWorkspaceDemoLiteExtraction(demo)
  const summary = [
    extraction.summary,
    demo.description,
    demo.interactionSummary ? `Interaction reference: ${demo.interactionSummary}` : null,
    demo.defaultDevice ? `Default device: ${demo.defaultDevice}` : null,
    demo.source ? `Demo authority source: ${demo.source}` : null,
  ].filter(Boolean).join(" ")

  return [{
    id: "src_demo",
    kind: "demo",
    label: demo.name || "Selected demo reference",
    content: {
      externalId: extraction.referenceId || demo.id,
      uri: demo.uri,
      summary: summary || "Selected demo reference for interaction evidence.",
    },
    explicitSelection: true,
    limitations: [
      "Demo evidence is an interaction reference, not code truth.",
      "Demo evidence cannot bypass ProjectIntake, ImplementationBrief, or conformance.",
      ...extraction.limitations,
    ],
  }]
}

function buildWorkspaceDemoIntakeSource(
  input: z.input<typeof WorkspaceDemoIntakeSourceSchema>,
): WorkspaceDemoIntakeSource {
  const parsed = WorkspaceDemoIntakeSourceSchema.parse(input)
  const extraction = buildWorkspaceDemoLiteExtraction(parsed)
  return WorkspaceDemoIntakeSourceSchema.parse({
    ...parsed,
    source: parsed.source || extraction.source,
    extractionSummary: parsed.extractionSummary || extraction.summary,
    extractionLimitations: extraction.limitations,
  })
}
