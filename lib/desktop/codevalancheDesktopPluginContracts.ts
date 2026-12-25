/**
 * Client-safe plugin contracts: the MCP transport shape and the "Add MCP
 * server" dialog draft builder.
 *
 * This module imports nothing from Node. The Settings "Plugins" section is a
 * Client Component and reaches these values directly; the registry
 * (`codevalancheDesktopPluginRegistry.ts`, which needs `node:fs` and friends)
 * re-exports them so server code keeps a single import site. A value import
 * from the registry inside a Client Component drags `node:fs` into the Studio
 * client graph and fails the Next build for /studio
 * (`tests/codevalanche-studio-client-graph-server-only-imports.test.mts`).
 */

export type CodevalancheDesktopPluginMcpTransport =
  | Readonly<{ type: "stdio"; command: string; args: readonly string[]; env: Readonly<Record<string, string>> }>
  | Readonly<{ type: "http"; url: string; headers: Readonly<Record<string, string>> }>

/**
 * One line of arguments, split at spaces the way it would be typed in a terminal:
 * quotes around an argument (or after its `=`) keep the spaces inside it, as a
 * path like "C:\\Program Files" needs. A backslash and any other quote are text.
 */
function splitArguments(line: string): string[] {
  const args: string[] = []
  let current: string | null = null
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (/\s/u.test(char)) {
      if (current !== null) args.push(current)
      current = null
      continue
    }
    if ((char === '"' || char === "'") && (current === null || current.endsWith("="))) {
      let end = line.indexOf(char, index + 1)
      while (end !== -1 && end + 1 < line.length && !/\s/u.test(line[end + 1])) end = line.indexOf(char, end + 1)
      if (end !== -1) {
        current = (current ?? "") + line.slice(index + 1, end)
        index = end
        continue
      }
    }
    current = (current ?? "") + char
  }
  if (current !== null) args.push(current)
  return args
}

/** The "Add MCP server" dialog draft: a hosted URL wins, otherwise a local command. */
export function buildCodevalancheDesktopPluginTransportDraft(input: {
  url: string
  command: string
  args: string
}): CodevalancheDesktopPluginMcpTransport | null {
  const url = input.url.trim()
  if (/^https?:\/\//iu.test(url)) return { type: "http", url, headers: {} }
  // An address that cannot be used is told, never dropped for the command under it.
  if (url) return null
  const command = input.command.trim()
  if (!command) return null
  return { type: "stdio", command, args: splitArguments(input.args), env: {} }
}
