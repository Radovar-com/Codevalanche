import { getEnvironment } from '../config/environment.ts'
import path from "node:path"

/** An explicit template directory; otherwise the packaged or checkout location. */
export const CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR_ENV = "CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR"

export type CodevalancheLlamaChatTemplateLocation = {
  readonly env?: NodeJS.ProcessEnv
  readonly resourcesPath?: string
  readonly repositoryRoot?: string
}

/**
 * Where the shipped templates are, most explicit first: the operator's
 * directory, then the packaged `resources/runtime/chat-templates`, then a
 * checkout's `desktop/chat-templates`. A packaged process never looks in a
 * checkout. `null` when this process can name none of them.
 */
export function resolveCodevalancheLlamaChatTemplateDirectory(
  location: CodevalancheLlamaChatTemplateLocation = {},
): string | null {
  const env = location.env ?? getEnvironment()
  const explicit = env[CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR_ENV]?.trim()
  if (explicit) return explicit
  const resourcesPath = location.resourcesPath
    ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    ?? env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH?.trim()
  if (resourcesPath) return path.join(resourcesPath, "runtime", "chat-templates")
  if (location.repositoryRoot) {
    return path.join(/*turbopackIgnore: true*/ location.repositoryRoot, "desktop", "chat-templates")
  }
  return null
}
