import { createHash } from "node:crypto"
import fs from "node:fs/promises"

import type { CodevalancheWorkspaceAssistantHistory } from "./workspaceSchemas.ts"
import { CodevalancheWorkspaceAssistantHistorySchema } from "./workspaceSchemas.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "./workspaceInternalMetadataPath.ts"
import { isCodevalancheWorkspaceAgentReadablePath } from "./workspacePathPolicy.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"

const WORKSPACE_ASSISTANT_HISTORY_FILENAME = "assistant-history.json"

export async function readWorkspaceAssistantHistory(
  workspaceId: string,
): Promise<CodevalancheWorkspaceAssistantHistory> {
  return (await readWorkspaceAssistantHistoryVersioned(workspaceId)).history
}

/**
 * The assistant history with a version naming exactly the bytes it was parsed
 * from (`sha256:<digest>`, or `absent`), for a reader that keys derived work
 * on it.
 */
export async function readWorkspaceAssistantHistoryVersioned(
  workspaceId: string,
): Promise<{ history: CodevalancheWorkspaceAssistantHistory; version: string }> {
  const workspace = await getCodevalancheWorkspace(workspaceId)
  const historyPath = getWorkspaceAssistantHistoryPath(workspace.rootDir)

  try {
    const source = await fs.readFile(/*turbopackIgnore: true*/ historyPath, "utf8")
    const history = CodevalancheWorkspaceAssistantHistorySchema.parse(JSON.parse(source))
    return {
      history: {
        ...history,
        turns: history.turns.map((turn) => ({
          ...turn,
          changedPaths: turn.changedPaths.filter(isCodevalancheWorkspaceAgentReadablePath),
          fileChanges: turn.fileChanges.filter((fileChange) =>
            isCodevalancheWorkspaceAgentReadablePath(fileChange.path)
          ),
        })),
      },
      version: `sha256:${createHash("sha256").update(source).digest("hex")}`,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        history: {
          workspaceId,
          turns: [],
        },
        version: "absent",
      }
    }
    throw error
  }
}

function getWorkspaceAssistantHistoryPath(workspaceRoot: string) {
  return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, WORKSPACE_ASSISTANT_HISTORY_FILENAME)
}
