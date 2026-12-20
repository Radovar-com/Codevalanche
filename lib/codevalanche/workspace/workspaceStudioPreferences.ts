import fs from "node:fs/promises"
import { z } from "zod"

import {
  CodevalancheWorkspaceStudioModelPreferenceSchema,
  type CodevalancheWorkspaceManifest,
  type CodevalancheWorkspaceStudioModelPreference,
} from "./workspaceSchemas.ts"
import { writeJsonFileAtomic } from "./workspaceAtomicWrite.ts"
import {
  prepareContainedCodevalancheMetadataWritePath,
  resolveCodevalancheWorkspaceInternalMetadataPath,
} from "./workspaceInternalMetadataPath.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"
import { CodevalancheAgentDefaultChoiceError } from "../../ai/codevalancheAgentDefaultChoice.ts"
import { isCodevalancheHarnessDefaultModelId } from "../../ai/codevalancheHarnessDefaultModel.ts"

const WORKSPACE_STUDIO_PREFERENCES_FILENAME = "studio-preferences.json"

const WorkspaceStudioPreferencesDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  workspaceId: z.string().min(1),
  modelPreference: CodevalancheWorkspaceStudioModelPreferenceSchema.nullable(),
  updatedAt: z.string().datetime(),
})

export async function readWorkspaceStudioModelPreference(
  workspace: Pick<CodevalancheWorkspaceManifest, "id" | "rootDir">,
): Promise<CodevalancheWorkspaceStudioModelPreference | null> {
  const preferencesPath = getWorkspaceStudioPreferencesPath(workspace.rootDir)
  try {
    const document = WorkspaceStudioPreferencesDocumentSchema.parse(
      JSON.parse(await fs.readFile(/*turbopackIgnore: true*/ preferencesPath, "utf8")),
    )
    if (document.workspaceId !== workspace.id) {
      throw new Error("Codevalanche Studio preferences belong to a different workspace.")
    }
    return document.modelPreference
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    if (error instanceof SyntaxError || error instanceof z.ZodError) return null
    throw error
  }
}

export async function writeWorkspaceStudioModelPreference(input: {
  workspace: Pick<CodevalancheWorkspaceManifest, "id" | "rootDir">
  preference: CodevalancheWorkspaceStudioModelPreference
}) {
  const preference = CodevalancheWorkspaceStudioModelPreferenceSchema.parse(input.preference)
  if (isCodevalancheHarnessDefaultModelId(preference.modelId)) {
    throw new CodevalancheAgentDefaultChoiceError("native_default_attestation_required")
  }
  return withCodevalancheWorkspaceMutationLock(input.workspace.id, async () => {
    // Re-check immediately before the write: the mutation lock is acquired
    // between resolving this path and using it.
    const preferencesPath = await prepareContainedCodevalancheMetadataWritePath({
      workspaceRoot: input.workspace.rootDir,
      relativeSegments: [WORKSPACE_STUDIO_PREFERENCES_FILENAME],
      refusalLabel: "Workspace studio preferences",
    })
    await writeJsonFileAtomic(preferencesPath, {
      schemaVersion: 1,
      workspaceId: input.workspace.id,
      modelPreference: preference,
      updatedAt: new Date().toISOString(),
    })
    return preference
  })
}

export function getWorkspaceStudioPreferencesPath(workspaceRoot: string) {
  return resolveCodevalancheWorkspaceInternalMetadataPath(
    workspaceRoot,
    WORKSPACE_STUDIO_PREFERENCES_FILENAME,
  )
}
