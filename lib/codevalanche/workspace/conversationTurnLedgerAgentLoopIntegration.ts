import path from "node:path"

const CONTEXT_OS_DIRECTORY = "context-os"

export function resolveCodevalancheConversationTurnContextOsRoot(
  env: NodeJS.ProcessEnv | undefined,
): string | null {
  const userDataDir = env?.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userDataDir || !path.isAbsolute(userDataDir)) return null
  return path.join(path.resolve(userDataDir), CONTEXT_OS_DIRECTORY)
}
